import type { SessionView } from '@podium/client-core/session-values'
import type { IssueNavigationModel } from '@podium/client-core/values'
import { reposToViews } from '@podium/client-core/values'
import { asMachineId, asRepoId, handoffAvailability, handoffSource } from '@podium/model/browser'
import { autorun, observable, runInAction } from 'mobx'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { insideReader, measureWork } from '../../../tests/worklist/harness/src/work-meter'
import { fullDevice } from './full-device-fixture'
import { headerEntities } from './header-entities'
import type { HeaderRows } from './header-schema'
import { headerView } from './header-views'
import { liveFixture, seedFixtureMachines } from './live-fixture'
import { missionView, readMissionActionInputs, readMissionHandoffTargets } from './mission-view'
import { loadSyncedModels } from './models'
import { MobxPool } from './pool'
import { LOADING } from './worklist/rollup'

// Machines are read as machine models (POD-6644): load their classes first.
beforeAll(() => loadSyncedModels())
/** A machine model is a live object (it holds its pool): serialize the facts the menu reads. */
const MACHINE_FACTS = [
  'id',
  'name',
  'hostname',
  'online',
  'use',
  'availability',
  'serviceAssignment',
  'services',
  'inventory',
  'loggedOutHarnesses',
  'revokedAt',
  'supersededBy',
  'deliveryCaps',
] as const
function plainMachines(key: string, value: unknown): unknown {
  if (key !== 'machines' || !Array.isArray(value)) return value
  return value.map((machine: Record<string, unknown>) =>
    Object.fromEntries(
      MACHINE_FACTS.flatMap((field) =>
        machine[field] === undefined ? [] : [[field, machine[field]]],
      ),
    ),
  )
}

const stamp = '2026-10-01T12:00:00Z'
const pools: MobxPool[] = []
afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose()
  vi.restoreAllMocks()
})
function fixture(scale: number, capable = 2) {
  const issue = (id: string) =>
    ({
      id,
      seq: 1,
      stage: 'done',
      title: id,
      description: '',
      deps: [],
      parentId: null,
      repoPath: '/menu',
      createdAt: stamp,
      updatedAt: stamp,
      closedAt: stamp,
      readAt: stamp,
    }) as unknown as IssueNavigationModel
  const session = (id: string, owner = 'chosen', handoff = false) =>
    ({
      sessionId: id,
      issueId: owner,
      cwd: '/menu',
      title: id,
      agentKind: 'codex',
      status: 'exited',
      archived: true,
      harnessHandoff: handoff,
      resumable: true,
      createdAt: stamp,
      lastActiveAt: stamp,
      unread: false,
    }) as unknown as SessionView
  const rows = [
    issue('chosen'),
    ...Array.from({ length: 64 * scale }, (_, i) => issue(`other-${i}`)),
  ]
  const seats = Array.from({ length: 32 * scale }, (_, i) =>
    session(`history-${i}`, 'chosen', i < capable),
  )
  seats.push(session('picked', 'chosen'))
  const input = new Map<string, object>([
    ...rows.map((row) => [`issue:${row.id}`, row] as const),
    ...seats.map((row) => [`session:${row.sessionId}`, row] as const),
  ])
  const load = vi.fn((entity: string, id: string) => input.get(`${entity}:${id}`))
  // Every row is supplied: the menu's holding read of the issue's sessions (POD-7580) is complete.
  const pool = fullDevice(
    new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) }, undefined, {
      load,
      schedule: () => () => {},
    }),
  )
  pools.push(pool)
  pool.apply({
    type: 'replace',
    rows: [
      ...rows.map((value) => ({ kind: 'issue' as const, id: value.id, value })),
      ...seats.map((value) => ({ kind: 'session' as const, id: value.sessionId, value })),
    ],
  })
  return { pool, load, input, session, view: missionView(pool) }
}
function observe<T>(read: () => T) {
  let value!: T
  const stop = autorun(() => {
    value = read()
  })
  return {
    get value() {
      return value
    },
    stop,
  }
}

