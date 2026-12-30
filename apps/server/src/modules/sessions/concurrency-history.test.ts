import { type AgentState, asMachineId, asSessionId } from '@podium/model'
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

const RECORDED = {
  status: 'live' as const,
  agentKind: 'codex',
  cwd: '/repo',
  news: undefined,
}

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

function state(state: AgentState['state']): AgentState {
  return { state, since: new Date(NOW).toISOString() }
}

interface FakeSession {
  sessionId: Session['sessionId']
  status: Session['status']
  machineId: Session['machineId']
  archived: boolean
  finalActivityAt: string
  /** Non-optional so these rows can also stand in as an `agentStateSaved` payload's
   *  `next`, which is always a state. */
  agentState: AgentState
}

let nextFake = 0
function live(
  doing: AgentState['state'],
  sessionId = asSessionId(`concurrency-${++nextFake}`),
): FakeSession {
  return {
    sessionId,
    status: 'live',
    machineId: CONNECTED,
    archived: false,
    finalActivityAt: new Date(NOW).toISOString(),
    agentState: state(doing),
  }
}

it('keeps the parent count after a savepoint rollback and retries after a batch rollback', async () => {
  const store = await openTestStore(':memory:')
  const session = live('idle')
  const history = new AgentConcurrencyHistory({
    sessions: async () => [session],
    machineConnected: (id) => id === CONNECTED,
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
  it('records only changes to the working fleet count, an agent whose own agents work included', async () => {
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
      sessions: async () => sessions,
      machineConnected: (id) => id === CONNECTED,
      events,
      bus,
      now: () => NOW,
    })
    const sessionId = asSessionId('s1')

    const session = live('working')
    sessions.push(session)
    await bus.emitDurable('session.agentStateSaved', {
      ...RECORDED,
      sessionId,
      prev: undefined,
      next: session.agentState,
    })
    session.agentState = {
      ...state('idle'),
      waitingOn: { agents: 1, commands: 0, timers: 0 },
    }
    await bus.emitDurable('session.agentStateSaved', {
      ...RECORDED,
      sessionId,
      prev: state('working'),
      next: session.agentState,
    })
    session.agentState = state('idle')
    await bus.emitDurable('session.agentStateSaved', {
      ...RECORDED,
      sessionId,
      prev: { ...state('idle'), waitingOn: { agents: 1, commands: 0, timers: 0 } },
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
      sessions: async () => sessions,
      machineConnected: (id) => id === CONNECTED,
      events,
      bus,
      now: () => NOW,
    })
    expect(await history.capture()).toBe(1)

    // A process that dies mid-turn emits no closing state event, so the exit
    // itself has to move the count.
    const dead = sessions[0]
    if (dead) dead.status = 'exited'
    await bus.emitSettled('session.exited', { sessionId: asSessionId('s1'), code: 1 })

    expect(rows.map((row) => row.payload)).toEqual([{ count: 1 }, { count: 0 }])
    history.dispose()
  })
})

describe('a saved time does not decide the count', () => {
  it('counts a quiet working session only while the link is known live', () => {
    const old = new Date(NOW - 3_600_000).toISOString()
    const quiet = {
      ...live('working'),
      finalActivityAt: old,
      agentState: { ...state('working'), since: old },
    }
    expect(workingAgentCount([quiet])).toBe(0)
    expect(workingAgentCount([quiet], () => false)).toBe(0)
    expect(workingAgentCount([quiet], () => true)).toBe(1)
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
  it('counts a start for a waiting message and excludes shells and idle agents', () => {
    expect(
      workingAgentCount(
        [
          { ...live('idle'), status: 'starting', queuedMessageCount: 1 },
          { ...live('working'), agentKind: 'shell', busy: true },
          live('idle'),
        ],
        () => true,
      ),
    ).toBe(1)
  })

  it('counts execution behind an offer only while it is current', () => {
    const working = { ...live('working'), offer: {} }
    expect(workingAgentCount([working], () => true)).toBe(1)
    expect(workingAgentCount([working], () => false)).toBe(0)
    expect(workingAgentCount([{ ...working, agentStateLive: false }], () => true)).toBe(0)
    expect(workingAgentCount([{ ...live('idle'), offer: {} }], () => true)).toBe(0)
  })

  it('counts only agents that are both alive and computing', () => {
    expect(
      workingAgentCount(
        [
          live('working'),
          {
            ...live('idle'),
            agentState: { ...state('idle'), waitingOn: { agents: 1, commands: 0, timers: 0 } },
          },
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
        (machineId) => machineId === CONNECTED,
      ),
    ).toBe(2)
  })
})
