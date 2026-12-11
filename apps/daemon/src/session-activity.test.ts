/**
 * The keeper of each session's terminal activity (POD-7679), over a real daemon database with the
 * production kind declarations. The shell busy rule moved here from the server's terminal, with
 * its test names; the active and quiet judgement is new.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ObservedAgentState } from '@podium/harness'
import { asSessionId, CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS, recordOf } from '@podium/model'
import {
  type DaemonMessage,
  SESSION_ACTIVE_WINDOW_MS,
  SessionActivityReport,
  SHELL_BUSY_WINDOW_MS,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
import {
  type FakeReportServerState,
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import { MachineReportSender } from './machine-reports/sender'
import {
  activityAfterSend,
  activityBeforeSend,
  createSessionActivityKeeper,
  type SessionActivityFacts,
  TIMES_GAP_MS,
} from './session-activity'

const SHELL = asSessionId('activity-shell')
const AGENT = asSessionId('activity-agent')
const START = Date.parse('2026-12-03T10:00:00.000Z')
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(START)
})

afterEach(() => {
  vi.useRealTimers()
  releaseTestReportStores()
})

/** A daemon database and a keeper on its `sessionActivity` kind; `restart` opens both again. */
function daemon(dir = mkdtempSync(join(tmpdir(), 'podium-session-activity-'))) {
  const reports = testReportStore(dir)
  const { store, kinds } = machineReportsOf(reports)
  const keeper = createSessionActivityKeeper({ report: kinds.sessionActivity })
  /**
   * Every `sessionActivity` value set, in order (the waiting reports keep only the newest). The
   * keeper sets the facts; the store stamps `observedAt` (POD-8050).
   */
  const set: SessionActivityFacts[] = []
  /** How many report rows the sets stored (an unchanged value stores none). */
  const stored = { rows: 0 }
  const original = kinds.sessionActivity.set
  ;(kinds.sessionActivity as { set: typeof original }).set = (body, options) => {
    set.push(SessionActivityReport.omit({ observedAt: true }).parse(body))
    const seq = original(body, options)
    if (seq !== undefined) stored.rows += 1
    return seq
  }
  return {
    dir,
    keeper,
    store,
    stored,
    /** The kind itself, for a value set by hand. */
    report: kinds.sessionActivity,
    set,
    /** The newest value of each session, as it waits for the server (stamped `observedAt`). */
    waiting: () =>
      store
        .pending(100)
        .filter((row) => row.type === 'sessionActivity')
        .map((row) => JSON.parse(row.body) as SessionActivityReport),
    values: () => kinds.sessionActivity.values(),
    last: () => set.at(-1),
  }
}

describe('the shell busy rule, on the daemon', () => {
  it('shell is busy only while a submitted command runs, not on prompt-draw/echo', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    // The shell drawing its prompt (output with no command submitted) is idle.
    d.keeper.output(SHELL)
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
    // A keystroke that isn't Enter (and its echo) also stays idle.
    d.keeper.input(SHELL, 'human', bytes('l'))
    d.keeper.output(SHELL)
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
    // Submitting a line (Enter) starts a command → busy, even before output.
    d.keeper.input(SHELL, 'human', bytes('s\r'))
    expect(d.keeper.current(SHELL)?.busy).toBe(true)
    d.keeper.output(SHELL) // command output keeps it busy
    expect(d.keeper.current(SHELL)?.busy).toBe(true)
  })

  it('a running command ends 4 s after its last output; every output keeps it busy', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    d.keeper.input(SHELL, 'human', bytes('make\n'))
    vi.advanceTimersByTime(SHELL_BUSY_WINDOW_MS - 1_000)
    d.keeper.output(SHELL)
    vi.advanceTimersByTime(SHELL_BUSY_WINDOW_MS - 1_000)
    expect(d.keeper.current(SHELL)?.busy).toBe(true)
    vi.advanceTimersByTime(1_000)
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
    // Output after the command ended does not make it busy again.
    d.keeper.output(SHELL)
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
  })

  it('the end of the terminal ends a running command', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    d.keeper.input(SHELL, 'human', bytes('sleep 100\r'))
    d.keeper.terminalEnded(SHELL)
    expect(d.last()).toMatchObject({ busy: false, active: true })
    d.keeper.output(SHELL)
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
  })

  it('only a person submits a command line: a send typed by the server does not', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    d.keeper.input(SHELL, 'controller', bytes('ls\r'))
    d.keeper.input(SHELL, 'mail', bytes('ls\r'))
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
  })

  it('a session that is not a shell is never busy', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.input(AGENT, 'human', bytes('hello\r'))
    d.keeper.output(AGENT)
    expect(d.keeper.current(AGENT)?.busy).toBe(false)
  })
})

