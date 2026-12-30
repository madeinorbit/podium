/**
 * POD-5423 (review finding 9). The old time fed both recency and unread.
 * A finished turn still re-derives its own row's retained seats. A heartbeat
 * alone moves only the activity number up the nest. Neither re-runs an
 * ancestor's attention roll-up or copies an ancestor's subtree seats. Counted
 * with the work meter on a nest chain root ← mid ← leaf, the root's subtree
 * also holding K sibling rows with a live seat each (K = 4 and 16): the work
 * is the same at both.
 */
import { reportAgents } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import { sidebarView } from '@podium/client-graph/worklist/sidebar'
import { autorun, runInAction } from 'mobx'
import { describe, expect, it } from 'vitest'
import { installMobxWarnTrap } from './mobx-trap'
import { measureWork } from './work-meter'

installMobxWarnTrap()

const NOW = Date.parse('2026-10-03T12:00:00Z')
const LANE = '/synthetic/nest'
const CHAIN = ['nest-root', 'nest-mid', 'nest-leaf'] as const
type Row = Record<string, unknown>

function corpus(siblings: number) {
  const issue = (id: string, seq: number, parentId: string | null): Row => ({
    id,
    seq,
    title: id,
    repoPath: LANE,
    stage: 'in_progress',
    audience: 'human',
    parentId,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-10-03T10:00:00Z',
    readAt: '2026-10-03T11:00:00Z',
    deps: [],
  })
  const seat = (id: string, issueId: string): Row => ({
    sessionId: id,
    cwd: `/elsewhere/${id}`,
    issueId,
    machineId: 'host',
    agentKind: 'codex',
    title: id,
    archived: false,
    status: 'live',
    createdAt: '2026-10-01T00:00:00Z',
    activityAt: '2026-10-03T11:00:00Z',
    agentState: { state: 'working', since: '2026-10-03T10:00:00Z' },
  })
  // The root's subtree grows with `siblings`; every drawn row keeps one own seat.
  const side = Array.from({ length: siblings }, (_, n) => `nest-side-${String(n).padStart(3, '0')}`)
  const issues = [
    ...CHAIN.map((id, at) => issue(id, at + 1, at === 0 ? null : (CHAIN[at - 1] as string))),
    ...side.map((id, at) => issue(id, 100 + at, 'nest-root')),
  ]
  const sessions = [...CHAIN, ...side].map((id) => seat(`${id}-seat`, id))
  return { issues, sessions }
}

