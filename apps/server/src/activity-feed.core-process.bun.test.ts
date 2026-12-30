/**
 * THE ACTIVITY FEED ACROSS TWO SERVER PROCESSES on one database (POD-8049, acceptance 6; both
 * store engines). Process A saves sessions' activity as their machines' report batches do; a
 * connection on process B holds the feed, wired to B's wake-ups as the relay wires it.
 *
 * - A report saved through A reaches B's subscriber within 2 s, through the `saved-reading`
 *   signal and B's one-second batch.
 * - Two machines whose clocks are five minutes apart: the later report comes from the machine
 *   whose clock is behind, and it arrives.
 * - Lost signals: after reconnect B finds both activity and agent state by the database's
 *   `saved_at`, including a session that has never reported activity.
 *
 * The lags from A's save to B's frame are printed for the report.
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { SessionAgentStateLive, savedOfAgentState } from '@podium/model'
import type { ActivityFeedEntry, ActivityFeedServerMessage } from '@podium/protocol'
import postgres from 'postgres'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreFeedFrame } from './test-support/core-test-saved-readings'

const AHEAD = 'core-feed-machine-ahead'
const BEHIND = 'core-feed-machine-behind'
const ON_AHEAD = 'core-feed-session-ahead'
const ON_BEHIND = 'core-feed-session-behind'
const AGENT = 'core-feed-agent'
const FIVE_MINUTES = 5 * 60_000

/** Explain the statement observed by the driver, with the same placeholders used at runtime. */
async function checkRunningPlan(engine: 'sqlite' | 'pg', location: string, query: string) {
  expect(query).not.toContain('content_json')
  const joins = [
    ['session_activity', 'session_id'],
    ['session_agent_state', 'session_id'],
    ['machine_links', 'machine_id'],
  ] as const
  if (engine === 'sqlite') {
    const db = new Database(location, { readonly: true })
    try {
      const rows = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[]
      const plan = rows.map((row) => row.detail).join('\n')
      console.log(`SQLite running set\n${plan}`)
      for (const [table, column] of joins) {
        expect(plan).toContain(
          `SEARCH ${table} USING INDEX sqlite_autoindex_${table}_1 (workspace_id=? AND ${column}=?)`,
        )
      }
    } finally {
      db.close()
    }
    return
  }
  const pg = postgres(location, { max: 1 })
  try {
    // Postgres scans an empty table for free. Give the three joins history to skip, as
    // the query-plan audit does, without publishing any rows to the running processes.
    await pg`BEGIN`
    await pg`INSERT INTO session_activity
      (workspace_id, session_id, machine_id, busy, active, observed_at, saved_at)
      SELECT ${SELF_HOSTED_WORKSPACE_ID}, 'past-' || n, 'machine-' || (n % 1000),
        false, false, now(), n FROM generate_series(1, 10000) n`
    await pg`INSERT INTO session_agent_state
      (workspace_id, session_id, machine_id, state, since, waiting_agents, waiting_commands,
       waiting_timers, observed_at, saved_at)
      SELECT workspace_id, session_id, machine_id, 'idle', observed_at, 0, 0, 0, observed_at,
        saved_at FROM session_activity WHERE workspace_id = ${SELF_HOSTED_WORKSPACE_ID}`
    await pg`INSERT INTO machine_links (workspace_id, machine_id, holder, address, attached_at)
      SELECT ${SELF_HOSTED_WORKSPACE_ID}, 'machine-' || n, 'holder', 'unix:/test.sock', n
      FROM generate_series(0, 999) n`
    await pg`ANALYZE session_activity, session_agent_state, machine_links`
    const rows = await pg.unsafe(`EXPLAIN (GENERIC_PLAN) ${query}`).simple()
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n')
    console.log(`Postgres running set\n${plan}`)
    for (const [table, column] of joins) {
      expect(plan).toMatch(
        new RegExp(
          `Index Scan using ${table}_pk on ${table}.*\\n +Index Cond: .*workspace_id.*${column}`,
        ),
      )
    }
  } finally {
    await pg`ROLLBACK`
    await pg.end()
  }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: feed key lookups and recovery after missed signals', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const b = cluster.size - 1
    expect(b).toBeGreaterThan(0)
    const framesOnB = async () =>
      (await cluster.savedReadings(b, { op: 'feedFrames' })) as CoreFeedFrame[]
    /** The first frame after `seen` frames that names `id` with `busy`, waited for. */
    const entryOnB = async (seen: number, id: string, busy: boolean, waitMs = 10_000) => {
      const deadline = Date.now() + waitMs
      for (;;) {
        const frames = await framesOnB()
        for (const { frame, at } of frames.slice(seen)) {
          const entry = entriesOf(frame).find((e) => e.id === id && e.busy === busy)
          if (entry) return { entry, at, count: frames.length }
        }
        if (Date.now() > deadline) return undefined
        await Bun.sleep(10)
      }
    }
    const save = async (
      sessionId: string,
      machineId: string,
      busy: boolean,
      observedMs: number,
      announce = true,
    ) => {
      const observedAt = new Date(observedMs).toISOString()
      const result = (await cluster.savedReadings(0, {
        op: 'save',
        sessionId,
        machineId,
        busy,
        observedAt,
        activityAt: observedAt,
        announce,
      })) as { saved: boolean; announcedAt: number }
      expect(result.saved).toBe(true)
      return result.announcedAt
    }

    await cluster.savedReadings(0, { op: 'session', sessionId: ON_AHEAD, machineId: AHEAD })
    await cluster.savedReadings(0, { op: 'session', sessionId: ON_BEHIND, machineId: BEHIND })
    await cluster.savedReadings(0, {
      op: 'session',
      sessionId: AGENT,
      machineId: BEHIND,
      agentKind: 'claude-code',
    })
    await cluster.savedReadings(0, { op: 'link', machineId: AHEAD })
    await cluster.savedReadings(0, { op: 'link', machineId: BEHIND })

    const statements = (await cluster.savedReadings(b, { op: 'feedQueries' })) as string[]
    const queries = statements.filter((sql) => sql.includes('session_activity'))
    expect(queries).toHaveLength(1)
    const [query] = queries
    if (!query) throw new Error('missing running-set query')
    await checkRunningPlan(engine, cluster.databaseLocation, query)

    const snapshot = (await cluster.savedReadings(b, { op: 'feed' })) as ActivityFeedServerMessage
    expect(snapshot.type).toBe('activityFeedSnapshot')
    expect(
      entriesOf(snapshot)
        .map((e) => e.id)
        .sort(),
    ).toEqual([ON_AHEAD, ON_BEHIND, AGENT].sort())
    expect(entriesOf(snapshot).find((entry) => entry.id === AGENT)?.agent).toBeNull()

    // Through the signal: within 2 s.
    const lags: number[] = []
    let seen = (await framesOnB()).length
    const now = Date.now()
    const savedA = await save(ON_AHEAD, AHEAD, true, now)
    const first = await entryOnB(seen, ON_AHEAD, true)
    expect(first).toBeDefined()
    lags.push(first!.at - savedA)
    seen = first!.count
    // The later report, from the machine whose clock is five minutes behind.
    const savedBehind = await save(ON_BEHIND, BEHIND, true, Date.now() - FIVE_MINUTES)
    const behind = await entryOnB(seen, ON_BEHIND, true)
    expect(behind).toBeDefined()
    expect(behind!.entry.live).toBe(true)
    lags.push(behind!.at - savedBehind)
    seen = behind!.count
    // A state change alone also reaches the subscriber through the saved-reading signal.
    const observedAt = new Date(Date.now() - FIVE_MINUTES).toISOString()
    const savedAgent = (await cluster.savedReadings(0, {
      op: 'saveAgent',
      sessionId: AGENT,
      machineId: BEHIND,
      observedAt,
      state: { state: 'working', since: observedAt },
    })) as { saved: boolean; announcedAt: number }
    expect(savedAgent.saved).toBe(true)
    const working = await entryOnB(seen, AGENT, false)
    if (!working) throw new Error('missing agent state update')
    expect(working.entry).toMatchObject({
      live: true,
      agent: { state: 'working', since: observedAt },
    })
    lags.push(working.at - savedAgent.announcedAt)
    seen = working.count
    for (const lag of lags) expect(lag).toBeLessThan(2_000)

    // The signal is lost: nothing arrives …
    await save(ON_AHEAD, AHEAD, false, Date.now(), false)
    await save(ON_BEHIND, BEHIND, false, Date.now() - FIVE_MINUTES, false)
    // No activity row can carry this entry into the reconnect batch.
    const since = new Date(Date.now() - FIVE_MINUTES).toISOString()
    const state = {
      state: 'idle' as const,
      since,
      waitingOn: { agents: 1, commands: 2, timers: 3 },
    }
    expect(
      await cluster.savedReadings(0, {
        op: 'saveAgent',
        sessionId: AGENT,
        machineId: BEHIND,
        observedAt: since,
        state,
        announce: false,
      }),
    ).toMatchObject({ saved: true })
    expect(await entryOnB(seen, ON_AHEAD, false, 1_500)).toBeUndefined()
    expect(
      (await framesOnB())
        .slice(seen)
        .flatMap(({ frame }) => entriesOf(frame))
        .some((entry) => entry.id === AGENT),
    ).toBe(false)
    // … until B's signal transport reconnects: both readings arrive, the behind clock's too.
    const reconnected = (
      (await cluster.savedReadings(b, { op: 'feedReconnect' })) as { announcedAt: number }
    ).announcedAt
    const healedAhead = await entryOnB(seen, ON_AHEAD, false)
    const healedBehind = await entryOnB(seen, ON_BEHIND, false)
    expect(healedAhead).toBeDefined()
    expect(healedBehind).toBeDefined()
    const healedAgent = await entryOnB(seen, AGENT, false)
    expect(healedAgent?.entry).toEqual({
      id: AGENT,
      activityAt: null,
      busy: false,
      live: true,
      agent: SessionAgentStateLive.parse(savedOfAgentState(state, since)),
    })
    if (!healedAgent) throw new Error('missing agent state after reconnect')
    console.log(
      `${engine}: activity feed lag A→B ${lags.join(' ms, ')} ms; healed after the reconnect in ${
        Math.max(healedAhead!.at, healedBehind!.at, healedAgent.at) - reconnected
      } ms`,
    )
  } finally {
    await cluster.close()
  }
}, 60_000)

function entriesOf(frame: ActivityFeedServerMessage): readonly ActivityFeedEntry[] {
  if (frame.type === 'activityFeedSnapshot') return frame.entries
  if (frame.type === 'activityFeedUpdate') return frame.changed
  return []
}
