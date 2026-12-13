/** Checkout values reconcile under the report batch's transaction. */
import {
  asMachineId,
  firstAdminMemberId,
  type GitRepositoryWire,
  parseCheckoutRowId,
} from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { recordTestWriter } from '../../test-support/record-writer'
import { seedRows } from '../../test-support/seed-rows'
import { expectConstantStatements } from '../../test-support/statement-count'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { CheckoutsService, checkoutDiff, checkoutsFromScan } from './service'
import { registeredRepositoriesSetting } from './setting'

const M = asMachineId('m1')
const ROOT = '/home/u/podium'
const WT = '/home/u/.worktrees/podium-feature'
const stores: SessionStore[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) await store.close()
})

async function world(store?: SessionStore) {
  const own = store ?? (await openTestStore(':memory:'))
  if (!store) stores.push(own)
  await seedRows(own, async () => {
    await own.machines.upsertMachine({
      id: M,
      name: 'one',
      hostname: 'one',
      tokenHash: 'x',
      ownerUserId: store ? null : firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    await own.repos.addRepo(ROOT, M, 'git@github.com:acme/podium.git')
  })
  const records = recordTestWriter(own, { kinds: ['checkout', 'repo'] })
  const service = new CheckoutsService({
    store: own,
    writer: () => records.writer,
    commitRepoWrite: async (write) => {
      await records.writer.commit({ write })
    },
    now: () => '2026-11-09T00:00:00.000Z',
  })
  return { store: own, service, captured: records.appended }
}
const scanned = (
  worktrees: GitRepositoryWire['worktrees'],
  branch = 'main',
): GitRepositoryWire => ({
  path: ROOT,
  kind: 'repository',
  branch,
  originUrl: 'git@github.com:acme/podium.git',
  worktrees,
})

it('writes only changed checkout rows, and serves them immediately after a service restart', async () => {
  const w = await world()
  const value = scanned([{ path: WT, branch: 'feature' }])
  await w.service.applyReport(M, value)
  expect(
    (await w.store.checkouts.ofMachine(M)).map((row) => [row.path, row.root, row.branch]),
  ).toEqual([
    [WT, ROOT, 'feature'],
    [ROOT, ROOT, 'main'],
  ])
  const before = w.captured.length
  await w.service.applyReport(M, value)
  expect(w.captured.length).toBe(before)
  const restarted = new CheckoutsService({
    store: w.store,
    writer: () => {
      throw new Error('unexpected write')
    },
    commitRepoWrite: async () => {
      throw new Error('unexpected origin write')
    },
    now: () => '',
  })
  expect(await restarted.allRows()).toHaveLength(2)
  await restarted.applyReport(M, value)
  w.captured.length = 0
  await w.service.applyReport(M, scanned([{ path: WT, branch: 'other', locked: true }]))
  expect(w.captured.map((spec) => [spec.op, parseCheckoutRowId(spec.id).path])).toEqual([
    ['upsert', WT],
  ])
})

it('stores and clears locked and prunable flags on both database engines', async () => {
  const w = await world()
  await w.service.applyReport(M, scanned([{ path: WT, locked: true, prunable: true }]))
  expect((await w.store.checkouts.ofMachine(M)).find((row) => row.path === WT)).toMatchObject({
    locked: true,
    prunable: true,
  })
  await w.service.applyReport(M, scanned([{ path: WT, locked: false, prunable: false }]))
  expect((await w.store.checkouts.ofMachine(M)).find((row) => row.path === WT)).toMatchObject({
    locked: false,
    prunable: false,
  })
})

it('an unchanged repository value has three reads and no writes at 5 and 200 checkouts', async () => {
  await expectConstantStatements(
    {
      name: 'unchanged repository checkout report',
      setup: async (size) => {
        const w = await world()
        const value = scanned(Array.from({ length: size }, (_, i) => ({ path: `/trees/${i}` })))
        await w.service.applyReport(M, value)
        return { ...w, value, write: vi.spyOn(w.store.checkouts, 'apply') }
      },
      target: (w) => w.store,
      run: async (w) => await w.service.applyReport(M, w.value),
      check: (_, w) => expect(w.write).not.toHaveBeenCalled(),
    },
    3,
  )
})

it('a missing repository removes its worktrees and keeps the root', async () => {
  const w = await world()
  await w.service.applyReport(M, scanned([{ path: WT, branch: 'feature' }]))
  const root = (await w.store.checkouts.ofMachine(M)).find((row) => row.path === ROOT)
  await w.service.applyReport(M, { path: ROOT, missing: true })
  expect(await w.store.checkouts.ofMachine(M)).toEqual([root])
})

it('a removed registration and a late report cannot reintroduce its rows or origins', async () => {
  const w = await world()
  await w.service.applyReport(M, scanned([{ path: WT, branch: 'feature' }]))
  await seedRows(w.store, () => w.store.repos.removeRepo(ROOT, M))
  await w.service.registrationsChanged(M)
  await w.service.applyReport(M, { ...scanned([]), originUrl: 'https://example.test/late.git' })
  expect(await w.store.checkouts.ofMachine(M)).toEqual([])
  expect(await w.store.repos.listRepos(M)).toEqual([])
})

it('a report for one root leaves every other registered root and its worktrees alone', async () => {
  const w = await world()
  await seedRows(w.store, () => w.store.repos.addRepo('/other', M))
  await w.service.applyReport(M, {
    path: '/other',
    kind: 'repository',
    worktrees: [{ path: '/other-tree' }],
  })
  await w.service.applyReport(M, scanned([{ path: WT }]))
  await w.service.applyReport(M, scanned([]))
  expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path).sort()).toEqual(
    ['/other', '/other-tree', ROOT].sort(),
  )
})

