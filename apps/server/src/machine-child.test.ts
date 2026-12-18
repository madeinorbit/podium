/**
 * THE PARENT'S ANSWER TO ITS MACHINE CHILD'S ASK (POD-8168 E): an update's swap or handover,
 * asked by the machine child that runs the operations engine, goes on to the parent's own
 * supervisor, and the supervisor's answer comes back to the child.
 */
import type { ParentControlLink } from '@podium/runtime/parent-control'
import { describe, expect, it, vi } from 'vitest'
import { forwardToSupervisor } from './machine-child'
import {
  machineChildTransferOwner,
  ownerForChild,
  type TransferStoreOwner,
  transferStoreOf,
} from './transfer-store-control'
import { machineChildUpdateBackup, type UpdateBackupStore } from './update-backup-control'

function link(
  open: boolean,
  answer: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const request = vi.fn((_id: string, body: Record<string, unknown>) => answer(body))
  const line = { open: () => open, request, post: vi.fn() } as unknown as ParentControlLink
  return { line, request }
}

async function ask(
  forward: ReturnType<typeof forwardToSupervisor>,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return await new Promise((resolve) => {
    forward(request, (result) => {
      resolve(result)
      return true
    })
  })
}

describe("the parent forwards its machine child's ask to its own supervisor", () => {
  it('asks with the same request id and passes the answer back', async () => {
    const { line, request } = link(true, async (body) => ({
      requestId: body.requestId,
      kind: body.kind,
      ok: true,
      pid: 4242,
    }))
    const answer = await ask(
      forwardToSupervisor(() => line),
      {
        requestId: 'handover-1',
        kind: 'handover',
        expectedVersion: '2.0.0',
      },
    )
    expect(request).toHaveBeenCalledWith('handover-1', {
      requestId: 'handover-1',
      kind: 'handover',
      expectedVersion: '2.0.0',
    })
    expect(answer).toEqual({ requestId: 'handover-1', kind: 'handover', ok: true, pid: 4242 })
  })

  it('refuses when this server has no supervisor, so the update reads as not restartable', async () => {
    const closed = link(false, async () => ({ ok: true }))
    expect(
      await ask(
        forwardToSupervisor(() => closed.line),
        { requestId: 's-1', kind: 'swap' },
      ),
    ).toEqual({
      requestId: 's-1',
      kind: 'swap',
      ok: false,
      error: 'this server has no supervisor to ask',
    })
    expect(closed.request).not.toHaveBeenCalled()
    expect(
      await ask(
        forwardToSupervisor(() => undefined),
        { requestId: 's-2', kind: 'swap' },
      ),
    ).toMatchObject({
      ok: false,
      error: 'this server has no supervisor to ask',
    })
  })

  it("refuses with the reason when the supervisor's line closes before it answers", async () => {
    const { line } = link(true, async () => {
      throw new Error('the supervisor closed the line before answering')
    })
    expect(
      await ask(
        forwardToSupervisor(() => line),
        { requestId: 'h-2', kind: 'handover' },
      ),
    ).toEqual({
      requestId: 'h-2',
      kind: 'handover',
      ok: false,
      error: 'the supervisor closed the line before answering',
    })
  })
})

