import type { SessionView } from '@podium/client-core/session-values'
import { createHostSessionAggregatesSelector, occupiedRootsFromKey } from '@podium/client-core/values'
import {
  type AgentPhase, type AgentState, agentStateFromRuntime, countsAsWorking,
  type MachineId, sessionStanding,
} from '@podium/model/browser'
import { autorun, observe, runInAction } from 'mobx'
import { describe, expect, it, vi } from 'vitest'
import { insideReader, measureWork } from '../../../tests/worklist/harness/src/work-meter'
import { historyLoader } from '../../../tests/worklist/shared/src/history-loader'
import { headerEntities } from './header-entities'
import { attachHeaderRequests, type HeaderRequestsApi } from './header-requests'
import { EMPTY_HOST_AGGREGATE } from './header-session'
import { HeaderSessions } from './header-sessions'
import { headerView } from './header-views'
import { feedAgent } from '@podium/client-core/demo'
import { liveFixture, reportAgents } from './live-fixture'
import { omitGone } from './lookup'
import { MobxPool } from './pool'

const NO_REQUESTS = { settings: { get: { query: async () => ({}) } } } as unknown as HeaderRequestsApi

const NOW = Date.parse('2026-10-03T00:00:00Z')
const HOSTS = ['header-host-a', 'header-host-b'] as MachineId[]
const REF_REPO = 'header-references'
const stamp = (ms = NOW) => new Date(ms).toISOString()
const state = (phase: AgentPhase, at = NOW): AgentState =>
  agentStateFromRuntime({ phase, since: stamp(at), nativeSubagentCount: 0 })
function session(id: string, patch: Partial<SessionView> = {}): SessionView {
  const refSeq = Number(id.match(/\d+$/)?.[0] ?? 0) + 1
  return {
    sessionId: id,
    title: id,
    name: `Name ${id}`,
    refRepoId: REF_REPO,
    refSeq,
    refLetter: 'A',
    displayRef: `HEAD-${refSeq}-A`,
    agentKind: 'codex',
    status: 'live',
    cwd: '/synthetic/header',
    machineId: HOSTS[0],
    resumable: true,
    lastActiveAt: stamp(),
    agentState: state('idle'),
    ...patch,
  } as SessionView
}

/**
 * `offDevice`: the `coldCount` stopped sessions are history the device does
 * not hold (POD-7059), behind the one loader, instead of device rows.
 */
function fixture(coldCount = 0, options: { offDevice?: boolean } = {}) {
  const rows = new Map<string, SessionView>()
  const past: SessionView[] = []
  for (let index = 0; index < 32; index++) {
    const id = `resident-${index}`
    rows.set(id, session(id))
  }
  for (let index = 0; index < coldCount; index++) {
    const id = `cold-${index}`
    const value = session(id, { status: 'exited', stoppedAt: stamp(NOW - 30 * 86_400_000) })
    if (options.offDevice) past.push(value)
    else rows.set(id, value)
  }
  const history = historyLoader(past.map((value) => ({ kind: 'session' as const, id: value.sessionId, value: value as never })))
  const load = vi.fn((_entity: string, id: string) => rows.get(id))
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: NOW }, undefined, {
    load,
    schedule: () => () => {},
    ...(options.offDevice ? { loader: () => history.port } : {}),
  })
  const link=reportAgents(pool, ()=>NOW)
  for(const id of HOSTS) link.online(id, true)
  const apply = (id: string, value: SessionView | undefined) => {
    if (value) rows.set(id, value)
    else rows.delete(id)
    pool.apply({ type: 'update', rows: [{ kind: 'session', id, value: value as never }] })
  }
  const replace = () => pool.apply({
    type: 'replace',
    rows: [
      { kind: 'repo', id: REF_REPO, value: { id: REF_REPO, prefix: 'HEAD', repoPath: '/synthetic/header' } as never },
      ...[...rows].map(([id, value]) => ({ kind: 'session' as const, id, value: value as never })),
    ],
  })
  replace()
  // POD-7094: every session the device holds is in the pool.
  expect(pool.tables.session.size).toBe(32 + (options.offDevice ? 0 : coldCount))
  // The old aggregate uses the header source's resident-only machine edges.
  const stopEdges = observe(pool.tables.session, (change) =>
    headerEntities(pool).change(
      'session',
      change.name,
      change.type === 'delete'
        ? undefined
        : (omitGone(pool.row('session', change.name)) as object | undefined),
    ),
  )
  runInAction(() => {
    for (const [id, value] of rows)
      if (pool.tables.session.has(id)) headerEntities(pool).change('session', id, value)
  })
  // POD-5432: a pending change arrives as the row the transaction log painted
  // (the server row in `rows` stays), and its rollback as the server row.
  const paint = (id: string, patch: Partial<SessionView>) =>
    pool.apply({
      type: 'update',
      rows: [{ kind: 'session', id, value: { ...rows.get(id)!, ...patch } as never }],
    })
  const rebase = (id: string) =>
    pool.apply({ type: 'update', rows: [{ kind: 'session', id, value: rows.get(id) as never }] })
  return {
    pool,
    rows,
    history,
    load,
    apply,
    paint,
    rebase,
    replace,
    change(id: string, patch: Partial<SessionView>) {
      apply(id, { ...rows.get(id)!, ...patch })
    },
    dispose() {
      stopEdges()
      pool.dispose()
    },
  }
}

