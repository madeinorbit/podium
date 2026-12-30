import { createRequire } from 'node:module'
import type { PendingOverlay } from '@podium/client-core/command-reducers'
import type { ReplicaAddressedBatch, ReplicaKind } from '@podium/client-core/replica'
import { addSink, type LogRecord, resetLogging } from '@podium/logger'
import { asIssueId, asUserId, issueUserStateRowId } from '@podium/model'
import { autorun, computed, getDependencyTree, observe, onReactionError, Reaction } from 'mobx'
import { afterEach, expect, it, vi } from 'vitest'
import { EMPTY_PENDING } from '../../../../tests/worklist/shared/src/row-source'
import { createWorklistPool } from '../create'
import { enableDebugNames } from '../debug-name'
import { here, omitGone } from '../lookup'
import { worklistGroups } from '../worklist/groups'
import { type IssueSessionFacts, IssueSessionFactsIndex } from './issue-session-facts'
import { fixedLocals } from './locals-source'
import { createRowSource, type RowSourceOptions, type RowSourceReplica } from './row-source'
import type { SliceSession } from './slice-types'
import type { RowSourceEvent } from './source'

function fixture(options: RowSourceOptions = { pending: EMPTY_PENDING }) {
  const tables = new Map<ReplicaKind, Map<string, Record<string, unknown>>>()
  let addressed: (batch: ReplicaAddressedBatch) => void = () => {}
  const replica: RowSourceReplica = {
    row: (kind, id) => tables.get(kind)?.get(id),
    rows: vi.fn((kind: ReplicaKind) => [...(tables.get(kind)?.values() ?? [])]),
    subscribeAddressedBatch(listener) {
      addressed = listener
      return () => {
        addressed = () => {}
      }
    },
  }
  const source = createRowSource({ principal: { userId: 'operator' } }, replica, options)
  function put(kind: ReplicaKind, id: string, value: Record<string, unknown>) {
    let table = tables.get(kind)
    if (!table) {
      table = new Map()
      tables.set(kind, table)
    }
    table.set(id, value)
  }
  function session(id: string, title: string) {
    put('sessions', id, { sessionId: id, title, status: 'running' })
  }
  return {
    source,
    replica,
    tables,
    put,
    session,
    replace() {
      addressed({ type: 'replace', reason: 'bootstrap' })
    },
    address(...rows: { kind: ReplicaKind; id: string }[]) {
      addressed({ type: 'update', rows })
    },
    update(...ids: string[]) {
      addressed({ type: 'update', rows: ids.map((id) => ({ kind: 'sessions', id })) })
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  resetLogging()
})

it('keeps bootstrap positions stable across priority reads, removal and appended rows', () => {
  const f = fixture()
  for (const id of ['a', 'b', 'c']) f.session(id, id)
  const source = f.source.source
  try {
    expect(source.bootstrapPosition!('session', 'c')).toBe(3)
    f.tables.get('sessions')!.delete('a')
    f.session('d', 'd')
    expect(source.bootstrapPosition!('session', 'd')).toBe(4)
    const records = [...source.bootstrapRows!()].filter((row) => row.kind === 'session')
    expect(records.map((row) => [row.id, row.sourcePosition])).toEqual([
      ['b', 2],
      ['c', 3],
      ['d', 4],
    ])
    source.releaseBootstrap!()
    expect(source.bootstrapPosition!('session', 'b')).toBe(1)
    f.replace()
    f.source.flush()
    expect(source.bootstrapPosition!('session', 'c')).toBe(2)
  } finally {
    f.source.dispose()
  }
})

it('prioritizes bootstrap mission members, provenance and resume peers through existing metadata', () => {
  const f = fixture()
  const putIssue = (id: string, patch: object = {}) =>
    f.put('issueProjections', id, {
      id,
      title: id,
      seq: 1,
      audience: 'human',
      stage: 'in_progress',
      ...patch,
    })
  putIssue('root')
  putIssue('child', { parentId: 'root' })
  putIssue('hidden', { parentId: 'root', archived: true })
  putIssue('hidden-child', { parentId: 'hidden' })
  putIssue('spin', { startedBySession: 'sender', stage: 'backlog' })
  putIssue('spin-child', { parentId: 'spin' })
  putIssue('continuation', { startedBySession: 'spin-sender' })
  putIssue('departed', { startedBySession: 'sender' })
  f.put('issueDeps', 'departed-origin', {
    id: 'departed-origin',
    fromId: 'departed',
    toId: 'root',
    type: 'discovered-from',
  })
  f.put('sessions', 'sender', {
    sessionId: 'sender',
    issueId: 'child',
    agentKind: 'codex',
    status: 'exited',
    resume: { kind: 'codex', value: 'conversation' },
  })
  f.put('sessions', 'spin-sender', {
    sessionId: 'spin-sender',
    issueId: 'spin',
    agentKind: 'codex',
    status: 'live',
  })
  f.put('sessions', 'peer', {
    sessionId: 'peer',
    issueId: 'outside',
    agentKind: 'codex',
    status: 'hibernated',
    resume: { kind: 'codex', value: 'conversation' },
  })
  f.replace()
  f.source.flush()
  const stubs = new Map(f.tables.get('issueProjections'))
  f.replica.loader = () => ({
    online: false,
    firstDownload: false,
    request() {},
    show: () => () => {},
    status: () => 'loading',
    isComplete: () => undefined,
    wasRefused: () => false,
    stubOf: (_entity, id) => stubs.get(id),
    stubsByParent: (id) =>
      [...stubs.values()].filter((row) => row.parentId === id).map((row) => row.id as string),
    stubRows: () => [],
    subscribe: () => () => {},
  })
  try {
    const scope = f.source.source.bootstrapRelated!('child')!
    expect(scope.rootId).toBe('root')
    expect(
      scope.rows
        .filter((row) => row.kind === 'issue')
        .map((row) => row.id)
        .sort(),
    ).toEqual(['child', 'continuation', 'root', 'spin'])
    expect(
      scope.rows
        .filter((row) => row.kind === 'session')
        .map((row) => row.id)
        .sort(),
    ).toEqual(['peer', 'sender', 'spin-sender'])
    // Current rows can move ahead of the stub metadata, including a queued edit.
    putIssue('elsewhere')
    putIssue('child', { parentId: 'elsewhere' })
    const moved = f.source.source.bootstrapRelated!('child')!
    expect(moved.rootId).toBe('elsewhere')
    expect(moved.rows.some((row) => row.kind === 'issue' && row.id === 'child')).toBe(true)
    expect(f.source.source.bootstrapRelated!('root')!.rows).toEqual([{ kind: 'issue', id: 'root' }])
  } finally {
    f.source.dispose()
  }
})

it('files a normalized issue without a repository through the live worklist reaction', () => {
  const f = fixture()
  // IssueProjection omits an unset repoId. issueInput also removes repoPath,
  // which is derived from the repo companion rather than stored on the issue.
  const issue = {
    id: 'unscoped',
    seq: 1,
    title: 'Unscoped task',
    stage: 'in_progress',
    audience: 'human',
    createdAt: '2026-10-01',
    updatedAt: '2026-10-01',
  }
  f.put('issueProjections', issue.id, issue)
  const errors: unknown[] = []
  const stopErrors = onReactionError((error) => errors.push(error))
  const handle = createWorklistPool(
    f.source.source,
    fixedLocals({ selectedIssueId: null, coarseNow: Date.parse('2026-10-08') }).source,
  )
  try {
    // Checking only source.flush() would pass: MobX catches the filing error.
    expect(errors).toEqual([])
    expect(handle.pool.issueObject(issue.id).repoPath).toBe('')
    expect(worklistGroups(handle.pool).layout.groups).toMatchObject([
      { key: '', rowIds: [issue.id] },
    ])

    f.put('issueProjections', issue.id, { ...issue, title: 'Renamed task' })
    f.address({ kind: 'issueProjections', id: issue.id })
    f.source.flush()
    expect(errors).toEqual([])
    expect(handle.pool.issueObject(issue.id).repoPath).toBe('')
    expect(worklistGroups(handle.pool).layout.groups).toMatchObject([
      { key: '', rowIds: [issue.id] },
    ])

    // The repo can arrive before its path. Subsequent companion updates must
    // still reach the same issue and refile its group without a fresh row.
    f.put('repos', 'repo', { id: 'repo', prefix: 'APP', name: 'Project' })
    f.put('issueProjections', issue.id, { ...issue, repoId: 'repo' })
    f.address({ kind: 'repos', id: 'repo' }, { kind: 'issueProjections', id: issue.id })
    f.source.flush()
    expect(handle.pool.issueObject(issue.id).repoPath).toBe('')
    expect(worklistGroups(handle.pool).layout.groups).toMatchObject([
      { key: 'repo', label: 'Project', rowIds: [issue.id] },
    ])

    f.put('repos', 'repo', { id: 'repo', prefix: 'APP', name: 'Project', repoPath: '/project' })
    f.address({ kind: 'repos', id: 'repo' })
    f.source.flush()
    expect(handle.pool.issueObject(issue.id).repoPath).toBe('/project')

    // Removing the optional join key on a background publication is the
    // same valid shape as the first download, with no stale path retained.
    f.put('issueProjections', issue.id, issue)
    f.address({ kind: 'issueProjections', id: issue.id })
    f.source.flush()
    expect(handle.pool.issueObject(issue.id).repoPath).toBe('')
    expect(worklistGroups(handle.pool).layout.groups).toMatchObject([
      { key: '', rowIds: [issue.id] },
    ])
    expect(errors).toEqual([])
  } finally {
    handle.dispose()
    f.source.dispose()
    stopErrors()
  }
})

it('leaves message and interaction kinds to their source without enumerating core records', () => {
  const f = fixture()
  f.put('issueProjections', 'issue', { id: 'issue', title: 'Issue' })
  f.session('session', 'Session')
  try {
    expect(f.source.source.snapshot('issue')).toHaveLength(1)
    expect(f.source.source.snapshot('session')).toHaveLength(1)
    vi.mocked(f.replica.rows).mockClear()
    expect(f.source.source.snapshot('messageRecord')).toEqual([])
    expect(f.source.source.snapshot('pendingInteraction')).toEqual([])
    expect(f.replica.rows).not.toHaveBeenCalled()
  } finally {
    f.source.dispose()
  }
})

it.each([
  1, 4,
])('matches the old pending sweep through addressed edits and retirement at %sx', (scale) => {
  const maps = {
    sessions: new Map<string, readonly PendingOverlay[]>(),
    sessionUserStates: new Map<string, readonly PendingOverlay[]>(),
    issueProjections: new Map<string, readonly PendingOverlay[]>(),
    issueUserStates: new Map<string, readonly PendingOverlay[]>(),
    effects: new Map<string, readonly PendingOverlay[]>(),
  }
  const none = new Map<string, readonly PendingOverlay[]>()
  const f = fixture({
    pending: { byRow: (kind) => (maps as Record<string, typeof none>)[kind] ?? none },
  })
  const held = new Map<string, unknown>()
  const stop = f.source.source.subscribe((event) => {
    if (event.type === 'replace') held.clear()
    for (const row of event.rows) {
      if (row.value === undefined) held.delete(`${row.kind}:${row.id}`)
      else held.set(`${row.kind}:${row.id}`, row.value)
    }
  })
  // snapshot retains the old whole-kind pending resolver as the answer oracle.
  const parity = () => {
    const rebuilt = new Map<string, unknown>()
    for (const kind of ['session', 'issue'] as const)
      for (const row of f.source.source.snapshot(kind))
        if (row.value !== undefined) rebuilt.set(`${kind}:${row.id}`, row.value)
    // The oracle covers sessions and issues; the principal's settings row
    // (POD-6673) is not part of the sweep it retains.
    const sweep = new Map(
      [...held].filter(([key]) => key.startsWith('session:') || key.startsWith('issue:')),
    )
    expect(sweep).toEqual(rebuilt)
  }
  const edit = (entity: keyof typeof maps, id: string, patch: Record<string, unknown>) => {
    maps[entity].set(id, [{ op: 'patch', key: `${entity}:${id}`, entity, id, patch }])
    f.source.repaint([{ kind: entity.startsWith('session') ? 'session' : 'issue', id }])
    parity()
  }
  try {
    f.session('active', 'server')
    f.put('issueProjections', 'issue', { id: 'issue', title: 'server' })
    for (let i = 0; i < 32 * scale; i++) f.session(`pending-${i}`, 'server')
    f.replace()
    f.source.flush()
    parity()
    for (let i = 0; i < 32 * scale; i++) edit('sessions', `pending-${i}`, { title: 'pending' })
    edit('sessions', 'active', { title: 'painted' })
    edit('sessionUserStates', 'active', { readAt: '2026-10-08' })
    edit('issueProjections', 'issue', { title: 'painted issue' })
    edit('issueUserStates', 'issue', { snoozedUntil: '2026-10-10' })
    f.source.stats.reset()
    f.put('sessions', 'active', {
      sessionId: 'active',
      title: 'server',
      status: 'running',
      finalActivityAt: '2026-10-09', finalTurnFinishedAt: '2026-10-09',
    })
    f.update('active')
    f.source.flush()
    console.info(
      '[pending heartbeat]',
      JSON.stringify({ scale, rowsVisited: f.source.stats.rowsVisited }),
    )
    expect(f.source.stats.rowsVisited).toBe(1)
    parity()
    for (const entity of Object.keys(maps) as (keyof typeof maps)[]) {
      const id = entity.startsWith('session') ? 'active' : 'issue'
      maps[entity].delete(id)
      f.source.repaint([{ kind: entity.startsWith('session') ? 'session' : 'issue', id }])
      parity()
    }
    // A pending insert and its rollback have no feed row to name them.
    edit('sessions', 'insert', { sessionId: 'insert', title: 'inserted' })
    maps.sessions.delete('insert')
    f.source.repaint([{ kind: 'session', id: 'insert' }])
    parity()
    f.tables.get('sessions')!.delete('active')
    f.update('active')
    f.source.flush()
    parity()
  } finally {
    stop()
    f.source.dispose()
  }
})

/** Feed failures log through @podium/logger (no console sink in tests), so
 * collect the records instead of spying on console.error. */
function collectFeedLogs() {
  const seen: LogRecord[] = []
  addSink({
    name: 'row-source-test',
    write: (record) => {
      seen.push(record)
    },
  })
  return seen
}

function expectFeedLogged(seen: LogRecord[], msg: string, error: Error) {
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({
    level: 'error',
    ns: 'client-graph:feed-diagnostics',
    msg,
    err: { name: error.name, message: error.message },
  })
}

it('counts a throwing pool listener and replaces the half-applied pool on the next flush', () => {
  const f = fixture()
  for (const id of ['a', 'b', 'c']) f.session(id, 'before')
  const handle = createWorklistPool(
    f.source.source,
    fixedLocals({ selectedIssueId: null, coarseNow: 0 }).source,
  )
  const error = new Error('planted listener failure')
  const seen = collectFeedLogs()
  let fail = true
  const stop = observe(handle.pool.tables.session, (change) => {
    if (change.name === 'b' && fail) {
      fail = false
      throw error
    }
  })
  const events: RowSourceEvent[] = []
  f.source.source.subscribe((event) => events.push(event))
  try {
    for (const id of ['a', 'b', 'c']) f.session(id, 'after')
    f.update('a', 'b', 'c')
    expect(f.source.flush()?.type).toBe('update')
    expect(omitGone(handle.pool.row('session', 'a'))).toMatchObject({ title: 'after' })
    expect(omitGone(handle.pool.row('session', 'c'))).toMatchObject({ title: 'before' })
    expect(f.source.stats).toMatchObject({ applyErrors: 1 })
    expect(handle.pool.diagnostics).toBe(f.source.source.diagnostics)
    expect(handle.pool.diagnostics).toMatchObject({ errors: 1, resyncPending: true })
    expectFeedLogged(seen, '[pool feed] listener:update failed', error)
    expect(f.source.flush()?.type).toBe('replace')
    expect(omitGone(handle.pool.row('session', 'c'))).toMatchObject({ title: 'after' })
    expect(events.map((event) => event.type)).toEqual(['update', 'replace'])
    expect(f.source.flush()).toBeNull()
    expect(handle.pool.diagnostics).toMatchObject({ replaceResyncs: 1, resyncPending: false })
  } finally {
    stop()
    handle.dispose()
    f.source.dispose()
  }
})

it('automatically resyncs without another replica signal and keeps other listeners running', async () => {
  const f = fixture()
  const seen = collectFeedLogs()
  const events: RowSourceEvent[] = []
  f.source.source.subscribe(
    vi.fn().mockImplementationOnce(() => {
      throw new Error('one failure')
    }),
  )
  f.source.source.subscribe((event) => events.push(event))
  try {
    f.session('a', 'new')
    f.update('a')
    await Promise.resolve()
    expect(events.map((event) => event.type)).toEqual(['update'])
    await Promise.resolve()
    expect(events.map((event) => event.type)).toEqual(['update', 'replace'])
    expect(f.source.source.diagnostics).toMatchObject({
      errors: 1,
      replaceResyncs: 1,
      resyncPending: false,
    })
    expect(seen).toHaveLength(1)
  } finally {
    f.source.dispose()
  }
})

it('counts every failure, logs once per event kind, and bounds a failing recovery', () => {
  const queued: (() => void)[] = []
  vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
    queued.push(callback)
  })
  const seen = collectFeedLogs()
  const f = fixture()
  const events: RowSourceEvent[] = []
  const stop = f.source.source.subscribe(() => {
    throw new Error('persistent failure')
  })
  f.source.source.subscribe((event) => events.push(event))
  try {
    f.session('a', 'new')
    f.update('a')
    queued.shift()!()
    expect(queued).toHaveLength(1)
    queued.shift()!()
    expect(queued).toHaveLength(0)
    expect(f.source.source.diagnostics).toMatchObject({
      errors: 2,
      resyncPending: true,
      replaceResyncs: 1,
      counts: { 'listener:update': 1, 'listener:replace': 1 },
    })
    f.update('a')
    queued.shift()!()
    expect(queued).toHaveLength(0)
    expect(events.map((event) => event.type)).toEqual(['update', 'replace', 'replace'])
    expect(f.source.stats.applyErrors).toBe(3)
    expect(seen).toHaveLength(2)
    stop()
    expect(f.source.flush()?.type).toBe('replace')
    expect(f.source.source.diagnostics?.resyncPending).toBe(false)
    f.source.stats.reset()
    expect(f.source.stats.applyErrors).toBe(0)
    expect(f.source.source.diagnostics?.errors).toBe(3)
  } finally {
    f.source.dispose()
  }
})

