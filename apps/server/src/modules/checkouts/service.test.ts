/**
 * EACH MACHINE'S CHECKOUTS AS RECORDS (POD-6644): what a scan writes, and the
 * scans that write nothing.
 *
 * Over a real store (the `checkouts` table and its repository) with the daemon
 * scan faked: every claim is read back from the table and from the change
 * specs the service handed its writer.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, type LogRecord } from '@podium/logger'
import {
  asMachineId,
  firstAdminMemberId,
  type GitDiscoveryDiagnosticWire,
  type GitRepositoryWire,
  parseCheckoutRowId,
} from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { TransactionFault, TransactionFaultError } from '../../test-support/effect-once'
import { openTestStore } from '../../test-support/open-test-store'
import { recordTestWriter } from '../../test-support/record-writer'
import { seedRows } from '../../test-support/seed-rows'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { type CheckoutsDeps, CheckoutsService, checkoutDiff, checkoutsFromScan } from './service'

const M = asMachineId('m1')
const ROOT = '/home/u/podium'
const WT = '/home/u/.worktrees/podium-feature'
const EXISTING_WT = '/repos/existing-worktree'

const stores: SessionStore[] = []
const logSinks: (() => void)[] = []
afterEach(async () => {
  for (const dispose of logSinks.splice(0)) dispose()
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) await store.close()
})

async function world(
  opts: { online?: boolean; root?: boolean; path?: string; store?: SessionStore } = {},
) {
  const store = opts.store ?? (await openTestStore(opts.path ?? ':memory:'))
  if (!opts.store) stores.push(store)
  await seedRows(store, async () => {
    await store.machines.upsertMachine({
      id: M,
      name: 'one',
      hostname: 'one',
      tokenHash: 'x',
      ownerUserId: opts.store ? null : firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    if (opts.root !== false) await store.repos.addRepo(ROOT, M, 'git@github.com:acme/podium.git')
  })
  // The service's writer: an Authority over the store's change capture that
  // appends the checkouts a write changed (POD-6920); `captured` holds them.
  const records = recordTestWriter(store, { kinds: ['checkout'] })
  const captured = records.appended
  const published: number[] = []
  let answer: Awaited<ReturnType<CheckoutsDeps['scan']>> = {
    repositories: [],
    diagnostics: [],
  }
  const makeService = (
    scan: CheckoutsDeps['scan'] = async () =>
      opts.online === false ? { reason: 'machine-offline', message: 'offline' } : answer,
  ) =>
    new CheckoutsService({
      store,
      scan,
      writer: () => records.writer,
      // A repository registry write is a change-log commit, as the issue
      // service runs it (POD-6920).
      commitRepoWrite: async (write) => {
        await records.writer.commit({ write: async () => await write() })
        published.push(1)
      },
      now: () => '2026-11-09T00:00:00.000Z',
    })
  const service = makeService()
  return {
    store,
    service,
    captured,
    published,
    makeService,
    answer: (repositories: GitRepositoryWire[]) => {
      answer = { repositories, diagnostics: [] }
    },
  }
}

const scanned = (
  worktrees: GitRepositoryWire['worktrees'],
  branch = 'main',
): GitRepositoryWire => ({
  path: ROOT,
  kind: 'repository',
  branch,
  originUrl: 'git@github.com:acme/podium.git',
  worktrees,
})

/** Controllable machine answers; no link or server roles are started. */
function pendingScan() {
  let asked!: (roots: string[]) => void
  let answer!: (result: Awaited<ReturnType<CheckoutsDeps['scan']>>) => void
  const roots = new Promise<string[]>((resolve) => {
    asked = resolve
  })
  const result = new Promise<Awaited<ReturnType<CheckoutsDeps['scan']>>>((resolve) => {
    answer = resolve
  })
  return {
    roots,
    scan: vi.fn<CheckoutsDeps['scan']>(async (_machine, paths) => {
      asked(paths)
      return await result
    }),
    answer: (repositories: GitRepositoryWire[], diagnostics: GitDiscoveryDiagnosticWire[] = []) =>
      answer({ repositories, diagnostics }),
  }
}