it('a separately registered linked worktree stays under its reported main repository', async () => {
  const w = await world()
  await seedRows(w.store, () => w.store.repos.addRepo(WT, M))
  await w.service.applyReport(M, scanned([{ path: WT, branch: 'feature', locked: true }]))
  await w.service.applyReport(M, {
    path: WT,
    kind: 'worktree',
    branch: 'next',
    worktrees: [{ path: ROOT }, { path: WT }],
  })
  const rows = await w.store.checkouts.ofMachine(M)
  expect(rows).toHaveLength(2)
  expect(rows.find((row) => row.path === WT)).toMatchObject({
    root: ROOT,
    branch: 'next',
    locked: true,
  })
  expect(rows.find((row) => row.path === ROOT)).toMatchObject({ root: ROOT, kind: 'repository' })
})

it('a standalone registered worktree reports its root and all the other checkouts', async () => {
  const w = await world()
  await w.service.applyReport(M, {
    path: ROOT,
    kind: 'worktree',
    branch: 'feature',
    worktrees: [
      { path: '/primary', branch: 'main' },
      { path: WT, branch: 'other' },
    ],
  })
  expect((await w.store.checkouts.ofMachine(M)).map((row) => row.path).sort()).toEqual(
    [ROOT, '/primary', WT].sort(),
  )
})

it('unregistering the main root keeps the known checkouts under a registered linked root', async () => {
  const w = await world()
  await seedRows(w.store, () => w.store.repos.addRepo(WT, M, scanned([]).originUrl))
  await w.service.applyReport(
    M,
    scanned([
      { path: WT, branch: 'feature' },
      { path: '/sibling', branch: 'other' },
    ]),
  )
  await seedRows(w.store, () => w.store.repos.removeRepo(ROOT, M))
  await w.service.registrationsChanged(M)
  const rows = await w.store.checkouts.ofMachine(M)
  expect(rows.map((row) => [row.path, row.root]).sort()).toEqual(
    [
      [ROOT, WT],
      [WT, WT],
      ['/sibling', WT],
    ].sort(),
  )
  const writes = vi.spyOn(w.store.checkouts, 'apply')
  await w.service.applyReport(M, {
    path: WT,
    kind: 'worktree',
    branch: 'feature',
    originUrl: scanned([]).originUrl,
    worktrees: [
      { path: ROOT, branch: 'main' },
      { path: '/sibling', branch: 'other' },
    ],
  })
  expect(writes).not.toHaveBeenCalled()
})

