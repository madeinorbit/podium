/**
 * WHAT A SESSION'S AGENT DOES NOW ON A CLIENT APP (POD-9450): the activity feed while it runs, its
 * record once it stopped, the kept value marked as old without a connection. One running session
 * `S` on machine `M`, whose record says it is idle: whoever reads the record of a running session
 * shows it as Idle, which is the mistake each case would show.
 */
import '@podium/client-graph/synced-models'
import { feedAgent } from '@podium/client-core/demo'
import type { ActivityFeedFrame, CachedLiveReading } from '@podium/client-core/live'
import type { AgentState } from '@podium/model'
import type { ActivityFeedEntry, MachineConditionPayload } from '@podium/protocol'
import { autorun, computed, runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fullDevice } from './full-device-fixture'
import { liveFixture } from './live-fixture'
import type { SessionModel } from './models'
import { MobxPool } from './pool'
import { sessionRow } from './session-row'

const T0 = Date.parse('2026-12-29T09:00:00.000Z')
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()
const NOW = T0 + 60 * 60_000

const working: AgentState = { state: 'working', since: iso(10), turnStartedAt: iso(10) }
const idle: AgentState = { state: 'idle', since: iso(20), outcome: 'done', turnFinishedAt: iso(20) }
const blocked: AgentState = { state: 'blocked', since: iso(20), need: { kind: 'permission' } }
const failed: AgentState = {
  state: 'error',
  since: iso(20),
  error: { class: 'rate_limit', retryable: true },
  turnFinishedAt: iso(20),
}

const entry = (agent: AgentState | null, over: Partial<ActivityFeedEntry> = {}) => ({
  id: 'S',
  activityAt: iso(48),
  busy: false,
  live: true,
  agent: agent && feedAgent(agent),
  ...over,
})
const record = (over: Record<string, unknown> = {}) => ({
  sessionId: 'S',
  title: 'S',
  cwd: '/repo',
  machineId: 'M',
  agentKind: 'claude-code',
  status: 'live',
  archived: false,
  createdAt: iso(0),
  activityAt: iso(0),
  // As the row source joins it: the record's own state, in the new form.
  agentState: idle,
  ...over,
})
/** What the disk cache kept of `S` when the app last ran. */
const kept = (agent: AgentState): CachedLiveReading[] => [
  {
    topic: 'session.agentState',
    id: 'S',
    value: Object.freeze(feedAgent(agent)),
    observedAt: T0 + 48 * 60_000,
  },
  {
    topic: 'session.activity',
    id: 'S',
    value: Object.freeze({
      busy: false,
      active: false,
      lastInputAt: null,
      lastOutputAt: null,
      activityAt: iso(48),
    }),
    observedAt: T0 + 48 * 60_000,
  },
]

const pools: MobxPool[] = []
afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose()
  vi.useRealTimers()
})

function world(options: { session?: object | null; kept?: CachedLiveReading[]; online?: boolean }) {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: NOW }))
  pools.push(pool)
  const fixture = liveFixture(pool, () => NOW)
  if (options.kept) fixture.live.seedCachedReadings(options.kept)
  const put = (...rows: { kind: string; id: string; value: unknown }[]) =>
    pool.apply({ type: 'update', rows: rows as never })
  if (options.session !== null)
    put({ kind: 'session', id: 'S', value: options.session ?? record() })
  if (options.online !== undefined) fixture.online('M', options.online)
  const feed = (...frames: ActivityFeedFrame[]) =>
    runInAction(() => fixture.live.applyActivityFeed(frames))
  const session = () => pool.sessionObject('S') as SessionModel
  const condition = (value: Partial<MachineConditionPayload>) =>
    fixture.condition('M', value as MachineConditionPayload)
  return { pool, put, feed, session, condition, live: fixture.live }
}
const snapshot = (...entries: ActivityFeedEntry[]): ActivityFeedFrame => ({
  kind: 'snapshot',
  entries,
})
const update = (...changed: ActivityFeedEntry[]): ActivityFeedFrame => ({
  kind: 'update',
  changed,
  removed: [],
})

