/**
 * THE ONE OWNER OF A SESSION'S AGENT STATE, ON A REAL DAEMON DATABASE (POD-7682).
 *
 * Every family's state reaches the daemon as runtime events through the frame sink: a driver-run
 * agent publishes its own state changes, and the terminal driver publishes what the observers
 * read, a causal observation (hooks and transcript) or a reading of the screen, as a snapshot.
 * Here each family's stream passes the real sink into the real owner over a real daemon
 * database, and the daemon's link is modelled the way the daemon has it: a runtime event that
 * leaves the sink is stored in the runtime event outbox, and a report is sent only while the
 * link is up. What must hold:
 * - each family reaches the owner, which stores the state and its one `sessionAgentState` value;
 * - no state change event leaves the sink, so none is stored in the outbox or sent;
 * - with the link down, one state report waits per session and every turn event waits, in order;
 * - the working time total carries over a daemon restart and a resume and never goes back, and a
 *   session with no stored state starts from the total of the spawn or reattach message.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ObservedAgentState } from '@podium/harness'
import { stateEventForObservation, turnEventForObservation } from '@podium/harness/driver/host'
import {
  type AgentRuntimeState,
  type AgentState,
  asSessionId,
  hasTurnEnded,
  type SessionId,
} from '@podium/model'
import type { AgentObservation } from '@podium/protocol'
import type { DaemonMessage, MachineReportBody, RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AgentStateReportBody,
  machineReportsOf,
  openAgentStateStore,
  openHeldSessionStore,
  type ReportStore,
  reportedAgentState,
  SESSION_AGENT_STATE,
} from '../db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { createFrameSink } from '../frame-sink'
import { createRuntimeEventOutbox } from '../runtime-event-outbox'
import { type AgentStateOwnerDeps, createAgentStateOwner } from './owner'
import { createSendGate } from './send-gate'
import { openGate } from './testing'

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()

const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-agent-state-owner-'))
  dirs.push(dir)
  return dir
}

/** A daemon's agent state path over the database in `dir`; a second call on `dir` is a restart. */
type StateReport = { type: 'sessionAgentState' } & OldForm

/** A report as most tests here look at it: `state` is the old form of the state it carries. */
type OldForm = Omit<MachineReportBody<'sessionAgentState'>, 'state' | 'runtime' | 'observedAt'> & {
  state: AgentRuntimeState
}
const oldForm = ({ sessionId, runtime, replayed }: AgentStateReportBody): OldForm => ({
  sessionId,
  state: runtime!,
  ...(replayed ? { replayed } : {}),
})

/** The gate lets everything through unless a test asks for the real one (POD-9448, below). */
function daemonAt(dir: string, nowSeconds = 0, gate: AgentStateOwnerDeps['gate'] = openGate) {
  const reports: ReportStore = testReportStore(dir)
  const outbox = createRuntimeEventOutbox(reports)
  const sent: Array<DaemonMessage | StateReport> = []
  /** Every report the store set, linked or not, and how many rows it wrote (POD-8033). */
  const set: OldForm[] = []
  let rowWrites = 0
  let linked = false
  // What a linked daemon's report sender would send of each stored state (POD-7725): the
  // sender itself is tested in machine-reports/sender.test.ts.
  const store = openAgentStateStore(reports.db, reports)
  const owner = createAgentStateOwner({
    store: {
      ...store,
      write: (...args) => {
        store.write(...args)
        rowWrites += 1
      },
      report: (...args) => {
        const body = store.report(...args)
        if (body) set.push(oldForm(body))
        if (linked && body) sent.push({ type: 'sessionAgentState', ...oldForm(body) })
        return body
      },
    },
    gate,
    now: () => T0 + nowSeconds * 1000,
  })
  const sink = createFrameSink({
    upstream: (message) => {
      if (message.type === 'runtimeEvent') outbox.enqueue({ ...message, deliveryId: randomUUID() })
      if (linked) sent.push(message)
    },
    runtime: () => undefined,
    context: () => undefined,
    agentState: () => owner,
  })
  return {
    reports,
    outbox,
    owner,
    sink,
    sent,
    set,
    rowWrites: () => rowWrites,
    link(up: boolean) {
      linked = up
    },
    /** The `sessionAgentState` reports waiting in the database, in send order. */
    waiting(sessionId: SessionId) {
      return reports
        .listOf([SESSION_AGENT_STATE])
        .map((report) => ({
          deliveryId: report.deliveryId,
          ...oldForm(JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>),
        }))
        .filter((report) => report.sessionId === sessionId)
    },
    close() {
      closeTestReportStore(reports)
    },
  }
}

let seq = 0
function event(
  body: Record<string, unknown>,
  turnEpoch: number,
  when: string,
  opts: { generation?: number; provenance?: 'live' | 'bootstrap' } = {},
): RuntimeEvent {
  return {
    ...body,
    at: when,
    provenance: opts.provenance ?? 'live',
    observerGeneration: opts.generation ?? 1,
    turnEpoch,
    cursor: { segmentId: 'segment', components: { seq: ++seq } },
  } as unknown as RuntimeEvent
}

const frame = (sessionId: SessionId, ev: RuntimeEvent): DaemonMessage =>
  ({ type: 'runtimeEvent', sessionId, event: ev }) as DaemonMessage

const turnStarted = (epoch: number, when: string, generation = 1) =>
  event({ t: 'turn', ev: { ev: 'started', turnEpoch: epoch, origin: 'human' } }, epoch, when, {
    generation,
  })
const turnCompleted = (epoch: number, when: string, generation = 1) =>
  event({ t: 'turn', ev: { ev: 'completed', turnEpoch: epoch, verdict: 'done' } }, epoch, when, {
    generation,
  })
const stateChange = (
  change: Record<string, unknown>,
  epoch: number,
  when: string,
  generation = 1,
) => event({ t: 'state', change }, epoch, when, { generation })

/** The JSON a stored state reads back as. */
const stored = (state: AgentRuntimeState) => JSON.parse(JSON.stringify(state)) as AgentRuntimeState
/** The JSON a stored state is reported as: without the observation (POD-8052). */
const sentForm = (state: ObservedAgentState) => reportedAgentState(stored(state))