it('an open task menu reads its issue, keeps exact cascade counts and never reads hidden history or a global catalog at 1x/4x', () => {
  const work: number[] = []
  for (const scale of [1, 4]) {
    const { pool, view, load } = fixture(scale)
    // The menu is opened from a drawn issue row, whose unread badge already
    // observes the maintained activity summary. Its cold history stays cold.
    const badge = observe(() => pool.issueObject('chosen').unread)
    load.mockClear()
    const row = vi.spyOn(pool, 'row'),
      catalog = vi.spyOn(pool.queries, 'ids')
    const menu = observe(() => readMissionActionInputs(view, ['chosen']))
    try {
      expect(menu.value).toMatchObject({
        issues: [{ id: 'chosen', sessionSummary: { total: 32 * scale + 1 } }],
        sessions: [],
        handoff: { blocker: 'multiple-sessions' },
      })
      expect(load).not.toHaveBeenCalled()
      expect(row.mock.calls.some(([kind]) => kind === 'session')).toBe(false)
      expect(catalog).not.toHaveBeenCalled()
      work.push(row.mock.calls.length)
    } finally {
      menu.stop()
      badge.stop()
    }
  }
  expect(work[1]).toBe(work[0])
})

it('updates the complete menu count on attachment and shell changes without reading unrelated history', () => {
  const { pool, view, load, session } = fixture(1)
  const menu = observe(() => view.menuIssue('chosen'))
  const total = () => {
    const issue = menu.value
    if (!issue || issue === LOADING) throw new Error('Complete menu fixture did not load')
    return issue.sessionSummary?.total
  }
  try {
    expect(total()).toBe(33)
    load.mockClear()
    const row = vi.spyOn(pool, 'row')
    pool.apply({
      type: 'update',
      rows: [{ kind: 'session', id: 'history-0', value: session('history-0', 'elsewhere') }],
    })
    expect(total()).toBe(32)
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: 'history-1',
          value: { ...session('history-1'), agentKind: 'shell' },
        },
      ],
    })
    expect(total()).toBe(31)
    pool.apply({
      type: 'update',
      rows: [0, 1].map((index) => ({
        kind: 'session' as const,
        id: `history-${index}`,
        value: session(`history-${index}`),
      })),
    })
    expect(total()).toBe(33)
    expect(load).not.toHaveBeenCalled()
    // Applying a change can read that row; the rest of the roster stays cold.
    const unrelated = row.mock.calls
      .filter(([kind]) => kind === 'session')
      .map(([, id]) => id)
      .filter((id) => id !== 'history-0' && id !== 'history-1')
    expect(unrelated).toEqual([])
  } finally {
    menu.stop()
  }
})

it('loads the sole capable archived sender and updates eligibility after capability and ownership changes', () => {
  const { pool, view, load, session } = fixture(4, 1)
  const menu = observe(() => readMissionActionInputs(view, ['chosen']))
  try {
    pool.hydrate()
    expect(menu.value).toMatchObject({
      handoff: { session: { sessionId: 'history-0', archived: true } },
    })
    pool.apply({
      type: 'update',
      rows: [{ kind: 'session', id: 'history-1', value: session('history-1', 'chosen', true) }],
    })
    expect(menu.value).toMatchObject({ handoff: { blocker: 'multiple-sessions' } })
    pool.apply({
      type: 'update',
      rows: [{ kind: 'session', id: 'history-1', value: session('history-1', 'elsewhere', true) }],
    })
    expect(menu.value).toMatchObject({ handoff: { session: { sessionId: 'history-0' } } })
    pool.apply({
      type: 'update',
      rows: [{ kind: 'session', id: 'history-0', value: session('history-0') }],
    })
    expect(menu.value).toMatchObject({ handoff: { blocker: 'no-agent-session' } })
  } finally {
    menu.stop()
  }
})