describe('the seven cases', () => {
  it('running, its entry live: works now', () => {
    const { feed, session } = world({ online: true })
    feed(snapshot(entry(working)))
    expect(session().standing).toEqual({ word: 'working', stale: false })
    expect(session().agentNow).toMatchObject({ state: working, live: true })
  })

  it('running, its entry not live: was working', () => {
    // The app still thinks the machine online: the feed knows better.
    const { feed, session } = world({ online: true })
    feed(snapshot(entry(working, { live: false })))
    expect(session().standing).toEqual({ word: 'working', stale: true })
  })

  it('running, no entry yet, a kept value: was working', () => {
    const { session } = world({ kept: kept(working), online: true })
    expect(session().standing).toEqual({ word: 'working', stale: true })
  })

  it('running, no entry and nothing kept: unknown, never the record’s Idle', () => {
    for (const online of [true, false, undefined]) {
      const { session } = world({ online })
      expect(session().standing).toEqual({ word: 'unknown', stale: false })
    }
  })

  it('running, no entry, an open request: needs you', () => {
    const { pool, session } = world({ online: true })
    const ask = { id: 'ask', sessionId: 'S', kind: 'question', status: 'asked', askedAt: iso(30) }
    pool.sources.register(['noticeSession'], {
      read: () => ({ interactions: ['ask'] }),
      dispose() {},
    } as never)
    runInAction(() => pool.tables.pendingInteraction.set('ask', ask as never))
    expect(session().standing).toEqual({ word: 'needs-you', stale: false })
  })

  it('parked, an old entry still kept: the record speaks', () => {
    for (const [own, word] of [
      [idle, 'idle'],
      [failed, 'error'],
    ] as const) {
      const { session } = world({
        session: record({ status: 'hibernated', agentState: own }),
        kept: kept(blocked),
      })
      expect(session().standing).toEqual({ word, stale: false })
      expect(session().agentNow).toEqual({ state: own, live: false })
    }
  })

  it('an entry before its record: no error, and it counts once the record arrives', () => {
    const { put, feed, session } = world({ session: null, online: true })
    feed(snapshot(entry(working)))
    expect(session().exists).toBe(false)
    put({ kind: 'session', id: 'S', value: record() })
    expect(session().standing).toEqual({ word: 'working', stale: false })
  })
})

describe('an app opened again without a connection', () => {
  it('was working with its time, Idle, Needs you and Error, as each was when it was last heard', () => {
    vi.useFakeTimers({ now: NOW })
    const label = (agent: AgentState) => world({ kept: kept(agent) }).session().standingLabel
    expect(label(working)).toBe('was working, 12 min ago')
    expect(label(idle)).toBe('Idle')
    expect(label(blocked)).toBe('Needs you')
    expect(label(failed)).toBe('Error')
  })

  it('the age counts from the moment the machine was lost, not from the last sign of the session', () => {
    vi.useFakeTimers({ now: NOW })
    const { session, condition } = world({ kept: kept(working) })
    // Connected at 5, last sign of this session at 48, gone at 57.
    condition({ online: false, since: iso(57), lastSeenAt: iso(5) })
    expect(session().standingLabel).toBe('was working, 3 min ago')
    // A server that started after the loss knows only when the machine had connected.
    condition({ online: false, since: null, lastSeenAt: iso(5) })
    expect(session().standingLabel).toBe('was working, 12 min ago')
  })

  it('a start is not judged by the run before it', () => {
    const { session } = world({ session: record({ status: 'starting' }), kept: kept(blocked) })
    expect(session().standing).toEqual({ word: 'idle', stale: false })
  })

  it('a session that left the feed is not kept: awake again, it starts at unknown', () => {
    const { feed, put, session } = world({ kept: kept(blocked), online: true })
    feed(snapshot(entry(working)), { kind: 'update', changed: [], removed: ['S'] })
    put({ kind: 'session', id: 'S', value: record({ status: 'hibernated' }) })
    put({ kind: 'session', id: 'S', value: record() })
    expect(session().standing.word).toBe('unknown')
  })
})