/** One causal observation of Claude, as the observer hands it to the terminal driver. */
function observation(
  sessionId: SessionId,
  partial: Partial<AgentObservation> & Pick<AgentObservation, 'state' | 'transitionKind'>,
): AgentObservation {
  return {
    podiumSessionId: sessionId,
    provider: 'claude-code',
    providerSessionId: 'native-1',
    bindingVersion: 1,
    providerTurnId: null,
    providerPromptId: null,
    observerGeneration: 1,
    providerCursor: { segmentId: 'transcript', components: { transcript: ++seq } },
    providerAt: null,
    receivedAt: partial.state.since,
    sourceEventKind: 'hook',
    provenance: 'live',
    inputOrigin: 'human',
    turnEpoch: 1,
    priorPhase: 'idle',
    nextPhase: partial.state.phase,
    transitionId: `t-${seq}`,
    ...partial,
  }
}

/** What the terminal driver publishes for an accepted causal observation: its turn event, then
 *  the observer's reading as a snapshot (`turnEventForObservation`, `stateEventForObservation`). */
function terminalEvents(obs: AgentObservation): RuntimeEvent[] {
  const turn = turnEventForObservation(obs)
  const snapshot = stateEventForObservation(obs)
  const when = snapshot.at ?? obs.state.since
  return [
    ...(turn ? [event(turn as Record<string, unknown>, obs.turnEpoch, when)] : []),
    stateChange({ kind: 'state_snapshot', state: snapshot.state, at: when }, obs.turnEpoch, when),
  ]
}

describe('every agent family reaches the one owner', () => {
  it('a driver-run agent, a causal terminal agent and a screen-read terminal agent each produce sessionAgentState values and no other state message', () => {
    const d = daemonAt(tempDir())
    d.link(true)

    // A driver-run agent (the SDK and server drivers) publishes each change of its own.
    const sdk = asSessionId('driver-run')
    d.sink(frame(sdk, turnStarted(1, at(0))))
    d.sink(frame(sdk, stateChange({ kind: 'prompt_submitted' }, 1, at(0))))
    d.sink(frame(sdk, stateChange({ kind: 'activity' }, 1, at(4))))
    d.sink(
      frame(sdk, stateChange({ kind: 'turn_completed', verdict: { kind: 'done' } }, 1, at(10))),
    )
    d.sink(frame(sdk, turnCompleted(1, at(10))))
    expect(d.owner.current(sdk)).toMatchObject({
      phase: 'idle',
      idle: { kind: 'done' },
      workingMsTotal: 10_000,
    })

    // A terminal agent of a causal provider: the observer's reading reaches the owner unchanged.
    const causal = asSessionId('terminal-causal')
    const readings: AgentRuntimeState[] = [
      { phase: 'working', since: at(20), nativeSubagentCount: 1, turnStartedAt: at(20) },
      {
        phase: 'needs_user',
        since: at(25),
        nativeSubagentCount: 1,
        need: { kind: 'question', summary: 'Which branch?' },
        turnStartedAt: at(20),
      },
      {
        phase: 'idle',
        since: at(30),
        nativeSubagentCount: 0,
        idle: { kind: 'done' },
        turnStartedAt: at(20),
      },
    ]
    const kinds = ['turn_opened', 'activity', 'turn_terminal'] as const
    readings.forEach((state, i) => {
      const obs = observation(causal, { state, transitionKind: kinds[i]! })
      for (const ev of terminalEvents(obs)) d.sink(frame(causal, ev))
      // The owner's stored state is the reading the observer handed the driver.
      expect(d.owner.current(causal)).toMatchObject(stored(state))
    })

    // A terminal agent whose state is read from its screen: the driver publishes each reading
    // as a snapshot.
    const screen = asSessionId('terminal-screen')
    const screenReadings: AgentRuntimeState[] = [
      { phase: 'idle', since: at(40), nativeSubagentCount: 0 },
      { phase: 'working', since: at(41), nativeSubagentCount: 0 },
      { phase: 'idle', since: at(47), nativeSubagentCount: 0, idle: { kind: 'done' } },
    ]
    for (const state of screenReadings) {
      d.sink(
        frame(
          screen,
          stateChange({ kind: 'state_snapshot', state, at: state.since }, 0, state.since),
        ),
      )
      expect(d.owner.current(screen)).toMatchObject(stored(state))
    }

    for (const sessionId of [sdk, causal, screen]) {
      const mine = d.sent.filter((m) => 'sessionId' in m && m.sessionId === sessionId)
      const reports = mine.filter((m) => m.type === 'sessionAgentState')
      expect(reports.length).toBeGreaterThan(0)
      // The last value sent is the stored state, whole.
      expect(reports.at(-1)).toMatchObject({ state: sentForm(d.owner.current(sessionId)!) })
      // Nothing else about the state left: no state event and no old `agentState` message.
      expect(
        mine.filter(
          (m) =>
            (m.type as string) === 'agentState' ||
            (m.type === 'runtimeEvent' && m.event.t === 'state'),
        ),
      ).toEqual([])
    }
  })
})

describe('the state stays on the machine', () => {
  it('stores no state change event in the outbox and sends none; turn events are untouched', () => {
    const d = daemonAt(tempDir())
    d.link(true)
    const id = asSessionId('outbox')
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, 1, at(0))))
    d.sink(frame(id, stateChange({ kind: 'turn_completed' }, 1, at(3))))
    d.sink(frame(id, turnCompleted(1, at(3))))

    const outboxed = d.outbox.pending().map((m) => m.event.t)
    expect(outboxed).toEqual(['turn', 'turn'])
    expect(d.sent.filter((m) => m.type === 'runtimeEvent').map((m) => m.event.t)).toEqual([
      'turn',
      'turn',
    ])
  })
})

describe('with the link down', () => {
  it('keeps one state report per session, the last, and every turn event in order', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId('offline')
    for (const epoch of [1, 2, 3]) {
      const t = epoch * 100
      d.sink(frame(id, turnStarted(epoch, at(t))))
      d.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, epoch, at(t))))
      d.sink(
        frame(
          id,
          stateChange({ kind: 'needs_user', need: 'question', summary: 'Go?' }, epoch, at(t + 5)),
        ),
      )
      d.sink(frame(id, stateChange({ kind: 'activity' }, epoch, at(t + 6))))
      d.sink(frame(id, stateChange({ kind: 'turn_completed' }, epoch, at(t + 10))))
      d.sink(frame(id, turnCompleted(epoch, at(t + 10))))
    }
    expect(d.sent).toEqual([])
    const waiting = d.waiting(id)
    expect(waiting).toHaveLength(1)
    expect(waiting[0]!.state).toEqual(sentForm(d.owner.current(id)!))
    expect(waiting[0]!.state).toMatchObject({ phase: 'idle', idle: { kind: 'done' } })
    expect(
      d.outbox.pending().map((m) => {
        const ev = m.event as Extract<RuntimeEvent, { t: 'turn' }>
        return `${ev.ev.ev}:${ev.turnEpoch}`
      }),
    ).toEqual(['started:1', 'completed:1', 'started:2', 'completed:2', 'started:3', 'completed:3'])
  })
})