describe('active and quiet, and when the value is set', () => {
  it('active from the first input or output until 30 s pass without either', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.output(AGENT)
    expect(d.keeper.current(AGENT)?.active).toBe(true)
    vi.advanceTimersByTime(SESSION_ACTIVE_WINDOW_MS - 1)
    d.keeper.input(AGENT, 'mail')
    vi.advanceTimersByTime(SESSION_ACTIVE_WINDOW_MS - 1)
    expect(d.keeper.current(AGENT)?.active).toBe(true)
    vi.advanceTimersByTime(1)
    expect(d.keeper.current(AGENT)?.active).toBe(false)
  })

  it('sets the value at once when active or busy changes or a line is submitted; moved times wait', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell') // a session new to the keeper starts quiet
    d.keeper.output(SHELL) // quiet → active
    vi.advanceTimersByTime(1_000)
    d.keeper.input(SHELL, 'human', bytes('x')) // nothing changes
    d.keeper.output(SHELL)
    expect(d.set).toHaveLength(2)
    d.keeper.input(SHELL, 'human', bytes('\r')) // busy, and a submit
    const typedAt = new Date(Date.now()).toISOString()
    for (let i = 0; i < 100; i++) d.keeper.output(SHELL) // busy and active: times wait
    expect(d.set).toHaveLength(3)
    expect(d.last()).toEqual({
      sessionId: SHELL,
      active: true,
      busy: true,
      lastInputAt: typedAt,
      lastHumanInputAt: typedAt,
      lastOutputAt: new Date(START + 1_000).toISOString(),
      activityAt: null,
      submittedAt: typedAt,
      personSubmittedAt: typedAt,
    })
    vi.advanceTimersByTime(SHELL_BUSY_WINDOW_MS) // not busy
    vi.advanceTimersByTime(SESSION_ACTIVE_WINDOW_MS) // quiet
    expect(d.set.map((v) => [v.active, v.busy])).toEqual([
      [false, false],
      [true, false],
      [true, true],
      [true, false],
      [false, false],
    ])
    // Only the newest value of the session waits for the server.
    expect(d.waiting()).toEqual([{ ...d.last(), observedAt: expect.any(String) }])
  })

  it('an input is set before the session gets it: the call returns with the value stored', () => {
    const d = daemon()
    d.keeper.input(AGENT, 'human', bytes('go\r'))
    expect(d.waiting()).toEqual([
      expect.objectContaining({
        sessionId: AGENT,
        active: true,
        lastHumanInputAt: expect.any(String),
      }),
    ])
  })

  it('a person is responsible for input of origin human or controller, not for mail or a wake', () => {
    const d = daemon()
    d.keeper.input(AGENT, 'mail')
    expect(d.keeper.current(AGENT)).toMatchObject({ lastHumanInputAt: null })
    vi.advanceTimersByTime(1_000)
    d.keeper.input(AGENT, 'controller')
    const at = new Date(Date.now()).toISOString()
    vi.advanceTimersByTime(1_000)
    d.keeper.input(AGENT, 'auto_continue')
    expect(d.keeper.current(AGENT)).toMatchObject({
      lastHumanInputAt: at,
      lastInputAt: new Date(Date.now()).toISOString(),
      lastOutputAt: null,
    })
  })

  it('the decider reads the real times only: a session never typed into has no input time', () => {
    const d = daemon()
    d.keeper.output(AGENT)
    expect(d.keeper.times(AGENT)).toEqual({ lastInputAtMs: undefined, lastOutputAtMs: START })
  })
})

