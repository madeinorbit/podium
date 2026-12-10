/**
 * A MODEL CHANGE AND A COMPACTION AS MACHINE COMMANDS, ON THE DAEMON (POD-8065).
 *
 * The real runner over a real daemon database, so a restart keeps the commands as a real one
 * does. The driver handle is a stub; the server is played by the test, handing the commands in.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DriverRefusalError } from '@podium/harness/driver/host'
import type { SessionId } from '@podium/model'
import type { MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, type MachineCommandStore, openMachineCommandStore } from '../db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { type CommandKindDefinition, createCommandKinds } from '../machine-commands/kinds'
import { MachineCommandRunner } from '../machine-commands/runner'
import { sessionCompactCommand, sessionConfigureCommand } from './session-model-commands'

const SESSION = 'session-model-command' as SessionId
const T = 1_800_000_000_000

type Answer = { ok: true } | { reason: string; detail?: string }

interface Daemon {
  readonly dir: string
  readonly store: MachineCommandStore
  readonly runner: MachineCommandRunner
  readonly configure: ReturnType<typeof vi.fn>
  readonly compact: ReturnType<typeof vi.fn>
  holding: boolean
  canCompact: boolean
  clock: number
  die(): void
}

/** A process that dies mid-run reports nothing: its run never returns to the runner. */
function dying<B>(command: CommandKindDefinition<B>, death: AbortSignal): CommandKindDefinition<B> {
  return {
    ...command,
    run: async (body, context) => {
      const outcome = await command.run(body, {
        ...context,
        signal: AbortSignal.any([context.signal, death]),
      })
      return death.aborted ? await new Promise<never>(() => undefined) : outcome
    },
  }
}

function daemon(
  opts: {
    dir?: string
    configure?: () => Promise<Answer>
    compact?: () => Promise<Answer>
    effective?: 'immediate' | 'next-turn'
    callLimitMs?: number
  } = {},
): Daemon {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'podium-session-model-'))
  const reports = testReportStore(dir)
  const store = openMachineCommandStore(reports.db, reports)
  const configure = vi.fn(opts.configure ?? (async (): Promise<Answer> => ({ ok: true })))
  const compact = vi.fn(opts.compact ?? (async (): Promise<Answer> => ({ ok: true })))
  const death = new AbortController()
  const kinds = createCommandKinds()
  const d: Daemon = {
    dir,
    store,
    configure,
    compact,
    holding: true,
    canCompact: true,
    clock: T,
    runner: undefined as unknown as MachineCommandRunner,
    die() {
      death.abort()
      d.runner.close()
      closeTestReportStore(reports)
    },
  }
  const deps = {
    handle: () =>
      d.holding ? ({ configure, ...(d.canCompact ? { compact } : {}) } as never) : undefined,
    effective: () => opts.effective,
    now: () => d.clock,
    ...(opts.callLimitMs !== undefined ? { callLimitMs: opts.callLimitMs } : {}),
  }
  kinds.register('session.configure', dying(sessionConfigureCommand(deps), death.signal))
  kinds.register('session.compact', dying(sessionCompactCommand(deps), death.signal))
  ;(d as { runner: MachineCommandRunner }).runner = new MachineCommandRunner({
    store,
    kinds,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: () => undefined,
    linked: () => true,
  })
  return d
}

const message = (
  d: Daemon,
  seq: number,
  kind: 'session.configure' | 'session.compact',
  body: Record<string, unknown>,
): MachineCommandMessage => ({
  type: 'machineCommand',
  epoch: d.store.position().epoch,
  seq,
  after: seq - 1,
  id: `effect:eff_${seq}`,
  kind,
  partition: `session:${SESSION}`,
  body: { sessionId: SESSION, notAfter: T + 60_000, ...body },
})

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: ms, interval: 5 })
}

const never = () => new Promise<Answer>(() => undefined)

afterEach(() => {
  releaseTestReportStores()
})