it('does not demand handoff catalogs or the attached issue when the feature is hidden', () => {
  const { pool, view, load } = fixture(4)
  const ids = vi.spyOn(headerView(pool), 'ids'),
    machines = vi.spyOn(headerView(pool), 'machines')
  const menu = observe(() => readMissionActionInputs(view, [], 'picked', false))
  try {
    pool.hydrate()
    expect(menu.value).toMatchObject({
      session: { sessionId: 'picked' },
      issues: [],
      repos: [],
      machines: [],
    })
    expect(ids).not.toHaveBeenCalled()
    expect(machines).not.toHaveBeenCalled()
  } finally {
    menu.stop()
  }
})

it('keeps source lanes and targets exact without reading hidden repositories or worktrees, including cwd drift', async () => {
  const work: Array<{ rows: number; elements: number }> = []
  for (const scale of [1, 4]) {
    const { pool, view, input } = fixture(scale)
    const repoId = asRepoId('menu-repo')
    const target: HeaderRows['repository'] = {
      kind: 'repository',
      path: '/target',
      repoId,
      machineId: asMachineId('source'),
      worktrees: [
        { path: '/menu', branch: 'issue' },
        ...Array.from({ length: 128 * scale }, (_, i) => ({ path: `/target/history-${i}` })),
      ],
    }
    const clone: HeaderRows['repository'] = {
      kind: 'repository',
      path: '/clone',
      repoId,
      machineId: asMachineId('destination'),
      worktrees: Array.from({ length: 128 * scale }, (_, i) => ({ path: `/clone/history-${i}` })),
    }
    const others: HeaderRows['repository'][] = Array.from({ length: 128 * scale }, (_, i) => ({
      kind: 'repository',
      path: `/other/${i}`,
      worktrees: [],
      originUrl: `https://example.test/other-${i}`,
    }))
    const picked = {
      ...input.get('session:picked'),
      cwd: '/menu',
      machineId: asMachineId('source'),
    } as SessionView
    const chosen = { ...input.get('issue:chosen'), worktreePath: '/menu' } as IssueNavigationModel
    input.set('session:picked', picked)
    input.set('issue:chosen', chosen)
    pool.apply({
      type: 'update',
      rows: [
        { kind: 'session', id: 'picked', value: picked },
        { kind: 'issue', id: 'chosen', value: chosen },
        {
          kind: 'worktree',
          id: '/menu',
          value: { path: '/menu', repoPath: '/target', repoId, repoName: 'Menu' },
        },
        {
          kind: 'worktree',
          id: '/target',
          value: { path: '/target', repoPath: '/target', repoId, repoName: 'Menu', isMain: true },
        },
      ],
    })
    // Raw companion login fields are intentionally absent from MachineWire.
    // Machine records, online on the LiveStore (POD-6644).
    const [sender, destination] = seedFixtureMachines(pool, [
      {
        id: asMachineId('source'),
        name: 'Source',
        hostname: 'source',
        lastSeenAt: stamp,
        online: true,
        loggedOutHarnesses: [],
      },
      {
        id: asMachineId('destination'),
        name: 'Destination',
        hostname: 'destination',
        lastSeenAt: stamp,
        online: true,
      },
    ])
    headerEntities(pool).apply([
      sender!,
      destination!,
      { kind: 'repository', id: 'target', value: target },
      { kind: 'repository', id: 'clone', value: clone },
      ...others.map((value, i) => ({ kind: 'repository' as const, id: `other-${i}`, value })),
    ] as never)
    const row = vi.spyOn(pool, 'row'),
      repoRow = vi.spyOn(headerView(pool), 'row'),
      ids = vi.spyOn(headerView(pool), 'ids')
    let menu!: ReturnType<typeof observe<ReturnType<typeof readMissionActionInputs>>>
    const measured = await measureWork(
      async () =>
        insideReader('menu', () => {
          menu = observe(() => readMissionActionInputs(view, [], 'picked', true, true))
          pool.hydrate()
        }),
      { pool },
    )
    try {
      const value = menu.value
      expect(value).not.toBe(LOADING)
      if (value === LOADING || !value.session) throw new Error('Menu did not load')
      expect(
        value.repos.map((repo) => [repo.path, repo.worktrees.map((tree) => tree.path)]),
      ).toEqual([
        ['/target', ['/menu']],
        ['/clone', []],
      ])
      expect(
        handoffAvailability(value.session, reposToViews(value.repos), value.machines, value.issue),
      ).toEqual(
        handoffAvailability(
          value.session,
          reposToViews([target, clone, ...others]),
          value.machines,
          value.issue,
        ),
      )
      expect(value.machines).toHaveLength(1)
      expect(ids.mock.calls.every(([entity]) => entity === 'machine')).toBe(true)
      expect(
        repoRow.mock.calls
          .filter(([kind]) => kind === 'repository')
          .every(([, id]) => id === 'target' || id === 'clone'),
      ).toBe(true)
      work.push({ rows: measured.work.rows ?? 0, elements: measured.work.elements })
      let publications = 0
      const displayed = observe(() => {
        publications++
        return JSON.stringify(
          readMissionActionInputs(view, [], 'picked', true, true),
          plainMachines,
        )
      })
      try {
        const before = publications
        row.mockClear()
        repoRow.mockClear()
        const loggedOutSender = { ...sender!.value, loggedOutHarnesses: ['codex'] }
        headerEntities(pool).apply([
          { kind: 'machine', id: 'source', value: loggedOutSender },
        ] as never)
        expect(publications).toBe(before)
        expect(row).not.toHaveBeenCalled()
        expect(repoRow).not.toHaveBeenCalled()
        expect(value.session).not.toHaveProperty('condition')
        expect(value.session).not.toHaveProperty('machineName')
      } finally {
        displayed.stop()
      }
      row.mockClear()
      headerEntities(pool).apply([
        { kind: 'repository', id: 'other-0', value: { ...others[0]!, branch: 'changed' } },
      ])
      expect(row).not.toHaveBeenCalled()
      const drift = { ...picked, cwd: '/target/src' }
      input.set('session:picked', drift)
      pool.apply({ type: 'update', rows: [{ kind: 'session', id: 'picked', value: drift }] })
      const drifted = menu.value
      if (drifted === LOADING || !drifted.session) throw new Error('Drifted menu did not load')
      const boundedSource = handoffSource(
        drifted.session,
        reposToViews(drifted.repos),
        drifted.issue,
      )
      const fullSource = handoffSource(
        drifted.session,
        reposToViews([target, clone, ...others]),
        drifted.issue,
      )
      expect(boundedSource?.worktreePath).toBe('/menu')
      expect(boundedSource?.via).toBe('issue')
      expect(boundedSource?.worktreePath).toBe(fullSource?.worktreePath)
    } finally {
      menu.stop()
    }
  }
  expect(work[1]).toEqual(work[0])
  expect(work[3]).toEqual(work[2])
})