it('refreshes machine-scoped occupancy when a resident moves at the same path', () => {
  const f = fixture()
  let key = ''
  const stop = autorun(() => {
    key = headerView(f.pool).occupancyKey()
  })
  try {
    const before = key
    runInAction(() => f.change('resident-0', { machineId: HOSTS[1] }))
    expect(key).not.toBe(before)
    expect(occupiedRootsFromKey(key)).toContainEqual({
      machineId: HOSTS[1],
      cwd: '/synthetic/header',
    })
    expect(occupiedRootsFromKey(key)).toContainEqual({
      machineId: HOSTS[0],
      cwd: '/synthetic/header',
    })
  } finally {
    stop()
    f.dispose()
  }
})

function visits(pool: MobxPool) {
  const ids: string[] = []
  const model = pool.model.bind(pool),
    row = pool.row.bind(pool)
  const stops = [
    vi.spyOn(pool, 'model').mockImplementation(((kind: Parameters<typeof model>[0], id: string) => {
      if (kind === 'session') ids.push(id)
      return model(kind, id)
    }) as typeof pool.model),
    vi.spyOn(pool, 'row').mockImplementation(((kind: string, id: string, absent?: string) => {
      if (kind === 'session') ids.push(id)
      return (row as Function)(kind, id, absent)
    }) as typeof pool.row),
  ]
  return {
    ids,
    reset() {
      ids.length = 0
    },
    restore() {
      for (const stop of stops) stop.mockRestore()
    },
  }
}

