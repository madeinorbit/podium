/**
 * A CONCERTMASTER'S SIDEBAR ROW (POD-7705): its face replaces the status dot,
 * and its words are its murmur or how many things need its person. Rows of
 * other sessions keep their own voice, and so does a Concertmaster's row while
 * the `concertmaster` feature is off.
 */
import { murmurOf } from '@podium/client-core/values'
import { describe, expect, it } from 'vitest'
import { seedInstancePreferences } from '../instance-preferences-fixture'
import { MobxPool } from '../pool'
import { worklistView } from './view-model'
import { concertmasterVoice, type RowVoice } from './voice'

const stamp = '2026-12-02T11:00:00.000Z'
const asked = '2026-12-02T10:00:00.000Z'

describe('concertmasterVoice', () => {
  const active: RowVoice = { tone: 'active', word: 'In progress', sub: null }
  const task = { decision: null, continuation: null }

  it('counts open asks in the words and turns the face gold and still', () => {
    expect(concertmasterVoice(active, task, { asks: 2, murmur: null, working: true })).toEqual({
      tone: 'needs',
      word: '2 things need you',
      sub: null,
      gesture: 'wait',
      face: 'waiting',
    })
    expect(concertmasterVoice(active, task, { asks: 1, murmur: null, working: false }).word).toBe(
      '1 thing needs you',
    )
  })

  it('says its murmur while working, and only then moves', () => {
    const working = concertmasterVoice({ tone: 'working', word: 'Working', sub: null }, task, {
      asks: 0,
      murmur: murmurOf('working'),
      working: true,
    })
    expect(working).toMatchObject({ tone: 'working', word: 'Working on it', face: 'live' })
    expect(working.gesture).toBe('think')
    // A live murmur on a row that is not computing (helpers still running)
    // keeps its words and hue but holds still.
    const helpers = concertmasterVoice(active, task, {
      asks: 0,
      murmur: murmurOf('awaiting-helpers'),
      working: false,
    })
    expect(helpers).toMatchObject({ word: 'Waiting on my helpers', face: 'live', gesture: 'wait' })
  })

  it('rests quietly when idle or hibernated', () => {
    expect(concertmasterVoice(active, task, { asks: 0, murmur: null, working: false })).toEqual({
      tone: 'idle',
      word: 'Idle',
      sub: null,
      gesture: 'wait',
      face: 'resting',
    })
    expect(
      concertmasterVoice(active, task, {
        asks: 0,
        murmur: murmurOf('hibernated'),
        working: false,
      }),
    ).toMatchObject({ word: 'Resting until you write', gesture: 'rest', face: 'resting' })
  })

  it("keeps the task's own words for a decision, a finish or a handoff", () => {
    const review: RowVoice = { tone: 'needs', word: 'Needs review', sub: '· 2/3' }
    expect(
      concertmasterVoice(
        review,
        { decision: 'review', continuation: null },
        {
          asks: 0,
          murmur: murmurOf('needs-you'),
          working: false,
        },
      ),
    ).toMatchObject({ tone: 'needs', word: 'Needs review', sub: '· 2/3', face: 'waiting' })
    const done: RowVoice = { tone: 'done', word: 'Done', sub: null }
    expect(
      concertmasterVoice(done, task, { asks: 0, murmur: murmurOf('hibernated'), working: false }),
    ).toMatchObject({ tone: 'done', word: 'Done', gesture: 'rest', face: 'resting' })
  })

  it('never drops a need the row already has', () => {
    const waiting: RowVoice = { tone: 'needs', word: 'Waiting on you', sub: null }
    expect(
      concertmasterVoice(waiting, task, { asks: 0, murmur: null, working: false }),
    ).toMatchObject({ tone: 'needs', word: 'Waiting on you', face: 'waiting' })
  })
})

describe("a Concertmaster's worklist row", () => {
  function rowOf(session: object, feature = true) {
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
    pool.apply({
      type: 'replace',
      rows: [
        {
          kind: 'issue',
          id: 'mission',
          value: {
            id: 'mission',
            seq: 810,
            title: 'Ship the reporting service',
            stage: 'in_progress',
            repoPath: '/repo',
            createdAt: stamp,
            updatedAt: stamp,
          },
        },
        {
          kind: 'session',
          id: 'cm',
          value: {
            sessionId: 'cm',
            issueId: 'mission',
            cwd: '/repo',
            agentKind: 'claude-code',
            status: 'live',
            archived: false,
            createdAt: stamp,
            lastActiveAt: stamp,
            agentState: {
              phase: 'idle',
              since: stamp,
              idle: { kind: 'done' },
              nativeSubagentCount: 0,
            },
            ...session,
          },
        },
      ] as never,
    })
    seedInstancePreferences(pool, {
      deployment: { updateChannel: 'edge' },
      experimental: { concertmaster: feature },
    })
    return { pool, row: worklistView(pool).row(pool.issueObject('mission')) }
  }

  it('counts its open asks from the session record', () => {
    const { pool, row } = rowOf({
      concertmaster: true,
      concertmasterAskedAt: asked,
      concertmasterAskCount: 2,
    })
    try {
      expect(row.concertmasterSession?.sessionId).toBe('cm')
      expect(row.concertmasterVoice).toMatchObject({
        tone: 'needs',
        word: '2 things need you',
        face: 'waiting',
        gesture: 'wait',
      })
    } finally {
      pool.dispose()
    }
  })

  it('says what it is doing while it works', () => {
    const { pool, row } = rowOf({
      concertmaster: true,
      agentState: { phase: 'working', since: stamp, nativeSubagentCount: 0 },
    })
    try {
      expect(row.visibleWorking).toBe(true)
      expect(row.concertmasterVoice).toMatchObject({
        tone: 'working',
        word: 'Working on it',
        face: 'live',
      })
    } finally {
      pool.dispose()
    }
  })

  it('is an ordinary row while the feature is off, and for any other session', () => {
    const off = rowOf({ concertmaster: true, concertmasterAskCount: 2 }, false)
    const plain = rowOf({})
    try {
      expect(off.row.concertmasterVoice).toBeNull()
      expect(plain.row.concertmasterVoice).toBeNull()
    } finally {
      off.pool.dispose()
      plain.pool.dispose()
    }
  })
})
