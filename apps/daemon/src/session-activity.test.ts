/**
 * The keeper of each session's terminal activity (POD-7679), over a real daemon database with the
 * production kind declarations. The shell busy rule moved here from the server's terminal, with
 * its test names; the active and quiet judgement is new.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  type DaemonMessage,
  SESSION_ACTIVE_WINDOW_MS,
  SessionActivityReport,
  SHELL_BUSY_WINDOW_MS,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { machineReportsOf } from './db'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import {
  activityAfterSend,
  activityBeforeSend,
  createSessionActivityKeeper,
  type SessionActivityFacts,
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
  const original = kinds.sessionActivity.set
  ;(kinds.sessionActivity as { set: typeof original }).set = (body) => {
    set.push(SessionActivityReport.omit({ observedAt: true }).parse(body))
    return original(body)
  }
  return {
    dir,
    keeper,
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

  it('sets the value only when active or busy changes, with the times as they stand', () => {
    const d = daemon()
    d.keeper.bound(SHELL, 'shell') // a session new to the keeper starts quiet
    d.keeper.output(SHELL) // quiet → active
    vi.advanceTimersByTime(1_000)
    d.keeper.input(SHELL, 'human', bytes('x')) // nothing changes
    d.keeper.output(SHELL)
    expect(d.set).toHaveLength(2)
    d.keeper.input(SHELL, 'human', bytes('\r')) // busy
    const typedAt = new Date(Date.now()).toISOString()
    for (let i = 0; i < 100; i++) d.keeper.output(SHELL) // busy and active: nothing to set
    expect(d.set).toHaveLength(3)
    expect(d.last()).toEqual({
      sessionId: SHELL,
      active: true,
      busy: true,
      lastInputAt: typedAt,
      lastHumanInputAt: typedAt,
      lastOutputAt: new Date(START + 1_000).toISOString(),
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
