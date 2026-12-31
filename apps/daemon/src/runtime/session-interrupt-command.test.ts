/**
 * STOPPING A TURN AS A MACHINE COMMAND, ON THE DAEMON (POD-7675).
 *
 * The real runner over a real daemon database, with the agent state owner on the same database,
 * so a restart keeps the commands and the state as a real one does. The driver handle is a stub;
 * the server is played by the test, handing the `session.interrupt` command in.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DeliveryJournal, DriverRefusalError } from '@podium/harness/driver/host'
import type { AgentRuntimeState, SessionId } from '@podium/model'
import type {
  DaemonMessage,
  MachineCommandMessage,
  SessionInterruptCommandBody,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AgentStateOwner, createAgentStateOwner } from '../agent-state'
import {
  daemonDatabaseIdentity,
  type MachineCommandStore,
  openAgentStateStore,
  openMachineCommandStore,
  type ReportStore,
} from '../db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { createCommandKinds } from '../machine-commands/kinds'
import { MachineCommandRunner } from '../machine-commands/runner'
import { createRowTurns } from './row-turns'
import { sessionInterruptCommand } from './session-interrupt-command'

const SESSION = 'session-interrupt-command' as SessionId
const T0 = '2026-12-02T10:00:00.000Z'
const T1 = '2026-12-02T10:01:00.000Z'
const T2 = '2026-12-02T10:02:00.000Z'

const working = (turnStartedAt: string): AgentRuntimeState => ({
  phase: 'working',
  since: turnStartedAt,
  nativeSubagentCount: 0,
  turnStartedAt,
})
const idleAfter = (turnStartedAt: string, at: string): AgentRuntimeState => ({
  phase: 'idle',
  since: at,
  nativeSubagentCount: 0,
  turnStartedAt,
})

interface Daemon {
  readonly dir: string
  readonly reports: ReportStore
  readonly store: MachineCommandStore
  readonly state: AgentStateOwner
  readonly runner: MachineCommandRunner
  readonly sent: DaemonMessage[]
  readonly interrupt: ReturnType<typeof vi.fn>
  /** The driver handle is there while this is true: false is the session's process gone. */
  holding: boolean
  /** The session is a shell: with a terminal here (`headed`) or without one. */
  shell?: 'headed' | 'no-terminal'
  /** The bytes typed into the shell's terminal. */
  readonly typed: string[]
  /** What the delivery queue writes about the rows it types. */
  readonly journal: DeliveryJournal
  /** The delivery queue's answer to a withdraw; absent: this driver takes none. */
  cancelDelivery?: ReturnType<typeof vi.fn>
  /** The driver has no delivery queue: a message is its running turn or unknown to it. */
  unqueued?: boolean
  /** The process dies: its run stops where it is and writes nothing, its database closes. */
  die(): void
}

function daemon(
  opts: {
    dir?: string
    interrupt?: () => Promise<void>
    processCheckMs?: number
    /** No change notices: the command sees the state only at its periodic check. */
    unheard?: boolean
  } = {},
): Daemon {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'podium-session-interrupt-'))
  const reports = testReportStore(dir)
  const store = openMachineCommandStore(reports.db, reports)
  const state = createAgentStateOwner({
    store: openAgentStateStore(reports.db, reports),
  })
  const sent: DaemonMessage[] = []
  const interrupt = vi.fn(opts.interrupt ?? (async () => undefined))
  const kinds = createCommandKinds()
  const death = new AbortController()
  const rowTurns = createRowTurns({
    state: (sessionId) => state.readAgent(sessionId),
    onStateChange: (listener) => state.onChange(listener),
  })
  const d: Daemon = {
    dir,
    reports,
    store,
    state,
    sent,
    interrupt,
    holding: true,
    typed: [],
    journal: rowTurns.listening(SESSION, {
      read: () => undefined,
      store: () => undefined,
      start: () => undefined,
      clear: () => undefined,
      record: () => undefined,
    }),
    runner: undefined as unknown as MachineCommandRunner,
    die() {
      death.abort()
      d.runner.close()
      closeTestReportStore(reports)
    },
  }
  const command = sessionInterruptCommand({
    handle: () =>
      d.holding
        ? {
            interrupt,
            ...(d.cancelDelivery
              ? {
                  cancelDelivery: d.cancelDelivery as never,
                  ...(d.unqueued ? {} : { heldDeliveries: () => [] }),
                }
              : {}),
          }
        : undefined,
    rowTurns,
    state: (sessionId) => state.readAgent(sessionId),
    onStateChange: opts.unheard ? () => () => undefined : (listener) => state.onChange(listener),
    shellAbort: async () => {
      if (d.shell === undefined) return undefined
      if (d.shell === 'no-terminal') return 'no-terminal'
      d.typed.push('\x03')
      return 'typed'
    },
    processCheckMs: opts.processCheckMs ?? 20,
    quietMs: 60,
  })
  kinds.register('session.interrupt', {
    ...command,
    // A process that dies mid-run reports nothing: its run never returns to the runner.
    run: async (body, context) => {
      const outcome = await command.run(body, {
        ...context,
        signal: AbortSignal.any([context.signal, death.signal]),
      })
      return death.signal.aborted ? await new Promise<never>(() => undefined) : outcome
    },
  })
  ;(d as { runner: MachineCommandRunner }).runner = new MachineCommandRunner({
    store,
    kinds,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: (message) => sent.push(message),
    linked: () => true,
  })
  return d
}