describe('working time', () => {
  it('carries over a daemon restart and a resume, and never goes back', () => {
    const dir = tempDir()
    const id = asSessionId('timed')
    const first = daemonAt(dir)
    first.sink(frame(id, turnStarted(1, at(0))))
    first.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, 1, at(0))))
    first.sink(frame(id, stateChange({ kind: 'turn_completed' }, 1, at(30))))
    first.sink(frame(id, turnCompleted(1, at(30))))
    expect(first.owner.current(id)?.workingMsTotal).toBe(30_000)
    first.close()

    // A restart: the fold continues from the stored state, under the reattach's new generation.
    const second = daemonAt(dir, 130)
    second.owner.onReattach(id, 5_000)
    second.sink(frame(id, turnStarted(2, at(100), 2)))
    second.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, 2, at(100), 2)))
    second.sink(frame(id, stateChange({ kind: 'needs_user', need: 'question' }, 2, at(120), 2)))
    const beforeResume = second.owner.current(id)
    expect(beforeResume).toMatchObject({ phase: 'needs_user', turnStartedAt: at(100) })
    expect(beforeResume?.workingMsTotal).toBe(50_000)

    // A resume in the middle of that turn replaces the process: the total and the turn marker
    // carry over, and the rest is rebuilt by the reducer's rules (`carryAcrossRebuild`).
    second.owner.onSpawn(id, 1_000)
    const resumed = second.owner.current(id)
    expect(resumed).toMatchObject({
      phase: 'unknown',
      workingMsTotal: 50_000,
      turnStartedAt: at(100),
    })
    // The value a resume stores is reported, like every change.
    expect(second.waiting(id).at(-1)?.state).toEqual(sentForm(resumed!))

    // The new process goes on with the turn; the total only grows.
    second.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, 0, at(200), 3)))
    second.sink(frame(id, stateChange({ kind: 'turn_completed' }, 0, at(205), 3)))
    expect(second.owner.current(id)).toMatchObject({ phase: 'idle', workingMsTotal: 55_000 })
    second.close()

    // And across one more restart the stored total is where the fold starts again.
    const third = daemonAt(dir, 300)
    third.owner.onReattach(id, 0)
    third.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, 0, at(300), 4)))
    third.sink(frame(id, stateChange({ kind: 'turn_completed' }, 0, at(301), 4)))
    expect(third.owner.current(id)?.workingMsTotal).toBe(56_000)
  })

  it('starts a session with no stored state from the total of its spawn or reattach message', () => {
    const d = daemonAt(tempDir())
    const spawned = asSessionId('spawned-elsewhere')
    d.owner.onSpawn(spawned, 42_000)
    d.sink(frame(spawned, turnStarted(1, at(0))))
    d.sink(frame(spawned, stateChange({ kind: 'prompt_submitted' }, 1, at(0))))
    d.sink(frame(spawned, stateChange({ kind: 'turn_completed' }, 1, at(8))))
    expect(d.owner.current(spawned)?.workingMsTotal).toBe(50_000)

    const reattached = asSessionId('reattached-new-database')
    d.owner.onReattach(reattached, 7_000)
    d.sink(frame(reattached, stateChange({ kind: 'prompt_submitted' }, 0, at(0))))
    d.sink(frame(reattached, stateChange({ kind: 'turn_completed' }, 0, at(3))))
    expect(d.owner.current(reattached)?.workingMsTotal).toBe(10_000)

    // A stored state wins over the message's total: the server never adds to it.
    d.owner.onReattach(spawned, 1)
    d.sink(frame(spawned, stateChange({ kind: 'activity' }, 1, at(9), 2)))
    expect(d.owner.current(spawned)?.workingMsTotal).toBeGreaterThanOrEqual(50_000)
  })

  it('stores and reports nothing for a change that leaves the state equal', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId('equal')
    d.sink(
      frame(
        id,
        stateChange(
          {
            kind: 'state_snapshot',
            state: { phase: 'idle', since: at(0), nativeSubagentCount: 0 },
          },
          0,
          at(0),
        ),
      ),
    )
    const first = d.waiting(id)
    expect(first).toHaveLength(1)
    d.sink(
      frame(
        id,
        stateChange(
          {
            kind: 'state_snapshot',
            state: { phase: 'idle', since: at(0), nativeSubagentCount: 0 },
          },
          0,
          at(0),
        ),
      ),
    )
    // The same waiting report, not a replacement under a new delivery id.
    expect(d.waiting(id).map((r) => r.deliveryId)).toEqual(first.map((r) => r.deliveryId))
  })
})

/**
 * THE TURN RULES THE SERVER'S GATE KEPT FOR STATE, NOW THE OWNER'S (POD-4641; POD-7682 moved these
 * from apps/server/src/store/runtime-events.test.ts with the same event sequences). A finished
 * turn ends the session's working state; nothing from inside the closed turn or from an older
 * turn reopens it, and a real next turn still does.
 */
