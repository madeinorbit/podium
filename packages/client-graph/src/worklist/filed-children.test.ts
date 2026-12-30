import { autorun, runInAction } from 'mobx'
import { afterEach, expect, it, vi } from 'vitest'
import { reportAgents } from '../live-fixture'
import { MobxPool } from '../pool'
import type { RowRecord } from '../shared/source'
import { sidebarBelowOf, sidebarNested } from './sidebar'
import { worklistView } from './view-model'

const stamp = '2026-10-05T12:00:00Z'
const old = '2026-01-01T00:00:00Z'
const pools: MobxPool[] = []
afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose()
})

function issue(id: string, patch: object = {}): RowRecord {
  return {
    kind: 'issue',
    id,
    value: {
      id,
      seq: 1,
      title: id,
      audience: 'human',
      stage: 'in_progress',
      repoPath: '/synthetic',
      createdAt: stamp,
      updatedAt: stamp,
      ...patch,
    } as never,
  }
}
function poolWith(rows: RowRecord[], demand = false): MobxPool {
  const pool = new MobxPool(
    { selectedIssueId: null, coarseNow: Date.parse(stamp) },
    undefined,
    demand ? { worklist: 'demand', load: () => undefined, schedule: () => () => {} } : undefined,
  )
  reportAgents(pool)
  pools.push(pool)
  pool.apply({ type: 'replace', rows })
  return pool
}
const update = (pool: MobxPool, rows: RowRecord[]) => pool.apply({ type: 'update', rows })

/** The former raw-tree query, independent of the maintained inverse. */
function previousNested(pool: MobxPool, id: string): readonly string[] {
  const row = worklistView(pool).knownRow(id)
  if (!row?.present) return []
  return sidebarBelowOf(row, pool).filter(
    (child) => worklistView(pool).knownRow(child)?.nestParent === id,
  )
}

it('reads filed children without activating models for hidden historical branches', () => {
  const pool = poolWith([
    issue('root'),
    issue('z-visible', { parentId: 'root' }),
    issue('a-visible', { parentId: 'root' }),
    ...Array.from({ length: 512 }, (_, at) =>
      issue(`history-${at}`, {
        parentId: 'root',
        audience: 'agent',
        stage: 'done',
        closedReason: 'completed',
        closedAt: old,
        updatedAt: old,
        branch: `issue/${at}`,
        gitState: { shared: false, ahead: 1, merged: true },
      }),
    ),
  ])
  const root = worklistView(pool).knownRow('root')!
  const read = vi.spyOn(pool, 'issueObject')
  let children: readonly string[] = []
  const stop = autorun(() => {
    children = sidebarNested(root, pool)
  })
  try {
    expect(children).toEqual(['a-visible', 'z-visible'])
    expect(read.mock.calls.filter(([id]) => id.startsWith('history-'))).toEqual([])
    expect(children).toEqual(previousNested(pool, 'root'))
  } finally {
    stop()
    read.mockRestore()
  }
})

it('preserves nesting and order through hidden ancestors, cycles, moves, seats and replacement', () => {
  const root = issue('root')
  const hidden = issue('hidden', { parentId: 'root', archived: true })
  const a = issue('a', { parentId: 'root' })
  const b = issue('b', { parentId: 'root' })
  const z = issue('z', { parentId: 'hidden' })
  const cycleA = issue('cycle-a', { parentId: 'cycle-z' })
  const cycleZ = issue('cycle-z', { parentId: 'cycle-a' })
  const pool = poolWith([root, hidden, a, b, z, cycleA, cycleZ])
  const ids = ['root', 'hidden', 'a', 'b', 'z', 'cycle-a', 'cycle-z']
  const values = new Map<string, readonly string[]>()
  const stops = ids.map((id) =>
    autorun(() => {
      const row = worklistView(pool).knownRow(id)
      values.set(id, row ? sidebarNested(row, pool) : [])
    }),
  )
  const parity = () =>
    runInAction(() => {
      for (const id of ids) {
        expect(values.get(id), id).toEqual(previousNested(pool, id))
        expect(worklistView(pool).knownRow(id)?.nested ?? [], `${id} filing`).toEqual(
          previousNested(pool, id),
        )
      }
    })
  const patch = (record: RowRecord, change: object): RowRecord => ({
    ...record,
    value: { ...record.value, ...change } as never,
  })
  try {
    expect(values.get('root')).toEqual(['a', 'b', 'z'])
    expect(values.get('cycle-z')).toEqual(['cycle-a'])
    parity()
    update(pool, [patch(root, { archived: true })])
    parity()
    update(pool, [root, patch(a, { archived: true }), patch(z, { parentId: 'cycle-a' })])
    parity()
    const ended = patch(b, {
      audience: 'agent',
      stage: 'done',
      closedReason: 'completed',
      closedAt: old,
    })
    update(pool, [ended])
    parity()
    update(pool, [
      {
        kind: 'session',
        id: 'seat',
        value: {
          sessionId: 'seat',
          issueId: 'b',
          cwd: '/synthetic',
          agentKind: 'codex',
          status: 'live',
          archived: false,
          lastActiveAt: stamp,
          agentState: { state: 'blocked', since: stamp },
        } as never,
      },
    ])
    parity()
    update(pool, [{ kind: 'session', id: 'seat', value: undefined }])
    parity()
    update(pool, [patch(b, { stage: 'done', closedReason: 'completed', closedAt: stamp })])
    parity()
    pool.clock.advance(Date.parse('2026-12-05T12:00:00Z'))
    parity()
    pool.apply({ type: 'replace', rows: [root, b, cycleA, cycleZ] })
    parity()
  } finally {
    for (const stop of stops) stop()
  }
})

it('borrows the filed answer while a list holds the filing, and never starts it alone', async () => {
  const pool = poolWith([issue('root'), issue('child', { parentId: 'root' })], true)
  const root = worklistView(pool).knownRow('root')!
  let children: readonly string[] = []
  const stop = autorun(() => {
    children = sidebarNested(root, pool)
  })
  // A nested answer rides the list: it does not file every task by itself.
  expect(children).toEqual([])
  const release = pool.worklist.retain()
  expect(children).toEqual(['child'])
  release()
  await Promise.resolve()
  expect(pool.worklist.children('root')).toEqual([])
  expect(children).toEqual([])
  stop()
})