describe('restart and the end of a session', () => {
  it('a session new to the keeper binds quiet; a bind it already holds sets nothing', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    expect(d.waiting()).toEqual([
      {
        sessionId: SHELL,
        active: false,
        busy: false,
        lastInputAt: null,
        lastHumanInputAt: null,
        lastOutputAt: null,
        activityAt: null,
        submittedAt: null,
        personSubmittedAt: null,
        observedAt: expect.any(String),
      },
    ])
    d.keeper.input(SHELL, 'human', bytes('ls\r'))
    d.keeper.bound(SHELL, 'shell') // a reattach
    expect(d.last()).toMatchObject({ busy: true })
    expect(d.set).toHaveLength(2)
  })

  it('a restart takes each session from the value last set, and judges a stale busy again', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    d.keeper.input(SHELL, 'human', bytes('top\r'))
    d.keeper.close()
    // The daemon is down longer than both windows.
    vi.advanceTimersByTime(60_000)
    const after = daemon(d.dir)
    expect(after.keeper.current(SHELL)).toMatchObject({ active: true, busy: true })
    expect(after.keeper.times(SHELL).lastInputAtMs).toBe(START)
    vi.advanceTimersByTime(0)
    expect(after.keeper.current(SHELL)).toMatchObject({ active: false, busy: false })
    expect(after.last()).toMatchObject({ active: false, busy: false })
  })

  it('drops a session that ended: its value is removed, so a new epoch does not report it', () => {
    const d = daemon()
    d.keeper.input(SHELL, 'human', bytes('x'))
    d.keeper.input(AGENT, 'human', bytes('y'))
    d.keeper.drop(SHELL)
    expect(d.keeper.current(SHELL)).toBeUndefined()
    expect(d.values().map((v) => v.sessionId)).toEqual([AGENT])
  })

  it('forgets at start the sessions it no longer holds', () => {
    const d = daemon()
    d.keeper.input(SHELL, 'human', bytes('x'))
    d.keeper.input(AGENT, 'human', bytes('y'))
    d.keeper.retain(new Set([AGENT]))
    expect(d.keeper.current(SHELL)).toBeUndefined()
    expect(d.values().map((v) => v.sessionId)).toEqual([AGENT])
  })
})

// POD-3995 THING TWO, moved from the server (POD-7679): a contract session is never typed into,
// so a turn the daemon starts is its input, and the send's origin says whether a person is
// responsible for it.
describe('contract input recency (POD-3995)', () => {
  const turnStarted = (
    sessionId: string,
    origin: 'human' | 'system',
    provenance: 'live' | 'replay' = 'live',
  ): DaemonMessage =>
    ({
      type: 'runtimeEvent',
      deliveryId: `turn-${origin}`,
      sessionId,
      event: {
        t: 'turn',
        ev: { ev: 'started', turnEpoch: 1, origin },
        at: new Date(Date.now()).toISOString(),
        provenance,
        cursor: { segmentId: 'recency-segment', components: { seq: 1 } },
        observerGeneration: 1,
        turnEpoch: 1,
      },
    }) as unknown as DaemonMessage

  it('a human-origin turn/started advances last-input AND last-user-input recency', () => {
    const d = daemon()
    activityBeforeSend(d.keeper, turnStarted(AGENT, 'human'))
    const at = new Date(START).toISOString()
    expect(d.waiting()).toEqual([
      expect.objectContaining({ lastInputAt: at, lastHumanInputAt: at, active: true }),
    ])
  })

  it('a system-origin turn/started advances last-input but NOT last-user-input', () => {
    const d = daemon()
    activityBeforeSend(d.keeper, turnStarted(AGENT, 'human'))
    vi.advanceTimersByTime(10_000)
    activityBeforeSend(d.keeper, turnStarted(AGENT, 'system'))
    expect(d.keeper.current(AGENT)).toMatchObject({
      lastInputAt: new Date(START + 10_000).toISOString(),
      lastHumanInputAt: new Date(START).toISOString(),
    })
  })

  it('a replayed turn is no input, and an exit drops the session', () => {
    const d = daemon()
    activityBeforeSend(d.keeper, turnStarted(AGENT, 'human', 'replay'))
    expect(d.keeper.current(AGENT)).toBeUndefined()
    activityBeforeSend(d.keeper, turnStarted(AGENT, 'human'))
    activityAfterSend(d.keeper, { type: 'agentExit', sessionId: AGENT, code: 0 } as DaemonMessage)
    expect(d.keeper.current(AGENT)).toBeUndefined()
    expect(d.values()).toEqual([])
  })
})