describe("a finished turn ends the session's working state (POD-4641)", () => {
  function driver() {
    const d = daemonAt(tempDir())
    const sessionId = asSessionId(randomUUID())
    const send = (
      body: Record<string, unknown>,
      input: {
        turnEpoch: number
        second: number
        provenance?: 'live' | 'bootstrap'
        observerGeneration?: number
      },
    ) =>
      d.sink(
        frame(
          sessionId,
          event(body, input.turnEpoch, at(input.second), {
            ...(input.observerGeneration !== undefined
              ? { generation: input.observerGeneration }
              : {}),
            ...(input.provenance ? { provenance: input.provenance } : {}),
          }),
        ),
      )
    return { d, sessionId, send, phase: () => d.owner.current(sessionId)?.phase }
  }
  const snapshotOf =
    (stateSource: 'poll' | 'hook') => (phase: string, second: number, idle?: string) => ({
      t: 'state',
      change: {
        kind: 'state_snapshot',
        state: {
          phase,
          since: at(second),
          nativeSubagentCount: 0,
          stateSource,
          ...(idle ? { idle: { kind: idle } } : {}),
        },
        at: at(second),
      },
    })

  it('server family (opencode-server, headless): the idle state after turn/completed is accepted', () => {
    const { d, send, phase } = driver()
    send(
      { t: 'state', change: { kind: 'session_started' } },
      { turnEpoch: 0, second: 12, provenance: 'bootstrap' },
    )
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
      { turnEpoch: 1, second: 13 },
    )
    send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 1, second: 14 })
    expect(phase()).toBe('working')
    // opencode's closeTurn: the turn verdict FIRST, then the state it folds.
    send(
      { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
      { turnEpoch: 1, second: 18 },
    )
    send(
      { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
      { turnEpoch: 1, second: 18 },
    )
    expect(phase()).toBe('idle')
    d.close()
  })

  it('server family: an interrupted turn and a failed turn also land their final state', () => {
    const { d, send, phase } = driver()
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
      { turnEpoch: 1, second: 1 },
    )
    send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 1, second: 2 })
    send(
      { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' } },
      { turnEpoch: 1, second: 3 },
    )
    send(
      { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'interrupted' } } },
      { turnEpoch: 1, second: 3 },
    )
    expect(phase()).toBe('idle')
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 2, origin: 'human' } },
      { turnEpoch: 2, second: 4 },
    )
    send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 2, second: 5 })
    expect(phase()).toBe('working')
    send(
      {
        t: 'turn',
        ev: { ev: 'failed', turnEpoch: 2, reason: 'provider-error', disposition: 'retryable' },
      },
      { turnEpoch: 2, second: 6 },
    )
    send(
      {
        t: 'state',
        change: { kind: 'turn_failed', errorClass: 'provider-error', retryable: true },
      },
      { turnEpoch: 2, second: 6 },
    )
    expect(phase()).toBe('errored')
    d.close()
  })

  it('terminal family (grok generic-pty, headed): a poll "working" inside the closed turn does not reopen it', () => {
    const { d, send, phase } = driver()
    const snapshot = snapshotOf('poll')
    send(snapshot('idle', 1, 'done'), { turnEpoch: 0, second: 1, provenance: 'bootstrap' })
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
      { turnEpoch: 1, second: 2 },
    )
    send(snapshot('working', 2), { turnEpoch: 1, second: 2 })
    send(
      { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
      { turnEpoch: 1, second: 4 },
    )
    send(snapshot('idle', 4, 'done'), { turnEpoch: 1, second: 4 })
    expect(phase()).toBe('idle')
    // The acceptance run's event 603848: a live poll snapshot a minute after the turn closed,
    // same epoch, no turn/started before it.
    send(snapshot('working', 60), { turnEpoch: 1, second: 60 })
    expect(phase()).toBe('idle')
    // A real next turn still opens with its own edge and reads working.
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 2, origin: 'human' } },
      { turnEpoch: 2, second: 61 },
    )
    send(snapshot('working', 61), { turnEpoch: 2, second: 61 })
    expect(phase()).toBe('working')
    d.close()
  })

  it('terminal family (claude-code generic-pty, headed): an interrupted turn the driver reports goes idle', () => {
    const { d, send, phase } = driver()
    const snapshot = snapshotOf('hook')
    send(snapshot('idle', 1, 'done'), { turnEpoch: 0, second: 1, provenance: 'bootstrap' })
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
      { turnEpoch: 1, second: 2 },
    )
    send(snapshot('working', 2), { turnEpoch: 1, second: 2 })
    send(
      { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'interrupted' } },
      { turnEpoch: 1, second: 5 },
    )
    send(snapshot('idle', 5, 'interrupted'), { turnEpoch: 1, second: 5 })
    expect(phase()).toBe('idle')
    // The driver reconciles the turn's transcript only after it has seen the turn end, so the
    // turn's last item arrives in its closed epoch; it moves no state.
    send(
      {
        t: 'item',
        item: {
          kind: 'complete',
          item: {
            id: 'answer',
            cursor: 'answer',
            role: 'assistant',
            text: 'the answer',
            ts: at(5),
          },
        },
      },
      { turnEpoch: 1, second: 5 },
    )
    expect(phase()).toBe('idle')
    d.close()
  })

  it('control arm: state from a really closed OLDER turn is still rejected', () => {
    const { d, send, phase } = driver()
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
      { turnEpoch: 1, second: 1 },
    )
    send(
      { t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
      { turnEpoch: 1, second: 2 },
    )
    send(
      { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
      { turnEpoch: 1, second: 2 },
    )
    send(
      { t: 'turn', ev: { ev: 'started', turnEpoch: 2, origin: 'human' } },
      { turnEpoch: 2, second: 3 },
    )
    send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 2, second: 3 })
    expect(phase()).toBe('working')
    // Epoch 1's terminal state, replayed late while turn 2 runs.
    send(
      { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
      { turnEpoch: 1, second: 4 },
    )
    expect(phase()).toBe('working')
    // And in the closed epoch, an arm that would reopen the turn stays out.
    send(
      { t: 'turn', ev: { ev: 'completed', turnEpoch: 2, verdict: 'done' } },
      { turnEpoch: 2, second: 5 },
    )
    send(
      { t: 'state', change: { kind: 'turn_completed', verdict: { kind: 'done' } } },
      { turnEpoch: 2, second: 5 },
    )
    expect(phase()).toBe('idle')
    send({ t: 'state', change: { kind: 'activity' } }, { turnEpoch: 2, second: 6 })
    send({ t: 'state', change: { kind: 'prompt_submitted' } }, { turnEpoch: 2, second: 7 })
    expect(phase()).toBe('idle')
    d.close()
  })
})

/**
 * WHAT THE SERVER'S GATE TESTED OF THE STATE ITSELF, NOW ON THE OWNER (POD-7682; from
 * apps/server/src/store/runtime-events.test.ts): a snapshot restores the full state, bookkeeping
 * snapshots after a closed turn still land, an older observer generation cannot overwrite it, and
 * a failure's detail is folded into the errored state.
 */
