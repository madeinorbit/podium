import { feedAgent } from '@podium/client-core/demo'
import type { AgentState } from '@podium/model'
import { autorun, runInAction } from 'mobx'
import { describe, expect, it } from 'vitest'
import { reportAgents } from '../live-fixture'
import { createPoolNavigationProvider } from '../navigation-provider'
import { MobxPool } from '../pool'
import { sessionRow } from '../session-row'
import { worklistView } from './view-model'

const stamp = '2026-10-08T12:00:00Z'
const issue = (id: string, patch: object = {}) => ({
  id,
  seq: 1,
  title: id,
  stage: 'planning',
  audience: 'human',
  repoPath: '/synthetic',
  createdAt: stamp,
  updatedAt: stamp,
  ...patch,
})
const session = (id: string, owner: string, patch: object = {}) => ({
  sessionId: id,
  issueId: owner,
  cwd: '/synthetic',
  agentKind: 'codex',
  status: 'live',
  archived: false,
  activityAt: stamp,
  agentState: { state: 'working', since: stamp },
  ...patch,
})

it('an until-next-message issue is deferred and is not ready on the shared model', () => {
  const pool = new MobxPool({ selectedIssueId: 'root', coarseNow: Date.parse(stamp) })
  reportAgents(pool)
  pool.apply({
    type: 'replace',
    rows: [
      { kind: 'issue', id: 'root', value: issue('root', { deferUntil: 'next-message' }) as never },
      { kind: 'session', id: 'seat', value: session('seat', 'root') as never },
    ],
  })
  const model = pool.issueObject('root')
  try {
    expect(model.deferred).toBe(true)
    expect(model.ready).toBe(false)
  } finally {
    pool.dispose()
  }
})

describe('the shared replica unread answer', () => {
  const cursor = '2026-10-08T12:00:00Z'
  const earlier = '2026-10-08T11:00:00Z'
  const later = '2026-10-08T13:00:00Z'
  for (const [name, patch, member, expected] of [
    ['never read', {}, undefined, true],
    ['already read', { readAt: cursor, updatedAt: earlier }, undefined, false],
    ['new issue edit', { readAt: cursor, updatedAt: later }, undefined, true],
    [
      'archived member finished a turn',
      { readAt: cursor, updatedAt: earlier },
      { archived: true, agentKind: 'codex' },
      true,
    ],
    [
      'member without replica timestamp',
      { readAt: cursor, updatedAt: earlier },
      { archived: true, agentKind: 'codex' },
      true,
    ],
    [
      'shell activity',
      { readAt: cursor, updatedAt: earlier },
      { archived: true, agentKind: 'shell' },
      false,
    ],
    ['deleted', { deletedAt: later }, undefined, false],
    [
      'cold read',
      { stage: 'done', closedAt: earlier, updatedAt: earlier, readAt: cursor },
      undefined,
      false,
    ],
  ] as const)
    it(name, () => {
      const pool = new MobxPool(
        { selectedIssueId: null, coarseNow: Date.parse(stamp) },
        undefined,
        name === 'cold read' ? { load: () => undefined, schedule: () => () => {} } : undefined,
      )
      reportAgents(pool)
      if (name === 'member without replica timestamp') {
        const fact = pool.issueSessionFact.bind(pool)
        Object.defineProperty(pool, 'issueSessionFact', {
          value: (id: string, key: Parameters<typeof fact>[1]) =>
            key === 'replicaTurnFinishedAt' ? undefined : fact(id, key),
        })
      }
      pool.apply({
        type: 'replace',
        rows: [
          { kind: 'issue', id: 'root', value: issue('root', patch) as never },
          ...(member
            ? [
                {
                  kind: 'session' as const,
                  id: 'member',
                  value: session('member', 'root', {
                    ...member,
                    activityAt: later,
                    agentState: {
                      state: 'idle',
                      since: later,
                      outcome: 'done',
                      turnFinishedAt: later,
                    },
                  }) as never,
                },
              ]
            : []),
        ],
      })
      try {
        expect(pool.issueObject('root').unread).toBe(expected)
      } finally {
        pool.dispose()
      }
    })
})

it('an outgoing message, a stopped turn and commands leave the dot alone, a failed turn lights it', () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  const { live } = reportAgents(pool)
  const readAt = '2026-10-08T12:05:00Z'
  const sent = '2026-10-08T12:07:00Z'
  const failed = '2026-10-08T12:08:00.000Z'
  pool.apply({
    type: 'replace',
    rows: [
      { kind: 'issue', id: 'root', value: issue('root', { readAt }) as never },
      { kind: 'session', id: 'seat', value: session('seat', 'root', { readAt }) as never },
      { kind: 'session', id: 'other', value: session('other', 'root', { readAt }) as never },
    ],
  })
  const navigation = createPoolNavigationProvider(pool)
  const report = (state: AgentState) =>
    runInAction(() =>
      live.applyActivityFeed([
        {
          kind: 'update',
          changed: [
            {
              id: 'other',
              activityAt: state.since,
              agent: feedAgent(state),
              live: true,
              busy: false,
            },
          ],
          removed: [],
        },
      ]),
    )
  const task = pool.issueObject('root')
  const row = worklistView(pool).row(task)
  let dots: boolean[] = []
  const stop = autorun(() => {
    const plain = sessionRow(pool, 'other')
    const focused = navigation.session('other')
    dots = [
      pool.sessionObject('other').unread,
      typeof plain === 'object' && plain.unread,
      typeof focused === 'object' && focused.unread,
      task.unread,
      row.visibleUnread,
    ]
  })
  try {
    const quiet = [false, false, false, false, false]
    expect(dots).toEqual(quiet)
    report({ state: 'working', since: sent, turnStartedAt: sent, turnFinishedAt: stamp })
    expect(dots).toEqual(quiet)
    report({ state: 'idle', since: sent, outcome: 'interrupted', turnFinishedAt: stamp })
    expect(dots).toEqual(quiet)
    // /rename or manual /compact: idle with no outcome and no new finished turn.
    report({ state: 'idle', since: sent, turnFinishedAt: stamp })
    expect(dots).toEqual(quiet)
    expect(navigation.activityAt('root')).toBe(stamp)
    report({
      state: 'error',
      since: failed,
      error: { class: 'rate_limit', retryable: true },
      turnFinishedAt: failed,
    })
    expect(dots).toEqual([true, true, true, true, true])
    expect(navigation.activityAt('root')).toBe(failed)
    expect(pool.sessionObject('seat').unread).toBe(false)
    pool.apply({
      type: 'update',
      rows: [{ kind: 'issue', id: 'root', value: issue('root', { readAt: failed }) as never }],
    })
    expect(dots).toEqual([true, true, true, false, false])
  } finally {
    stop()
    pool.dispose()
  }
})