describe('observedAt, stamped by the value store (POD-8050)', () => {
  const facts = (busy: boolean): SessionActivityFacts => ({
    sessionId: SHELL,
    active: true,
    busy,
    lastInputAt: null,
    lastHumanInputAt: null,
    lastOutputAt: null,
    activityAt: null,
    submittedAt: null,
    personSubmittedAt: null,
  })
  const observedAt = (d: ReturnType<typeof daemon>): string | undefined =>
    d.values().find((value) => value.sessionId === SHELL)?.observedAt

  it('stamps a changed value with the time, and an unchanged one stores nothing', () => {
    const d = daemon()
    expect(d.report.set(facts(true))).toBeTypeOf('number')
    expect(observedAt(d)).toBe(new Date(START).toISOString())
    vi.advanceTimersByTime(5_000)
    expect(d.report.set(facts(true))).toBeUndefined()
    expect(observedAt(d)).toBe(new Date(START).toISOString())
    expect(d.waiting().map((value) => value.observedAt)).toEqual([new Date(START).toISOString()])
  })

  it('(6b) rises strictly when the clock steps back ten minutes, so every flip is saved', () => {
    const d = daemon()
    d.report.set(facts(true))
    const first = Date.parse(observedAt(d)!)
    vi.setSystemTime(START - 10 * 60_000)
    d.report.set(facts(false))
    const second = Date.parse(observedAt(d)!)
    d.report.set(facts(true))
    const third = Date.parse(observedAt(d)!)
    expect(second).toBe(first + 1)
    expect(third).toBe(second + 1)
    // The clock catches up: the time is the clock's again.
    vi.setSystemTime(START + 60_000)
    d.report.set(facts(false))
    expect(Date.parse(observedAt(d)!)).toBe(START + 60_000)
  })

  it('(6c) rises across a daemon restart, read from the value last stored', () => {
    const d = daemon()
    d.report.set(facts(true))
    const before = Date.parse(observedAt(d)!)
    releaseTestReportStores()
    vi.setSystemTime(START - 60_000)
    const after = daemon(d.dir)
    after.report.set(facts(false))
    expect(Date.parse(observedAt(after)!)).toBe(before + 1)
  })
})

// ---------------------------------------------------------------------------------------------
// POD-8054: the fine activity time, the submit times and the two throttles. Numbers in
// parentheses are the points of the POD-8054 acceptance list.
// ---------------------------------------------------------------------------------------------

const iso = (ms: number) => new Date(ms).toISOString()

/** A stored agent state of `phase`, observed at `at`. */
function observedState(phase: ObservedAgentState['phase'], at: string): ObservedAgentState {
  return {
    phase,
    since: iso(START),
    nativeSubagentCount: 0,
    stateSource: 'poll',
    stateConfidence: 0.7,
    stateObservedAt: at,
  } as ObservedAgentState
}

/** A runtime event frame of `t` at `at`, as the daemon sends it. */
function runtimeEvent(sessionId: string, t: string, at: string): DaemonMessage {
  return {
    type: 'runtimeEvent',
    sessionId,
    deliveryId: `${t}-${at}`,
    event: { t, at },
  } as unknown as DaemonMessage
}

/** A live turn the daemon starts, of `origin`. */
function turnStartedNow(sessionId: string, origin: string): DaemonMessage {
  return {
    type: 'runtimeEvent',
    deliveryId: `turn-${origin}-${Date.now()}`,
    sessionId,
    event: {
      t: 'turn',
      ev: { ev: 'started', turnEpoch: 1, origin },
      at: iso(Date.now()),
      provenance: 'live',
      cursor: { segmentId: 'activity-segment', components: { seq: 1 } },
      observerGeneration: 1,
      turnEpoch: 1,
    },
  } as unknown as DaemonMessage
}

