import type { SessionView } from '@podium/client-core/session-values'
import {
  isSessionWorking,
  motionPhase,
  sessionAtWork,
  sessionPresentOnTask,
  sessionSettled,
} from '@podium/client-core/values'
import { sessionWord, wordWantsAttention } from '@podium/model/browser'
import { autorun } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { here, requireHere } from './lookup'
import { missionView, settled } from './mission-view'
import { reportAgents } from './live-fixture'
import { MobxPool } from './pool'
import { LOADING } from './worklist/rollup'

// Written against the pre-move mission predicates and row contract. These
// expectations remain independent of the shared-model implementations.
const stamp = '2026-10-07T12:00:00Z'
const pools: MobxPool[] = []
afterEach(() => {
  pools.splice(0).forEach((pool) => pool.dispose())
  vi.restoreAllMocks()
})
const issueRow = (patch: object = {}) => ({
  id: 'root',
  seq: 1,
  title: 'Mission',
  stage: 'in_progress',
  parentId: null,
  deps: [],
  repoPath: '/synthetic',
  createdAt: stamp,
  updatedAt: stamp,
  ...patch,
})
const sessionRow = (patch: object = {}) =>
  ({
    sessionId: 'crew',
    issueId: 'root',
    title: 'Agent',
    cwd: '/synthetic',
    agentKind: 'codex',
    status: 'live',
    archived: false,
    createdAt: stamp,
    activityAt: stamp,
    agentState: { state: 'idle', since: stamp, outcome: 'done', turnFinishedAt: stamp },
    ...patch,
  }) as SessionView
function open(issue: object = issueRow(), sessions: SessionView[] = [sessionRow()], cold = false) {
  const records = [
    { kind: 'issue' as const, id: 'root', value: issue as never },
    ...sessions.map((value) => ({
      kind: 'session' as const,
      id: value.sessionId,
      value: value as never,
    })),
  ]
  const load = vi.fn(
    (entity: string, id: string) =>
      records.find((row) => row.kind === entity && row.id === id)?.value,
  )
  const pool = new MobxPool(
    { selectedIssueId: null, coarseNow: Date.parse(stamp) },
    undefined,
    cold ? { load, schedule: () => () => {} } : undefined,
  )
  reportAgents(pool)
  pools.push(pool)
  pool.apply({ type: 'replace', rows: records })
  return { pool, load, view: missionView(pool) }
}
function tracked<T>(read: () => T): T {
  let value!: T
  const stop = autorun(() => {
    value = settled(read) as T
  })
  stop()
  return value
}

const patches = [
  {},
  { archived: true },
  // A shell has no agent, so no agent's state.
  { agentKind: 'shell', agentState: undefined },
  { status: 'exited' },
  { status: 'starting' },
  { agentState: { state: 'working' } },
  { agentState: { state: 'blocked' } },
  { agentState: { state: 'error' } },
  { offer: { createdAt: stamp } },
  { archived: true, offer: { createdAt: stamp } },
  { status: 'exited', agentState: { state: 'error' } },
]
const old = {
  archived: (row: SessionView) => Boolean(row.archived),
  open: sessionPresentOnTask,
  onRoster: (row: SessionView) => !row.archived && row.agentKind !== 'shell',
  atWork: sessionAtWork,
  executing: isSessionWorking,
  // The shared word (POD-6110); the legacy `asking` comparison lives in client-core's mission.test.
  attention: (row: SessionView) => wordWantsAttention(sessionWord(row)),
  motion: motionPhase,
  settled: sessionSettled,
}
describe.each(Object.entries(old))('session %s parity', (name, answer) => {
  it.each(patches)('matches the previous answer for %j', (patch) => {
    const row = sessionRow(patch),
      { pool } = open(issueRow(), [row])
    const model = requireHere(pool.model('session', row.sessionId))! as unknown as Record<
      string,
      unknown
    >
    expect(tracked(() => model[name])).toBe(answer(row))
  })
  it('rejects a deliberately wrong new field', () => {
    const row = sessionRow(),
      { pool } = open(),
      model = requireHere(pool.model('session', row.sessionId))!
    Object.defineProperty(model, name, { configurable: true, get: () => !answer(row) })
    expect(() =>
      expect((model as unknown as Record<string, unknown>)[name]).toBe(answer(row)),
    ).toThrow()
  })
})