async function run(siblings: number, finished: boolean) {
  const { issues, sessions } = corpus(siblings)
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: NOW })
  runInAction(() => reportAgents(pool).online('host', true))
  pool.apply({
    type: 'replace',
    rows: [
      ...issues.map((value) => ({
        kind: 'issue' as const,
        id: String(value['id']),
        value: value as never,
      })),
      ...sessions.map((value) => ({
        kind: 'session' as const,
        id: String(value['sessionId']),
        value: value as never,
      })),
    ],
  })
  const drawn = new Map<string, unknown>()
  const stop = autorun(() => {
    for (const id of CHAIN) {
      const row = sidebarView(pool).row(id)
      drawn.set(
        id,
        row === LOADING || row === undefined
          ? row
          : {
              working: row.visibleWorking,
              waiting: row.waitingCount,
              fleet: row.visibleFleet,
              timing: row.timing,
              activityAt: row.visibleActivityAt,
            },
      )
    }
  })
  try {
    const before = runInAction(() => CHAIN.map((id) => pool.worklistRow(id)?.nestParent))
    const leaf = sessions.find((row) => row['sessionId'] === 'nest-leaf-seat')!
    const at = '2026-10-03T11:59:00Z'
    const { work } = await measureWork(
      async () =>
        pool.apply({
          type: 'update',
          rows: [
            {
              kind: 'session',
              id: 'nest-leaf-seat',
              // A report can already describe the next turn while advancing
              // the last completed turn. Only that finish changes the seat summary.
              value: { ...leaf, activityAt: at, ...(finished && { turnFinishedAt: at }) } as never,
            },
          ],
        }),
      { pool },
    )
    const ran = (id: string, group: string) =>
      work.derivationsBy[`WorklistIssue@${id}.${group}`] ?? 0
    const walked = (group: string) =>
      CHAIN.reduce((sum, id) => sum + (work.elementsBy[`WorklistIssue@${id}.${group}`] ?? 0), 0)
    const attention = (id: string) =>
      Object.entries(work.derivationsBy)
        .filter(([name]) => name.startsWith(`AttentionFields@${id}.`))
        .reduce((sum, [, count]) => sum + count, 0)
    const rows = CHAIN.map((id) => drawn.get(id))
    return runInAction(() => ({
      nest: before,
      turnFinishedAt: pool.sessionObject('nest-leaf-seat').turnFinishedAt,
      attention: CHAIN.map(attention),
      retained: CHAIN.map((id) => ran(id, 'retainedSeatIds')),
      activity: CHAIN.map((id) => ran(id, 'visibleSessionActivity')),
      walked: {
        retained: walked('retainedSeatIds'),
        activity: walked('visibleSessionActivity'),
      },
      activityAt: rows.map((row) =>
        row === LOADING || row === undefined ? null : (row as { activityAt: number }).activityAt,
      ),
    }))
  } finally {
    stop()
    pool.dispose()
  }
}

describe('a heartbeat under a nest', () => {
  it('keeps retention and attention untouched when only the heartbeat advances', async () => {
    const beats = [await run(4, false), await run(16, false)] as const
    for (const beat of beats) {
      expect(beat.nest).toEqual([null, 'nest-root', 'nest-mid'])
      expect(beat.turnFinishedAt).toBeNull()
      expect(beat.retained).toEqual([0, 0, 0])
      expect(beat.walked.retained).toBe(0)
      expect(beat.attention).toEqual([0, 0, 0])
      expect(beat.activity).toEqual([1, 1, 1])
      expect(beat.activityAt).toEqual(CHAIN.map(() => Date.parse('2026-10-03T11:59:00Z')))
    }
    expect(beats[1].walked.activity - beats[0].walked.activity).toBeLessThanOrEqual(3 * (16 - 4))
  }, 120_000)

  it('a turn finish re-derives its own row and the activity chain, never the ancestors’ roll-ups', async () => {
    const small = await run(4, true)
    const large = await run(16, true)
    expect(small.turnFinishedAt).toBe('2026-10-03T11:59:00.000Z')
    expect(large.turnFinishedAt).toBe(small.turnFinishedAt)
    console.info('[heartbeat ancestors] K=4', JSON.stringify(small), 'K=16', JSON.stringify(large))
    expect(small.nest).toEqual([null, 'nest-root', 'nest-mid'])
    // The last result moves both the seat summary and the activity time.
    expect(small.retained).toEqual([0, 0, 1])
    expect(small.attention).toEqual([0, 0, 0])
    // The activity number moves up the chain, one composition per level.
    expect(small.activity).toEqual([1, 1, 1])
    expect(small.activityAt).toEqual(CHAIN.map(() => Date.parse('2026-10-03T11:59:00Z')))
    // Before POD-5423 every ancestor re-ran attention, copying its subtree's
    // seat rows, and the count grew with K.
    expect(large.attention).toEqual(small.attention)
    expect(large.retained).toEqual(small.retained)
    expect(large.activity).toEqual(small.activity)
    expect(large.activityAt).toEqual(small.activityAt)
    expect(large.walked.retained).toBe(small.walked.retained)
    // The activity number is a max over each level's nest children: the root
    // reads its K drawn child rows' numbers, never a seat row or array.
    expect(large.walked.activity - small.walked.activity).toBeLessThanOrEqual(3 * (16 - 4))
  }, 120_000)
})