describe('the declaration and the at-once mark (POD-8054)', () => {
  it("(1) the daemon kind's options are the declaration's source", () => {
    const d = daemon()
    const source = recordOf('session').liveReadings['session.activity'].source
    expect(source).toEqual({
      report: 'sessionActivity',
      minGapMs: 60_000,
      atOnce: ['busy', 'active', 'submittedAt', 'personSubmittedAt'],
    })
    const declared = d.store.declared().get('sessionActivity')
    expect(declared?.minGapMs).toBe(source.minGapMs)
    expect(declared?.atOnce).toEqual(source.atOnce)
    expect(TIMES_GAP_MS).toBe(source.minGapMs)
  })

  it('marks a value whose flag or submit changed; a time-only value replacing a marked one keeps the mark', () => {
    const d = daemon()
    const facts = (over: Partial<SessionActivityFacts>): SessionActivityFacts => ({
      sessionId: SHELL,
      active: true,
      busy: false,
      lastInputAt: null,
      lastHumanInputAt: null,
      lastOutputAt: null,
      activityAt: null,
      submittedAt: null,
      personSubmittedAt: null,
      ...over,
    })
    const mark = () => d.store.pending(100).find((row) => row.type === 'sessionActivity')?.mark
    d.report.set(facts({})) // nothing stored yet: at once
    expect(mark()).toBe('at-once')
    d.store.saved(d.store.position().epoch, d.store.position().issued, [])
    d.report.set(facts({ lastOutputAt: iso(START + 1) })) // a time only
    expect(mark()).toBeUndefined()
    d.report.set(facts({ lastOutputAt: iso(START + 1), submittedAt: iso(START + 2) }))
    expect(mark()).toBe('at-once')
    d.report.set(facts({ lastOutputAt: iso(START + 3), submittedAt: iso(START + 2) }))
    expect(mark()).toBe('at-once')
    expect(d.store.pending(100)).toHaveLength(1)
  })
})

describe('the fine activity time (POD-8054, 4)', () => {
  it('an idle agent whose terminal redraws every second keeps its activity time', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.sent(runtimeEvent(AGENT, 'item', iso(START)))
    for (let i = 0; i < 120; i++) {
      vi.advanceTimersByTime(1_000)
      d.keeper.output(AGENT)
      d.keeper.observed(AGENT, observedState('idle', iso(Date.now())), false)
    }
    expect(d.keeper.current(AGENT)?.activityAt).toBe(iso(START))
    expect(d.keeper.current(AGENT)?.lastOutputAt).toBe(iso(Date.now()))
  })

  it('a silently working agent that is observed moves it; a replayed state does not', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.observed(AGENT, observedState('working', iso(START + 5_000)), false)
    expect(d.keeper.current(AGENT)?.activityAt).toBe(iso(START + 5_000))
    d.keeper.observed(AGENT, observedState('working', iso(START + 9_000)), true)
    expect(d.keeper.current(AGENT)?.activityAt).toBe(iso(START + 5_000))
    // An older time never moves it back.
    d.keeper.activity(AGENT, START)
    expect(d.keeper.current(AGENT)?.activityAt).toBe(iso(START + 5_000))
  })

  it('a runtime event moves it to the event time, cut to whole seconds (POD-8055)', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.sent(runtimeEvent(AGENT, 'item', '2026-12-03T10:00:05.750Z'))
    expect(d.keeper.current(AGENT)?.activityAt).toBe('2026-12-03T10:00:05.000Z')
  })

  it('metadata, transcript resets, frames that are no runtime event and bad times move nothing', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.sent(runtimeEvent(AGENT, 'metadata', '2026-12-03T10:00:05.000Z'))
    d.keeper.sent(runtimeEvent(AGENT, 'transcript-reset', '2026-12-03T10:00:06.000Z'))
    d.keeper.sent({ type: 'agentExit', sessionId: AGENT, code: 0 } as DaemonMessage)
    d.keeper.sent(runtimeEvent(AGENT, 'item', 'not a time'))
    expect(d.keeper.current(AGENT)?.activityAt).toBeNull()
  })

  it('a live compacting agent moves it; idle, waiting and unobserved states do not', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    for (const phase of ['idle', 'needs_user', 'unknown', 'errored', 'ended'] as const)
      d.keeper.observed(AGENT, observedState(phase, '2026-12-03T10:00:05.000Z'), false)
    const { stateObservedAt: _at, ...unobserved } = observedState(
      'working',
      '2026-12-03T10:00:07.000Z',
    )
    d.keeper.observed(AGENT, unobserved as ObservedAgentState, false)
    expect(d.keeper.current(AGENT)?.activityAt).toBeNull()
    d.keeper.observed(AGENT, observedState('compacting', '2026-12-03T10:00:09.500Z'), false)
    expect(d.keeper.current(AGENT)?.activityAt).toBe('2026-12-03T10:00:09.000Z')
  })

  it('its smallest gap is at most half the age a working agent stays confirmed for (POD-8055)', () => {
    // An agent observed working sets the reading at most once per gap; the confirmed-working
    // predicate reads that time, so it must not age out between two values.
    expect(TIMES_GAP_MS).toBe(60_000)
    expect(TIMES_GAP_MS).toBeLessThanOrEqual(CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS / 2)
  })

  it("a shell's output moves it only while busy", () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell')
    d.keeper.output(SHELL) // the prompt
    expect(d.keeper.current(SHELL)?.activityAt).toBeNull()
    d.keeper.input(SHELL, 'human', bytes('make\r'))
    vi.advanceTimersByTime(1_000)
    d.keeper.output(SHELL)
    expect(d.keeper.current(SHELL)?.activityAt).toBe(iso(START + 1_000))
    vi.advanceTimersByTime(SHELL_BUSY_WINDOW_MS)
    expect(d.keeper.current(SHELL)?.busy).toBe(false)
    d.keeper.output(SHELL)
    expect(d.keeper.current(SHELL)?.activityAt).toBe(iso(START + 1_000))
  })

  it('a session the keeper does not hold is not created by an activity time', () => {
    const d = daemon()
    d.keeper.activity(AGENT, START)
    expect(d.keeper.current(AGENT)).toBeUndefined()
    expect(d.set).toEqual([])
  })
})

