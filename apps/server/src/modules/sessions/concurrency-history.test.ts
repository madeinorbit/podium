import {
  type AgentRuntimeState,
  asMachineId,
  asSessionId,
  CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS,
  recordOf,
} from '@podium/model'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import type { PodiumEventRecord } from '../../store/events'
import { probeStatements, type StatementProbeHolder } from '../../store/executor/statement-probe'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { EventBus } from '../bus'
import {
  AGENT_CONCURRENCY_BUCKET_MS,
  AGENT_CONCURRENCY_BUCKETS,
  AGENT_CONCURRENCY_EVENT,
  AgentConcurrencyHistory,
  buildAgentConcurrencyHistory,
  readAgentConcurrencyHistory,
  workingAgentCount,
} from './concurrency-history'
import type { Session } from './session'

const RECORDED = { status: 'live' as const, agentKind: 'codex', cwd: '/repo' }

const NOW = Date.parse('2026-08-06T18:00:00.000Z')

function event(at: number, count: number, id = 1): PodiumEventRecord {
  return {
    id,
    ts: new Date(at).toISOString(),
    kind: AGENT_CONCURRENCY_EVENT,
    subject: 'fleet',
    repoPath: null,
    payload: { count },
  }
}

const CONNECTED = asMachineId('concurrency-connected')
const DROPPED = asMachineId('concurrency-dropped')

function state(phase: AgentRuntimeState['phase']): AgentRuntimeState {
  return { phase, since: new Date(NOW).toISOString(), nativeSubagentCount: 0 }
}

interface FakeSession {
  sessionId: Session['sessionId']
  status: Session['status']
  machineId: Session['machineId']
  archived: boolean
  lastActiveAt: string
  /** Non-optional so these rows can also stand in as a `stateChanged` payload's
   *  `next`, which is always a state. */
  agentState: AgentRuntimeState
}

let nextFake = 0
function live(
  phase: AgentRuntimeState['phase'],
  sessionId = asSessionId(`concurrency-${++nextFake}`),
): FakeSession {
  return {
    sessionId,
    status: 'live',
    machineId: CONNECTED,
    archived: false,
    lastActiveAt: new Date(NOW).toISOString(),
    agentState: state(phase),
  }
}

it('keeps the parent count after a savepoint rollback and retries after a batch rollback', async () => {
  const store = await openTestStore(':memory:')
  const session = live('idle')
  const history = new AgentConcurrencyHistory({
    sessions: () => [session],
    events: store.events,
    bus: new EventBus(),
    now: () => NOW,
  })
  try {
    await store.transact(async () => await history.capture())
    await store.transact(async () => {
      session.agentState = state('working')
      await history.capture()
      await expect(
        store.transact(async () => {
          session.agentState = state('idle')
          await history.capture()
          throw new Error('abort savepoint')
        }),
      ).rejects.toThrow('abort savepoint')
      session.agentState = state('idle')
      await history.capture()
    })
    await expect(
      store.transact(async () => {
        session.agentState = state('working')
        await history.capture()
        throw new Error('abort batch')
      }),
    ).rejects.toThrow('abort batch')
    await store.transact(async () => await history.capture())
    const rows = await store.events.listEventsSince(0, { kinds: [AGENT_CONCURRENCY_EVENT] })
    expect(rows.map((row) => row.payload)).toEqual([
      { count: 0 },
      { count: 1 },
      { count: 0 },
      { count: 1 },
    ])
  } finally {
    history.dispose()
    await store.close()
  }
})