describe('the state the owner folds', () => {
  it('restores full state from a snapshot and accepts bookkeeping after a closed turn', () => {
    const d = daemonAt(tempDir())
    const sessionId = asSessionId(randomUUID())
    const send = (
      body: Record<string, unknown>,
      epoch: number,
      generation: number,
      bootstrap = false,
    ) =>
      d.sink(
        frame(
          sessionId,
          event(body, epoch, at(0), {
            generation,
            ...(bootstrap ? { provenance: 'bootstrap' as const } : {}),
          }),
        ),
      )
    send({ t: 'state', change: { kind: 'session_started' } }, 1, 1, true)
    send({ t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } }, 1, 1)
    const state = { phase: 'idle', since: at(0), nativeSubagentCount: 0, idle: { kind: 'done' } }
    send({ t: 'state', change: { kind: 'state_snapshot', state } }, 1, 2, true)
    expect(d.owner.current(sessionId)).toMatchObject(state)
    for (const phase of ['needs_user', 'compacting', 'unknown', 'idle']) {
      const next = {
        ...state,
        phase,
        nativeSubagentCount: phase === 'idle' ? 0 : 1,
        ...(phase === 'idle' ? {} : { nativeSubagents: [{ id: 'child-1', type: 'Explore' }] }),
      }
      send({ t: 'state', change: { kind: 'state_snapshot', state: next } }, 1, 2)
      expect(d.owner.current(sessionId)).toMatchObject(next)
    }
    // An older observer generation cannot overwrite the state.
    send(
      { t: 'state', change: { kind: 'state_snapshot', state: { ...state, phase: 'working' } } },
      1,
      1,
    )
    expect(d.owner.current(sessionId)?.phase).toBe('idle')
    d.close()
  })

  it("folds a failed turn's detail into the errored state", () => {
    const d = daemonAt(tempDir())
    const sessionId = asSessionId(randomUUID())
    const detail = 'API error (status 402 Payment Required): Grok Build usage balance exhausted'
    d.sink(
      frame(
        sessionId,
        event({ t: 'state', change: { kind: 'session_started' } }, 1, at(0), {
          provenance: 'bootstrap',
        }),
      ),
    )
    d.sink(
      frame(
        sessionId,
        stateChange(
          { kind: 'turn_failed', errorClass: 'usage_limit', retryable: false, detail },
          1,
          at(1),
        ),
      ),
    )
    expect(d.owner.current(sessionId)).toMatchObject({
      phase: 'errored',
      error: { class: 'usage_limit', retryable: false, detail },
    })
    d.close()
  })
})

describe('replayed history reaches the server as replayed (POD-7682)', () => {
  const snapshot = (phase: 'errored' | 'idle', when: string, generation: number) =>
    event(
      {
        t: 'state',
        change: {
          kind: 'state_snapshot',
          state: {
            phase,
            since: when,
            nativeSubagentCount: 0,
            ...(phase === 'errored'
              ? { error: { class: 'server_error', retryable: true } }
              : { idle: { kind: 'done' } }),
          },
        },
      },
      1,
      when,
      { generation, provenance: 'bootstrap' },
    )

  it('marks a value folded from a bootstrap, and not one from a live change', () => {
    const d = daemonAt(tempDir())
    const sessionId = asSessionId(randomUUID())
    d.sink(frame(sessionId, snapshot('errored', at(0), 1)))
    expect(d.waiting(sessionId)).toEqual([expect.objectContaining({ replayed: true })])
    d.sink(frame(sessionId, turnStarted(2, at(1))))
    d.sink(frame(sessionId, stateChange({ kind: 'prompt_submitted' }, 2, at(1))))
    const [live] = d.waiting(sessionId)
    expect(live?.state.phase).toBe('working')
    expect(live).not.toHaveProperty('replayed')
    d.close()
  })

  it('keeps a waiting live change unmarked when a replayed value replaces it', () => {
    const d = daemonAt(tempDir())
    const sessionId = asSessionId(randomUUID())
    d.sink(frame(sessionId, turnStarted(1, at(0))))
    d.sink(frame(sessionId, stateChange({ kind: 'prompt_submitted' }, 1, at(0))))
    // The link is down; a new observer generation folds history to a different value.
    d.sink(frame(sessionId, snapshot('idle', at(5), 2)))
    const waiting = d.waiting(sessionId)
    expect(waiting).toHaveLength(1)
    expect(waiting[0]?.state.phase).toBe('idle')
    expect(waiting[0]).not.toHaveProperty('replayed')
    d.close()
  })

  it('marks the snapshot of a process restored on reattach', () => {
    const d = daemonAt(tempDir())
    const sessionId = asSessionId(randomUUID())
    d.owner.restore(sessionId, {
      phase: 'working',
      since: at(0),
      nativeSubagentCount: 0,
      turnStartedAt: at(0),
    })
    expect(d.waiting(sessionId)).toEqual([expect.objectContaining({ replayed: true })])
    d.close()
  })
})

/**
 * A STATE THAT ONLY OBSERVED THE SAME THING AGAIN IS STORED AND NEVER REPORTED (POD-8033,
 * POD-8052). A state that differs from the one last reported only in `stateObservedAt`,
 * `stateSource` and `stateConfidence` is written to the row (the reducer folds from it) and not
 * reported, however long ago the last report was. Every other change is reported at once, without
 * `stateObservedAt` and `stateConfidence` and with the `stateSource` of that moment. Numbers in
 * parentheses are the points of the POD-8052 acceptance list.
 */