describe('the API parent owns its machine child’s update backup', () => {
  function owner(): UpdateBackupStore {
    return {
      preflightUpdateBackup: vi.fn(() => ({ ok: true as const })),
      seedUpdateBackup: vi.fn(async () => ({ seeded: true as const, bytes: 42, ms: 1 })),
      discardUpdateBackupSeed: vi.fn(),
      latestDatabaseSnapshot: vi.fn(() => '/state/db.backup-v1'),
    }
  }

  function client(forward: ReturnType<typeof forwardToSupervisor>) {
    return machineChildUpdateBackup({ request: (_id, request) => ask(forward, request) })
  }

  it('uses the database owner without an outer supervisor and awaits each answer', async () => {
    const backup = owner()
    let discarded = false
    backup.discardUpdateBackupSeed = vi.fn(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      discarded = true
    })
    const remote = client(forwardToSupervisor(() => undefined, backup))
    expect(await remote.preflightUpdateBackup()).toEqual({ ok: true })
    expect(await remote.seedUpdateBackup({ schema: { migrations: ['0001_initial'] } })).toEqual({
      seeded: true,
      bytes: 42,
      ms: 1,
    })
    expect(backup.seedUpdateBackup).toHaveBeenCalledWith({
      schema: { migrations: ['0001_initial'] },
    })
    expect(await remote.latestDatabaseSnapshot()).toBe('/state/db.backup-v1')
    await remote.discardUpdateBackupSeed()
    expect(discarded).toBe(true)
  })

  it('preserves the owner’s disk-space refusal and lifecycle errors', async () => {
    const backup = owner()
    backup.preflightUpdateBackup = () => ({ ok: false, detail: 'Not enough disk space' })
    backup.seedUpdateBackup = async () => {
      throw new Error('database owner is shutting down')
    }
    const remote = client(forwardToSupervisor(() => undefined, backup))
    expect(await remote.preflightUpdateBackup()).toEqual({
      ok: false,
      detail: 'Not enough disk space',
    })
    await expect(remote.seedUpdateBackup({})).rejects.toThrow('database owner is shutting down')
  })

  it('refuses malformed or unavailable backup requests without forwarding them', async () => {
    const backup = owner()
    const outer = link(true, async () => ({ ok: true }))
    const forward = forwardToSupervisor(() => outer.line, backup)
    expect(
      await ask(forward, { kind: 'update-backup', action: 'seed', migrations: ['0001', 42] }),
    ).toMatchObject({ ok: false, error: 'Invalid update backup migration list' })
    expect(await ask(forward, { kind: 'update-backup', action: 'unknown' })).toMatchObject({
      ok: false,
      error: 'Unknown update backup action',
    })
    await expect(
      client(forwardToSupervisor(() => outer.line)).preflightUpdateBackup(),
    ).rejects.toThrow('this server has no database backup owner')
    expect(backup.seedUpdateBackup).not.toHaveBeenCalled()
    expect(outer.request).not.toHaveBeenCalled()
  })
})

