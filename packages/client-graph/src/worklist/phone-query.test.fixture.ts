import { MobxPool } from '../pool'
import type { RowRecord } from '../shared/source'
import { type PhoneWorkFilterSnapshot, PhoneWorkFilters } from './phone'
import { worklistView } from './view-model'

export const QUERY_STAMP = '2026-10-31T12:00:00Z'
export const QUERY_STEPS = ['r', 're', 'rec', 'reco', 'recon', 'reconnect'] as const

/** Fixed device working set: 8 projects, 1,600 roots, 800 resident children,
 * 160 seats and 600 archived rows. No random data, wall clock or network. */
export function phoneQueryFixture(changed?: (snapshot: PhoneWorkFilterSnapshot) => void) {
  const rows: RowRecord[] = []
  const rootIds: string[] = []
  for (let repo = 0; repo < 8; repo++) {
    const repoId = `project-${repo}`
    const repoPath = `/code/${repoId}`
    rows.push(
      { kind: 'repo', id: repoId, value: { id: repoId, path: repoPath, prefix: 'POD' } } as never,
      {
        kind: 'worktree',
        id: repoPath,
        value: {
          path: repoPath,
          repoPath,
          repoId,
          repoName: repoId,
          isMain: true,
          projectIndex: repo,
          projectRoot: true,
        },
      } as never,
    )
    for (let index = 0; index < 200; index++) {
      const seq = repo * 200 + index + 1
      const id = `task-${seq}`
      rootIds.push(id)
      const closed = index % 5 === 0
      const updatedAt = closed
        ? index % 10 === 0
          ? '2026-10-20T12:00:00Z'
          : '2026-10-29T12:00:00Z'
        : QUERY_STAMP
      const issue = {
        id,
        seq,
        title: `${index % 13 === 0 ? 'Reconnect' : 'Maintain'} ${['transport', 'workspace', 'navigation', 'renderer'][index % 4]} ${seq}`,
        repoId,
        repoPath,
        audience: 'human',
        stage: closed ? 'done' : index % 11 === 0 ? 'review' : 'in_progress',
        ...(closed
          ? { closedReason: 'done', closedAt: updatedAt }
          : index % 7 === 0
            ? { deferUntil: '2026-11-02T12:00:00Z' }
            : {}),
        deps: [],
        createdAt: QUERY_STAMP,
        updatedAt,
      }
      rows.push({ kind: 'issue', id, value: issue } as never)
      if (index % 25 === 1 || index % 25 === 5 || index % 25 === 7)
        rows.push({
          kind: 'pin',
          id: `issue:${id}`,
          value: { userId: 'viewer', kind: 'issue', entityId: id, pinnedAt: QUERY_STAMP },
        } as never)
      if (index % 4 === 1)
        for (let child = 0; child < 2; child++) {
          const childId = `${id}-child-${child}`
          rows.push({
            kind: 'issue',
            id: childId,
            value: {
              ...issue,
              id: childId,
              seq: 10_000 + seq * 2 + child,
              title: `${index % 17 === 0 && child === 1 ? 'Reconnect' : 'Verify'} child ${child} for ${seq}`,
              parentId: id,
              stage: 'in_progress',
              closedReason: undefined,
              closedAt: undefined,
              deferUntil: undefined,
            },
          } as never)
        }
      if (index % 10 === 2)
        rows.push({
          kind: 'session',
          id: `seat-${seq}`,
          value: {
            id: `seat-${seq}`,
            issueId: id,
            repoId,
            repoPath,
            cwd: repoPath,
            status: 'running',
            agentKind: 'codex',
            createdAt: QUERY_STAMP,
            lastActiveAt: QUERY_STAMP,
            agentState: { phase: 'working', since: QUERY_STAMP, workingMsTotal: 0 },
          },
        } as never)
    }
  }
  for (let index = 0; index < 600; index++) {
    const id = `archived-${index}`
    rows.push({
      kind: 'issue',
      id,
      value: {
        id,
        seq: 20_000 + index,
        title: 'Reconnect archived history',
        repoId: 'project-0',
        repoPath: '/code/project-0',
        stage: 'done',
        archived: true,
        audience: 'human',
        deps: [],
        createdAt: QUERY_STAMP,
        updatedAt: QUERY_STAMP,
      },
    } as never)
  }
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(QUERY_STAMP) })
  pool.apply({ type: 'replace', rows })
  const worklist = worklistView(pool)
  worklist.setLayout({
    projectOrder: [
      'project-3',
      'project-0',
      'project-7',
      'project-1',
      'project-5',
      'project-2',
      'project-6',
      'project-4',
    ],
  })
  const phone = worklist.phone
  const filters = new PhoneWorkFilters(undefined, changed)
  phone.setFilters(filters)
  return { pool, worklist, phone, filters, rootIds }
}