describe('submits (POD-8054, 5)', () => {
  it('a line typed into an agent is a submit; a keystroke without CR or LF is not', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.input(AGENT, 'human', bytes('h'))
    expect(d.keeper.current(AGENT)).toMatchObject({ submittedAt: null, personSubmittedAt: null })
    vi.advanceTimersByTime(1_000)
    const sets = d.set.length
    d.keeper.input(AGENT, 'human', bytes('i')) // already active: waits
    expect(d.set).toHaveLength(sets)
    d.keeper.input(AGENT, 'human', bytes('\r'))
    expect(d.set).toHaveLength(sets + 1)
    expect(d.last()).toMatchObject({
      submittedAt: iso(START + 1_000),
      personSubmittedAt: iso(START + 1_000),
    })
  })

  it("the turn a typed line opens is that line's submit; a delivered message is a submit of no person", () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.input(AGENT, 'human', bytes('fix it\r'))
    const sets = d.set.length
    vi.advanceTimersByTime(800)
    activityBeforeSend(d.keeper, turnStartedNow(AGENT, 'human'))
    expect(d.set).toHaveLength(sets)
    expect(d.keeper.current(AGENT)).toMatchObject({ submittedAt: iso(START) })
    vi.advanceTimersByTime(60_000)
    activityBeforeSend(d.keeper, turnStartedNow(AGENT, 'mail'))
    expect(d.last()).toMatchObject({
      submittedAt: iso(START + 60_800),
      personSubmittedAt: iso(START),
    })
  })
})

describe('time-only values (POD-8054, 3)', () => {
  it('ten minutes of output every second: at most 11 sets and 11 stored rows, the last times within 60 s', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    const sets = d.set.length
    const rows = d.stored.rows
    for (let second = 0; second < 600; second++) {
      d.keeper.output(AGENT)
      vi.advanceTimersByTime(1_000)
    }
    // 600 output batches; one set at the flip to active, then one per gap.
    expect(d.set.length - sets).toBeLessThanOrEqual(11)
    expect(d.stored.rows - rows).toBeLessThanOrEqual(11)
    expect(d.last()?.lastOutputAt).toBe(iso(START + 599_000))
    // A drop sets the unsent times at once, marked.
    d.keeper.output(AGENT)
    d.keeper.drop(AGENT)
    expect(d.last()?.lastOutputAt).toBe(iso(START + 600_000))
    expect(d.store.pending(100).find((row) => row.type === 'sessionActivity')?.mark).toBe('at-once')
    expect(d.values()).toEqual([])
  })

  it('a time that moves after a quiet gap is set at once; the next within the gap waits for it', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    vi.advanceTimersByTime(TIMES_GAP_MS)
    d.keeper.activity(AGENT, Date.now())
    expect(d.last()?.activityAt).toBe(iso(START + TIMES_GAP_MS))
    const sets = d.set.length
    vi.advanceTimersByTime(1_000)
    d.keeper.activity(AGENT, Date.now())
    expect(d.set).toHaveLength(sets)
    vi.advanceTimersByTime(TIMES_GAP_MS - 1_001)
    expect(d.set).toHaveLength(sets)
    vi.advanceTimersByTime(1)
    expect(d.set).toHaveLength(sets + 1)
    expect(d.last()?.activityAt).toBe(iso(START + TIMES_GAP_MS + 1_000))
  })
})