describe('only a real change of the state is reported (POD-8052)', () => {
  const atMs = (ms: number) => new Date(T0 + ms).toISOString()
  /** The terminal driver's reading of a working agent: same phase, a new observation. */
  const working = (
    ms: number,
    source: 'hook' | 'poll' | 'classifier',
    confidence: number,
    generation = 1,
  ) =>
    stateChange(
      {
        kind: 'state_snapshot',
        state: {
          phase: 'working',
          since: at(0),
          turnStartedAt: at(0),
          nativeSubagentCount: 0,
          stateSource: source,
          stateConfidence: confidence,
          stateObservedAt: atMs(ms),
        },
      },
      1,
      atMs(ms),
      generation,
    )
  /** A re-observation of event `i` of a stream: sources and confidences alternate. */
  const again = (i: number, ms: number) =>
    i % 2 === 0 ? working(ms, 'poll', 0.7) : working(ms, 'hook', 1)
  /** A channel event with its provenance, as an observer stamps it. */
  const channel = (
    change: Record<string, unknown>,
    ms: number,
    source: 'hook' | 'poll' | 'classifier',
    confidence: number,
  ) => stateChange({ ...change, source, confidence, observedAt: atMs(ms) }, 1, atMs(ms))
  const noObservation = (body: OldForm) => {
    expect(body.state).not.toHaveProperty('stateObservedAt')
    expect(body.state).not.toHaveProperty('stateConfidence')
  }

  it('300 re-observations over 30 minutes, hook and poll in turn, set no report after the first (3)', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, working(0, 'poll', 0.7)))
    expect(d.set).toHaveLength(1)
    const issued = d.reports.issued()
    const writes = d.rowWrites()
    for (let i = 1; i <= 300; i += 1) d.sink(frame(id, again(i, i * 6_000)))
    // Every changed state is a row write; no report row was made for any of them.
    expect(d.rowWrites() - writes).toBe(300)
    expect(d.set).toHaveLength(1)
    expect(d.reports.issued()).toBe(issued)
    expect(d.waiting(id)).toHaveLength(1)
    // The row holds the newest observation; the waiting report none at all.
    expect(d.owner.current(id)?.stateObservedAt).toBe(atMs(1_800_000))
    noObservation(d.waiting(id)[0]!)
    expect(d.waiting(id)[0]!.state.stateSource).toBe('poll')
    d.close()
  })

  it('reports a real change at once, also one millisecond after a stored observation, with the source of that moment (2, 4)', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, channel({ kind: 'prompt_submitted' }, 0, 'classifier', 0.3)))
    expect(d.set).toHaveLength(1)

    const changes: Array<[string, Record<string, unknown>, 'hook' | 'poll']> = [
      ['a need', { kind: 'needs_user', need: 'permission', summary: 'Run it?' }, 'hook'],
      ['idle', { kind: 'turn_completed', verdict: { kind: 'done' } }, 'poll'],
    ]
    let ms = 10_000
    for (const [what, change, source] of changes) {
      // An observation of the same thing by the other channel: stored, not reported.
      const before = d.set.length
      const sameAgain = d.owner.current(id)!
      const other = source === 'hook' ? 'poll' : 'hook'
      d.sink(
        frame(
          id,
          stateChange(
            {
              kind: 'state_snapshot',
              state: {
                ...sameAgain,
                stateSource: other,
                stateConfidence: 0.7,
                stateObservedAt: atMs(ms),
              },
            },
            1,
            atMs(ms),
          ),
        ),
      )
      expect(d.owner.current(id)?.stateObservedAt, what).toBe(atMs(ms))
      expect(d.set, what).toHaveLength(before)
      // The real change, one millisecond later.
      d.sink(frame(id, channel(change, ms + 1, source, 1)))
      expect(d.set, what).toHaveLength(before + 1)
      const row = d.owner.current(id)!
      const waiting = d.waiting(id)
      // The row and its report, from one transaction.
      expect(waiting, what).toHaveLength(1)
      expect(waiting[0]!.state, what).toEqual(sentForm(row))
      expect(waiting[0]!.state.stateSource, what).toBe(source)
      noObservation(waiting[0]!)
      expect(row.stateObservedAt, what).toBe(atMs(ms + 1))
      ms += 10_000
    }
    // A subagent changes only the old form: stored, and nothing is sent for it (POD-9448).
    const quiet = d.set.length
    d.sink(frame(id, channel({ kind: 'task_delta', delta: 1, agentId: 'a1' }, ms, 'hook', 1)))
    expect(d.owner.current(id)).toMatchObject({ phase: 'idle', nativeSubagentCount: 1 })
    expect(d.set).toHaveLength(quiet)
    ms += 10_000
    // A new `since` alone (a snapshot of a new working stretch) is a real change too.
    const before = d.set.length
    d.sink(
      frame(
        id,
        stateChange(
          {
            kind: 'state_snapshot',
            state: { ...d.owner.current(id)!, since: atMs(ms), stateObservedAt: atMs(ms) },
          },
          1,
          atMs(ms),
        ),
      ),
    )
    expect(d.set).toHaveLength(before + 1)
    expect(d.set.at(-1)!.state.since).toBe(atMs(ms))
    d.close()
  })

  it('keeps the 5 second rule on the stored observation, not the reported one (5)', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    // Reported: working, read off the transcript classifier.
    d.sink(frame(id, channel({ kind: 'prompt_submitted' }, 0, 'classifier', 0.3)))
    // A hook proves activity ten seconds later: only the observation changes; stored, not reported.
    d.sink(frame(id, channel({ kind: 'activity' }, 10_000, 'hook', 1)))
    expect(d.owner.current(id)).toMatchObject({
      stateSource: 'hook',
      stateObservedAt: atMs(10_000),
    })
    expect(d.set).toHaveLength(1)
    expect(d.waiting(id)[0]!.state).toMatchObject({ stateSource: 'classifier' })
    // A poll two seconds after the hook says the turn ended. Lower confidence than the stored
    // hook within STATE_CHANNEL_STALENESS_MS: dropped. Folded from the reported classifier state
    // it would have been taken.
    d.sink(frame(id, channel({ kind: 'turn_completed' }, 12_000, 'poll', 0.7)))
    expect(d.owner.current(id)?.phase).toBe('working')
    expect(d.set).toHaveLength(1)
    d.close()
  })

  it('after a restart folds from the stored row, and an unchanged phase sets no report (7)', () => {
    const dir = tempDir()
    const id = asSessionId(randomUUID())
    const first = daemonAt(dir)
    first.sink(frame(id, turnStarted(1, at(0))))
    first.sink(frame(id, channel({ kind: 'prompt_submitted' }, 0, 'classifier', 0.3)))
    first.sink(frame(id, channel({ kind: 'activity' }, 10_000, 'hook', 1)))
    expect(first.set).toHaveLength(1)
    first.close()

    const second = daemonAt(dir, 20)
    second.owner.onReattach(id, undefined)
    const issued = second.reports.issued()
    // The fold continues from the stored hook observation: a poll within 5 seconds of it is
    // dropped.
    second.sink(
      frame(
        id,
        stateChange(
          { kind: 'turn_completed', source: 'poll', confidence: 0.7, observedAt: atMs(12_000) },
          1,
          atMs(12_000),
          2,
        ),
      ),
    )
    expect(second.owner.current(id)?.phase).toBe('working')
    // The same phase observed again, now and long after: stored, and no report after the restart.
    second.sink(frame(id, working(20_000, 'poll', 0.7, 2)))
    second.sink(frame(id, working(30_000, 'hook', 1, 2)))
    second.sink(frame(id, working(900_000, 'hook', 1, 2)))
    expect(second.owner.current(id)?.stateObservedAt).toBe(atMs(900_000))
    expect(second.set).toEqual([])
    expect(second.reports.issued()).toBe(issued)
    second.close()
  })

  it('a synthetic 10 minute working session: a report for the start and the end, none for 89 observations and two changes of the subagents', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, channel({ kind: 'prompt_submitted' }, 0, 'hook', 1)))
    /** The screen and hooks see the same phase again, every 6.7 s (the live median). */
    const observe = (ms: number, i: number) => {
      const current = d.owner.current(id)!
      d.sink(
        frame(
          id,
          stateChange(
            {
              kind: 'state_snapshot',
              state: {
                ...current,
                stateSource: i % 2 === 0 ? 'poll' : 'hook',
                stateConfidence: i % 2 === 0 ? 0.7 : 1,
                stateObservedAt: atMs(ms),
              },
            },
            1,
            atMs(ms),
          ),
        ),
      )
    }
    const real: Array<[number, Record<string, unknown>]> = [
      [60_000, { kind: 'task_delta', delta: 1, agentId: 'helper' }],
      [90_000, { kind: 'task_delta', delta: -1, agentId: 'helper' }],
    ]
    let i = 0
    for (let ms = 6_700; ms < 600_000; ms += 6_700) {
      while (real.length > 0 && real[0]![0] < ms) {
        const [when, change] = real.shift()!
        d.sink(frame(id, channel(change, when, 'hook', 1)))
      }
      i += 1
      observe(ms, i)
    }
    d.sink(frame(id, channel({ kind: 'turn_completed' }, 600_000, 'hook', 1)))
    // Every stored state: the start, 89 observations, 3 changes.
    expect(d.rowWrites()).toBe(93)
    // Before POD-8052 a refresh 300 s after the last change (395.3 s) was reported too.
    // Since POD-9448 the subagents during a turn are not reported either.
    expect(d.set.map((body) => body.state.phase)).toEqual(['working', 'idle'])
    for (const body of d.set) noObservation(body)
    d.close()
  })

  it('tells listeners of every stored state, reported or not, with its replayed mark', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    const heard: Array<[string, boolean]> = []
    d.owner.onChange((_, state, replayed) => heard.push([state.stateObservedAt ?? '', replayed]))
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, working(0, 'poll', 0.7)))
    d.sink(frame(id, working(2_000, 'hook', 1)))
    expect(d.set).toHaveLength(1)
    // A reattached process says what it does: a replayed state.
    d.owner.restore(id, {
      phase: 'working',
      since: at(0),
      turnStartedAt: at(0),
      nativeSubagentCount: 1,
      stateSource: 'poll',
      stateConfidence: 0.7,
      stateObservedAt: atMs(3_000),
    } as ObservedAgentState)
    expect(heard).toEqual([
      [atMs(0), false],
      [atMs(2_000), false],
      [atMs(3_000), true],
    ])
    d.close()
  })
})