describe('the fields beside the word', () => {
  it('takes an error whole from the feed, never from the record of a running session', () => {
    const own = { ...failed, error: { class: 'rate_limit', retryable: true, detail: 'Old text' } }
    const { feed, session } = world({ session: record({ agentState: own }), online: true })
    const said = { errorRetryable: false, errorDetail: 'Resets at noon' }
    feed(snapshot(entry(null, { agent: { ...feedAgent(failed), ...said } })))
    expect(session().agentError).toEqual({
      class: 'rate_limit',
      retryable: false,
      detail: 'Resets at noon',
    })
    feed(update(entry(working)))
    expect(session().agentError).toBeUndefined()
    expect(session().standing.word).toBe('working')
  })

  it('names the kind of a request alone: its content is the open request’s own record', () => {
    const asks = { kind: 'permission', summary: 'Bash wants permission' } as const
    const { feed, session } = world({
      session: record({ agentState: { ...blocked, need: asks } }),
      online: true,
    })
    feed(snapshot(entry({ ...blocked, need: asks })))
    expect(session().agentNeed).toEqual({ kind: 'permission' })
    expect(session().standing.word).toBe('needs-you')
  })

  it('answers the last finished turn from the feed, and never a turn that was stopped', () => {
    const { feed, session } = world({ online: true })
    feed(snapshot(entry(idle)))
    expect(session().turnFinishedAt).toBe(iso(20))
    feed(update(entry({ ...working, turnFinishedAt: iso(20) })))
    expect(session().turnFinishedAt).toBe(iso(20))
  })

  it('a tick of activity wakes no reader of the state', () => {
    const { feed, session } = world({ online: true })
    feed(snapshot(entry(working)))
    let runs = 0
    const stop = autorun(() => {
      session().agentNow
      session().standing
      runs++
    })
    for (let minute = 49; minute < 59; minute++)
      feed(update(entry(working, { activityAt: iso(minute) })))
    expect(runs).toBe(1)
    feed(update(entry(idle)))
    expect(runs).toBe(2)
    stop()
  })

  it('a stored row handed out as a value says the same, and is a new value only when it changes', () => {
    const { feed, pool } = world({ online: true })
    // As a screen's projection reads it: by identity.
    const row = computed(() => sessionRow(pool, 'S'))
    const seen: unknown[] = []
    const stop = autorun(() => {
      seen.push(row.get())
    })
    feed(snapshot(entry(working)))
    expect(seen.at(-1)).toMatchObject({
      agentState: working,
      agentStateLive: true,
      machineOnline: true,
    })
    const count = seen.length
    feed(update(entry(working, { activityAt: iso(50) })))
    expect(seen).toHaveLength(count)
    feed(update(entry(idle)))
    expect(seen.at(-1)).toMatchObject({ agentState: idle })
    expect(seen).toHaveLength(count + 1)
    // Read outside a reaction, it is the same value too.
    expect(sessionRow(pool, 'S')).toBe(seen.at(-1))
    stop()
  })

  it('many sessions hold the feed once and no topic of their own', () => {
    const { put, live, pool } = world({ online: true })
    const ids = Array.from({ length: 50 }, (_, n) => `S${n}`)
    put(...ids.map((id) => ({ kind: 'session', id, value: record({ sessionId: id }) })))
    const stops = ids.map((id) => autorun(() => pool.sessionObject(id).standing))
    expect(live.activityFeedWatched).toBe(true)
    expect(live.watchedRecords().filter(({ kind }) => kind.startsWith('session.'))).toEqual([])
    for (const stop of stops) stop()
    expect(live.activityFeedWatched).toBe(false)
  })
})