describe('restart (POD-8054, 7)', () => {
  it('seeds from the stored value: unsent times are lost, a submit is not, the next change is set', () => {
    const d = daemon()
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.input(AGENT, 'human', bytes('go\r'))
    vi.advanceTimersByTime(1_000)
    d.keeper.activity(AGENT, Date.now()) // waits for its gap
    d.keeper.close()
    const after = daemon(d.dir)
    expect(after.keeper.current(AGENT)).toMatchObject({
      submittedAt: iso(START),
      personSubmittedAt: iso(START),
      activityAt: null,
    })
    after.keeper.activity(AGENT, Date.now())
    expect(after.last()).toMatchObject({ activityAt: iso(START + 1_000), submittedAt: iso(START) })
  })
})

/** A daemon whose activity goes through the real sender to a fake server. */
function linked(server: FakeReportServerState, dir?: string) {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'podium-session-activity-linked-'))
  const reports = testReportStore(at)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const keeper = createSessionActivityKeeper({ report: kinds.sessionActivity })
  const d = {
    dir: at,
    reports,
    store,
    keeper,
    up: true,
    frames: sent,
    /** The sessionActivity reports the server saved, in order. */
    saved: () =>
      sent.filter((f) => f.type === 'sessionActivity') as unknown as SessionActivityReport[],
    sender: undefined as unknown as MachineReportSender,
  }
  d.sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: loopbackReportServer(server, sent, () => d.sender),
    linked: () => d.up,
  })
  return d
}

