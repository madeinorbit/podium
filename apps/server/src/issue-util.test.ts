import type { SessionMeta } from '@podium/model'
import { asMachineId, asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  isMemberCwd,
  liveSessionsUsingWorktree,
  type NudgeCandidate,
  selectMailNudgeSession,
  sessionsForIssue,
  slugifyBranch,
  stageIndex,
} from './issue-util'

const sess = (cwd: string): SessionMeta =>
  ({
    sessionId: cwd,
    agentKind: 'shell',
    title: 't',
    cwd,
    status: 'live',
    createdAt: 't',
    finalActivityAt: 't',
    origin: { kind: 'spawn' },
    archived: false,
  }) as unknown as SessionMeta

describe('slugifyBranch', () => {
  it('builds issue/<seq>-<slug>', () => {
    expect(slugifyBranch(7, 'Fix the Login Flow!')).toBe('issue/7-fix-the-login-flow')
  })
  it('truncates and trims', () => {
    expect(slugifyBranch(1, 'a'.repeat(80)).length).toBeLessThanOrEqual('issue/1-'.length + 40)
  })
  it('handles empty title', () => {
    expect(slugifyBranch(3, '  ')).toBe('issue/3')
  })
})

describe('membership', () => {
  it('matches exact and nested cwds, never when worktree null', () => {
    expect(isMemberCwd(null, '/r/wt')).toBe(false)
    expect(isMemberCwd('/r/wt', '/r/wt')).toBe(true)
    expect(isMemberCwd('/r/wt', '/r/wt/pkg')).toBe(true)
    expect(isMemberCwd('/r/wt', '/r/wt-other')).toBe(false)
  })
  it('filters sessions for non-wire lifecycle consumers', () => {
    const all = [sess('/r/wt'), sess('/r/wt/pkg'), sess('/r/wt'), sess('/other')]
    expect(sessionsForIssue('/r/wt', all)).toHaveLength(3)
  })
})

describe('liveSessionsUsingWorktree', () => {
  it.each([
    ['/repo/wt', '/repo/wt/src', '/repo/wt-other'],
    [String.raw`C:\repo\wt`, 'c:/REPO/wt/src', String.raw`C:\repo\wt-other`],
    [String.raw`\\nas\share\wt`, String.raw`\\NAS\SHARE/wt/src`, String.raw`\\nas\share\wt-other`],
  ])('scopes path containment to the worktree machine for %s', (root, child, sibling) => {
    const machineId = asMachineId('m1')
    const resident = (
      id: string,
      over: Partial<{
        machineId: typeof machineId
        cwd: string
        status: SessionMeta['status']
        archived: boolean
      }> = {},
    ) => ({
      sessionId: asSessionId(id),
      machineId,
      cwd: child,
      status: 'live' as SessionMeta['status'],
      archived: false,
      ...over,
    })
    const live = resident('live')
    const starting = resident('starting', { status: 'starting' })
    const archived = resident('archived', { archived: true })
    const foreign = resident('foreign', { machineId: asMachineId('m2') })
    const sessions = [
      live,
      starting,
      archived,
      foreign,
      resident('sibling', { cwd: sibling }),
      resident('hibernated', { status: 'hibernated' }),
      resident('exited', { status: 'exited' }),
    ]
    expect(liveSessionsUsingWorktree(root, sessions, machineId)).toEqual([live, starting, archived])
    expect(liveSessionsUsingWorktree(root, sessions, machineId, live.sessionId)).toEqual([
      starting,
      archived,
    ])
    expect(liveSessionsUsingWorktree(root, sessions, null)).toEqual([
      live,
      starting,
      archived,
      foreign,
    ])
    expect(liveSessionsUsingWorktree(null, sessions, machineId)).toEqual([])
  })
})

describe('stageIndex', () => {
  it('orders stages', () => {
    expect(stageIndex('proposed')).toBe(0) // curation lane sits before backlog
    expect(stageIndex('backlog')).toBe(1)
    expect(stageIndex('done')).toBe(5)
  })
})

describe('selectMailNudgeSession (agent mail #103)', () => {
  const meta = (o: {
    id: string
    agentKind?: string
    status?: string
    state?: string
    activityAt?: string
  }): NudgeCandidate =>
    ({
      sessionId: o.id,
      agentKind: o.agentKind ?? 'claude-code',
      title: 't',
      cwd: '/r/wt',
      status: o.status ?? 'live',
      createdAt: 't',
      activityAt: o.activityAt ?? '2026-07-06T00:00:00Z',
      origin: { kind: 'spawn' },
      archived: false,
      ...(o.state ? { agentState: { state: o.state, since: 't' } } : {}),
    }) as unknown as NudgeCandidate

  it('single live agent, whatever the server believes it does [POD-4661]', () => {
    expect(selectMailNudgeSession([meta({ id: 'a', state: 'idle' })])).toBe(asSessionId('a'))
    expect(selectMailNudgeSession([meta({ id: 'a', state: 'working' })])).toBe(asSessionId('a'))
  })

  it('several live agents → most recently active (even if another is idle)', () => {
    const picked = selectMailNudgeSession([
      meta({ id: 'old', state: 'idle', activityAt: '2026-07-06T00:00:00Z' }),
      meta({ id: 'new', state: 'working', activityAt: '2026-07-06T01:00:00Z' }),
    ])
    expect(picked).toBe(asSessionId('new'))
  })

  it('ignores shells and non-live sessions; none live → null', () => {
    expect(
      selectMailNudgeSession([
        meta({ id: 'sh', agentKind: 'shell', state: 'idle' }),
        meta({ id: 'gone', status: 'exited', state: 'idle' }),
      ]),
    ).toBeNull()
    // the shell must not count toward the "exactly one live agent" rule
    expect(
      selectMailNudgeSession([
        meta({ id: 'sh', agentKind: 'shell' }),
        meta({ id: 'a', state: 'idle' }),
      ]),
    ).toBe(asSessionId('a'))
  })
})

it.each([
  ['/repo/wt', '/repo/wt/src', '/repo/wt-other'],
  ['C:\\repo\\wt\\', 'c:/REPO/wt/src', 'C:\\repo\\wt-other'],
  ['\\\\nas\\share\\wt', '\\\\NAS\\SHARE/wt/src', '\\\\nas\\share\\wt-other'],
])('machine paths: issue membership for %s', (root, child, sibling) => {
  expect(isMemberCwd(root, child)).toBe(true)
  expect(isMemberCwd(root, sibling)).toBe(false)
  expect(sessionsForIssue(root, [sess(child), sess(sibling)])).toEqual([sess(child)])
})