const stop = (
  d: Daemon,
  seq: number,
  body: Partial<SessionInterruptCommandBody>,
): MachineCommandMessage => ({
  type: 'machineCommand',
  epoch: d.store.position().epoch,
  seq,
  after: seq - 1,
  id: `effect:eff_${seq}`,
  kind: 'session.interrupt',
  partition: `session:${SESSION}`,
  body: { sessionId: SESSION, waitMs: 30_000, ...body },
})

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: ms, interval: 5 })
}

afterEach(() => {
  releaseTestReportStores()
})

describe('the session.interrupt machine command on the daemon', () => {
  it('stops the turn it names and reports `stopped` once that turn has ended', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await until(() => d.interrupt.mock.calls.length === 1)
    expect(d.store.get('effect:eff_1')?.state).toBe('running')
    // The agent stops: the state the daemon owns says the turn is over.
    d.state.restore(SESSION, idleAfter(T0, T1))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
  })

  it('sends Stop to a self-reported turn even while the old detector is idle', async () => {
    const d = daemon()
    d.state.restore(SESSION, idleAfter(T0, T1))
    d.state.report(SESSION, { state: 'working', since: T1, turnStartedAt: T1 })
    d.runner.onCommand(stop(d, 1, { turn: T1.replace('Z', '+00:00') }))
    await until(() => d.interrupt.mock.calls.length === 1)
    expect(d.store.get('effect:eff_1')?.state).toBe('running')
    d.state.report(SESSION, { state: 'idle', since: T2, outcome: 'interrupted', turnStartedAt: T1 })
    await d.runner.idle()
    expect(d.interrupt).toHaveBeenCalledTimes(1)
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
  })

  it('does not send a late Stop to a newer self-reported turn', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T0))
    d.state.report(SESSION, { state: 'working', since: T1, turnStartedAt: T1 })
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await d.runner.idle()
    expect(d.interrupt).not.toHaveBeenCalled()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'already' },
    })
  })

  it('a named turn that is over: `already`, nothing is sent, the turn running now is untouched', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T1))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await d.runner.idle()
    expect(d.interrupt).not.toHaveBeenCalled()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'already' },
    })
    expect(d.state.current(SESSION)).toMatchObject({ phase: 'working', turnStartedAt: T1 })
  })

  it('the driver refuses: `refused` with the driver reason', async () => {
    const d = daemon({
      interrupt: async () => {
        throw new DriverRefusalError({ reason: 'not_running', detail: 'codex is idle' })
      },
    })
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'failed',
      reason: 'not_running: codex is idle',
      result: { ended: 'refused' },
    })
  })

  it('no driver holds the session: `refused`', async () => {
    const d = daemon()
    d.holding = false
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await d.runner.idle()
    expect(d.interrupt).not.toHaveBeenCalled()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'failed',
      reason: 'not_running',
      result: { ended: 'refused' },
    })
  })

  it('a shell: its abort key is typed into its terminal, and the stop succeeded with nothing to wait for', async () => {
    const d = daemon()
    d.shell = 'headed'
    d.runner.onCommand(stop(d, 1, {}))
    await d.runner.idle()
    expect(d.typed).toEqual(['\x03'])
    expect(d.interrupt).not.toHaveBeenCalled()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
  })

  it('a shell with no terminal here: `refused`, nothing typed', async () => {
    const d = daemon()
    d.shell = 'no-terminal'
    d.runner.onCommand(stop(d, 1, {}))
    await d.runner.idle()
    expect(d.typed).toEqual([])
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'failed',
      reason: 'not_running',
      result: { ended: 'refused' },
    })
  })

  it('the agent does not stop: `deadline` after the wait', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, { turn: T0, waitMs: 60 }))
    await d.runner.idle()
    expect(d.interrupt).toHaveBeenCalledTimes(1)
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'failed',
      result: { ended: 'deadline' },
    })
  })

  it('the session process goes away while it waits: `stopped`', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await until(() => d.interrupt.mock.calls.length === 1)
    d.holding = false
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
  })

  it('a stop that names no turn waits for the turn running when it asked, not the next one', async () => {
    // Only the periodic check looks, so it sees the next turn already running.
    const d = daemon({ unheard: true, processCheckMs: 50 })
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, {}))
    await until(() => d.interrupt.mock.calls.length === 1)
    // The stopped turn ends and a queued send starts the next one at once.
    d.state.restore(SESSION, idleAfter(T0, T1))
    d.state.restore(SESSION, working(T1))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')).toMatchObject({
      state: 'succeeded',
      result: { ended: 'stopped' },
    })
  })

  it('reports one result, which waits in the database for the server', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T1))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await d.runner.idle()
    const results = d.reports
      .listOf(['machineCommandResult'])
      .map((report) => JSON.parse(report.body) as Record<string, unknown>)
    expect(results).toEqual([
      expect.objectContaining({
        id: 'effect:eff_1',
        state: 'succeeded',
        result: { ended: 'already' },
      }),
    ])
  })

  it('a second press finds the turn over because the first one stopped it: `stopped`', async () => {
    const d = daemon()
    d.state.restore(SESSION, working(T0))
    d.runner.onCommand(stop(d, 1, { turn: T0 }))
    await until(() => d.interrupt.mock.calls.length === 1)
    d.state.restore(SESSION, idleAfter(T0, T1))
    await d.runner.idle()
    d.runner.onCommand(stop(d, 2, { turn: T0 }))
    await d.runner.idle()
    expect(d.interrupt).toHaveBeenCalledTimes(1)
    expect(d.store.get('effect:eff_2')?.result).toEqual({ ended: 'stopped' })
  })

  it('names no turn and none runs: `already`, for it stopped nothing', async () => {
    const d = daemon()
    d.state.restore(SESSION, idleAfter(T0, T1))
    d.runner.onCommand(stop(d, 1, {}))
    await d.runner.idle()
    expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'already' })
  })

  describe('a stop that also names the message just sent (POD-9602)', () => {
    const ROW = 'msg_1'
    const typing = () =>
      vi.fn(async () => ({ reason: 'busy', detail: 'typing', tooLate: 'typing' }))
    /** Turn T0 has ended, and it is the one the person's screen still names. */
    const afterTurn = () => {
      const d = daemon()
      d.state.restore(SESSION, working(T0))
      d.state.restore(SESSION, idleAfter(T0, T1))
      return d
    }

    it('the message runs already: its turn is stopped, though the named one is over', async () => {
      const d = afterTurn()
      d.journal.start(ROW)
      d.state.restore(SESSION, working(T1))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW }))
      await until(() => d.interrupt.mock.calls.length === 1)
      d.state.restore(SESSION, idleAfter(T1, T2))
      await d.runner.idle()
      expect(d.store.get('effect:eff_1')).toMatchObject({
        state: 'succeeded',
        result: { ended: 'stopped' },
      })
    })

    it('the message is being typed: nothing is cut off, and its turn is stopped once it opens', async () => {
      const d = afterTurn()
      d.cancelDelivery = typing()
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, queued: true }))
      await until(() => (d.cancelDelivery?.mock.calls.length ?? 0) > 0)
      d.journal.start(ROW)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(d.interrupt).not.toHaveBeenCalled()
      d.state.restore(SESSION, working(T1))
      await until(() => d.interrupt.mock.calls.length === 1)
      d.state.restore(SESSION, idleAfter(T1, T2))
      await d.runner.idle()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
    })

    it('the message still waits here: it is withdrawn, and the agent is sent nothing', async () => {
      const d = afterTurn()
      d.cancelDelivery = vi.fn(async () => ({ ok: true }))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, queued: true }))
      await d.runner.idle()
      expect(d.cancelDelivery).toHaveBeenCalledWith(ROW)
      expect(d.interrupt).not.toHaveBeenCalled()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
    })

    it('it waits behind the named turn: withdrawn first, then that turn is stopped', async () => {
      const d = daemon()
      d.state.restore(SESSION, working(T0))
      d.cancelDelivery = vi.fn(async () => ({ ok: true }))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, queued: true }))
      await until(() => d.interrupt.mock.calls.length === 1)
      expect(d.cancelDelivery).toHaveBeenCalledTimes(1)
      d.state.restore(SESSION, idleAfter(T0, T1))
      await d.runner.idle()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
    })

    it('its session is still starting: the message is withdrawn once the driver is there', async () => {
      const d = afterTurn()
      d.holding = false
      d.cancelDelivery = vi.fn(async () => ({ ok: true }))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, queued: true }))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(d.store.get('effect:eff_1')?.state).toBe('running')
      d.holding = true
      await d.runner.idle()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
    })

    it('a late stop: the turn of the message is over, and the turn running now is left alone', async () => {
      const d = afterTurn()
      d.journal.start(ROW)
      d.state.restore(SESSION, working(T1))
      d.state.restore(SESSION, idleAfter(T1, T2))
      d.state.restore(SESSION, working(T2))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW }))
      await d.runner.idle()
      expect(d.interrupt).not.toHaveBeenCalled()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'already' })
    })

    it('a message this daemon knows nothing of: judged by the named turn, nothing is guessed', async () => {
      const d = afterTurn()
      d.cancelDelivery = typing()
      d.state.restore(SESSION, working(T1))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW }))
      await d.runner.idle()
      expect(d.cancelDelivery).not.toHaveBeenCalled()
      expect(d.interrupt).not.toHaveBeenCalled()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'already' })
    })

    it('a driver without a delivery queue says the message is its running turn: that is stopped', async () => {
      const d = afterTurn()
      d.unqueued = true
      d.cancelDelivery = vi.fn(async () => ({ reason: 'busy', tooLate: 'delivered' }))
      d.state.restore(SESSION, working(T1))
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW }))
      await until(() => d.interrupt.mock.calls.length === 1)
      d.state.restore(SESSION, idleAfter(T1, T2))
      await d.runner.idle()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
    })

    /** A second message waits in the agent's own queue while turn T0 runs (POD-9609). */
    describe('it waits in the queue of the agent itself', () => {
      const held = { t: 'delivery', rowId: ROW, outcome: 'accepted', held: 'memory' } as const
      const recorded = { t: 'delivery', rowId: ROW, outcome: 'delivered' } as const
      const waiting = async () => {
        const d = daemon()
        d.state.restore(SESSION, working(T0))
        d.journal.start(ROW)
        d.journal.record(held)
        d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, queued: true }))
        await until(() => d.interrupt.mock.calls.length === 1)
        return d
      }
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

      it('its turn follows with no pause in the state: that is stopped too', async () => {
        const d = await waiting()
        // Claude: the first turn is cut and the message starts 10 ms later; the state stays
        // `working` under the first turn's marker, and only the message's record tells.
        await pause(10)
        d.journal.record(recorded)
        await until(() => d.interrupt.mock.calls.length === 2)
        d.state.restore(SESSION, {
          ...idleAfter(T0, T1),
          idle: { kind: 'interrupted' },
        } as AgentRuntimeState)
        await d.runner.idle()
        expect(d.interrupt).toHaveBeenCalledTimes(2)
        expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
      })

      it('it is still being typed at the press: no key between its bytes, then both turns stop', async () => {
        const d = daemon()
        d.state.restore(SESSION, working(T0))
        d.cancelDelivery = typing()
        d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, queued: true }))
        await until(() => (d.cancelDelivery?.mock.calls.length ?? 0) > 0)
        d.journal.start(ROW)
        await pause(120)
        expect(d.interrupt).not.toHaveBeenCalled()
        d.journal.record(held)
        await until(() => d.interrupt.mock.calls.length === 1)
        d.state.restore(SESSION, idleAfter(T0, T1))
        await pause(100)
        d.state.restore(SESSION, working(T1))
        d.journal.record(recorded)
        await until(() => d.interrupt.mock.calls.length === 2)
        d.state.restore(SESSION, {
          ...idleAfter(T1, T2),
          idle: { kind: 'interrupted' },
        } as AgentRuntimeState)
        await d.runner.idle()
        expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
      })

      it('its turn follows 10 ms after the end of the first: that is stopped too', async () => {
        const d = await waiting()
        d.state.restore(SESSION, idleAfter(T0, T1))
        await pause(10)
        d.state.restore(SESSION, working(T1))
        d.journal.record(recorded)
        await until(() => d.interrupt.mock.calls.length === 2)
        d.state.restore(SESSION, {
          ...idleAfter(T1, T2),
          idle: { kind: 'interrupted' },
        } as AgentRuntimeState)
        await d.runner.idle()
        expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
      })

      it('it was answered to its end all the same: `already`, for nothing stopped it', async () => {
        const d = await waiting()
        d.state.restore(SESSION, { ...idleAfter(T0, T1), idle: { kind: 'done' } } as never)
        await d.runner.idle()
        expect(d.interrupt).toHaveBeenCalledTimes(1)
        expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'already' })
      })

      it('the running turn had taken it in: one stop ends both', async () => {
        const d = await waiting()
        d.state.restore(SESSION, {
          ...idleAfter(T0, T1),
          idle: { kind: 'interrupted' },
        } as AgentRuntimeState)
        d.journal.record(recorded)
        await d.runner.idle()
        expect(d.interrupt).toHaveBeenCalledTimes(1)
        expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'stopped' })
      })
    })

    it('typed, but its turn never opens: `deadline`, never `stopped`', async () => {
      const d = afterTurn()
      d.journal.start(ROW)
      d.runner.onCommand(stop(d, 1, { turn: T0, rowId: ROW, waitMs: 80 }))
      await d.runner.idle()
      expect(d.store.get('effect:eff_1')?.result).toEqual({ ended: 'deadline' })
    })
  })

  describe('the daemon restarts while it waits', () => {
    const restartWhileWaiting = async (opts: { duringRestart: AgentRuntimeState[] }) => {
      const first = daemon()
      first.state.restore(SESSION, working(T0))
      first.runner.onCommand(stop(first, 1, { turn: T0 }))
      await until(() => first.interrupt.mock.calls.length === 1)
      expect(first.store.get('effect:eff_1')?.state).toBe('running')
      // The process dies: only the database is left.
      first.die()
      const second = daemon({ dir: first.dir })
      // What the agent did meanwhile, as the restarted daemon finds it.
      for (const state of opts.duringRestart) second.state.restore(SESSION, state)
      second.runner.start()
      return second
    }

    it('the named turn ended and a later one runs: `stopped`, and the later turn is not sent a stop', async () => {
      const second = await restartWhileWaiting({
        duringRestart: [idleAfter(T0, T1), working(T2)],
      })
      await second.runner.idle()
      expect(second.interrupt).not.toHaveBeenCalled()
      expect(second.store.get('effect:eff_1')).toMatchObject({
        state: 'succeeded',
        result: { ended: 'stopped' },
      })
      expect(second.state.current(SESSION)).toMatchObject({ phase: 'working', turnStartedAt: T2 })
    })

    it('a stop for a message, with a later turn running: `refused`, for nobody knows whose it is', async () => {
      const first = daemon()
      first.state.restore(SESSION, idleAfter(T0, T1))
      first.journal.start('msg_1')
      first.runner.onCommand(stop(first, 1, { turn: T0, rowId: 'msg_1' }))
      await until(() => first.store.get('effect:eff_1')?.state === 'running')
      first.die()
      const second = daemon({ dir: first.dir })
      second.state.restore(SESSION, working(T2))
      second.runner.start()
      await second.runner.idle()
      expect(second.interrupt).not.toHaveBeenCalled()
      expect(second.store.get('effect:eff_1')).toMatchObject({
        state: 'failed',
        result: { ended: 'refused' },
      })
    })

    it('the named turn still runs: it is asked again, and `stopped` once it ends', async () => {
      const second = await restartWhileWaiting({ duringRestart: [working(T0)] })
      await until(() => second.interrupt.mock.calls.length === 1)
      second.state.restore(SESSION, idleAfter(T0, T1))
      await second.runner.idle()
      expect(second.store.get('effect:eff_1')).toMatchObject({
        state: 'succeeded',
        result: { ended: 'stopped' },
      })
    })
  })
})