it('distinguishes same-path peers and picks the longest containing source while repository scope keeps its first-group rule', () => {
  const { pool, view, input } = fixture(1)
  const sourceId = asMachineId('source'),
    peerId = asMachineId('peer'),
    repoId = asRepoId('shared')
  const path = '/repo/.worktrees/task'
  const picked = {
    ...input.get('session:picked'),
    cwd: `${path}/src`,
    machineId: sourceId,
  } as SessionView
  input.set('session:picked', picked)
  pool.apply({
    type: 'update',
    rows: [
      { kind: 'session', id: 'picked', value: picked },
      {
        kind: 'worktree',
        id: path,
        value: { path, repoId, repoPath: '/repo', repoName: 'Shared' },
      },
    ],
  })
  const source: HeaderRows['repository'] = {
    kind: 'repository',
    path: '/repo',
    repoId,
    machineId: sourceId,
    worktrees: [],
  }
  const peer: HeaderRows['repository'] = { ...source, machineId: peerId, worktrees: [{ path }] }
  headerEntities(pool).apply([
    { kind: 'repository', id: 'source', value: source },
    { kind: 'repository', id: 'peer', value: peer },
  ])
  const menu = observe(() => readMissionActionInputs(view, [], 'picked'))
  const availability = (all: HeaderRows['repository'][]) => {
    const value = menu.value
    if (value === LOADING || !value.session) throw new Error('Menu did not load')
    const bounded = handoffAvailability(
      value.session,
      reposToViews(value.repos),
      value.machines,
      value.issue,
    )
    expect(bounded).toEqual(
      handoffAvailability(value.session, reposToViews(all), value.machines, value.issue),
    )
    return bounded
  }
  try {
    pool.hydrate()
    // Not reported as a worktree yet: it lies in the project folder, and the machine knows better.
    expect(availability([source, peer]).blocker).toBeUndefined()
    const owned = { ...source, worktrees: [{ path }] }
    headerEntities(pool).apply([{ kind: 'repository', id: 'source', value: owned }])
    expect(availability([owned, peer]).blocker).toBeUndefined()
    const nestedPath = `${path}/nested`
    const nested: HeaderRows['repository'] = {
      kind: 'repository',
      path: nestedPath,
      repoId: asRepoId('nested'),
      machineId: sourceId,
      worktrees: [{ path: `${nestedPath}/feature` }],
    }
    headerEntities(pool).apply([{ kind: 'repository', id: 'nested', value: nested }])
    const deeper = { ...picked, cwd: `${nestedPath}/feature/src` }
    input.set('session:picked', deeper)
    pool.apply({ type: 'update', rows: [{ kind: 'session', id: 'picked', value: deeper }] })
    expect(headerEntities(pool).repositoryScope(deeper.cwd, sourceId)?.repoPath).toBe('/repo')
    expect(headerEntities(pool).repositoryScope(deeper.cwd, sourceId)?.handoff).toEqual({
      repositoryId: 'nested',
      repoPath: nestedPath,
      worktreePath: `${nestedPath}/feature`,
    })
    expect(availability([owned, peer, nested]).blocker).toBeUndefined()
    const wildcard: HeaderRows['repository'] = {
      ...source,
      machineId: undefined,
      worktrees: [{ path: `${nestedPath}/feature/unknown` }],
    }
    headerEntities(pool).apply([{ kind: 'repository', id: 'wildcard', value: wildcard }])
    const underUnknown = { ...deeper, cwd: `${nestedPath}/feature/unknown/src` }
    input.set('session:picked', underUnknown)
    pool.apply({ type: 'update', rows: [{ kind: 'session', id: 'picked', value: underUnknown }] })
    expect(headerEntities(pool).repositoryScope(underUnknown.cwd, sourceId)?.handoff).toEqual({
      repositoryId: 'nested',
      repoPath: nestedPath,
      worktreePath: `${nestedPath}/feature`,
    })
    expect(availability([owned, peer, nested, wildcard]).blocker).toBeUndefined()
  } finally {
    menu.stop()
  }
})