async function scanNumbers(store: SessionStore, machineId = M) {
  const started = `checkouts.scan.${machineId}.started`
  const applied = `checkouts.scan.${machineId}.applied`
  const rows = await store.database.queries.rootDb.all<{ key: string; value: string }>(sql`
    SELECT key, value FROM workspace_meta
    WHERE workspace_id = ${store.workspaceId} AND key IN (${started}, ${applied})
  `)
  return {
    started: rows.find((row) => row.key === started)?.value ?? null,
    applied: rows.find((row) => row.key === applied)?.value ?? null,
  }
}

describe('scan order shared by service instances', () => {
  it('drops the older answer without checkout or origin writes, returns diagnostics, and asks once more', async () => {
    const w = await world()
    const logs: LogRecord[] = []
    logSinks.push(
      addSink({
        name: 'checkout-scan-order-test',
        minLevel: 'debug',
        write: (record) => {
          if (record.ns === 'server:checkouts') logs.push(record)
        },
      }),
    )
    const older = pendingScan()
    const followup = pendingScan()
    const scan = vi
      .fn<CheckoutsDeps['scan']>()
      .mockImplementationOnce(older.scan)
      .mockImplementationOnce(followup.scan)
    const a = w.makeService(scan)
    const rescans = vi.spyOn(a, 'rescan')
    const soon = vi.spyOn(a, 'rescanSoon')
    const first = a.rescan(M)
    expect(await older.roots).toEqual([ROOT])
    const current = [
      scanned([
        { path: EXISTING_WT, branch: 'existing' },
        { path: WT, branch: 'new' },
      ]),
    ]
    w.answer(current)
    await w.service.rescan(M)
    const saved = await w.store.checkouts.ofMachine(M)
    const changes = [...w.captured]
    const diagnostics: GitDiscoveryDiagnosticWire[] = [
      { severity: 'warning', path: ROOT, message: 'one folder was unreadable' },
    ]
    older.answer(
      [
        {
          ...scanned([{ path: EXISTING_WT, branch: 'existing' }]),
          originUrl: 'git@github.com:acme/stale.git',
        },
      ],
      diagnostics,
    )
    await expect(first).resolves.toEqual(diagnostics)
    await followup.roots
    expect(await w.store.checkouts.ofMachine(M)).toEqual(saved)
    expect(w.captured).toEqual(changes)
    expect(w.published).toEqual([])
    expect((await w.store.repos.listRepos(M))[0]?.originUrl).toBe('git@github.com:acme/podium.git')
    expect(soon).toHaveBeenCalledExactlyOnceWith(M)
    expect(await scanNumbers(w.store)).toEqual({ started: '3', applied: '2' })
    followup.answer(current)
    await rescans.mock.results[1]?.value
    expect(await w.store.checkouts.ofMachine(M)).toEqual(saved)
    expect(scan).toHaveBeenCalledTimes(2)
    expect(logs.map((record) => [record.level, record.msg])).toEqual([
      ['debug', 'checkout scan dropped after a newer scan was applied'],
    ])
  })

  it('keeps the newer look after an older-numbered answer is dropped: exactly three scans', async () => {
    const w = await world()
    const older = pendingScan()
    const followup = pendingScan()
    const scan = vi
      .fn<CheckoutsDeps['scan']>()
      .mockImplementationOnce(older.scan)
      .mockImplementationOnce(followup.scan)
    const a = w.makeService(scan)
    const rescans = vi.spyOn(a, 'rescan')
    const first = a.rescan(M)
    await older.roots
    const secondScan = vi.fn<CheckoutsDeps['scan']>(async () => ({
      repositories: [scanned([{ path: EXISTING_WT, branch: 'existing' }])],
      diagnostics: [],
    }))
    await w.makeService(secondScan).rescan(M)
    const newerLook = [
      scanned([
        { path: EXISTING_WT, branch: 'existing' },
        { path: WT, branch: 'created-after-second-look' },
      ]),
    ]
    older.answer(newerLook)
    await first
    await followup.roots
    expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path)).not.toContain(WT)
    followup.answer(newerLook)
    await rescans.mock.results[1]?.value
    expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path)).toContain(WT)
    expect(scan.mock.calls.length + secondScan.mock.calls.length).toBe(3)
    expect(await scanNumbers(w.store)).toEqual({ started: '3', applied: '3' })
  })

  it('keeps checkouts under a root registered by the other instance during a scan', async () => {
    const w = await world()
    const pending = pendingScan()
    const running = w.makeService(pending.scan).rescan(M)
    expect(await pending.roots).toEqual([ROOT])
    const otherRoot = '/repos/other'
    await seedRows(w.store, () => w.store.repos.addRepo(otherRoot, M))
    await w.service.registrationsChanged(M)
    const saved = (await w.store.checkouts.ofMachine(M)).find((row) => row.path === otherRoot)
    expect(saved).toBeDefined()
    pending.answer([scanned([])])
    await running
    expect((await w.store.checkouts.ofMachine(M)).find((row) => row.path === otherRoot)).toEqual(
      saved,
    )
  })

  it('does not reintroduce a root unregistered during the scan', async () => {
    const w = await world()
    const pending = pendingScan()
    const running = w.makeService(pending.scan).rescan(M)
    await pending.roots
    await seedRows(w.store, () => w.store.repos.removeRepo(ROOT, M))
    await w.service.registrationsChanged(M)
    pending.answer([scanned([{ path: WT, branch: 'feature' }])])
    await running
    expect(await w.store.checkouts.ofMachine(M)).toEqual([])
  })

  it('keeps an asked root missing from a partial answer, including its worktrees', async () => {
    const w = await world()
    w.answer([scanned([{ path: WT, branch: 'feature' }])])
    await w.service.rescan(M)
    const saved = await w.store.checkouts.ofMachine(M)
    const pending = pendingScan()
    const running = w.makeService(pending.scan).rescan(M)
    expect(await pending.roots).toEqual([ROOT])
    pending.answer([])
    await running
    expect(await w.store.checkouts.ofMachine(M)).toEqual(saved)
  })

  it('applies later scans while registration changes leave both numbers alone', async () => {
    const w = await world()
    w.answer([scanned([])])
    await w.service.rescan(M)
    expect(await scanNumbers(w.store)).toEqual({ started: '1', applied: '1' })
    await w.makeService().registrationsChanged(M)
    expect(await scanNumbers(w.store)).toEqual({ started: '1', applied: '1' })
    w.answer([scanned([{ path: WT, branch: 'later' }])])
    await w.makeService().rescan(M)
    expect(await scanNumbers(w.store)).toEqual({ started: '2', applied: '2' })
    expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path)).toContain(WT)
  })

  it('takes no number with no registered roots', async () => {
    const opts = { root: false }
    const w = await world(opts)
    const begin = vi.spyOn(w.store.settings, 'beginCheckoutScan')
    const scan = vi.fn<CheckoutsDeps['scan']>()
    await w.makeService(scan).rescan(M)
    expect(begin).not.toHaveBeenCalled()
    expect(scan).not.toHaveBeenCalled()
    expect(await scanNumbers(w.store)).toEqual({ started: null, applied: null })
  })

  it.each([
    'machine-offline',
    'timeout',
    'link-lost',
  ] as const)('does not apply an unavailable scan: %s', async (reason) => {
    const w = await world()
    w.answer([scanned([{ path: WT, branch: 'feature' }])])
    await w.service.rescan(M)
    const before = await w.store.checkouts.ofMachine(M)
    const diagnostics = await w
      .makeService(async () => ({
        reason,
        message: reason === 'timeout' ? 'repos scan timed out' : reason,
      }))
      .rescan(M)
    expect(await w.store.checkouts.ofMachine(M)).toEqual(before)
    expect(await scanNumbers(w.store)).toEqual({ started: '2', applied: '1' })
    expect(diagnostics).toEqual(
      reason === 'machine-offline'
        ? []
        : [
            {
              severity: 'error',
              path: '',
              message: reason === 'timeout' ? 'repos scan timed out' : reason,
            },
          ],
    )
  })

  it('uses up an interrupted number and preserves both numbers across a store restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'checkout-scan-order-'))
    const path = join(dir, 'store.sqlite')
    try {
      const before = await world({ path })
      before.answer([scanned([])])
      await before.service.rescan(M)
      const saved = await before.store.checkouts.ofMachine(M)
      const interrupted = before.makeService(async () => {
        throw new TransactionFaultError()
      })
      await expect(interrupted.rescan(M)).rejects.toBeInstanceOf(TransactionFaultError)
      expect(await scanNumbers(before.store)).toEqual({ started: '2', applied: '1' })
      expect(await before.store.checkouts.ofMachine(M)).toEqual(saved)
      await before.store.close()
      stores.splice(stores.indexOf(before.store), 1)

      const after = await world({ path })
      expect(await scanNumbers(after.store)).toEqual({ started: '2', applied: '1' })
      after.answer([scanned([{ path: WT, branch: 'after-restart' }])])
      await after.service.rescan(M)
      expect(await scanNumbers(after.store)).toEqual({ started: '3', applied: '3' })
      expect((await after.store.checkouts.ofMachine(M)).map((row) => row.path)).toContain(WT)
      await after.store.close()
      stores.splice(stores.indexOf(after.store), 1)
    } finally {
      for (const store of stores.splice(0)) await store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rolls back the applied number with a failed reconcile and retries from a new instance', async () => {
    const w = await world()
    const fault = new TransactionFault()
    const transact = fault.wrap(w.store.transact.bind(w.store))
    vi.spyOn(w.store, 'transact').mockImplementation(
      async (fn) => await transact(async () => await fn()),
    )
    w.answer([scanned([{ path: WT, branch: 'feature' }])])
    fault.arm()
    await expect(w.service.rescan(M)).rejects.toBeInstanceOf(TransactionFaultError)
    expect(fault.fired).toBe(1)
    expect(await scanNumbers(w.store)).toEqual({ started: '1', applied: null })
    expect(await w.store.checkouts.ofMachine(M)).toEqual([])
    await w.makeService().rescan(M)
    expect(await scanNumbers(w.store)).toEqual({ started: '2', applied: '2' })
    expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path)).toContain(WT)
  })

  it("deletes only this machine's two keys atomically with the machine", async () => {
    const w = await world()
    await w.service.rescan(M)
    const other = asMachineId('other-machine')
    await w.store.settings.beginCheckoutScan(other)
    await w.store.transact(() => w.store.settings.applyCheckoutScan(other, 1))
    const fault = new TransactionFault()
    fault.arm()
    await expect(
      fault.wrap(w.store.transact.bind(w.store))(async () => {
        await seedRows(w.store, () => w.store.machines.deleteMachine(M))
        expect(await scanNumbers(w.store)).toEqual({ started: null, applied: null })
      }),
    ).rejects.toBeInstanceOf(TransactionFaultError)
    expect(await w.store.machines.getMachine(M)).toBeDefined()
    expect(await scanNumbers(w.store)).toEqual({ started: '1', applied: '1' })
    await seedRows(w.store, () => w.store.machines.deleteMachine(M))
    expect(await w.store.machines.getMachine(M)).toBeUndefined()
    expect(await scanNumbers(w.store)).toEqual({ started: null, applied: null })
    expect(await scanNumbers(w.store, other)).toEqual({ started: '1', applied: '1' })
  })

  it('orders concurrent allocations and refuses the same applied number twice', async () => {
    const w = await world()
    const numbers = await Promise.all([
      w.store.settings.beginCheckoutScan(M),
      w.store.settings.beginCheckoutScan(M),
    ])
    expect(numbers.toSorted()).toEqual([1, 2])
    expect(await w.store.transact(() => w.store.settings.applyCheckoutScan(M, 2))).toBe(true)
    expect(await w.store.transact(() => w.store.settings.applyCheckoutScan(M, 2))).toBe(false)
    expect(await w.store.transact(() => w.store.settings.applyCheckoutScan(M, 1))).toBe(false)
    expect(await scanNumbers(w.store)).toEqual({ started: '2', applied: '2' })
  })

  it('keeps scan numbers independent for the same machine id in two workspaces', async () => {
    const [a, b] = await openWorkspaceStores(['ws_checkout_a', 'ws_checkout_b'])
    stores.push(a)
    const wa = await world({ store: a })
    const wb = await world({ store: b })
    wa.answer([scanned([{ path: WT, branch: 'workspace-a' }])])
    await wa.service.rescan(M)
    await wa.service.rescan(M)
    expect(await scanNumbers(a)).toEqual({ started: '2', applied: '2' })
    expect(await scanNumbers(b)).toEqual({ started: null, applied: null })
    wb.answer([scanned([{ path: WT, branch: 'workspace-b' }])])
    await wb.service.rescan(M)
    expect(await scanNumbers(b)).toEqual({ started: '1', applied: '1' })
    expect((await b.checkouts.ofMachine(M)).find((row) => row.path === WT)?.branch).toBe(
      'workspace-b',
    )
    expect((await a.checkouts.ofMachine(M)).find((row) => row.path === WT)?.branch).toBe(
      'workspace-a',
    )
    await seedRows(a, () => a.machines.deleteMachine(M))
    expect(await scanNumbers(a)).toEqual({ started: null, applied: null })
    expect(await scanNumbers(b)).toEqual({ started: '1', applied: '1' })
  })
})

