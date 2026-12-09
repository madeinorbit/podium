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
import { stateEventForObservation, turnEventForObservation } from '@podium/harness/driver/host'
import {
  type AgentRuntimeState,
  asSessionId,
  isAgentConfirmedComputing,
  type SessionId,
} from '@podium/model'
import type { AgentObservation } from '@podium/protocol'
import {
  AGENT_STATE_OBSERVATION_REFRESH_MS,
  type DaemonMessage,
  type MachineReportBody,
  type RuntimeEvent,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { openAgentStateStore, type ReportStore, SESSION_AGENT_STATE } from '../db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { createFrameSink } from '../frame-sink'
import { createRuntimeEventOutbox } from '../runtime-event-outbox'
import { createAgentStateOwner } from './owner'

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
type StateReport = { type: 'sessionAgentState' } & MachineReportBody<'sessionAgentState'>

function daemonAt(dir: string, nowSeconds = 0) {
  const reports: ReportStore = testReportStore(dir)
  const outbox = createRuntimeEventOutbox(reports)
  const sent: Array<DaemonMessage | StateReport> = []
  /** Every report the store set, linked or not, and how many rows it wrote (POD-8033). */
  const set: MachineReportBody<'sessionAgentState'>[] = []
  let rowWrites = 0
  let linked = false
  // What a linked daemon's report sender would send of each stored state (POD-7725): the
  // sender itself is tested in machine-reports/sender.test.ts.
  const store = openAgentStateStore(reports.db, reports)
  const owner = createAgentStateOwner({
    store: {
      read: (sessionId) => store.read(sessionId),
      write: (sessionId, state, replayed) => {
        const body = store.write(sessionId, state, replayed)
        rowWrites += 1
        if (body) set.push(body)
        if (linked && body) sent.push({ type: 'sessionAgentState', ...body })
        return body
      },
    },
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
          ...(JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>),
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
      expect(reports.at(-1)).toMatchObject({ state: stored(d.owner.current(sessionId)!) })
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
    expect(waiting[0]!.state).toEqual(stored(d.owner.current(id)!))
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
    expect(second.waiting(id).at(-1)?.state).toEqual(stored(resumed!))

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
 * A POLL THAT SEES THE SAME THING AGAIN IS STORED, NOT REPORTED (POD-8033). A state that differs
 * from the one last reported only in `stateObservedAt`, `stateSource` and `stateConfidence` is
 * written to the row (the reducer folds from it) and reported once per
 * `AGENT_STATE_OBSERVATION_REFRESH_MS`. Every other change is reported at once. Time is the
 * events' own: the store decides from the observation times, never from a clock.
 */
describe('only a state worth telling the server is reported (POD-8033)', () => {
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

  it('stores 100 re-observations over 4 minutes and reports none of them after the first', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, working(0, 'poll', 0.7)))
    expect(d.set).toHaveLength(1)
    const issued = d.reports.issued()
    const writes = d.rowWrites()
    for (let i = 1; i <= 100; i += 1) d.sink(frame(id, again(i, i * 2_400)))
    // Every changed state is a row write; no report row was made for any of them.
    expect(d.rowWrites() - writes).toBeLessThanOrEqual(100)
    expect(d.rowWrites() - writes).toBeGreaterThan(0)
    expect(d.set).toHaveLength(1)
    expect(d.reports.issued()).toBe(issued)
    expect(d.waiting(id)).toHaveLength(1)
    // The row holds the newest observation; the waiting report still the first.
    expect(d.owner.current(id)?.stateObservedAt).toBe(atMs(240_000))
    expect(d.waiting(id)[0]!.state.stateObservedAt).toBe(atMs(0))
    d.close()
  })

  it('reports one refresh per gap with the newest observation, and a silent agent stays confirmed working', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, working(0, 'poll', 0.7)))
    const stepMs = 2_400
    const endMs = 30 * 60 * 1_000
    /** What the server holds at each moment: the reports, by the observation time they carry. */
    const told: Array<{ at: number; state: AgentRuntimeState }> = [
      { at: 0, state: d.set[0]!.state },
    ]
    for (let i = 1; i * stepMs <= endMs; i += 1) {
      const ms = i * stepMs
      const before = d.set.length
      d.sink(frame(id, again(i, ms)))
      if (d.set.length > before) {
        expect(d.set).toHaveLength(before + 1)
        const state = d.set.at(-1)!.state
        // The refresh carries the observation that made it, the newest.
        expect(state.stateObservedAt).toBe(atMs(ms))
        expect(ms - told.at(-1)!.at).toBeGreaterThanOrEqual(AGENT_STATE_OBSERVATION_REFRESH_MS)
        // The first observation at or past the gap, not a later one.
        expect(ms - told.at(-1)!.at).toBeLessThan(AGENT_STATE_OBSERVATION_REFRESH_MS + stepMs)
        told.push({ at: ms, state })
      }
    }
    // 0, then one per refresh gap through 30 minutes.
    expect(told.map((t) => t.at)).toEqual([
      0, 300_000, 600_000, 900_000, 1_200_000, 1_500_000, 1_800_000,
    ])
    // No runtime event moves `lastActiveAt` and `since` stands at the turn's start: only the
    // reported observation keeps the session confirmed working, every second of the 30 minutes.
    for (let ms = 0; ms <= endMs; ms += 1_000) {
      const state = told.filter((t) => t.at <= ms).at(-1)!.state
      expect(
        isAgentConfirmedComputing({ status: 'live', agentState: state }, T0 + ms),
        `confirmed at ${ms} ms`,
      ).toBe(true)
    }
    d.close()
  })

  it('reports a real change at once, also one millisecond after a stored observation, with the observation of that moment', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, channel({ kind: 'prompt_submitted' }, 0, 'classifier', 0.3)))
    expect(d.set).toHaveLength(1)

    const changes: Array<[string, Record<string, unknown>]> = [
      ['a need', { kind: 'needs_user', need: 'permission', summary: 'Run it?' }],
      ['idle', { kind: 'turn_completed', verdict: { kind: 'done' } }],
      ['a subagent', { kind: 'task_delta', delta: 1, agentId: 'a1' }],
    ]
    let ms = 10_000
    for (const [what, change] of changes) {
      // A higher-confidence observation of the same thing: stored, not reported.
      const before = d.set.length
      const sameAgain = d.owner.current(id)!
      d.sink(
        frame(
          id,
          stateChange(
            {
              kind: 'state_snapshot',
              state: {
                ...sameAgain,
                stateSource: 'hook',
                stateConfidence: 1,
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
      d.sink(frame(id, channel(change, ms + 1, 'hook', 1)))
      expect(d.set, what).toHaveLength(before + 1)
      const row = d.owner.current(id)!
      const waiting = d.waiting(id)
      // The row and its report, from one transaction.
      expect(waiting, what).toHaveLength(1)
      expect(waiting[0]!.state, what).toEqual(row)
      expect(waiting[0]!.state, what).toMatchObject({
        stateSource: 'hook',
        stateConfidence: 1,
        stateObservedAt: atMs(ms + 1),
      })
      ms += 10_000
    }
    expect(d.owner.current(id)).toMatchObject({ phase: 'idle', nativeSubagentCount: 1 })
    d.close()
  })

  it('keeps the 5 second rule on the stored observation, not the reported one', () => {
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

  it('after a restart folds from the stored row and decides from the saved reported state', () => {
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
    // The same phase observed again inside the gap: stored, and no report after the restart.
    second.sink(frame(id, working(20_000, 'poll', 0.7, 2)))
    second.sink(frame(id, working(30_000, 'hook', 1, 2)))
    expect(second.owner.current(id)?.stateObservedAt).toBe(atMs(30_000))
    expect(second.set).toEqual([])
    expect(second.reports.issued()).toBe(issued)
    // Past the gap from the saved reported state (0 s), the next observation is reported.
    second.sink(frame(id, working(300_000, 'hook', 1, 2)))
    expect(second.set).toHaveLength(1)
    expect(second.set[0]!.state.stateObservedAt).toBe(atMs(300_000))
    second.close()
  })

  it('a synthetic 10 minute working session: every stored state was a report before, five are now', () => {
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
    // Before POD-8033 every stored state set a report: the start, 89 observations, 3 changes.
    expect(d.rowWrites()).toBe(93)
    // Now: the start, the two subagent changes, one refresh 300 s after the last change (the
    // observation at 395.3 s), and the turn's end.
    expect(d.set.map((body) => body.state.stateObservedAt)).toEqual([
      atMs(0),
      atMs(60_000),
      atMs(90_000),
      atMs(395_300),
      atMs(600_000),
    ])
    d.close()
  })

  it('tells listeners of every stored state, reported or not', () => {
    const d = daemonAt(tempDir())
    const id = asSessionId(randomUUID())
    const heard: string[] = []
    d.owner.onChange((_, state) => heard.push(state.stateObservedAt ?? ''))
    d.sink(frame(id, turnStarted(1, at(0))))
    d.sink(frame(id, working(0, 'poll', 0.7)))
    d.sink(frame(id, working(2_000, 'hook', 1)))
    expect(d.set).toHaveLength(1)
    expect(heard).toEqual([atMs(0), atMs(2_000)])
    d.close()
  })
})
