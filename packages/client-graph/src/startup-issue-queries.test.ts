import { autorun, observe, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { MobxPool } from './pool'
import type { RowRecord } from './shared/source'

const stamp = '2026-10-05T12:00:00Z'
const issue = (id: string, patch: object = {}): RowRecord => ({
  kind: 'issue',
  id,
  value: {
    id,
    title: id,
    seq: 1,
    repoId: 'repo',
    repoPath: '/synthetic',
    audience: 'human',
    stage: 'in_progress',
    createdAt: stamp,
    updatedAt: stamp,
    ...patch,
  } as never,
})

it('adopts issue query roots in bootstrap batches without replaying resident facts', () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  const index = pool.deviceIndex()
  const fork = index.forkIssueQuestions.bind(index)
  const replay = vi.fn()
  const borrow = vi.spyOn(index, 'forkIssueQuestions').mockImplementation(() => {
    const questions = fork()
    const set = questions.set.bind(questions)
    questions.set = (...args) => {
      replay()
      set(...args)
    }
    return questions
  })
  pool.apply({ type: 'replace', rows: [issue('root')] })
  let children: unknown
  const stop = autorun(() => {
    children = pool.queries.issueChildCounts('root')
  })
  const batch = Array.from({ length: 128 }, (_, at) =>
    issue(`child-${at}`, { parentId: 'root', seq: at + 2 }),
  )
  let during: unknown
  const stopTable = observe(pool.tables.issue, (change) => {
    if (change.name === 'child-0') during = pool.queries.issueChildCounts('root')
  })
  try {
    const forksBefore = borrow.mock.calls.length
    pool.apply({ type: 'update', rows: batch }, { bootstrap: true })
    expect(during).toEqual({ childCount: 128, childDoneCount: 0 })
    expect(children).toEqual({ childCount: 128, childDoneCount: 0 })
    expect(replay).not.toHaveBeenCalled()
    expect(borrow).toHaveBeenCalledTimes(forksBefore)
    pool.apply({ type: 'update', rows: [issue('child-0', { parentId: 'root', stage: 'done' })] })
    expect(children).toEqual({ childCount: 128, childDoneCount: 1 })
  } finally {
    stopTable()
    stop()
    borrow.mockRestore()
    pool.dispose()
  }
})

it('keeps unpublished resident edits when more bootstrap issues arrive', () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  pool.apply({ type: 'replace', rows: [issue('root')] })
  runInAction(() =>
    pool.tables.issue.set(
      'root',
      issue('root', { isDraftVessel: true, parentId: 'elsewhere' }).value as never,
    ),
  )
  try {
    pool.apply(
      { type: 'update', rows: [issue('child', { parentId: 'root' })] },
      { bootstrap: true },
    )
    expect(pool.queries.issueScope('root')?.draft).toBe(true)
    expect(pool.queries.issueChildCounts('elsewhere')).toEqual({ childCount: 1, childDoneCount: 0 })
    expect(pool.queries.issueChildCounts('root')).toEqual({ childCount: 1, childDoneCount: 0 })
  } finally {
    pool.dispose()
  }
})