describe('a scan writes what moved, and only that', () => {
  it('writes the root and each worktree once, and an unchanged scan writes nothing', async () => {
    const w = await world()
    w.answer([scanned([{ path: WT, branch: 'feature', headSha: 'abc' }])])
    await w.service.rescan(M)
    const rows = await w.store.checkouts.ofMachine(M)
    expect(rows.map((row) => [row.path, row.root, row.kind, row.branch])).toEqual([
      [WT, ROOT, 'worktree', 'feature'],
      [ROOT, ROOT, 'repository', 'main'],
    ])
    const first = w.captured.flat()
    expect(
      first.map((spec) => [spec.entity, spec.op, parseCheckoutRowId(spec.id).path]).sort(),
    ).toEqual([
      ['checkout', 'upsert', WT],
      ['checkout', 'upsert', ROOT],
    ])
    // No head on the record: it moves on every commit.
    expect(first.every((spec) => !JSON.stringify(spec).includes('abc'))).toBe(true)

    // The same scan again, and again with only the head moved: nothing written.
    const before = w.captured.length
    await w.service.rescan(M)
    w.answer([scanned([{ path: WT, branch: 'feature', headSha: 'def' }])])
    await w.service.rescan(M)
    expect(w.captured.length).toBe(before)
  })

  it('a branch checkout rewrites that checkout alone', async () => {
    const w = await world()
    w.answer([scanned([{ path: WT, branch: 'feature' }])])
    await w.service.rescan(M)
    w.captured.length = 0
    w.answer([scanned([{ path: WT, branch: 'other' }])])
    await w.service.rescan(M)
    expect(w.captured.flat().map((spec) => [spec.op, parseCheckoutRowId(spec.id).path])).toEqual([
      ['upsert', WT],
    ])
  })

  it('a removed worktree is removed; a scan that did not answer removes nothing', async () => {
    const w = await world()
    w.answer([scanned([{ path: WT, branch: 'feature' }])])
    await w.service.rescan(M)
    w.captured.length = 0
    // The scan timed out: no repositories at all. Unknown is not none (POD-1704).
    w.answer([])
    await w.service.rescan(M)
    expect(w.captured).toEqual([])
    expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path)).toContain(WT)
    // The root answered, without the worktree: now it is gone.
    w.answer([scanned([])])
    await w.service.rescan(M)
    expect(w.captured.flat().map((spec) => [spec.op, parseCheckoutRowId(spec.id).path])).toEqual([
      ['remove', WT],
    ])
    expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path)).toEqual([ROOT])
  })

  it('an offline query skips the scan, and its registered root still gets its row', async () => {
    const w = await world({ online: false })
    await w.service.rescan(M)
    expect((await w.store.checkouts.ofMachine(M)).map((row) => [row.path, row.branch])).toEqual([
      [ROOT, null],
    ])
  })

  it('a removed registration takes its root and worktrees with it', async () => {
    const w = await world()
    w.answer([scanned([{ path: WT, branch: 'feature' }])])
    await w.service.rescan(M)
    await seedRows(w.store, () => w.store.repos.removeRepo(ROOT, M))
    await w.service.registrationsChanged(M)
    expect(await w.store.checkouts.ofMachine(M)).toEqual([])
  })
})