describe('buildAgentConcurrencyHistory', () => {
  it('carries the pre-window count through 24 half-hour samples', () => {
    const start = NOW - AGENT_CONCURRENCY_BUCKET_MS * AGENT_CONCURRENCY_BUCKETS
    const history = buildAgentConcurrencyHistory(
      [
        event(start - 60_000, 2),
        event(start + AGENT_CONCURRENCY_BUCKET_MS * 1.5, 5, 2),
        event(NOW - AGENT_CONCURRENCY_BUCKET_MS / 2, 1, 3),
      ],
      NOW,
    )

    expect(history.buckets).toHaveLength(24)
    expect(history.buckets.slice(0, 1).map((bucket) => bucket.count)).toEqual([2])
    expect(history.buckets[1]?.count).toBe(5)
    // Five agents were still working when the current half hour began, so its
    // peak stays at five even though the live count later dropped to one.
    expect(history.buckets.at(-1)?.count).toBe(5)
    expect(history.peak).toBe(5)
    expect(history.sampledAt).toBe('2026-08-06T18:00:00.000Z')
  })

  it('ignores malformed and future rows', () => {
    const malformed = { ...event(NOW - 1_000, 3), payload: { count: -1 } }
    const future = event(NOW + 1_000, 9, 2)
    const history = buildAgentConcurrencyHistory([malformed, future], NOW)
    expect(history.peak).toBe(0)
  })
})

describe('AgentConcurrencyHistory', () => {
  it('records only changes to the working/compacting fleet count', async () => {
    const bus = new EventBus()
    const sessions: FakeSession[] = []
    const rows: PodiumEventRecord[] = []
    const events = {
      async appendEventGrouped(
        input: Omit<PodiumEventRecord, 'id' | 'repoPath'> & { repoPath?: string | null },
      ) {
        rows.push({ id: rows.length + 1, repoPath: input.repoPath ?? null, ...input })
        return rows.length
      },
      listKindSubjectSinceWithPrior: async () => rows,
    }
    const history = new AgentConcurrencyHistory({
      sessions: () => sessions,
      events,
      bus,
      now: () => NOW,
    })
    const sessionId = asSessionId('s1')

    const session = live('working')
    sessions.push(session)
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: undefined,
      next: session.agentState,
    })
    session.agentState = state('compacting')
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: state('working'),
      next: session.agentState,
    })
    session.agentState = state('idle')
    bus.emit('session.stateRecorded', {
      ...RECORDED,
      sessionId,
      prev: state('compacting'),
      next: session.agentState,
    })

    expect(rows.map((row) => row.payload)).toEqual([{ count: 1 }, { count: 0 }])
    // The current sentence is zero, while the current half-hour bucket keeps
    // the brief one-agent burst visible as its peak.
    expect((await readAgentConcurrencyHistory(events, NOW)).buckets.at(-1)?.count).toBe(1)
    expect(rows).toHaveLength(2)
    history.dispose()
  })

  /** POD-730: the registry keeps every session it ever saw, and their last
   *  observed phase is preserved deliberately. Counting phase alone gave the
   *  skyline a floor that only ratcheted upward. */
  it('drops an agent from the count the moment its process is gone', async () => {
    const bus = new EventBus()
    const sessions: FakeSession[] = [live('working')]
    const rows: PodiumEventRecord[] = []
    const events = {
      async appendEventGrouped(
        input: Omit<PodiumEventRecord, 'id' | 'repoPath'> & { repoPath?: string | null },
      ) {
        rows.push({ id: rows.length + 1, repoPath: input.repoPath ?? null, ...input })
        return rows.length
      },
      listKindSubjectSinceWithPrior: async () => rows,
    }
    const history = new AgentConcurrencyHistory({
      sessions: () => sessions,
      events,
      bus,
      now: () => NOW,
    })
    expect(await history.capture()).toBe(1)

    // A process that dies mid-turn emits no closing state event, so the exit
    // itself has to move the count.
    const dead = sessions[0]
    if (dead) dead.status = 'exited'
    bus.emit('session.exited', { sessionId: asSessionId('s1'), code: 1 })

    expect(rows.map((row) => row.payload)).toEqual([{ count: 1 }, { count: 0 }])
    history.dispose()
  })
})

