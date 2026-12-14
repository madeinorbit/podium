import { lazyKeptCount } from '@podium/mobx-helpers'
import { expect, it, vi } from 'vitest'
import { createWorklistPool } from './create'
import { prepareStartup } from './prepare-startup'
import { fixedLocals } from './shared/locals-source'
import type { CollectionLoaderPort, RowRecord, RowSource, RowSourceEvent } from './shared/source'
import { worklistGroups } from './worklist/groups'
import { WorklistIssue } from './worklist/issue'
import { worklistView } from './worklist/view-model'

const stamp = '2026-10-05T12:00:00Z'
const issue = (id: string, title = id): RowRecord => ({
  kind: 'issue',
  id,
  value: {
    id,
    title,
    seq: 1,
    audience: 'human',
    stage: 'in_progress',
    repoPath: '/synthetic',
    createdAt: stamp,
    updatedAt: stamp,
  } as never,
})
const rows = () => Array.from({ length: 97 }, (_, at) => issue(`task-${at}`))

function fixture(initial = rows()) {
  let current = new Map(initial.map((row) => [`${row.kind}:${row.id}`, row]))
  const listeners = new Set<(event: RowSourceEvent) => void>()
  const source: RowSource = {
    snapshot: (kind) => [...current.values()].filter((row) => row.kind === kind),
    row: (kind, id) => current.get(`${kind}:${id}`)?.value,
    bootstrapRows() {
      // Intentionally capture stale values: an intervening feed event must win.
      return [...current.values()]
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const emit = (event: RowSourceEvent) => {
    if (event.type === 'replace') current = new Map()
    for (const row of event.rows) {
      const key = `${row.kind}:${row.id}`
      if (row.value === undefined) current.delete(key)
      else current.set(key, row)
    }
    for (const listener of listeners) listener(event)
  }
  const open = (
    yieldToHost: () => Promise<void> = async () => {},
    issueIds: readonly string[] = ['task-0'],
  ) =>
    createWorklistPool(
      source,
      fixedLocals({ selectedIssueId: null, coarseNow: Date.parse(stamp) }).source,
      { worklist: 'demand' },
      'worklist',
      { issueIds, yieldToHost },
    )
  return { source, emit, open }
}

it('publishes the addressed viewport first and keeps its model through the complete graph', async () => {
  const f = fixture()
  let turns = 0
  const handle = f.open(async () => {
    turns++
  })
  try {
    expect([...handle.pool.tables.issue.keys()]).toEqual(['task-0'])
    const first = handle.pool.issueObject('task-0')
    expect(first.title).toBe('task-0')
    expect(await handle.startup!.finish()).toBe(true)
    expect(turns).toBe(3)
    expect(handle.pool.tables.issue.size).toBe(97)
    expect(handle.pool.issueObject('task-0')).toBe(first)
  } finally {
    handle.dispose()
  }
})

it('shares one completion when startup is requested twice', async () => {
  const f = fixture()
  let turns = 0
  const handle = f.open(async () => {
    turns++
  })
  try {
    const first = handle.startup!.finish()
    const second = handle.startup!.finish()
    expect(second).toBe(first)
    expect(await first).toBe(true)
    expect(turns).toBe(3)
    expect(handle.startup!.finish()).toBe(first)
  } finally {
    handle.dispose()
  }
})

it('activates the final list in bounded candidate batches', async () => {
  const f = fixture()
  const handle = f.open()
  try {
    await handle.startup!.finish()
    const read = vi.spyOn(worklistView(handle.pool), 'row')
    const visits: number[] = []
    const release = await handle.pool.worklist.retainInBatches(async () => {
      visits.push(read.mock.calls.length)
    })
    try {
      expect(visits).toEqual([32, 64, 96])
      expect(
        worklistGroups(handle.pool).layout.groups.flatMap((group) => group.rowIds),
      ).toHaveLength(97)
    } finally {
      release()
      read.mockRestore()
    }
  } finally {
    handle.dispose()
  }
})

it('keeps new feed and optimistic values ahead of queued records, including removals and inserts', async () => {
  const f = fixture()
  let turns = 0
  const handle = f.open(async () => {
    if (turns++ !== 0) return
    f.emit({
      type: 'update',
      rows: [
        issue('task-90', 'Current edit'),
        { kind: 'issue', id: 'task-91', value: undefined },
        issue('new-task'),
      ],
    })
  })
  try {
    expect(await handle.startup!.finish()).toBe(true)
    expect(handle.pool.issueObject('task-90').title).toBe('Current edit')
    expect(handle.pool.tables.issue.has('task-91')).toBe(false)
    expect(handle.pool.issueObject('new-task').title).toBe('new-task')
    expect(handle.pool.tables.issue.size).toBe(97)
  } finally {
    handle.dispose()
  }
})

it('preserves initial session arrival order when later sessions update during ingestion', async () => {
  const session = (id: string, name = id): RowRecord => ({
    kind: 'session',
    id,
    value: {
      sessionId: id,
      name,
      agentKind: 'codex',
      status: 'exited',
      archived: false,
      cwd: '/synthetic',
      lastActiveAt: stamp,
    } as never,
  })
  const f = fixture([
    issue('task-0'),
    ...Array.from({ length: 100 }, (_, at) => session(`session-${at}`)),
  ])
  let turns = 0
  const handle = f.open(async () => {
    if (turns++ === 0)
      f.emit({
        type: 'update',
        rows: [session('session-90', 'Current name'), session('new-session')],
      })
  })
  try {
    expect(await handle.startup!.finish()).toBe(true)
    expect(handle.pool.sourcePosition('session', 'session-90')).toBe(91)
    expect(handle.pool.sourcePosition('session', 'new-session')).toBe(101)
    expect(handle.pool.sessionObject('session-90').name).toBe('Current name')
  } finally {
    handle.dispose()
  }
})

it('replaces queued scope data without reintroducing records from the previous scope', async () => {
  const f = fixture()
  let turns = 0
  const handle = f.open(async () => {
    if (turns++ === 0)
      f.emit({ type: 'replace', rows: [issue('task-0', 'New scope'), issue('other')] })
  })
  try {
    expect(await handle.startup!.finish()).toBe(true)
    expect([...handle.pool.tables.issue.keys()].sort()).toEqual(['other', 'task-0'])
    expect(handle.pool.issueObject('task-0').title).toBe('New scope')
  } finally {
    handle.dispose()
  }
})

it('honors a scope replacement while the final queued sessions are being drained', async () => {
  const session: RowRecord = {
    kind: 'session',
    id: 'late-session',
    value: {
      sessionId: 'late-session',
      agentKind: 'codex',
      status: 'exited',
      cwd: '/synthetic',
      lastActiveAt: stamp,
    } as never,
  }
  const f = fixture()
  let admitted = false
  let replaced = false
  const handle = f.open(async () => {
    if (!admitted) {
      admitted = true
      f.emit({ type: 'update', rows: [session] })
    } else if (!replaced && handle.pool.tables.session.has('late-session')) {
      replaced = true
      f.emit({ type: 'replace', rows: [issue('task-0', 'Replacement'), issue('replacement-only')] })
    }
  })
  try {
    expect(await handle.startup!.finish()).toBe(true)
    expect(replaced).toBe(true)
    expect([...handle.pool.tables.issue.keys()].sort()).toEqual(['replacement-only', 'task-0'])
    expect(handle.pool.tables.session.size).toBe(0)
  } finally {
    handle.dispose()
  }
})

it('cancels work on disposal and cannot publish into the retired pool', async () => {
  const f = fixture()
  const handle = f.open(async () => {
    handle.dispose()
  })
  expect(await handle.startup!.finish()).toBe(false)
  expect(handle.pool.tables.issue.size).toBe(0)
  f.emit({ type: 'update', rows: [issue('late')] })
  expect(handle.pool.tables.issue.size).toBe(0)
})

it.each([
  { issueIds: [] },
  { issueIds: ['missing-task'] },
])('batches the complete graph without a surviving remembered row (%j)', async ({ issueIds }) => {
  const f = fixture()
  const admitted: number[] = []
  const handle = f.open(async () => {
    admitted.push(handle.pool.tables.issue.size)
  }, issueIds)
  try {
    expect(handle.pool.tables.issue.size).toBe(0)
    expect(handle.startup).toBeDefined()
    expect(await handle.startup!.finish()).toBe(true)
    expect(admitted).toEqual([32, 64, 96])
    expect(handle.pool.tables.issue.size).toBe(97)
  } finally {
    handle.dispose()
  }
})

it('keeps the complete path for a source without a bootstrap cursor', () => {
  const f = fixture([issue('other')])
  f.source.bootstrapRows = undefined
  const handle = f.open()
  try {
    expect(handle.startup).toBeUndefined()
    expect([...handle.pool.tables.issue.keys()]).toEqual(['other'])
  } finally {
    handle.dispose()
  }
})

it.each([
  false,
  true,
])('waits for the first download and releases its subscription (retire: %s)', async (retire) => {
  const f = fixture([])
  let downloading = true
  const listeners = new Set<Parameters<CollectionLoaderPort['subscribe']>[0]>()
  const loader: CollectionLoaderPort = {
    request: () => {},
    show: () => () => {},
    status: () => 'loading',
    online: true,
    get firstDownload() {
      return downloading
    },
    isComplete: () => undefined,
    wasRefused: () => false,
    stubOf: () => undefined,
    stubsByParent: () => [],
    stubRows: () => [],
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  f.source.loader = () => loader
  const admitted: number[] = []
  const handle = f.open(async () => {
    admitted.push(handle.pool.tables.issue.size)
  }, [])
  const subscriptions = listeners.size
  let completed = false
  const finished = handle.startup!.finish().then((result) => {
    completed = true
    return result
  })
  try {
    await Promise.resolve()
    await Promise.resolve()
    expect(completed).toBe(false)
    expect(listeners.size).toBe(subscriptions + 1)
    if (retire) {
      handle.dispose()
      expect(await finished).toBe(false)
      expect(listeners.size).toBe(0)
    } else {
      downloading = false
      f.emit({ type: 'replace', rows: rows() })
      for (const listener of [...listeners]) listener('markers')
      expect(await finished).toBe(true)
      expect(admitted).toEqual([0, 32, 64, 96])
      expect(handle.pool.tables.issue.size).toBe(97)
      expect(listeners.size).toBe(subscriptions)
    }
  } finally {
    handle.dispose()
  }
})

it('prepares project activity in bounded turns and retains the same model fields', async () => {
  const f = fixture()
  const handle = f.open()
  await handle.startup!.finish()
  const release = await handle.pool.worklist.retainInBatches(async () => {})
  const touched = new Set<string>()
  const getter = Object.getOwnPropertyDescriptor(WorklistIssue.prototype, 'ownActivityAt')!.get!
  const read = vi
    .spyOn(WorklistIssue.prototype, 'ownActivityAt', 'get')
    .mockImplementation(function (this: WorklistIssue) {
      touched.add(this.id)
      return getter.call(this)
    })
  const turns: number[] = []
  const preparation = prepareStartup(
    handle.pool,
    async () => {
      turns.push(touched.size)
    },
    { issueIds: ['task-0'] },
  )
  try {
    await preparation.ready
    expect(turns).toEqual(Array.from({ length: 12 }, (_, at) => (at + 1) * 8))
    expect(touched.size).toBe(97)
    const calls = read.mock.calls.length
    worklistView(handle.pool).sections({ projectSort: 'lastUsed' })
    expect(read.mock.calls.length).toBe(calls)
  } finally {
    preparation.dispose()
    read.mockRestore()
    release()
    handle.dispose()
  }
})

it('releases the prepared fields when startup is cancelled between batches', async () => {
  const f = fixture()
  const handle = f.open()
  await handle.startup!.finish()
  const release = await handle.pool.worklist.retainInBatches(async () => {})
  const row = worklistView(handle.pool).knownRow('task-0')!
  let whileWarming = 0
  let turns = 0
  const preparation = prepareStartup(
    handle.pool,
    async () => {
      turns++
      whileWarming = lazyKeptCount(row)
      preparation.dispose()
    },
    { issueIds: ['task-0'] },
  )
  try {
    await preparation.ready
    expect(turns).toBe(1)
    expect(lazyKeptCount(row)).toBeLessThan(whileWarming)
  } finally {
    preparation.dispose()
    release()
    handle.dispose()
  }
})

it('releases temporary observers in bounded turns after the completed view commits', async () => {
  const f = fixture()
  const handle = f.open()
  await handle.startup!.finish()
  const release = await handle.pool.worklist.retainInBatches(async () => {})
  let releasing = false
  let turns = 0
  const preparation = prepareStartup(
    handle.pool,
    async () => {
      if (releasing) turns++
    },
    { issueIds: ['task-0'] },
  )
  try {
    await preparation.ready
    releasing = true
    const first = preparation.release()
    expect(preparation.release()).toBe(first)
    await first
    expect(turns).toBe(3)
  } finally {
    preparation.dispose()
    release()
    handle.dispose()
  }
})

it('limits rich field preparation to the viewport subtree', async () => {
  const child = issue('child')
  child.value = { ...(child.value as object), parentId: 'task-0' } as never
  const f = fixture([...rows(), child])
  const handle = f.open()
  await handle.startup!.finish()
  const release = await handle.pool.worklist.retainInBatches(async () => {})
  expect(handle.pool.worklist.children('task-0')).toEqual(['child'])
  const touched = new Set<string>()
  const readiness = new Set<string>()
  const readyGetter = Object.getOwnPropertyDescriptor(WorklistIssue.prototype, 'ready')!.get!
  const readReady = vi.spyOn(WorklistIssue.prototype, 'ready', 'get').mockImplementation(function (
    this: WorklistIssue,
  ) {
    readiness.add(this.id)
    return readyGetter.call(this)
  })
  const getter = Object.getOwnPropertyDescriptor(WorklistIssue.prototype, 'progress')!.get!
  const read = vi.spyOn(WorklistIssue.prototype, 'progress', 'get').mockImplementation(function (
    this: WorklistIssue,
  ) {
    touched.add(this.id)
    return getter.call(this)
  })
  const preparation = prepareStartup(handle.pool, async () => {}, { issueIds: ['task-0'] })
  try {
    await preparation.ready
    expect(touched).toEqual(new Set(['task-0', 'child']))
    expect(readiness).toEqual(new Set(['task-0', 'child']))
  } finally {
    preparation.dispose()
    read.mockRestore()
    readReady.mockRestore()
    release()
    handle.dispose()
  }
})

it('admits an addressed pane before completion without changing initial session order', async () => {
  const session = (id: string, name = id): RowRecord => ({
    kind: 'session',
    id,
    value: {
      sessionId: id,
      name,
      agentKind: 'codex',
      status: 'exited',
      cwd: '/synthetic',
      lastActiveAt: stamp,
    } as never,
  })
  const initial = [
    issue('task-0'),
    ...Array.from({ length: 100 }, (_, at) => session(`session-${at}`)),
  ]
  const f = fixture(initial)
  const order = new Map(
    initial.filter((row) => row.kind === 'session').map((row, at) => [row.id, at + 1]),
  )
  f.source.bootstrapPosition = (kind, id) => {
    if (kind === 'issue') return 1
    if (!order.has(id)) order.set(id, order.size + 1)
    return order.get(id)!
  }
  f.source.releaseBootstrap = vi.fn()
  let resume!: () => void
  let entered!: () => void
  const paused = new Promise<void>((resolve) => {
    entered = resolve
  })
  let turns = 0
  const handle = f.open(async () => {
    if (turns++ !== 0) return
    entered()
    await new Promise<void>((resolve) => {
      resume = resolve
    })
  })
  try {
    const finished = handle.startup!.finish()
    await paused
    expect(await handle.startup!.load!([{ kind: 'session', id: 'session-90' }])).toBe(true)
    expect(handle.pool.tables.session.size).toBeLessThan(100)
    expect(handle.pool.sourcePosition('session', 'session-90')).toBe(91)
    expect(handle.pool.queries.residentInsertionOrder('session', 'session-90')).toBe(91)
    f.emit({
      type: 'update',
      rows: [session('session-90', 'Current name'), session('new-session')],
    })
    expect(handle.pool.sessionObject('session-90').name).toBe('Current name')
    resume()
    expect(await finished).toBe(true)
    expect(handle.pool.sessionObject('session-90').name).toBe('Current name')
    expect(handle.pool.sourcePosition('session', 'session-0')).toBe(1)
    expect(handle.pool.sourcePosition('session', 'session-99')).toBe(100)
    expect(handle.pool.sourcePosition('session', 'new-session')).toBe(101)
    expect(f.source.releaseBootstrap).toHaveBeenCalledTimes(1)
  } finally {
    resume?.()
    handle.dispose()
  }
})