describe('session.configure on the daemon', () => {
  it('asks the driver for the named fields only; the result says when it bites and what was granted', async () => {
    const d = daemon({ effective: 'immediate' })
    d.runner.onCommand(message(d, 1, 'session.configure', { effort: 'high' }))
    await d.runner.idle()
    expect(d.configure.mock.calls).toEqual([[{ effort: 'high' }]])
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ok: true, effective: 'immediate', granted: { effort: 'high' } },
    })
  })

  it('a driver that declares nothing: next-turn, the conservative reading', async () => {
    const d = daemon()
    d.runner.onCommand(message(d, 1, 'session.configure', { model: 'opus' }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')?.result).toEqual({
      ok: true,
      effective: 'next-turn',
      granted: { model: 'opus' },
    })
  })

  it("the driver's typed refusal is the reason; its words stay in the result", async () => {
    const d = daemon({
      configure: async () => ({ reason: 'invalid_value', detail: 'effort "ludicrous" is not one' }),
    })
    d.runner.onCommand(message(d, 1, 'session.configure', { effort: 'ludicrous' }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'failed',
      reason: 'invalid_value',
      result: { reason: 'invalid_value', detail: 'effort "ludicrous" is not one' },
    })
  })

  it('a session that needs the user ends needs_user (7); an unnamed refusal is `refused`', async () => {
    const d = daemon({
      configure: vi
        .fn<() => Promise<Answer>>()
        .mockResolvedValueOnce({ reason: 'needs_user' })
        .mockRejectedValueOnce(new DriverRefusalError({ reason: 'lease_held', detail: 'held' })),
    })
    d.runner.onCommand(message(d, 1, 'session.configure', { model: 'a' }))
    d.runner.onCommand(message(d, 2, 'session.configure', { model: 'b' }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'needs_user' })
    expect(d.store.get('effect:eff_2')).toMatchObject({
      state: 'failed',
      reason: 'refused',
      result: { reason: 'lease_held', detail: 'held' },
    })
  })

  it('no driver holds the session: not_running, nobody asked', async () => {
    const d = daemon()
    d.holding = false
    d.runner.onCommand(message(d, 1, 'session.configure', { model: 'opus' }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'not_running' })
    expect(d.configure).not.toHaveBeenCalled()
  })

  it('3b: handed over, but started after notAfter: too-late, and the driver is never asked', async () => {
    const d = daemon()
    d.clock = T + 60_001
    d.runner.onCommand(message(d, 1, 'session.configure', { model: 'opus' }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'too-late' })
    expect(d.configure).not.toHaveBeenCalled()
  })

  it('C: started in time, a driver that does not answer within its limit ends timed-out', async () => {
    const d = daemon({ configure: never, callLimitMs: 30 })
    d.runner.onCommand(message(d, 1, 'session.configure', { model: 'opus' }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'timed-out' })
    expect(d.configure).toHaveBeenCalledTimes(1)
  })

  it('5: delivered twice, asked once', async () => {
    const d = daemon()
    const sent = message(d, 1, 'session.configure', { model: 'opus' })
    d.runner.onCommand(sent)
    d.runner.onCommand(sent)
    await d.runner.idle()
    d.runner.onCommand(sent)
    await d.runner.idle()
    expect(d.configure).toHaveBeenCalledTimes(1)
    expect(d.store.get('effect:eff_1')?.state).toBe('succeeded')
  })

  it('2: a daemon restart while the driver is asked: asked again (repeat), and granted once reported', async () => {
    const first = daemon({ configure: never })
    first.runner.onCommand(message(first, 1, 'session.configure', { model: 'opus' }))
    await until(() => first.configure.mock.calls.length === 1)
    expect(first.store.get('effect:eff_1')?.state).toBe('running')
    first.die()
    const second = daemon({ dir: first.dir })
    second.runner.start()
    await second.runner.idle()
    expect(second.configure).toHaveBeenCalledTimes(1)
    expect(second.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { granted: { model: 'opus' } },
    })
  })

  it('a repeat after the restart still checks notAfter: too-late, not asked again', async () => {
    const first = daemon({ configure: never })
    first.runner.onCommand(message(first, 1, 'session.configure', { model: 'opus' }))
    await until(() => first.configure.mock.calls.length === 1)
    first.die()
    const second = daemon({ dir: first.dir })
    second.clock = T + 120_000
    second.runner.start()
    await second.runner.idle()
    expect(second.configure).not.toHaveBeenCalled()
    expect(second.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'too-late' })
  })
})

describe('session.compact on the daemon', () => {
  it('accepted: succeeded `{ ok: true }`', async () => {
    const d = daemon()
    d.runner.onCommand(message(d, 1, 'session.compact', {}))
    await d.runner.idle()
    expect(d.compact).toHaveBeenCalledTimes(1)
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'succeeded', result: { ok: true } })
  })

  it('7: during a turn the driver refuses: failed busy', async () => {
    const d = daemon({ compact: async () => ({ reason: 'busy', detail: 'a turn runs' }) })
    d.runner.onCommand(message(d, 1, 'session.compact', {}))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'failed',
      reason: 'busy',
      result: { reason: 'busy', detail: 'a turn runs' },
    })
  })

  it('a driver that cannot compact: unsupported, with no capability check', async () => {
    const d = daemon()
    d.canCompact = false
    d.runner.onCommand(message(d, 1, 'session.compact', {}))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'unsupported' })
  })

  it('3b: started after notAfter: too-late, not compacted', async () => {
    const d = daemon()
    d.clock = T + 60_001
    d.runner.onCommand(message(d, 1, 'session.compact', {}))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({ state: 'failed', reason: 'too-late' })
    expect(d.compact).not.toHaveBeenCalled()
  })

  it('5: a daemon restart in a running compact ends unknown, and it is not asked again', async () => {
    const first = daemon({ compact: never })
    first.runner.onCommand(message(first, 1, 'session.compact', {}))
    await until(() => first.compact.mock.calls.length === 1)
    first.die()
    const second = daemon({ dir: first.dir })
    second.runner.start()
    await second.runner.idle()
    expect(second.compact).not.toHaveBeenCalled()
    expect(second.store.get('effect:eff_1')).toMatchObject({
      state: 'unknown',
      reason: 'interrupted-by-restart',
    })
  })
})