/**
 * THE GATE ON THE REPORT PATH, WITH THE REAL WAITS (POD-9448). The daemon's own readers have every
 * state at once; the server gets it when the gate lets it through, before the session's end, or
 * at the daemon's next start.
 */
describe('an agent that reports its own state (POD-9458)', () => {
  const waiting: AgentState = {
    state: 'idle',
    outcome: 'done',
    since: at(30),
    turnStartedAt: at(0),
    turnFinishedAt: at(30),
    waitingOn: { agents: 0, commands: 1, timers: 0 },
  }
  const idle = { phase: 'idle', since: at(40), nativeSubagentCount: 0 }
  const seen = (id: SessionId, change: object, epoch = 1, generation = 1) =>
    frame(id, stateChange({ ...change }, epoch, at(40), generation))

  it('keeps its word over the old detection, also after a daemon restart', () => {
    const dir = tempDir()
    const d = daemonAt(dir)
    const id = asSessionId(randomUUID())
    hold(d.reports, id)
    d.owner.onSpawn(id, 700)
    expect(d.owner.readAgent(id)).toMatchObject({ state: 'unknown', workingMsTotal: 700 })
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(seen(id, { kind: 'prompt_submitted' }))
    // Parking and the sandbox's sleep read the agent's word when they hear of a change (POD-9455).
    const heard: (AgentState | undefined)[] = []
    d.owner.onChange((changed) => heard.push(d.owner.readAgent(changed)))
    const old = d.owner.current(id)
    d.owner.report(id, waiting)
    d.owner.report(id, waiting)
    expect(heard).toEqual([waiting])
    // The rest is as the old detection saw it. The turn has the agent's name.
    expect(d.owner.current(id)).toEqual({ ...old, turnStartedAt: waiting.turnStartedAt })
    expect(d.owner.selfReported(id)).toBe(true)
    const reported = d.set.length
    d.sink(seen(id, { kind: 'state_snapshot', state: idle }))
    // The daemon's own readers have the old form, the server the agent's word.
    expect(d.owner.current(id)?.phase).toBe('idle')
    expect(d.owner.readAgent(id)).toEqual(waiting)
    expect(d.set).toHaveLength(reported)
    d.close()

    const next = daemonAt(dir)
    expect(next.set).toEqual([])
    next.owner.onReattach(id, undefined)
    next.sink(seen(id, { kind: 'state_snapshot', state: { ...idle, phase: 'working' } }, 1, 2))
    expect(next.owner.readAgent(id)).toEqual(waiting)
    expect(next.set).toEqual([])
    expect(next.owner.selfReported(id)).toBe(true)
    // Another process has not said anything yet.
    next.owner.onSpawn(id, undefined)
    expect(next.owner.selfReported(id)).toBe(false)
    next.sink(seen(id, { kind: 'state_snapshot', state: idle }, 1, 3))
    expect(next.owner.readAgent(id)).toMatchObject({ state: 'idle' })
    expect(next.owner.readAgent(id)?.waitingOn).toBeUndefined()
    next.close()
  })

  it('knows the turn by the name the server got, so that a stop that names it finds it', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(seen(id, { kind: 'prompt_submitted' }))
    d.owner.report(id, { state: 'working', since: at(1), turnStartedAt: at(1) })
    const known = d.set.at(-1)?.state.turnStartedAt
    expect(known).toBe(at(1))
    expect(d.owner.current(id)).toMatchObject({ phase: 'working', turnStartedAt: known })
    expect(hasTurnEnded(d.owner.current(id), known)).toBe(false)
    d.close()
  })

  it('reports each state in its old form, too, whatever the old detection saw', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    const since = at(10)
    const interview = { questions: [{ question: 'Red?', options: [{ label: 'Red' }] }] }
    const cases: [Omit<AgentState, 'since'>, object][] = [
      [{ state: 'working' }, { phase: 'working' }],
      [
        { state: 'blocked', need: { kind: 'question', summary: 'Red?', interview } },
        { phase: 'needs_user', need: { kind: 'question', summary: 'Red?', interview } },
      ],
      [
        { state: 'blocked', need: { kind: 'plan', summary: 'approve plan' } },
        { phase: 'needs_user', need: { kind: 'permission', ask: { toolName: 'ExitPlanMode' } } },
      ],
      [
        { state: 'blocked', need: { kind: 'auth', summary: 'sign in' } },
        { phase: 'needs_user', need: { kind: 'question', summary: 'sign in' } },
      ],
      [
        { state: 'idle', outcome: 'done', waitingOn: { agents: 2, commands: 0, timers: 0 } },
        { phase: 'working', awaitingSubagents: true, nativeSubagentCount: 2 },
      ],
      [
        { state: 'idle', outcome: 'interrupted' },
        { phase: 'idle', idle: { kind: 'interrupted' } },
      ],
      [{ state: 'idle' }, { phase: 'idle' }],
      [
        { state: 'error', error: { class: 'rate_limit', retryable: true } },
        { phase: 'errored', error: { class: 'rate_limit', retryable: true } },
      ],
    ]
    for (const [state, runtime] of cases) {
      d.owner.report(id, { ...state, since, workingMsTotal: 5 })
      expect(d.set.at(-1)?.state).toMatchObject({ ...runtime, since, workingMsTotal: 5 })
    }
    expect(d.set).toHaveLength(cases.length)
    d.owner.restate(id)
    expect(d.set).toHaveLength(cases.length + 1)
    expect(d.set.at(-1)?.state.phase).toBe('errored')
    d.close()
  })
})