it.each([
  true,
  false,
])('keeps the source worktree after another machine registers the same repo path (shared identity: %s)', (sharedIdentity) => {
  const { pool, view, input } = fixture(1)
  const sourceId = asMachineId('source'),
    peerId = asMachineId('peer'),
    repoId = asRepoId('source-repo')
  const path = '/home/qa/sample/.worktrees/task'
  const picked = {
    ...input.get('session:picked'),
    cwd: path,
    machineId: sourceId,
    status: 'live',
    archived: false,
    harnessHandoff: true,
  } as SessionView
  const chosen = {
    ...input.get('issue:chosen'),
    worktreePath: path,
  } as IssueNavigationModel
  input.set('session:picked', picked)
  input.set('issue:chosen', chosen)
  pool.apply({
    type: 'update',
    rows: [
      { kind: 'session', id: 'picked', value: picked },
      { kind: 'issue', id: 'chosen', value: chosen },
    ],
  })
  const source: HeaderRows['repository'] = {
    kind: 'repository',
    path: '/home/qa/sample',
    repoId,
    machineId: sourceId,
    worktrees: [{ path }],
  }
  const peer: HeaderRows['repository'] = {
    ...source,
    repoId: sharedIdentity ? repoId : asRepoId('peer-repo'),
    machineId: peerId,
    worktrees: [],
  }
  const entities = headerEntities(pool)
  entities.apply([
    { kind: 'repository', id: 'source', value: source },
    ...seedFixtureMachines(
      pool,
      [sourceId, peerId].map((id) => ({
        id,
        name: id,
        online: true,
        serviceAssignment: { server: false, agentExecution: true },
        availability: { epoch: 'boot', server: false, daemon: true, supervisor: true },
        inventory: {
          os: 'linux',
          arch: 'x64',
          tools: [],
          agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }],
        },
      })),
    ),
  ])
  const menu = observe(() => readMissionActionInputs(view, [], 'picked'))
  const targets = observe(() => readMissionHandoffTargets(view, 'picked'))
  const availability = () => {
    const top = menu.value,
      opened = targets.value
    if (top === LOADING || opened === LOADING) throw new Error('Menu did not load')
    const scope = entities.repositoryScope(path, sourceId)?.handoff
    expect(scope).toEqual({
      repositoryId: 'source',
      repoPath: source.path,
      worktreePath: path,
    })
    for (const inputs of [top, opened]) {
      expect(handoffSource(picked, reposToViews(inputs.repos), chosen)).toMatchObject({
        repo: { repoId },
        worktreePath: path,
        via: 'cwd',
      })
    }
    const result = handoffAvailability(picked, reposToViews(opened.repos), opened.machines, chosen)
    expect(result.blocker).toBeUndefined()
    return result.candidates.map(({ machine, rejection }) => ({
      machineId: machine.id,
      rejection,
    }))
  }
  try {
    pool.hydrate()
    expect(availability()).toEqual([{ machineId: peerId, rejection: 'repo-missing' }])
    entities.apply([{ kind: 'repository', id: 'peer', value: peer }])
    // Checkout publications are ordered by machine, so registration can put
    // the new peer before the sender even though it arrived later.
    for (const order of [
      ['peer', 'source'],
      ['source', 'peer'],
    ]) {
      runInAction(() => entities.order('repository', order))
      expect(availability()).toEqual([
        { machineId: peerId, rejection: sharedIdentity ? undefined : 'repo-missing' },
      ])
    }
    if (!sharedIdentity) {
      // Its copy there has a folder as origin: nothing says that it is this repository.
      const originUrl = 'https://example.com/acme/sample.git'
      entities.apply([
        { kind: 'repository', id: 'source', value: { ...source, originUrl } },
        { kind: 'repository', id: 'peer', value: { ...peer, originUrl: '/srv/sample.git' } },
      ])
      expect(availability()).toEqual([{ machineId: peerId, rejection: 'repo-unrecognised' }])
      entities.apply([{ kind: 'repository', id: 'peer', value: { ...peer, originUrl: '/srv/x' } }])
      expect(availability()).toEqual([{ machineId: peerId, rejection: undefined }])
    }
  } finally {
    menu.stop()
    targets.stop()
  }
})