async function settle(d: ReturnType<typeof linked>): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await d.sender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('through the sender (POD-8054)', () => {
  it('(2) a busy flip and a submit reach the server in the next batch 1 ms after a time-only value went out', async () => {
    const d = linked(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    const of = (sessionId: string) => d.saved().filter((v) => v.sessionId === sessionId)
    /** Output every 10 s for one gap: the session stays active, its trailing value goes out. */
    const workOneGap = async (sessionId: typeof SHELL) => {
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(10_000)
        d.keeper.output(sessionId)
      }
      await settle(d)
    }
    d.keeper.bound(SHELL, 'shell')
    d.keeper.output(SHELL)
    await settle(d)
    const start = Date.now()
    await workOneGap(SHELL)
    // The value of the gap went out: active as before, only its times moved.
    expect(of(SHELL).at(-1)).toMatchObject({
      active: true,
      busy: false,
      lastOutputAt: iso(start + 50_000),
    })
    const timeOnly = of(SHELL).length
    await vi.advanceTimersByTimeAsync(1)
    d.keeper.input(SHELL, 'human', bytes('make\r')) // busy and a submit
    await settle(d)
    expect(of(SHELL)).toHaveLength(timeOnly + 1)
    expect(of(SHELL).at(-1)).toMatchObject({ busy: true, submittedAt: iso(Date.now()) })

    // An agent: a keystroke 1 ms after its time-only value is not sent; the Enter is.
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.output(AGENT)
    await settle(d)
    await workOneGap(AGENT)
    const agentTimeOnly = of(AGENT).length
    await vi.advanceTimersByTimeAsync(1)
    d.keeper.input(AGENT, 'human', bytes('x'))
    await settle(d)
    expect(of(AGENT)).toHaveLength(agentTimeOnly)
    d.keeper.input(AGENT, 'human', bytes('\r'))
    await settle(d)
    expect(of(AGENT)).toHaveLength(agentTimeOnly + 1)
    expect(of(AGENT).at(-1)).toMatchObject({ personSubmittedAt: iso(Date.now()) })
    // A flip of active: the session goes quiet 30 s after its last input, inside the gap.
    await vi.advanceTimersByTimeAsync(SESSION_ACTIVE_WINDOW_MS)
    await settle(d)
    expect(of(AGENT).at(-1)).toMatchObject({ active: false })
  })

  it('(8) ten minutes offline while a session works: the same epoch sends the one newest value once', async () => {
    const server = fakeReportServerState()
    const d = linked(server)
    d.sender.linkUp()
    await settle(d)
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.output(AGENT)
    await settle(d)
    const epoch = server.epoch
    const from = d.frames.length
    d.sender.linkDown()
    d.up = false
    for (let second = 5; second <= 600; second += 5) {
      await vi.advanceTimersByTimeAsync(5_000)
      d.keeper.output(AGENT)
      d.keeper.observed(AGENT, observedState('working', iso(Date.now())), false)
    }
    expect(d.store.pending(100).filter((row) => row.type === 'sessionActivity')).toHaveLength(1)
    const newest = d.keeper.current(AGENT)
    d.up = true
    d.sender.linkUp()
    await settle(d)
    expect(server.epoch).toBe(epoch)
    const items = d.frames.slice(from).flatMap((f) => (f.type === 'machineReports' ? f.items : []))
    expect(items).toHaveLength(1)
    expect(items[0]).not.toHaveProperty('restated')
    expect(items[0]?.body).toMatchObject({ sessionId: AGENT })
    // The newest value set while offline: at most one gap of movement not yet set.
    const body = items[0]?.body as SessionActivityReport
    expect(Date.parse(newest!.activityAt!) - Date.parse(body.activityAt!)).toBeLessThanOrEqual(
      TIMES_GAP_MS,
    )
    const saved = d.saved().length
    d.sender.linkDown()
    d.sender.linkUp()
    await settle(d)
    expect(d.saved()).toHaveLength(saved)
  })

  it('(10) an agent working ten minutes with one person message: the rows and reports it costs', async () => {
    const d = linked(fakeReportServerState())
    d.sender.linkUp()
    await settle(d)
    let stored = 0
    const count = d.store.reports.onStored((type) => {
      if (type === 'sessionActivity') stored += 1
    })
    d.keeper.bound(AGENT, 'claude-code')
    for (let second = 0; second < 600; second++) {
      // The agent's terminal redraws every second; it is observed working every 5 s and sends a
      // runtime event every 10 s.
      d.keeper.output(AGENT)
      if (second % 5 === 0)
        d.keeper.observed(AGENT, observedState('working', iso(Date.now())), false)
      if (second % 10 === 0) d.keeper.sent(runtimeEvent(AGENT, 'item', iso(Date.now())))
      if (second === 300) activityBeforeSend(d.keeper, turnStartedNow(AGENT, 'human'))
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(d)
    }
    count()
    const saved = d.saved()
    // One bind, one flip to active, one submit, one value per gap; the bind's row is replaced by
    // the flip's before it goes.
    expect(stored).toBeLessThanOrEqual(13)
    expect(saved.length).toBeLessThanOrEqual(stored)
    expect(saved.filter((v) => v.submittedAt !== null).map((v) => v.submittedAt)).toContain(
      iso(START + 300_000),
    )
    console.info(`POD-8054 (10): ${stored} sessionActivity rows stored, ${saved.length} saved`)
  })

  it('(7) a daemon restart reports the next change and restates nothing it already set', async () => {
    const server = fakeReportServerState()
    const d = linked(server)
    d.sender.linkUp()
    await settle(d)
    d.keeper.bound(AGENT, 'claude-code')
    d.keeper.input(AGENT, 'human', bytes('go\r'))
    await settle(d)
    const saved = d.saved().length
    d.keeper.close()
    d.sender.close()
    closeTestReportStore(d.reports)
    const again = linked(server, d.dir)
    again.sender.linkUp()
    await settle(again)
    expect(again.saved()).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    again.keeper.activity(AGENT, Date.now())
    await settle(again)
    expect(again.saved()).toHaveLength(1)
    expect(again.saved()[0]).toMatchObject({
      submittedAt: iso(START),
      activityAt: iso(START + 1_000),
    })
    expect(saved).toBeGreaterThan(0)
  })
})