it('a moved origin and checkout rows commit or roll back together', async () => {
  const w = await world()
  const moved = { ...scanned([{ path: WT }]), originUrl: 'https://example.test/moved.git' }
  await expect(
    w.store.transact(async () => {
      await w.service.applyReport(M, moved)
      expect((await w.store.repos.listRepos(M))[0]?.originUrl).toBe(moved.originUrl)
      expect(
        (await w.store.checkouts.ofMachine(M)).find((row) => row.path === ROOT)?.originUrl,
      ).toBe(moved.originUrl)
      throw new Error('interrupted batch')
    }),
  ).rejects.toThrow('interrupted batch')
  expect((await w.store.repos.listRepos(M))[0]?.originUrl).toBe(scanned([]).originUrl)
  expect(await w.store.checkouts.ofMachine(M)).toEqual([])
  await w.service.applyReport(M, moved)
  const originWrite = vi.spyOn(w.store.repos, 'updateRepoOrigin')
  const checkoutWrite = vi.spyOn(w.store.checkouts, 'apply')
  await w.service.applyReport(M, moved)
  expect(originWrite).not.toHaveBeenCalled()
  expect(checkoutWrite).not.toHaveBeenCalled()
})

it('registration revisions change in the registry transaction and survive a removal', async () => {
  const w = await world()
  const read = () => w.store.transact(() => registeredRepositoriesSetting.read(w.store, M))
  const first = await read()
  await seedRows(w.store, () => w.store.repos.addRepo(ROOT, M))
  expect(await read()).toEqual(first)
  await expect(
    w.store.transact(async () => {
      await seedRows(w.store, () => w.store.repos.addRepo('/other', M))
      expect((await read())?.revision).toBe(first!.revision + 1)
      throw new Error('interrupted registration')
    }),
  ).rejects.toThrow('interrupted registration')
  expect(await read()).toEqual(first)
  await seedRows(w.store, () => w.store.repos.addRepo('/other', M))
  expect((await read())?.value.roots).toEqual(['/other', ROOT].sort())
  const added = (await read())!.revision
  await seedRows(w.store, () => w.store.repos.removeRepo('/other', M))
  expect((await read())?.revision).toBe(added + 1)
})

it('repository revisions and report writes are isolated between workspaces', async () => {
  const [sa, sb] = await openWorkspaceStores(['ws_a', 'ws_b'])
  try {
    const a = await world(sa)
    const b = await world(sb)
    await seedRows(a.store, () => a.store.repos.addRepo('/other', M))
    expect(await a.store.repos.registeredRevision(M)).toBe(
      (await b.store.repos.registeredRevision(M)) + 1,
    )
    await a.service.applyReport(M, scanned([{ path: WT }]))
    expect(await b.store.checkouts.ofMachine(M)).toEqual([])
    await seedRows(a.store, () => a.store.machines.deleteMachine(M))
    expect(await b.store.repos.registeredRevision(M)).toBe(1)
  } finally {
    await sa.close()
  }
})

describe('the scan reading (pure)', () => {
  it('matches roots by machine path key without rewriting display paths', () => {
    const root = String.raw`C:\Src\Podium`
    const { rows, reported } = checkoutsFromScan(
      M,
      [{ path: root, repoId: null, originUrl: null }],
      [{ path: 'c:/src/podium', kind: 'repository', worktrees: [] }],
    )
    expect(rows.map((row) => row.path)).toEqual([root])
    expect(reported.size).toBe(1)
  })

  it('a registered root that its main repository lists as a worktree is that worktree', () => {
    const main = '/home/u/podium'
    const linked = '/home/u/.worktrees/podium-feature'
    const { rows } = checkoutsFromScan(
      M,
      [
        { path: main, repoId: null, originUrl: null },
        { path: linked, repoId: null, originUrl: null },
      ],
      [
        { path: main, kind: 'repository', worktrees: [{ path: linked, branch: 'feature' }] },
        // The linked worktree's own listing names its main repository: that
        // does not make the main repository a worktree.
        {
          path: linked,
          kind: 'worktree',
          branch: 'feature',
          worktrees: [{ path: main, branch: 'main' }],
        },
      ],
    )
    expect(rows.map((row) => [row.path, row.root, row.kind]).sort()).toEqual([
      [linked, main, 'worktree'],
      [main, main, 'repository'],
    ])
  })

  it('a stored row under no registered root goes, whatever the scan said', () => {
    const stray = {
      machineId: M,
      path: '/gone/wt',
      root: '/gone',
      kind: 'worktree' as const,
      repoId: null,
      branch: null,
      originUrl: null,
      locked: false,
      prunable: false,
    }
    const { removes } = checkoutDiff(M, [], [stray], { rows: [], reported: new Set() })
    expect(removes).toEqual([stray])
  })
})