it.each([
  {},
  { archived: true },
  { deletedAt: stamp },
  { stage: 'done' },
])('issue visibility matches the old archive/deletion rule for %j', (patch) => {
  const row = issueRow(patch),
    { pool } = open(row, [])
  expect(tracked(() => pool.issueObject('root').visible)).toBe(
    !('archived' in row && row.archived) && !('deletedAt' in row && row.deletedAt),
  )
})

it.each(patches)('issue live and lead match the old mission crew for %j', (patch) => {
  const row = sessionRow(patch),
    { pool } = open(issueRow({ coordinatorSessionId: row.sessionId }), [row])
  expect(tracked(() => pool.issueObject('root').live)).toBe(sessionPresentOnTask(row))
  expect(tracked(() => pool.issueObject('root').hasLead)).toBe(
    old.onRoster(row) && sessionPresentOnTask(row),
  )
})

it('member summary preserves raw membership, ID phase order and activity', () => {
  const { pool, view } = open(issueRow(), [
    sessionRow({ sessionId: 'z', agentState: { state: 'working' } }),
    sessionRow({ sessionId: 'a', agentState: { state: 'blocked' } }),
    sessionRow({ sessionId: 'shell', agentKind: 'shell' }),
  ])
  const model = pool.issueObject('root')
  const previous = tracked(() => view.issueMembers('root'))
  expect(previous).not.toBe(LOADING)
  if (previous === LOADING) throw LOADING
  expect(tracked(() => model.memberSessionIds)).toEqual(previous.ids)
  expect(tracked(() => model.memberSummary)).toEqual(previous.summary)
  expect(tracked(() => model.memberLatestTurnMs)).toBe(previous.latest)
  expect(tracked(() => model.memberSessionIds)).toEqual(['a', 'z'])
  expect(tracked(() => model.memberSummary)).toEqual({
    total: 2,
    // Work of a machine this app has no link to is not counted as such.
    byPhase: { 'needs-you': 1, idle: 1 },
  })
  expect(tracked(() => Object.keys(model.memberSummary.byPhase))).toEqual(['needs-you', 'idle'])
})

it.each([
  'visible',
  'live',
  'hasLead',
  'memberSummary',
  'memberSessionIds',
  'memberLatestTurnMs',
] as const)('rejects a deliberately wrong issue %s field', (name) => {
  const { pool } = open(issueRow({ coordinatorSessionId: 'crew' }))
  const model = pool.issueObject('root'),
    expected = tracked(() => model[name])
  const wrong =
    name === 'memberSummary'
      ? { total: 999, byPhase: {} }
      : name === 'memberSessionIds'
        ? ['wrong']
        : name === 'memberLatestTurnMs'
          ? -Infinity
          : !expected
  Object.defineProperty(model, name, { configurable: true, get: () => wrong })
  expect(() => expect(model[name]).toEqual(expected)).toThrow()
})

// `lastInput` is a live reading now (the session.condition topic, POD-6764),
// not a fact of the row, so it has no raw-row counterpart to match.
it.each([
  'moved',
  'activityAt',
  'transcript',
  'historyKind',
  'rosterEligible',
] as const)('history %s matches the old raw-row fact and rejects a mutation', (name) => {
  const row = sessionRow({
    archived: true,
    lastInputAt: stamp,
    transcriptAvailable: true,
    handoffTarget: 'Other machine',
  })
  const { pool } = open(issueRow(), [row]),
    model = pool.sessionObject('crew')
  const expected = {
    moved: Boolean(row.handoffTarget),
    activityAt: row.activityAt,
    lastInput: row.lastInputAt,
    transcript: row.transcriptAvailable,
    historyKind: row.agentKind,
    rosterEligible: row.agentKind !== 'shell',
  }[name]
  expect(tracked(() => model[name])).toBe(expected)
  Object.defineProperty(model, name, { configurable: true, get: () => 'wrong' })
  expect(() => expect(model[name]).toBe(expected)).toThrow()
})