describe('the send gate stands on the report path only', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  const gated = (dir: string) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    return daemonAt(dir, 0, createSendGate)
  }
  /** The new form of the one report that waits. */
  const waitingState = (d: ReturnType<typeof daemonAt>): AgentState | undefined => {
    const [report] = d.reports.listOf([SESSION_AGENT_STATE])
    return report && (JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>).state
  }
  const working = (d: ReturnType<typeof daemonAt>, id: SessionId) => {
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, stateChange({ kind: 'prompt_submitted' }, 1, at(0))))
  }
  const finished = (d: ReturnType<typeof daemonAt>, id: SessionId, second = 10) =>
    d.sink(
      frame(id, stateChange({ kind: 'turn_completed', verdict: { kind: 'done' } }, 1, at(second))),
    )

  it('holds an idle for the server and not for the readers on this machine', () => {
    const d = gated(tempDir())
    const id = asSessionId(randomUUID())
    const heard: string[] = []
    d.owner.onChange((_, state) => heard.push(state.phase))
    working(d, id)
    finished(d, id)
    expect(heard).toEqual(['working', 'idle'])
    expect(d.owner.current(id)?.phase).toBe('idle')
    expect(waitingState(d)?.state).toBe('working')
    vi.advanceTimersByTime(300)
    expect(waitingState(d)).toMatchObject({
      state: 'idle',
      outcome: 'done',
      turnStartedAt: at(0),
      turnFinishedAt: at(10),
    })
    d.close()
  })

  it('reports the held state when the session ends, and nothing of it later', () => {
    const d = gated(tempDir())
    const id = asSessionId(randomUUID())
    working(d, id)
    finished(d, id)
    d.owner.end(id)
    expect(waitingState(d)?.state).toBe('idle')
    const count = d.set.length
    vi.advanceTimersByTime(60_000)
    expect(d.set).toHaveLength(count)
    d.close()
  })

  it('a daemon that stopped while a state was held reports it at its next start, as live', () => {
    const dir = tempDir()
    const id = asSessionId(randomUUID())
    const first = gated(dir)
    hold(first.reports, id)
    working(first, id)
    finished(first, id)
    expect(waitingState(first)?.state).toBe('working')
    first.close()
    const second = gated(dir)
    expect(waitingState(second)).toMatchObject({ state: 'idle', turnFinishedAt: at(10) })
    expect(second.waiting(id)[0]).not.toHaveProperty('replayed')
    second.close()
    // Reported as it is: the start after it says nothing.
    const third = gated(dir)
    expect(third.set).toEqual([])
    third.close()
  })

  it('counts a turn that ended while the daemon was down as finished', () => {
    const dir = tempDir()
    const id = asSessionId(randomUUID())
    const first = gated(dir)
    working(first, id)
    first.close()
    const second = gated(dir)
    second.owner.onReattach(id, undefined)
    second.sink(
      frame(
        id,
        event(
          {
            t: 'state',
            change: {
              kind: 'state_snapshot',
              state: {
                phase: 'idle',
                since: at(40),
                nativeSubagentCount: 0,
                idle: { kind: 'done' },
              },
            },
          },
          1,
          at(40),
          { generation: 2, provenance: 'bootstrap' },
        ),
      ),
    )
    second.owner.end(id)
    expect(waitingState(second)).toMatchObject({ state: 'idle', turnFinishedAt: at(40) })
    second.close()
  })

  it('restates an unchanged state with a later time, as replayed', () => {
    const d = gated(tempDir())
    const id = asSessionId(randomUUID())
    working(d, id)
    const machine = machineReportsOf(d.reports).store
    machine.resume(1, 0, [SESSION_AGENT_STATE])
    const body = () =>
      JSON.parse(
        d.reports.listOf([SESSION_AGENT_STATE])[0]!.body,
      ) as MachineReportBody<'sessionAgentState'>
    const before = body()
    machine.saved(1, d.reports.issued(), [])
    d.owner.restate(id)
    expect(body()).toMatchObject({ state: before.state, replayed: true })
    expect(body().observedAt > before.observedAt).toBe(true)
    d.close()
  })
})

/** The daemon holds this session (its row, as a start writes it). */
function hold(reports: ReportStore, sessionId: SessionId): void {
  openHeldSessionStore(reports.db, reports).hold({
    sessionId,
    durableLabel: `podium-${sessionId}`,
    agentKind: 'claude-code',
    cwd: '/work',
    state: 'starting',
  })
}