describe('the API parent owns its machine child’s part of a server move (POD-9044)', () => {
  function store(calls: string[], who: string): TransferStoreOwner {
    return {
      schemaVersionForTransfer: vi.fn(async () => {
        calls.push(`${who}:schema`)
        return '0420_newest'
      }),
      checkpointForTransfer: vi.fn(async () => {
        calls.push(`${who}:checkpoint`)
      }),
      beginTransferFence: vi.fn(async () => {
        calls.push(`${who}:fence`)
      }),
      endTransferFence: vi.fn(async () => {
        calls.push(`${who}:release`)
      }),
    }
  }

  /** The parent's owner over a fake store; its fence is that store's, the journal as given. */
  function parentOwner(
    calls: string[],
    opts: { journalLetsWrite?: () => boolean; bootedRecoveryOnly?: boolean } = {},
  ) {
    const own = store(calls, 'parent')
    return ownerForChild({
      store: own,
      fence: { fence: () => own.beginTransferFence(), releaseFence: () => own.endTransferFence() },
      journalLetsWrite: opts.journalLetsWrite ?? (() => true),
      bootedRecoveryOnly: opts.bootedRecoveryOnly ?? false,
      restart: () => calls.push('parent restarts'),
    })
  }

  it('asks the owner for the schema level and checkpoint, and fences both writers', async () => {
    const calls: string[] = []
    const parent = parentOwner(calls)
    const remote = machineChildTransferOwner({
      request: (_id, request) =>
        ask(
          forwardToSupervisor(() => undefined, undefined, parent),
          request,
        ),
    })
    const transfer = transferStoreOf(store(calls, 'child'), remote)
    expect(await transfer.schemaVersionForTransfer()).toBe('0420_newest')
    await transfer.checkpointForTransfer()
    await transfer.beginTransferFence()
    await transfer.endTransferFence()
    expect(calls).toEqual([
      'parent:schema',
      'parent:checkpoint',
      'parent:fence',
      'child:fence',
      'child:release',
      'parent:release',
    ])
  })

  it("lifts the owner's fence when the child's own fence fails, and releases it after a restart", async () => {
    const calls: string[] = []
    const parent = store(calls, 'parent')
    const child = store(calls, 'child')
    child.beginTransferFence = async () => {
      throw new Error('database is locked')
    }
    child.endTransferFence = async () => {
      throw new Error('fence not held here')
    }
    const transfer = transferStoreOf(child, parent)
    await expect(transfer.beginTransferFence()).rejects.toThrow('database is locked')
    expect(calls).toEqual(['parent:fence', 'parent:release'])
    await expect(transfer.endTransferFence()).rejects.toThrow('fence not held here')
    expect(calls).toEqual(['parent:fence', 'parent:release', 'parent:release'])
  })

  it('is the store itself in one process, and refuses a child whose parent has no owner', async () => {
    const own = store([], 'own')
    expect(transferStoreOf(own, undefined)).toBe(own)
    const outer = link(true, async () => ({ ok: true }))
    const remote = machineChildTransferOwner({
      request: (_id, request) =>
        ask(
          forwardToSupervisor(() => outer.line),
          request,
        ),
    })
    await expect(remote.checkpointForTransfer()).rejects.toThrow(
      'this server has no database owner for a server move',
    )
    expect(outer.request).not.toHaveBeenCalled()
  })

  it('fences once however often asked, one call at a time', async () => {
    const calls: string[] = []
    const owner = parentOwner(calls)
    await Promise.all([owner.beginTransferFence(), owner.beginTransferFence()])
    await Promise.all([owner.endTransferFence(), owner.endTransferFence()])
    expect(calls).toEqual(['parent:fence', 'parent:release'])
  })

  it('keeps the fence when the child goes: only the move ends it (fail closed, POD-7368)', async () => {
    const calls: string[] = []
    let movedOn = false
    const owner = parentOwner(calls, { journalLetsWrite: () => movedOn })
    await owner.beginTransferFence()
    // The child went and started again while the journal still holds the move.
    await owner.childRunning()
    expect(owner.holding()).toBe(true)
    expect(calls).toEqual(['parent:fence'])
    // Its recovery ended the move: the next start releases the fence.
    movedOn = true
    await owner.childRunning()
    expect(owner.holding()).toBe(false)
    expect(calls).toEqual(['parent:fence', 'parent:release'])
  })

  it('a parent booted recovery-only holds nothing and restarts once the journal lets it write', async () => {
    const calls: string[] = []
    let movedOn = false
    const owner = parentOwner(calls, { journalLetsWrite: () => movedOn, bootedRecoveryOnly: true })
    await owner.beginTransferFence()
    await owner.endTransferFence()
    await owner.childRunning()
    expect(calls).toEqual([])
    movedOn = true
    await owner.childRunning()
    expect(calls).toEqual(['parent restarts'])
  })

  it('a fence that fails is not held', async () => {
    const calls: string[] = []
    const owner = ownerForChild({
      store: store(calls, 'parent'),
      fence: {
        fence: async () => {
          throw new Error('database is locked')
        },
        releaseFence: async () => {
          calls.push('parent:release')
        },
      },
      journalLetsWrite: () => true,
      bootedRecoveryOnly: false,
      restart: () => calls.push('parent restarts'),
    })
    await expect(owner.beginTransferFence()).rejects.toThrow('database is locked')
    expect(owner.holding()).toBe(false)
    await owner.endTransferFence()
    expect(calls).toEqual([])
  })

  it('restarts the whole server, the parent included, after a recovered move', async () => {
    const calls: string[] = []
    const parent = parentOwner(calls)
    const remote = machineChildTransferOwner({
      request: (_id, request) =>
        ask(
          forwardToSupervisor(() => undefined, undefined, parent),
          request,
        ),
    })
    await remote.restartServer()
    expect(calls).toEqual(['parent restarts'])
  })
})