it('observes the source alone until Handoff opens, then releases the destination catalog when it closes at 1x/4x', () => {
  const work: number[] = []
  for (const scale of [1, 4]) {
    const { pool, view, input } = fixture(scale)
    const repoId = asRepoId('deferred-repo')
    const source: HeaderRows['repository'] = {
      kind: 'repository',
      path: '/source',
      repoId,
      machineId: asMachineId('sender'),
      worktrees: [{ path: '/menu' }],
    }
    const clone: HeaderRows['repository'] = {
      kind: 'repository',
      path: '/clone',
      repoId,
      machineId: asMachineId('target'),
      worktrees: Array.from({ length: 128 * scale }, (_, i) => ({ path: `/clone/old-${i}` })),
    }
    const machine = {
      id: asMachineId('target'),
      name: 'Target',
      hostname: 'target',
      lastSeenAt: stamp,
      online: true,
    }
    const picked = {
      ...input.get('session:picked'),
      machineId: asMachineId('sender'),
    } as SessionView
    input.set('session:picked', picked)
    pool.apply({ type: 'update', rows: [{ kind: 'session', id: 'picked', value: picked }] })
    headerEntities(pool).apply([
      { kind: 'repository', id: 'source-repo', value: source },
      { kind: 'repository', id: 'clone-repo', value: clone },
      // Machine records in my fleet, online on the LiveStore (POD-6644).
      ...seedFixtureMachines(pool, [
        machine,
        ...Array.from({ length: 32 * scale }, (_, i) => ({
          ...machine,
          id: asMachineId(`other-${i}`),
          name: `Other ${i}`,
        })),
      ]),
    ] as never)
    const opened = observable.box(false)
    const row = vi.spyOn(pool, 'row'),
      repoRow = vi.spyOn(headerView(pool), 'row'),
      catalog = vi.spyOn(headerView(pool), 'ids')
    let publications = 0
    const menu = observe(() => {
      publications++
      return JSON.stringify(
        readMissionActionInputs(view, [], 'picked', true, opened.get()),
        plainMachines,
      )
    })
    try {
      pool.hydrate()
      const top = JSON.parse(menu.value) as import('./mission-view').MissionActionInputs
      expect(top.repos.map((repo) => repo.path)).toEqual(['/source'])
      expect(top.machines).toEqual([])
      expect(catalog).not.toHaveBeenCalled()
      expect(
        repoRow.mock.calls
          .filter(([kind]) => kind === 'repository')
          .every(([, id]) => id === 'source-repo'),
      ).toBe(true)
      work.push(row.mock.calls.length)
      const before = publications
      headerEntities(pool).apply([
        { kind: 'repository', id: 'clone-repo', value: { ...clone, branch: 'changed' } },
      ])
      liveFixture(pool).online('target', false)
      expect(publications).toBe(before)
      runInAction(() => opened.set(true))
      const targets = JSON.parse(menu.value) as import('./mission-view').MissionActionInputs
      expect(targets.repos.map((repo) => repo.path)).toEqual(['/source', '/clone'])
      expect(targets.repos[1]!.worktrees).toEqual([])
      expect(targets.machines).toHaveLength(32 * scale + 1)
      expect(catalog).toHaveBeenCalledWith('machine')
      expect(
        handoffAvailability(
          targets.session!,
          reposToViews(targets.repos),
          targets.machines,
          targets.issue,
        ),
      ).toEqual(
        handoffAvailability(
          targets.session!,
          reposToViews([source, clone]),
          targets.machines,
          targets.issue,
        ),
      )
      runInAction(() => opened.set(false))
      const closed = publications
      liveFixture(pool).online('target', true)
      expect(publications).toBe(closed)
      // A source on a non-primary clone still has an addressed top menu and
      // the same complete target picture when the submenu is opened.
      const moved = { ...picked, cwd: '/clone/old-0', machineId: asMachineId('target') }
      input.set('session:picked', moved)
      pool.apply({ type: 'update', rows: [{ kind: 'session', id: 'picked', value: moved }] })
      const cloneTop = JSON.parse(menu.value) as import('./mission-view').MissionActionInputs
      expect(cloneTop.repos.map((repo) => repo.path)).toEqual(['/clone'])
      expect(cloneTop.machines).toEqual([])
      runInAction(() => opened.set(true))
      const cloneTargets = JSON.parse(menu.value) as import('./mission-view').MissionActionInputs
      expect(cloneTargets.repos.map((repo) => repo.path)).toEqual(['/source', '/clone'])
      expect(
        handoffAvailability(
          cloneTargets.session!,
          reposToViews(cloneTargets.repos),
          cloneTargets.machines,
          cloneTargets.issue,
        ),
      ).toEqual(
        handoffAvailability(
          cloneTargets.session!,
          reposToViews([source, clone]),
          cloneTargets.machines,
          cloneTargets.issue,
        ),
      )
    } finally {
      menu.stop()
    }
  }
  expect(work[1]).toBe(work[0])
})