it('recovery includes pending optimism, removals, and rollback', () => {
  const overlays = new Map<string, readonly PendingOverlay[]>()
  const f = fixture({
    pending: { byRow: (kind) => (kind === 'sessions' ? overlays : new Map()) },
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  f.session('removed', 'before')
  f.session('a', 'server')
  const handle = createWorklistPool(
    f.source.source,
    fixedLocals({ selectedIssueId: null, coarseNow: 0 }).source,
  )
  f.source.source.subscribe(
    vi.fn().mockImplementationOnce(() => {
      throw new Error('fail')
    }),
  )
  try {
    f.session('a', 'changed')
    f.update('a')
    f.source.flush()
    overlays.set('a', [
      {
        op: 'patch',
        key: 'edit',
        entity: 'sessions',
        id: 'a',
        patch: { title: 'optimistic' },
      },
    ])
    f.tables.get('sessions')!.delete('removed')
    expect(f.source.repaint([{ kind: 'session', id: 'a' }])?.type).toBe('replace')
    expect(omitGone(handle.pool.row('session', 'a'))).toMatchObject({ title: 'optimistic' })
    expect(here(handle.pool.row('session', 'removed'))).toBeUndefined()
    overlays.clear()
    f.source.repaint([{ kind: 'session', id: 'a' }])
    expect(omitGone(handle.pool.row('session', 'a'))).toMatchObject({ title: 'changed' })
  } finally {
    handle.dispose()
    f.source.dispose()
  }
})

it('disposal cancels queued recovery and a fresh principal has fresh diagnostics', async () => {
  const f = fixture()
  const seen = collectFeedLogs()
  const listener = vi.fn(() => {
    throw new Error('fail')
  })
  f.source.source.subscribe(listener)
  f.session('a', 'value')
  f.update('a')
  f.source.flush()
  f.source.dispose()
  await Promise.resolve()
  expect(listener).toHaveBeenCalledTimes(1)
  expect(seen).toHaveLength(1)
  expect(f.source.flush()).toBeNull()
  expect(f.source.source.diagnostics?.resyncPending).toBe(false)
  const fresh = fixture()
  try {
    expect(fresh.source.source.diagnostics).toMatchObject({
      errors: 0,
      counts: {},
      resyncPending: false,
    })
  } finally {
    fresh.source.dispose()
  }
})

// Kept reference to the pre-change rebuild. This is deliberately independent
// of the running maxima so removal, archive and rehome errors are observable.
function rebuiltFacts(rows: Iterable<Record<string, unknown>>, owner: string): IssueSessionFacts {
  let replicaTurnFinishedAt: string | undefined, tipActivityAt: string | undefined
  for (const row of rows) {
    if (row.issueId !== owner) continue
    const replica = row.agentKind === 'shell' ? undefined : (row.finalTurnFinishedAt as string | undefined)
    const tip = row.archived === true ? undefined : (row.finalActivityAt as string | undefined)
    if (replica && (!replicaTurnFinishedAt || replica > replicaTurnFinishedAt)) replicaTurnFinishedAt = replica
    if (tip && (!tipActivityAt || tip > tipActivityAt)) tipActivityAt = tip
  }
  return { replicaTurnFinishedAt, tipActivityAt }
}
const fields = ['replicaTurnFinishedAt', 'tipActivityAt'] as const

it('matches the old owner-history rebuild on every activity and membership transition', () => {
  const f = fixture(),
    index = new IssueSessionFactsIndex()
  for (const id of ['one', 'two']) f.put('issueProjections', id, { id })
  const change = (id: string, row?: Record<string, unknown>) => {
    if (row) f.put('sessions', id, { sessionId: id, ...row })
    else f.tables.get('sessions')?.delete(id)
    index.install(id, row && { ...row, activityAt: row.finalActivityAt, turnFinishedAt: row.finalTurnFinishedAt })
    f.update(id)
    f.source.flush()
    for (const owner of ['one', 'two']) {
      const expected = rebuiltFacts(f.tables.get('sessions')?.values() ?? [], owner)
      const actual = Object.fromEntries(fields.map((field) => [field, index.read(owner, field)]))
      expect(actual).toEqual(expected)
      // Both the feed and standalone index must match the old rebuild.
      const published = Object.fromEntries(
        fields.map((field) => [field, f.source.source.issueSessionFact!(owner, field)]),
      )
      expect(published).toEqual(expected)
    }
  }
  const seat = { issueId: 'one', agentKind: 'codex', finalActivityAt: '2026-10-01', finalTurnFinishedAt: '2026-10-01', status: 'exited' }
  try {
    change('a', seat)
    change('b', { ...seat, finalActivityAt: '2026-10-02', finalTurnFinishedAt: '2026-10-02' })
    change('archived', { ...seat, archived: true, finalActivityAt: '2026-10-05', finalTurnFinishedAt: '2026-10-05' })
    change('shell', { ...seat, agentKind: 'shell', finalActivityAt: '2026-10-06', finalTurnFinishedAt: '2026-10-06' })
    change('a', { ...seat, finalActivityAt: '2026-10-07', finalTurnFinishedAt: '2026-10-07' })
    change('a', { ...seat, finalActivityAt: '2026-09-01', finalTurnFinishedAt: '2026-09-01' })
    change('b', { ...seat, archived: true, finalActivityAt: '2026-10-02', finalTurnFinishedAt: '2026-10-02' })
    change('b', { ...seat, status: 'exited', issueId: 'two', finalActivityAt: '2026-10-02', finalTurnFinishedAt: '2026-10-02' })
    change('shell', { ...seat, agentKind: 'codex', finalActivityAt: '2026-10-06', finalTurnFinishedAt: '2026-10-06' })
    change('shell')
    change('archived')
    change('a')
    change('b')
    change('a', seat)
    index.clear()
    expect(Object.fromEntries(fields.map((field) => [field, index.read('one', field)]))).toEqual(
      rebuiltFacts([], 'one'),
    )
  } finally {
    f.source.dispose()
  }
})

it.each([1, 4])('records heartbeat owner-history work and watched fields at %sx', (scale) => {
  enableDebugNames()
  const f = fixture()
  f.put('issueProjections', 'one', {
    id: 'one',
    title: 'Issue',
    stage: 'in_progress',
    audience: 'human',
    repoId: 'repo',
    worktreePath: '/synthetic',
    createdAt: '2026-01-01',
    updatedAt: '2026-10-01',
    deps: [],
  })
  f.put('repos', 'repo', { id: 'repo', path: '/synthetic', prefix: 'POD' })
  const row = {
    cwd: '/synthetic',
    sessionId: 'active',
    issueId: 'one',
    agentKind: 'codex',
    status: 'live',
    archived: false,
    finalActivityAt: '2026-10-07', finalTurnFinishedAt: '2026-10-07',
    agentState: { phase: 'working', since: '2026-10-01' },
  }
  for (let i = 0; i < 128 * scale; i++)
    f.put('sessions', `history-${i}`, {
      ...row,
      sessionId: `history-${i}`,
      archived: true,
      status: 'exited',
      finalActivityAt: '2026-01-01', finalTurnFinishedAt: '2026-01-01',
    })
  f.put('sessions', 'active', row)
  f.replace()
  f.source.flush()
  const handle = createWorklistPool(
    f.source.source,
    fixedLocals({ selectedIssueId: 'one', coarseNow: Date.parse('2026-10-08') }).source,
  )
  const issue = handle.pool.issueObject('one'),
    work = handle.pool.worklistRow('one')!
  const watcher = new Reaction('probe:issue-activity', () => {})
  watcher.track(() => {
    void issue.title
    void issue.stage
    void issue.memberLatestTurnMs
    void work.issue.unread
    void work.openOwn
    void work.tip
    void work.rollup
  })
  const names = new Set<string>()
  const visit = (tree: ReturnType<typeof getDependencyTree>) => {
    if (/^(IssueModel|WorklistIssue)[@.]/.test(tree.name)) names.add(tree.name)
    for (const child of tree.dependencies ?? []) visit(child)
  }
  visit(getDependencyTree(watcher))
  const runtime = globalThis as unknown as { Bun?: { gc(force: boolean): void } }
  const heap = () => {
    if (!runtime.Bun) return process.memoryUsage().heapUsed
    runtime.Bun.gc(true)
    runtime.Bun.gc(true)
    return (
      createRequire(import.meta.url)('bun:jsc') as { heapStats(): { heapSize: number } }
    ).heapStats().heapSize
  }
  const original = omitGone(handle.pool.row('issue', 'one'))
  let storedRuns = 0
  const stop = autorun(() => {
    void issue.title
    void issue.stage
    storedRuns++
  })
  try {
    f.source.stats.reset()
    f.put('sessions', 'active', { ...row, status: 'hibernated', finalActivityAt: '2026-10-09', finalTurnFinishedAt: '2026-10-09' })
    f.update('active')
    const event = f.source.flush()
    expect(f.source.stats).toMatchObject({ sessionFactsVisited: 1, sessionFactsRescanned: 0 })
    expect(event?.rows.filter((record) => record.kind === 'issue')).toHaveLength(0)
    expect(omitGone(handle.pool.row('issue', 'one'))).toBe(original)
    expect(storedRuns).toBe(1)
    expect(issue.replicaTurnFinishedAt).toBe('2026-10-09')
    console.info(
      '[issue heartbeat]',
      JSON.stringify({
        scale,
        stats: f.source.stats,
        issueRows: event?.rows.filter((record) => record.kind === 'issue').length,
        rowReplaced: original !== omitGone(handle.pool.row('issue', 'one')),
        storedRuns,
        watchedFields: names.size,
        heapBytes: heap(),
        heapSource: runtime.Bun ? 'JSC full-GC heapSize' : 'process heapUsed',
      }),
    )
  } finally {
    stop()
    watcher.dispose()
    handle.dispose()
    f.source.dispose()
  }
})

it.each([
  false,
  true,
])('publishes a revision-only change to its readers only, and nothing for identical publications (git: %s)', (withGit) => {
  const f = fixture()
  const projection = {
    id: 'one',
    seq: 1,
    title: 'Issue',
    stage: 'in_progress',
    audience: 'human',
    repoId: 'repo',
    createdAt: '2026-01-01',
    updatedAt: '2026-10-01',
    revision: 1,
    description: { value: 'Context', revision: 1 },
    labels: ['quiet'],
    asked: { question: 'Proceed?', options: ['Continue'] },
  }
  f.put('issueProjections', 'one', projection)
  if (withGit) f.put('issueGitStates', 'one', { id: 'one', shared: false, ahead: 1 })
  f.put('repos', 'repo', { id: 'repo', path: '/synthetic', prefix: 'POD' })
  const handle = createWorklistPool(
    f.source.source,
    fixedLocals({ selectedIssueId: 'one', coarseNow: 0 }).source,
  )
  const issue = handle.pool.issueObject('one')
  const runs = { row: 0, title: 0, stage: 0 }
  const readers = [
    computed(() => {
      runs.row++
      return handle.pool.row('issue', 'one')
    }),
    computed(() => {
      runs.title++
      return issue.title
    }),
    computed(() => {
      runs.stage++
      return issue.stage
    }),
  ]
  const stop = autorun(() => {
    for (const reader of readers) reader.get()
  })
  const original = handle.pool.row('issue', 'one')
  try {
    expect(runs).toEqual({ row: 1, title: 1, stage: 1 })
    f.source.stats.reset()
    // The revision is on the row (POD-7556): a title or description edit
    // names it. A revision-only change reaches the row and its revision, and
    // no other field's readers. Count evaluations, even when a computed's
    // equal answer hides the unnecessary work from its observer.
    expect(original).toHaveProperty('revision', 1)
    for (const [revision, published, rowRuns] of [
      [2, 1, 2],
      [3, 1, 3],
      [3, 0, 3],
    ] as const) {
      f.put('issueProjections', 'one', JSON.parse(JSON.stringify({ ...projection, revision })))
      f.address({ kind: 'issueProjections', id: 'one' })
      const event = f.source.flush()
      expect(runs).toEqual({ row: rowRuns, title: 1, stage: 1 })
      expect(event?.rows ?? []).toHaveLength(published)
      expect(handle.pool.row('issue', 'one')).toHaveProperty('revision', revision)
      expect(issue.storedField('revision')).toBe(revision)
    }
    expect(f.source.stats).toMatchObject({ events: 2, rowsVisited: 3 })
    f.put('issueProjections', 'one', {
      ...projection,
      revision: 4,
      title: 'Changed',
      stage: 'review',
    })
    f.address({ kind: 'issueProjections', id: 'one' })
    expect(f.source.flush()?.rows).toHaveLength(1)
    expect(runs).toEqual({ row: 4, title: 2, stage: 2 })
    expect(issue.title).toBe('Changed')
    expect(issue.stage).toBe('review')
    expect(f.source.truth('issueProjections', 'one')).toHaveProperty('revision', 4)
    f.put('issueProjections', 'one', {
      ...projection,
      revision: 5,
      title: 'Changed',
      stage: 'review',
      description: { value: 'Changed context', revision: 2 },
    })
    f.address({ kind: 'issueProjections', id: 'one' })
    expect(f.source.flush()?.rows).toHaveLength(1)
    expect(runs).toEqual({ row: 5, title: 2, stage: 2 })
    expect(handle.pool.row('issue', 'one')).toHaveProperty('description.value', 'Changed context')
  } finally {
    stop()
    handle.dispose()
    f.source.dispose()
  }
})

it.each([
  ['session', 'sessions', 'sessionId'],
  ['issue', 'issueProjections', 'id'],
  ['repo', 'repos', 'id'],
  ['machine', 'machines', 'id'],
] as const)('skips identical %s fields without pending edits and publishes real changes', (kind, replicaKind, idField) => {
  const f = fixture()
  const row = { [idField]: 'one', title: 'before', labels: ['quiet'] }
  f.put(replicaKind, 'one', row)
  const original = f.source.source.snapshot(kind)[0]!.value
  try {
    f.put(replicaKind, 'one', JSON.parse(JSON.stringify(row)))
    f.address({ kind: replicaKind, id: 'one' })
    expect(f.source.flush()).toBeNull()
    f.put(replicaKind, 'one', { ...row, title: 'after' })
    f.address({ kind: replicaKind, id: 'one' })
    const changed = f.source.flush()!.rows[0]!
    expect(changed).toMatchObject({ kind, id: 'one', value: { title: 'after' } })
    expect(changed.value).not.toBe(original)
    f.tables.get(replicaKind)!.delete('one')
    f.address({ kind: replicaKind, id: 'one' })
    expect(f.source.flush()!.rows).toEqual([{ kind, id: 'one', value: undefined }])
    f.put(replicaKind, 'one', row)
    f.address({ kind: replicaKind, id: 'one' })
    expect(f.source.flush()!.rows[0]).toMatchObject({ kind, id: 'one', value: { title: 'before' } })
  } finally {
    f.source.dispose()
  }
})

it('keeps masked remote fields quiet, publishes the revision and then rollback and marker changes', () => {
  const overlays = new Map<string, readonly PendingOverlay[]>()
  const f = fixture({
    pending: { byRow: (kind) => (kind === 'issueProjections' ? overlays : new Map()) },
  })
  const row = { id: 'one', title: 'server', revision: 1 }
  f.put('issueProjections', 'one', row)
  f.source.source.snapshot('issue')
  try {
    overlays.set('one', [
      {
        op: 'patch',
        key: 'title',
        entity: 'issueProjections',
        id: 'one',
        patch: { title: 'painted' },
      },
    ])
    const painted = f.source.repaint([{ kind: 'issue', id: 'one' }])!.rows[0]!.value
    expect(painted).toMatchObject({ title: 'painted', revision: 1 })
    // The remote title stays under the paint; its revision is on the row
    // (POD-7556), so the next text save names the revision the server holds.
    f.put('issueProjections', 'one', { ...row, title: 'remote', revision: 2 })
    f.address({ kind: 'issueProjections', id: 'one' })
    expect(f.source.flush()!.rows[0]).toMatchObject({ value: { title: 'painted', revision: 2 } })
    overlays.clear()
    expect(f.source.repaint([{ kind: 'issue', id: 'one' }])!.rows[0]).toMatchObject({
      value: { title: 'remote' },
    })
    // An echo retirement moves only the revision, and publishes it once.
    overlays.set('one', [
      {
        op: 'patch',
        key: 'title',
        entity: 'issueProjections',
        id: 'one',
        patch: { title: 'echoed' },
      },
    ])
    f.source.repaint([{ kind: 'issue', id: 'one' }])
    f.put('issueProjections', 'one', { ...row, title: 'echoed', revision: 3 })
    overlays.clear()
    expect(f.source.repaint([{ kind: 'issue', id: 'one' }])!.rows[0]).toMatchObject({
      value: { title: 'echoed', revision: 3 },
    })
    f.address({ kind: 'issueProjections', id: 'one' })
    expect(f.source.flush()).toBeNull()
    const userKey = issueUserStateRowId(asUserId('operator'), asIssueId('one'))
    f.put('issueUserStates', userKey, { userId: 'operator', entityId: 'one', readAt: '2026-10-09' })
    f.address({ kind: 'issueUserStates', id: userKey })
    expect(f.source.flush()!.rows[0]).toMatchObject({ value: { readAt: '2026-10-09' } })
  } finally {
    f.source.dispose()
  }
})

it('does not let later snapshots swallow pending updates or inserts and replaces the scope', () => {
  const f = fixture()
  f.session('one', 'before')
  f.source.source.snapshot('session')
  try {
    f.session('one', 'changed')
    f.session('two', 'inserted')
    f.update('one', 'two')
    expect(f.source.source.snapshot('session')).toHaveLength(2)
    expect(f.source.flush()!.rows).toHaveLength(2)
    f.tables.get('sessions')!.delete('one')
    f.replace()
    // The principal's settings row rides every replace too (POD-6673: a record
    // never written is every default), so the scope is read for sessions.
    const replaced = f.source.flush()!
    expect(replaced.type).toBe('replace')
    expect(replaced.rows.filter((row) => row.kind === 'session')).toMatchObject([
      { kind: 'session', id: 'two' },
    ])
    f.session('one', 'changed')
    f.update('one')
    expect(f.source.flush()!.rows[0]).toMatchObject({
      kind: 'session',
      id: 'one',
      value: { title: 'changed' },
    })
  } finally {
    f.source.dispose()
  }
})

it('joins how a stopped session’s agent stood, and never the record’s old state', () => {
  const f = fixture()
  const since = '2026-10-01T00:00:00.000Z'
  const own = {
    cwd: '/synthetic',
    agentKind: 'codex',
    finalActivityAt: since,
    agentState: { phase: 'working', since },
  }
  const finalState = { state: 'error', since, error: { class: 'rate_limit', retryable: true } }
  f.put('sessions', 'stopped', { ...own, sessionId: 'stopped', status: 'exited', finalState })
  f.put('sessions', 'quiet', { ...own, sessionId: 'quiet', status: 'hibernated' })
  f.put('sessions', 'running', { ...own, sessionId: 'running', status: 'live', finalState })
  f.replace()
  f.source.flush()
  const handle = createWorklistPool(
    f.source.source,
    fixedLocals({ selectedIssueId: null, coarseNow: Date.parse(since) }).source,
  )
  const state = (id: string) => (handle.pool.tables.session.get(id) as SliceSession).agentState
  expect(state('stopped')).toEqual(finalState)
  expect(state('quiet')).toBeUndefined()
  expect(state('running')).toBeUndefined()
  expect(handle.pool.sessionObject('stopped').standing.word).toBe('error')
  handle.dispose()
})
