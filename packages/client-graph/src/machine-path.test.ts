import { reposToViews } from '@podium/client-core/values'
import { autorun, getDependencyTree, runInAction } from 'mobx'
import { describe, expect, it } from 'vitest'
import { automationViews } from './automation-views'
import { createHeaderRepositoryRelations } from './header-repositories'
import type { HeaderRows } from './header-schema'
import { MobxPool } from './pool'
import { createIssueQuestions } from './shared/issue-questions'
import { createReaderIndex } from './shared/reader-questions'
import { createRelationIndex } from './shared/relation-index'
import { longestPrefixPath, prefixCandidates, SCHEMA } from './shared/schema'
import { createSessionActivityIndex } from './shared/session-activity'
import { createSessionQuestions } from './shared/session-questions'
import { repoLabelOf } from './worklist/groups'
import { unstarted } from './worklist/sidebar-row'

const cases = [
  ['/Repo', '/Repo', '/Repo/wt', '/Repo/wt/src'],
  [
    String.raw`C:\Src\Podium`,
    'c:/src/podium',
    String.raw`C:\Src\Podium\wt`,
    'c:/SRC/podium/wt/src',
  ],
] as const
const at = '2026-10-06T12:00:00Z'

describe.each(cases)('machine paths: current client graph under %s', (root, alias, wt, cwd) => {
  it('keeps original roots while linking sessions and issues through canonical path buckets', () => {
    const relations = createRelationIndex(SCHEMA)
    relations.begin()
    relations.changed('worktree', root, false, { path: root })
    relations.changed('issue', 'issue', false, {
      id: 'issue',
      worktreePath: wt,
      repoPath: root,
      seq: 1,
    })
    relations.changed('session', 'session', false, {
      sessionId: 'session',
      cwd,
      agentKind: 'codex',
      status: 'live',
    })
    relations.flush()
    expect(relations.forward('session', 'session', 'worktree')).toBe(wt)
    expect([...relations.members('worktree', cwd.slice(0, -4), 'issues')]).toEqual(['issue'])
    expect([...relations.members('worktree', wt, 'sessions')]).toEqual(['session'])
    expect(longestPrefixPath(cwd, [root, wt])).toBe(wt)
    relations.begin()
    relations.changed('session', 'session', true, { sessionId: 'session', cwd: '/outside' })
    relations.flush()
    expect([...relations.members('worktree', wt, 'sessions')]).toEqual([])
  })

  it('answers containing issue and indexed query questions from alternate Windows spelling', () => {
    const row = { id: 'issue', repoPath: root, worktreePath: wt, seq: 1, stage: 'in_progress' }
    const issues = createIssueQuestions()
    issues.set('issue', row)
    expect(issues.containingIssueId(cwd)).toBe('issue')
    expect(issues.containingIssueId(alias + 'ish')).toBeUndefined()
    const index = createReaderIndex()
    index.apply({ type: 'replace', rows: [{ kind: 'issue', id: 'issue', value: row }] } as never)
    expect([...index.ids({ kind: 'containingIssues', cwd })]).toEqual(['issue'])
    expect([...index.ids({ kind: 'spawnIssues', repoPath: alias })]).toEqual(['issue'])
  })

  it('indexes ancestor activity and presence with matching read keys', () => {
    const questions = createSessionQuestions(() => false)
    questions.set('session', { sessionId: 'session', cwd, agentKind: 'codex', lastActiveAt: at })
    expect(questions.hasWithin(alias)).toBe(true)
    expect(questions.hasWithin(alias + 'ish')).toBe(false)
    expect(questions.activity({ kind: 'commandRootActivity', roots: [alias] })).toBe(Date.parse(at))
    questions.set('session', undefined)
    expect(questions.hasWithin(alias)).toBe(false)
    const activity = createSessionActivityIndex(() => false)
    activity.set('session', { cwd, lastActiveAt: at })
    expect(activity.answer({ kind: 'commandRootActivity', roots: [alias] })).toBe(Date.parse(at))
  })

  it('keeps display and repository paths while matching repository aliases', () => {
    const repos = createHeaderRepositoryRelations()
    runInAction(() => {
      repos.set('repo', {
        path: root,
        machineId: 'machine',
        worktrees: [{ path: wt }],
      } as HeaderRows['repository'])
      repos.flush()
    })
    const seen: unknown[] = []
    const stop = autorun(() => seen.push(repos.repositoryScope(cwd, 'machine')))
    try {
      expect(repos.group(alias)).toEqual(['repo'])
      expect(seen[0]).toMatchObject({
        repoPath: root,
        handoff: { repoPath: root, worktreePath: wt },
      })
      expect(repoLabelOf(root)).toBe(root === '/Repo' ? 'Repo' : 'Podium')
    } finally {
      stop()
    }
  })

  it('groups originless repository aliases and suppresses standalone worktree aliases', () => {
    const views = reposToViews([
      { path: root, machineId: 'machine', worktrees: [{ path: wt }] },
      { path: alias, machineId: 'machine', worktrees: [] },
      { path: cwd.slice(0, -4), machineId: 'machine', worktrees: [] },
    ] as never)
    expect(views).toHaveLength(1)
    expect(views[0]?.path).toBe(root)
    expect(views[0]?.worktrees.some((tree) => tree.path === wt)).toBe(true)
  })

  it('uses alias keys in moved board and phone target path questions', () => {
    const index = createReaderIndex()
    index.apply({
      type: 'replace',
      rows: [
        {
          kind: 'issue',
          id: 'direct',
          value: { seq: 1, title: 'Direct', stage: 'in_progress', repoPath: root },
        },
        {
          kind: 'issue',
          id: 'joined',
          value: { seq: 2, title: 'Joined', stage: 'in_progress', repoId: 'repo' },
        },
        { kind: 'repo', id: 'repo', value: { repoPath: root } },
      ],
    } as never)
    expect([...index.ids({ kind: 'boardIssues', projectPaths: [alias] })].sort()).toEqual([
      'direct',
      'joined',
    ])
    const question = {
      kind: 'mobileIssueTargets',
      repoPath: alias,
      query: '',
      limit: 10,
      excludeId: '',
      prefixes: {},
    } as const
    expect([...index.ids(question)]).toEqual(['joined', 'direct'])
    const before = index.revision(question)
    index.apply({
      type: 'update',
      rows: [
        {
          kind: 'issue',
          id: 'joined',
          value: { seq: 2, title: 'Renamed', stage: 'in_progress', repoId: 'repo' },
        },
      ],
    } as never)
    expect(index.revision(question)).toBeGreaterThan(before)
  })

  it('notifies exact and ancestor activity readers across path spelling changes and moves', () => {
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(at) })
    const session = (cwd: string, lastActiveAt: string) => ({
      kind: 'session' as const,
      id: 'activity',
      value: {
        sessionId: 'activity',
        cwd,
        lastActiveAt,
        agentKind: 'codex',
        status: 'live',
        archived: false,
      },
    })
    pool.apply({ type: 'replace', rows: [session(root, at)] })
    const values: number[][] = []
    const stop = autorun(() =>
      values.push([
        pool.queries.activity({ kind: 'commandRootActivity', roots: [alias], match: 'exact' }),
        pool.queries.activity({ kind: 'commandRootActivity', roots: [alias] }),
        pool.queries.activity({ kind: 'commandRootActivity', roots: [alias], agentsOnly: true }),
      ]),
    )
    const later = '2026-10-07T12:00:00Z'
    try {
      expect(values.at(-1)).toEqual([Date.parse(at), Date.parse(at), Date.parse(at)])
      pool.apply({ type: 'update', rows: [session(alias, later)] })
      expect(values.at(-1)).toEqual([Date.parse(later), Date.parse(later), Date.parse(later)])
      pool.apply({ type: 'update', rows: [session(cwd, later)] })
      expect(values.at(-1)).toEqual([0, Date.parse(later), Date.parse(later)])
      pool.apply({ type: 'update', rows: [session(alias + 'ish', later)] })
      expect(values.at(-1)).toEqual([0, 0, 0])
    } finally {
      stop()
      pool.dispose()
    }
  })

  it('shares a containment observer across aliases and invalidates it when the issue moves', () => {
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(at) })
    const issue = (worktreePath: string) => ({
      kind: 'issue' as const,
      id: 'container',
      value: {
        id: 'container',
        seq: 1,
        title: 'Container',
        repoPath: root,
        worktreePath,
        stage: 'in_progress',
        archived: false,
      },
    })
    pool.apply({ type: 'replace', rows: [issue(wt)] })
    const values: (string | undefined)[][] = []
    const stop = autorun(() =>
      values.push([
        pool.queries.containingIssueId(cwd),
        pool.queries.containingIssueId(`${wt}/src`),
      ]),
    )
    try {
      expect(values.at(-1)).toEqual(['container', 'container'])
      const dependencies = getDependencyTree(stop).dependencies ?? []
      expect(
        dependencies.filter((value) => value.name.startsWith('history.containingIssue:')),
      ).toHaveLength(1)
      pool.apply({ type: 'update', rows: [issue(alias + 'ish')] })
      expect(values.at(-1)).toEqual([undefined, undefined])
    } finally {
      stop()
      pool.dispose()
    }
  })

  it('resolves saved automation aliases while retaining the original target spelling and label', () => {
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(at) })
    pool.sources.register(['settingsCatalog', 'settingsRepository'], {
      read: (entity: string) =>
        entity === 'settingsCatalog'
          ? { repositories: ['repository'], machines: [] }
          : { path: root, kind: 'repository', worktrees: [] },
      dispose() {},
    } as never)
    const view = automationViews(pool)
    try {
      expect(view.targetForPath(alias, alias)).toEqual({
        value: root,
        label: root === '/Repo' ? 'Repo' : 'Podium',
        availability: 'available',
      })
      expect(view.targets(alias).ids).not.toContain(`saved:${alias}`)
    } finally {
      pool.dispose()
    }
  })
})