describe('the saved activity time in the count (POD-8049)', () => {
  const recorder = (sessions: FakeSession[], reads: (readonly string[])[], activityAt: string) => {
    const rows: PodiumEventRecord[] = []
    const history = new AgentConcurrencyHistory({
      sessions: () => sessions,
      readActivityAt: async (ids) => {
        reads.push(ids)
        return new Map(ids.map((id) => [id, activityAt]))
      },
      events: {
        async appendEventGrouped(
          input: Omit<PodiumEventRecord, 'id' | 'repoPath'> & { repoPath?: string | null },
        ) {
          rows.push({ id: rows.length + 1, repoPath: input.repoPath ?? null, ...input })
          return rows.length
        },
      },
      bus: new EventBus(),
      now: () => NOW,
    })
    return { history, rows }
  }
  /** Working, but the record's times are older than the evidence window. */
  const quietRecord = (sessionId: string): FakeSession => {
    const old = new Date(NOW - 2 * CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS).toISOString()
    return {
      ...live('working', asSessionId(sessionId)),
      lastActiveAt: old,
      agentState: { ...state('working'), since: old },
    }
  }

  it('(12) a fresh reading time confirms a turn whose record time is old; none does not', () => {
    const session = quietRecord('s-quiet')
    const fresh = new Date(NOW - 1_000).toISOString()
    expect(workingAgentCount([session], NOW)).toBe(0)
    expect(workingAgentCount([session], NOW, undefined, () => fresh)).toBe(1)
    // An older reading than the record never lowers it.
    expect(workingAgentCount([live('working')], NOW, undefined, () => session.lastActiveAt)).toBe(1)
  })

  it('(12) a sample reads the activity once, for the live working and compacting sessions only', async () => {
    const reads: (readonly string[])[] = []
    const sessions = [
      quietRecord('s-working'),
      { ...quietRecord('s-compacting'), agentState: state('compacting') },
      { ...quietRecord('s-idle'), agentState: state('idle') },
      { ...quietRecord('s-exited'), status: 'exited' as const },
    ]
    const { history, rows } = recorder(sessions, reads, new Date(NOW).toISOString())
    expect(await history.capture()).toBe(2)
    expect(reads).toEqual([['s-working', 's-compacting']])
    expect(rows.map((row) => row.payload)).toEqual([{ count: 2 }])
    history.dispose()
  })
})

/**
 * POD-4644. Every open shell polls this graph every five minutes, and on a
 * real-size log the read froze the whole server for seconds: it walked EVERY
 * `fleet.agent_concurrency` row the log had ever kept (4,458 on the POD-4604
 * copy, each on its own page between big `session.runtime` payloads) and sorted
 * them, twice per poll. These run the read against the REAL store and judge
 * the SQL it actually issued — the plan decides the cost; a timing assertion on
 * a small fixture passes either way. The read holds nothing between polls
 * (POD-8408): any process answers it from the log.
 */