describe('incremental header sessions', () => {
  it('counts working agents without reading an archived session, and follows its return', () => {
    const f = fixture(200)
    runInAction(() => {
      for (let index = 0; index < 200; index++) f.change(`cold-${index}`, { archived: true })
      f.change('cold-7', { status: 'live', agentState: state('working') })
      f.change('resident-0', { agentState: state('working') })
    })
    const seen = visits(f.pool)
    let count = -1
    const stop = autorun(() => {
      count = headerView(f.pool).workingCount()
    })
    try {
      expect(count).toBe(1)
      expect(seen.ids.filter((id) => id.startsWith('cold-'))).toEqual([])
      runInAction(() => f.change('cold-7', { archived: false }))
      expect(count).toBe(2)
      runInAction(() => f.change('resident-0', { archived: true }))
      expect(count).toBe(1)
    } finally {
      stop()
      seen.restore()
      f.dispose()
    }
  })

  it('tracks cold working labels without a session publication', () => {
    const f = fixture(1)
    f.change('cold-0', { status: 'live', agentState: state('working') })
    expect(f.pool.queries.ids({ kind: 'headerSessions' })).toContain('cold-0')
    let references: (string | undefined)[] = []
    const stop = autorun(() => { references = headerView(f.pool).working().map(value => value.displayRef) })
    try {
      expect(references).toEqual(['HEAD-1-A'])
      f.pool.apply({ type: 'update', rows: [{ kind: 'repo', id: REF_REPO,
        value: { id: REF_REPO, prefix: 'NEXT', repoPath: '/synthetic/header' } as never }] })
      expect(references).toEqual(['NEXT-1-A'])
      expect(f.load).not.toHaveBeenCalled()
    } finally { stop(); f.dispose() }
  })

  it('counts working sessions and adjusts history without visiting the roster at 1x/4x', async () => {
    const samples = []
    for (const scale of [1, 4] as const) {
      // POD-7112: the 32 live sessions work; the 128 x scale stopped sessions
      // are history, off the device behind the loader (POD-7059). Every row
      // the device holds is in the pool (POD-7094), so history must cost the
      // count nothing and never be asked for.
      const f = fixture(128 * scale, { offDevice: true })
      for (let index = 0; index < 32; index++)
        f.change(`resident-${index}`, { status: 'live', agentState: state('working') })
      // The concurrency history is a request answer (POD-5798).
      attachHeaderRequests(f.pool, NO_REQUESTS).setHistory({
        sampledAt: stamp(),
        bucketMs: 1800000,
        peak: 0,
        buckets: Array.from({ length: 24 }, (_, index) => ({
          start: stamp(NOW - index * 1800000),
          count: 0,
        })),
      } as never)
      // Establish header demand outside the measurement. A count reads
      // the working flags, never the roster values.
      const warm = autorun(() => { headerView(f.pool).workingCount() })
      expect(headerView(f.pool).workingCount()).toBe(32)
      const roster = vi.spyOn(HeaderSessions.prototype, 'working')
      let count = 0,
        paints = 0,
        stop = () => {}
      const read = () => {
        count = headerView(f.pool).workingCount()
        expect(headerView(f.pool).history()?.buckets.at(-1)?.count).toBe(count)
        paints++
      }
      const measure = (name: string, action: () => void) =>
        measureWork(async () => insideReader(name, action), { pool: f.pool })
      try {
        const first = await measure('first header count', () => {
          stop = autorun(read)
        })
        const repeat = await measure('repeat header count', () => {
          headerView(f.pool).workingCount()
          headerView(f.pool).history()
        })
        const beforeRename = paints
        const renamed = await measure('working title changed', () =>
          f.change('resident-0', { title: 'Renamed' }),
        )
        expect(paints).toBe(beforeRename)
        const removed = await measure('working phase ended', () =>
          f.change('resident-0', { agentState: state('idle') }),
        )
        expect(count).toBe(31)
        expect(paints).toBe(beforeRename + 1)
        expect(roster).not.toHaveBeenCalled()
        stop()
        warm()
        const closed = await measure('closed header count', () =>
          f.change('resident-1', { agentState: state('idle') }),
        )
        expect(paints).toBe(beforeRename + 1)
        expect(roster).not.toHaveBeenCalled()
        const control = await measure('whole roster count control', () => {
          expect(headerView(f.pool).working().length).toBe(30)
        })
        expect(roster).toHaveBeenCalledOnce()
        expect(control.work.elements).toBeGreaterThanOrEqual(30)
        expect(f.history.asked).toEqual([])
        samples.push({
          scale,
          first: first.work,
          repeat: repeat.work,
          renamed: renamed.work,
          removed: removed.work,
          closed: closed.work,
          control: control.work,
        })
      } finally {
        stop()
        warm()
        roster.mockRestore()
        f.dispose()
      }
    }
    console.info('[header count work1x4x]', JSON.stringify(samples))
    for (const name of ['first', 'repeat', 'renamed', 'removed', 'closed'] as const)
      for (const counter of ['rows', 'derivations', 'elements', 'visits'] as const)
        expect(samples[1]![name][counter], `${name}:${counter}`).toBe(samples[0]![name][counter])
  })

  it('reads resident and cold contributions inside the applying action', () => {
    const f = fixture(1)
    const { live } = liveFixture(f.pool)
    const report = (id: string) => live.applyActivityFeed([{ kind: 'update', removed: [],
      changed: [{ id, activityAt: null, busy: false, live: true, agent: feedAgent(state('working')) }] }])
    const stop = autorun(() => {
      headerView(f.pool).working()
      headerView(f.pool).workingCount()
      headerView(f.pool).aggregate(HOSTS[0])
    })
    try {
      runInAction(() => {
        report('resident-0')
        expect(headerView(f.pool).workingCount()).toBe(1)
        expect(headerView(f.pool).working().map((row) => row.sessionId)).toEqual(['resident-0'])
        expect(headerView(f.pool).aggregate(HOSTS[0]).phases.working).toBe(1)
        f.change('cold-0', { status: 'live' })
        report('cold-0')
        expect(headerView(f.pool).workingCount()).toBe(2)
        expect(headerView(f.pool).working().map((row) => row.sessionId)).toEqual(['cold-0', 'resident-0'])
        expect(headerView(f.pool).aggregate(HOSTS[0]).phases.working).toBe(2)
      })
    } finally { stop(); f.dispose() }
  })

  it('stops counting a working session while its machine is read offline, resident or cold (ADR 12 D1)', () => {
    const f = fixture(1)
    const live = reportAgents(f.pool, () => NOW)
    const stop = autorun(() => { headerView(f.pool).workingCount() })
    try {
      runInAction(() => {
        f.change('resident-0', { agentState: state('working') })
        f.change('cold-0', { status: 'live', agentState: state('working') })
      })
      expect(headerView(f.pool).workingCount()).toBe(2)
      // Unknown is stale even though it does not prove a disconnect.
      live.online(HOSTS[0]!, undefined)
      expect(headerView(f.pool).workingCount()).toBe(0)
      // The machine's link drops. No session row changes: the count follows the
      // LiveStore condition alone.
      live.online(HOSTS[0]!, false)
      expect(f.pool.sessionObject('resident-0').reconnecting).toBe(true)
      expect(f.pool.sessionObject('resident-0').status).toBe('live')
      expect(headerView(f.pool).workingCount()).toBe(0)
      live.online(HOSTS[0]!, true)
      expect(f.pool.sessionObject('resident-0').reconnecting).toBe(false)
      expect(headerView(f.pool).workingCount()).toBe(2)
    } finally { stop(); f.dispose() }
  })

  it('releases header demand at the last reader and leaves untracked reads unsubscribed', () => {
    const f = fixture(1)
    const dispose = vi.spyOn(HeaderSessions.prototype, 'dispose')
    try {
      expect(headerView(f.pool).workingCount()).toBe(0)
      expect(dispose).toHaveBeenCalledTimes(1)
      const first = autorun(() => { headerView(f.pool).workingCount() })
      const second = autorun(() => { headerView(f.pool).aggregate(HOSTS[0]) })
      first()
      expect(dispose).toHaveBeenCalledTimes(1)
      second()
      expect(dispose).toHaveBeenCalledTimes(2)
      f.change('cold-0', { status: 'live', agentState: state('working') })
      f.change('resident-0', { agentState: state('working') })
      f.pool.clock.advance(NOW + 1000)
      const stop = autorun(() => { expect(headerView(f.pool).workingCount()).toBe(2) })
      stop()
      expect(dispose).toHaveBeenCalledTimes(3)
    } finally { dispose.mockRestore(); f.dispose() }
  })

  it.each([
    128, 17_000,
  ])('roster visits only the changed session with %i cold sessions', (coldCount) => {
    const f = fixture(coldCount)
    let working: string[] = []
    const stop = autorun(() => {
      working = headerView(f.pool).working().map((row) => row.sessionId)
    })
    const count = visits(f.pool)
    const check = (id: string, change: () => void) => {
      count.reset()
      change()
      expect(count.ids.length).toBeLessThanOrEqual(16)
      expect([...new Set(count.ids)]).toEqual([id])
    }
    try {
      check('resident-0', () => f.change('resident-0', { agentState: state('working') }))
      expect(working).toEqual(['resident-0'])
      check('cold-0', () => f.change('cold-0', { status: 'live', agentState: state('compacting') }))
      expect(working).toEqual(['cold-0', 'resident-0'])
      expect(f.load).not.toHaveBeenCalled()
      expect(working).toEqual(['cold-0', 'resident-0'])
      check('resident-0', () => f.change('resident-0', { archived: true }))
      expect(working).toEqual(['cold-0'])
      count.reset()
      f.apply('cold-0', undefined)
      expect(new Set(count.ids).size).toBeLessThanOrEqual(1)
      expect(working).toEqual([])
    } finally {
      count.restore()
      stop()
      f.dispose()
    }
  })

  it.each([
    128, 17_000,
  ])('aggregate visits only the changed session with %i cold sessions', (coldCount) => {
    const f = fixture(coldCount)
    let first = EMPTY_HOST_AGGREGATE,
      second = EMPTY_HOST_AGGREGATE
    const stop = autorun(() => {
      first = headerView(f.pool).aggregate(HOSTS[0])
      second = headerView(f.pool).aggregate(HOSTS[1])
    })
    const count = visits(f.pool)
    const check = (id: string, change: () => void) => {
      count.reset()
      change()
      expect(count.ids.length).toBeLessThanOrEqual(16)
      expect([...new Set(count.ids)]).toEqual([id])
    }
    try {
      check('resident-0', () => f.change('resident-0', { agentState: state('needs_user') }))
      expect(first).toMatchObject({
        count: 32,
        phases: { waiting: 1, idle: 31 },
        idleSplit: { idle: 32, parkable: 31, protected: 1 },
      })
      check('cold-0', () => f.change('cold-0', { status: 'live', resumable: false }))
      expect(first.idleSplit).toEqual({ idle: 33, parkable: 31, protected: 2 })
      expect(f.load).not.toHaveBeenCalled()
      check('cold-0', () => f.change('cold-0', { machineId: HOSTS[1] }))
      expect(first.count).toBe(32)
      expect(second).toMatchObject({ count: 1, idleSplit: { protected: 1 } })
      expect(second.count).toBe(1)
      check('resident-0', () => f.change('resident-0', { archived: true }))
      expect(first.count).toBe(31)
    } finally {
      count.restore()
      stop()
      f.dispose()
    }
  })

  it('preserves legacy values and canonical roster order through status, phase, archive, machine, hydration, removal and replacement', () => {
    const f = fixture(2)
    const stop = autorun(() => {
      headerView(f.pool).working()
      for (const id of HOSTS) headerView(f.pool).aggregate(id)
    })
    const parity = () => {
      const rows = [...f.rows.values()].map(row=>({...row, machineOnline:true}))
      const expected = rows
        .filter((row) => row.agentKind !== 'shell' && countsAsWorking(sessionStanding(row)))
        .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1))
      expect(headerView(f.pool).working()).toEqual(
        expected.map(({ sessionId, title, name, displayRef, agentKind }) => ({
          sessionId,
          title,
          name,
          displayRef,
          agentKind,
        })),
      )
      const hosts = createHostSessionAggregatesSelector()(rows)
      for (const id of HOSTS) expect(headerView(f.pool).aggregate(id)).toEqual(hosts.forMachine(id))
      expect(headerView(f.pool).aggregate(undefined)).toEqual(EMPTY_HOST_AGGREGATE)
    }
    try {
      parity()
      for (const phase of [
        'working',
        'compacting',
        'needs_user',
        'idle',
        'ended',
        'errored',
      ] as const) {
        f.change('resident-0', { agentState: state(phase) })
        parity()
      }
      for (const status of ['starting', 'hibernated', 'exited', 'live'] as const) {
        f.change('resident-0', { status, agentState: state('working') })
        parity()
      }
      f.change('cold-0', { status: 'live', agentState: state('working'), machineId: HOSTS[1] })
      parity()
      f.change('resident-0', {
        title: 'Renamed',
        name: 'New name',
        refSeq: 999,
        displayRef: 'HEAD-999-A',
        archived: true,
      })
      parity()
      f.change('resident-0', { archived: false, machineId: HOSTS[1] })
      parity()
      omitGone(f.pool.row('session', 'cold-0'))
      f.pool.hydrate()
      parity()
      f.apply('resident-0', undefined)
      parity()
      // A removal followed by the session's return must replace, rather than
      // duplicate, its earlier contribution.
      const returned = f.rows.get('cold-0')!
      f.apply('cold-0', undefined)
      parity()
      f.apply('cold-0', returned)
      parity()
      f.rows.clear()
      f.rows.set('z', session('z', { agentState: state('working') }))
      f.rows.set('a', session('a', { agentState: state('compacting') }))
      f.replace()
      parity()
      expect(headerView(f.pool).working().map((row) => row.sessionId)).toEqual(['a', 'z'])
    } finally {
      stop()
      f.dispose()
    }
  })

  it('keeps quiet connected agents counted through long turns and clock rewinds', () => {
    const f = fixture(1)
    f.change('resident-0', { agentState: state('working') })
    f.change('cold-0', {
      status: 'live',
      agentState: state('working', NOW + 1000),
      lastActiveAt: stamp(NOW + 1000),
    })
    let ids: string[] = []
    const stop = autorun(() => {
      ids = headerView(f.pool).working().map((row) => row.sessionId)
    })
    const count = visits(f.pool)
    const tick = (ms: number) =>
      f.pool.clock.advance(ms)
    try {
      count.reset()
      tick(NOW + 60_000)
      expect(count.ids).toEqual([])
      tick(NOW + 3_600_000)
      expect(ids).toEqual(['cold-0', 'resident-0'])
      expect(count.ids).toEqual([])
      tick(NOW)
      expect(ids).toEqual(['cold-0', 'resident-0'])
      expect(f.load).not.toHaveBeenCalled()
    } finally {
      count.restore()
      stop()
      f.dispose()
    }
  })

  it('follows resident painted changes through the one reader and releases subscriptions on clear', () => {
    const f = fixture(0)
    let ids: string[] = [],
      count = 0
    const stop = autorun(() => {
      ids = headerView(f.pool).working().map((row) => row.sessionId)
      count = headerView(f.pool).aggregate(HOSTS[0]).count
    })
    try {
      f.paint('resident-0', { agentState: state('working') })
      expect(ids).toEqual(['resident-0'])
      f.paint('resident-0', { archived: true })
      expect(ids).toEqual([])
      expect(count).toBe(31)
      f.rebase('resident-0')
      expect(count).toBe(32)
      stop()
      headerView(f.pool).clear()
      const reads = visits(f.pool)
      try {
        f.paint('resident-0', { archived: true })
        // The change arrives as a row (POD-5432), so the fixture's own edge
        // forwarder (the `observe` above) and the header source read that one
        // row; no header view re-runs after clear, and no other row is read.
        expect(reads.ids.length).toBeGreaterThan(0)
        expect(new Set(reads.ids)).toEqual(new Set(['resident-0']))
      } finally {
        reads.restore()
      }
      expect(headerView(f.pool).aggregate(HOSTS[0]).count).toBe(31)
    } finally {
      stop()
      f.dispose()
    }
  })
})