it('keeps POSIX root prefix scans consistent with indexed prefix candidates', () => {
  expect(longestPrefixPath('/x', ['/'])).toBeNull()
  expect([...prefixCandidates('/x')]).not.toContain('/')
  expect(longestPrefixPath('/', ['/'])).toBe('/')
  expect(longestPrefixPath('/x/y', ['/', '/x'])).toBe('/x')
  expect(longestPrefixPath(String.raw`C:\x`, ['C:\\'])).toBe('C:\\')
  expect(unstarted({ cwd: '/', title: '/', agentKind: 'codex' } as never)).toBe(false)
})
it('does not crash graph indexes or labels on malformed Windows paths', () => {
  const root = String.raw`C:\repo\...`
  const cwd = root + String.raw`\src\a.ts`
  const relations = createRelationIndex(SCHEMA)
  relations.begin()
  relations.changed('worktree', root, false, { path: root })
  relations.changed('session', 'bad', false, {
    sessionId: 'bad',
    cwd,
    agentKind: 'codex',
    status: 'live',
  })
  relations.flush()
  expect(relations.forward('session', 'bad', 'worktree')).toBeNull()
  expect(repoLabelOf(root)).toBe('...')
  const questions = createSessionQuestions(() => false)
  questions.set('bad', { sessionId: 'bad', cwd, agentKind: 'codex', lastActiveAt: at })
  expect(questions.hasWithin(String.raw`C:\repo`)).toBe(false)
  expect(longestPrefixPath(cwd, [String.raw`C:\repo`])).toBeNull()
})

// POD-7311 review F1: grouping agrees with containment, which refuses dot segments.
it.each([
  ['/repo/../etc', ['/repo', '/']],
  ['/repo/./src', ['/repo']],
  [String.raw`C:\repo\..\etc`, [String.raw`C:\repo`, 'C:\\']],
  [String.raw`\\nas\share\repo\..\x`, [String.raw`\\nas\share\repo`]],
])('machine paths: a cwd with a dot segment belongs to no root (%s)', (cwd, roots) => {
  expect(longestPrefixPath(cwd, roots)).toBeNull()
  expect([...prefixCandidates(cwd)]).toEqual([])
})