describe('readAgentConcurrencyHistory against the real event log', () => {
  const fleetRow = (ts: string, count: number) => ({
    ts,
    kind: AGENT_CONCURRENCY_EVENT,
    subject: 'fleet',
    payload: { count },
  })

  /** Every podium_events read the store executes while `during` runs. */
  const eventReads = async (store: SessionStore, during: () => Promise<unknown>) => {
    const seen: { sql: string; rows: number }[] = []
    const detach = probeStatements(store as unknown as StatementProbeHolder, (observation) => {
      if (
        /^\s*select\b/i.test(observation.sql) &&
        /from\s+"?podium_events"?/i.test(observation.sql)
      ) {
        seen.push({ sql: observation.sql, rows: observation.rows })
      }
    })
    try {
      await during()
    } finally {
      detach()
    }
    return seen
  }

  const planOf = (store: SessionStore, sql: string): string => {
    const db = (store as unknown as { db: SqlDatabase }).db
    const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => null)
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map((row) => row.detail)
      .join(' | ')
  }

  const seeded = async () => {
    const store = await openTestStore(':memory:')
    const hour = 3_600_000
    // A long history before the window, interleaved with other kinds, so a read
    // keyed on kind alone has real rows to walk and sort.
    for (let i = 48; i >= 1; i -= 1) {
      await store.events.appendEvent(fleetRow(new Date(NOW - i * hour).toISOString(), i % 7))
      await store.events.appendEvent({
        ts: new Date(NOW - i * hour).toISOString(),
        kind: 'session.runtime',
        subject: 's1',
        payload: { t: 'item' },
      })
    }
    return store
  }

  // SQLite's own plan (EXPLAIN QUERY PLAN). On Postgres every definition's plan is audited by
  // store/query-plan-audit.pg.test.ts.
  it.skipIf(testStoreEngine() === 'pg')(
    'serves every read from an index search, with no scan and no sort',
    async () => {
      const store = await seeded()
      const reads = await eventReads(store, () => readAgentConcurrencyHistory(store.events, NOW))

      expect(reads.length).toBeGreaterThan(0)
      for (const read of reads) {
        const plan = planOf(store, read.sql)
        expect(plan, read.sql).toMatch(/SEARCH podium_events USING (?:COVERING )?INDEX/)
        expect(plan, read.sql).not.toContain('SCAN podium_events')
        expect(plan, read.sql).not.toContain('TEMP B-TREE')
      }
    },
  )

  it('reads the window and the row carried into it, and answers what the log gives', async () => {
    const store = await seeded()
    await store.events.appendEvent(fleetRow(new Date(NOW - 1_000).toISOString(), 11))
    let answer: Awaited<ReturnType<typeof readAgentConcurrencyHistory>> | undefined
    const reads = await eventReads(store, async () => {
      answer = await readAgentConcurrencyHistory(store.events, NOW)
    })
    const since = new Date(
      NOW - AGENT_CONCURRENCY_BUCKET_MS * AGENT_CONCURRENCY_BUCKETS,
    ).toISOString()
    const full = await store.events.listKindSubjectSinceWithPrior(
      AGENT_CONCURRENCY_EVENT,
      'fleet',
      since,
    )
    // The window's rows and the one before it: never the older log.
    expect(reads.reduce((sum, read) => sum + read.rows, 0)).toBe(full.length)
    expect(full.length).toBeLessThan(48)
    expect(answer).toEqual(buildAgentConcurrencyHistory(full, NOW))
    expect(answer?.buckets.at(-1)?.count).toBe(11)
  })
})

describe('workingAgentCount', () => {
  it('counts a silently working thirty-minute turn through the activity reading alone (POD-8055, 11)', () => {
    // The record keeps the turn's start; the daemon's activity value moves once per gap.
    const gap = recordOf('session').liveReadings['session.activity'].source.minGapMs ?? 60_000
    const session = live('working')
    let readingAt = NOW
    let lastSent = NOW
    let previousObservation = NOW
    // At a gap boundary the value can be one observation behind. Check every 5 s.
    for (let elapsed = 0; elapsed <= 30 * 60_000; elapsed += 5_000) {
      const now = NOW + elapsed
      if (now - lastSent >= gap) {
        readingAt = previousObservation
        lastSent = now
      }
      expect(
        workingAgentCount(
          [session],
          now,
          (id) => id === CONNECTED,
          () => new Date(readingAt).toISOString(),
        ),
        `at ${elapsed} ms`,
      ).toBe(1)
      previousObservation = now
    }
    expect(session.lastActiveAt).toBe(new Date(NOW).toISOString())
  })

  it('counts only agents that are both alive and computing', () => {
    expect(
      workingAgentCount(
        [
          live('working'),
          live('compacting'),
          live('idle'),
          { ...live('working'), status: 'exited' },
          { ...live('working'), status: 'hibernated' },
          { ...live('working'), archived: true },
          { ...live('working'), status: 'starting' },
          // Neither a launching process nor a dropped daemon link is confirmed
          // current work, even if an earlier working phase is preserved. The link
          // is the machine's connection (POD-7684).
          { ...live('working'), machineId: DROPPED },
        ],
        NOW,
        (machineId) => machineId === CONNECTED,
      ),
    ).toBe(2)
  })
})