describe('scanned origins', () => {
  it('records a new remote and republishes the repo once; an unchanged one does nothing', async () => {
    const w = await world()
    w.answer([{ ...scanned([]), originUrl: 'git@github.com:acme/renamed.git' }])
    await w.service.rescan(M)
    expect((await w.store.repos.listRepos(M))[0]?.originUrl).toBe('git@github.com:acme/renamed.git')
    expect(w.published).toHaveLength(1)
    await w.service.rescan(M)
    expect(w.published).toHaveLength(1)
  })
})

describe('the scan reading (pure)', () => {
  it('matches roots by machine path key without rewriting display paths', () => {
    const root = String.raw`C:\Src\Podium`
    const { rows, reported } = checkoutsFromScan(
      M,
      [{ path: root, repoId: null, originUrl: null }],
      [{ path: 'c:/src/podium', kind: 'repository', worktrees: [] }],
    )
    expect(rows.map((row) => row.path)).toEqual([root])
    expect(reported.size).toBe(1)
  })

  it('a registered root that its main repository lists as a worktree is that worktree', () => {
    const main = '/home/u/podium'
    const linked = '/home/u/.worktrees/podium-feature'
    const { rows } = checkoutsFromScan(
      M,
      [
        { path: main, repoId: null, originUrl: null },
        { path: linked, repoId: null, originUrl: null },
      ],
      [
        { path: main, kind: 'repository', worktrees: [{ path: linked, branch: 'feature' }] },
        // The linked worktree's own listing names its main repository: that
        // does not make the main repository a worktree.
        {
          path: linked,
          kind: 'worktree',
          branch: 'feature',
          worktrees: [{ path: main, branch: 'main' }],
        },
      ],
    )
    expect(rows.map((row) => [row.path, row.root, row.kind]).sort()).toEqual([
      [linked, main, 'worktree'],
      [main, main, 'repository'],
    ])
  })

  it('a stored row under no registered root goes, whatever the scan said', () => {
    const stray = {
      machineId: M,
      path: '/gone/wt',
      root: '/gone',
      kind: 'worktree' as const,
      repoId: null,
      branch: null,
      originUrl: null,
      locked: false,
      prunable: false,
    }
    const { removes } = checkoutDiff(M, [], [stray], { rows: [], reported: new Set() })
    expect(removes).toEqual([stray])
  })
})
