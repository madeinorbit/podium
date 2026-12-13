import { observe } from 'mobx'
import { expect, it, vi } from 'vitest'
import { MobxPool } from './pool'
import * as sessionQuestions from './shared/session-questions'
import type { RowRecord } from './shared/source'

const stamp = '2026-10-03T12:00:00Z'
const session = (n: number, refSeq = n + 1): RowRecord =>
  ({
    kind: 'session',
    id: `startup-${n}`,
    value: {
      sessionId: `startup-${n}`,
      agentKind: 'codex',
      status: 'live',
      cwd: '/repo',
      machineId: 'machine',
      issueId: 'root',
      refRepoId: 'repo',
      refSeq,
      refLetter: 'A',
      lastActiveAt: stamp,
      createdAt: stamp,
      archived: false,
    },
  }) as RowRecord

it('uses bulk source roots at first replacement without replaying every resident session', () => {
  const seen = new WeakSet<sessionQuestions.SessionQuestions>()
  const restores: (() => void)[] = []
  const sets: string[] = []
  let bulkDepth = 0
  const track = (q: sessionQuestions.SessionQuestions): sessionQuestions.SessionQuestions => {
    if (seen.has(q)) return q
    seen.add(q)
    const set = q.set.bind(q)
    const setSpy = vi.spyOn(q, 'set').mockImplementation((id, row) => {
      if (bulkDepth === 0) sets.push(id)
      set(id, row)
    })
    const replace = q.replace.bind(q)
    const replaceSpy = vi.spyOn(q, 'replace').mockImplementation((rows) => {
      bulkDepth++
      try {
        replace(rows)
      } finally {
        bulkDepth--
      }
    })
    const fork = q.fork.bind(q)
    const forkSpy = vi.spyOn(q, 'fork').mockImplementation((...args) => track(fork(...args)))
    restores.push(
      () => setSpy.mockRestore(),
      () => replaceSpy.mockRestore(),
      () => forkSpy.mockRestore(),
    )
    return q
  }
  const create = sessionQuestions.createSessionQuestions
  const spy = vi
    .spyOn(sessionQuestions, 'createSessionQuestions')
    .mockImplementation((...args) => track(create(...args)))
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  const scopes: unknown[] = []
  const stopIssue = observe(pool.tables.issue, (change) => {
    if (change.type !== 'delete') scopes.push(pool.queries.issueScope(change.name))
  })
  try {
    const rows: RowRecord[] = [
      { kind: 'repo', id: 'repo', value: { id: 'repo', prefix: 'POD', repoPath: '/repo' } },
      {
        kind: 'issue',
        id: 'root',
        value: {
          id: 'root',
          title: 'Root',
          stage: 'in_progress',
          audience: 'human',
          isDraftVessel: false,
          archived: false,
          deletedAt: null,
          updatedAt: stamp,
        },
      },
      ...Array.from({ length: 128 }, (_, n) => session(n)),
    ] as RowRecord[]
    pool.apply({ type: 'replace', rows })
    expect(scopes[0]).toEqual({ draft: false, deleted: false, archived: false, agent: false })
    expect(pool.queries.sessionReferenceId('POD-1-A')).toBe('startup-0')
    expect(pool.queries.ids({ kind: 'headerRecentSession' })).toHaveLength(1)
    expect(pool.queries.ids({ kind: 'boardIssues', stage: 'in_progress' })).toEqual(['root'])
    expect(sets).toEqual([])

    pool.apply({ type: 'update', rows: [session(0, 9999)] })
    expect(sets).toContain('startup-0')
    expect(pool.queries.sessionReferenceId('POD-1-A')).toBeUndefined()
    expect(pool.queries.sessionReferenceId('POD-9999-A')).toBe('startup-0')

    pool.apply({ type: 'replace', rows: rows.filter((row) => row.id !== 'startup-0') })
    expect(pool.queries.sessionReferenceId('POD-9999-A')).toBeUndefined()
    expect(pool.queries.sessionReferenceId('POD-2-A')).toBe('startup-1')
  } finally {
    stopIssue()
    pool.dispose()
    for (const restore of restores.reverse()) restore()
    spy.mockRestore()
  }
})
