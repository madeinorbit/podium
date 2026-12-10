import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GitRepositoryWire } from '@podium/model'
import {
  REGISTERED_REPOSITORIES_SETTING_KEY,
  REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES,
} from '@podium/protocol/daemon'
import { afterEach, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, machineReportsOf } from '../db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from '../fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import type { QueryRunContext } from '../machine-queries/kinds'
import { machineQueryKinds } from '../machine-queries/kinds'
import { MachineReportSender } from '../machine-reports/sender'
import { createDaemonSettings } from '../settings'
import { createRepositoryCheckoutWatch, repositoryCheckoutsValue } from './watch'
import '../control/inventory'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // Virtual scans must resolve in the timer's microtasks; real Git fixtures use real paths.
    realpath: (path: Parameters<typeof actual.realpath>[0]) =>
      path === '/repos/project' ? Promise.resolve(path) : actual.realpath(path),
  }
})

const MACHINE = 'machine-one'
const ROOT = '/repos/project'
const closes: (() => void)[] = []
const directories: string[] = []
afterEach(() => {
  for (const close of closes.splice(0)) close()
  releaseTestReportStores()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})
const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkout-report-'))
  directories.push(dir)
  return dir
}
const repo = (worktrees: GitRepositoryWire['worktrees'] = []): GitRepositoryWire => ({
  path: ROOT,
  kind: 'repository',
  branch: 'main',
  headSha: 'aaaaaaa',
  worktrees,
})

function harness(
  opts: {
    dir?: string
    server?: ReturnType<typeof fakeReportServerState>
    realScan?: boolean
  } = {},
) {
  const dir = opts.dir ?? directory()
  const reports = testReportStore(dir)
  const { store, kinds } = machineReportsOf(reports)
  const settings = createDaemonSettings({
    database: reports.db,
    send: () => {},
    canSend: () => false,
  })
  const sent: ReceivedFrame[] = []
  const server = opts.server ?? fakeReportServerState()
  let linked = false
  const sender: MachineReportSender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    linked: () => linked,
    send: loopbackReportServer(server, sent, () => sender),
  })
  let repositories = [repo()]
  const scan = vi.fn(async () => ({ repositories }))
  const watch = createRepositoryCheckoutWatch({
    settings,
    machineId: () => MACHINE,
    values: kinds.repositoryCheckouts,
    ...(opts.realScan ? {} : { scan }),
  })
  settings.start()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    watch.close()
    settings.close()
    sender.close()
    closeTestReportStore(reports)
  }
  closes.push(close)
  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await sender.idle()
      await Promise.resolve()
    }
  }
  return {
    dir,
    reports,
    store,
    watch,
    settings,
    server,
    sent,
    scan,
    close,
    flush,
    values: () => [...kinds.repositoryCheckouts.values()],
    reportsSent: () => sent.filter((frame) => frame.type === 'repositoryCheckouts'),
    answer: (next: GitRepositoryWire[]) => {
      repositories = next
    },
    async roots(roots: string[], revision = 1) {
      settings.receive({
        type: 'machineSettingSet',
        scope: 'machine',
        scopeId: MACHINE,
        key: REGISTERED_REPOSITORIES_SETTING_KEY,
        revision,
        value: { roots },
      })
      await settings.idle()
      await watch.check()
      await flush()
    },
    async up() {
      linked = true
      sender.linkUp()
      await flush()
    },
    down() {
      linked = false
      sender.linkDown()
    },
  }
}

it('unchanged looks, commit SHAs and enumeration order store and send nothing', async () => {
  const h = harness()
  h.answer([
    repo([
      { path: '/trees/b', branch: 'b' },
      { path: '/trees/a', branch: 'a', headSha: '1111111' },
    ]),
  ])
  await h.roots([ROOT])
  await h.up()
  expect(h.reportsSent()).toHaveLength(1)
  const issued = h.store.position().issued
  h.answer([
    {
      ...repo([
        { path: '/trees/a', branch: 'a', headSha: '2222222' },
        { path: '/trees/b', branch: 'b' },
      ]),
      headSha: 'bbbbbbb',
    },
  ])
  expect(await h.watch.check()).toBe(false)
  await h.flush()
  expect(h.store.position().issued).toBe(issued)
  expect(h.reportsSent()).toHaveLength(1)
  expect(JSON.stringify(h.values())).not.toContain('headSha')
})

it('added, removed, locked and re-branched worktrees each store a new value', async () => {
  const h = harness()
  await h.roots([ROOT])
  for (const trees of [
    [{ path: '/trees/a', branch: 'a' }],
    [{ path: '/trees/a', branch: 'b' }],
    [{ path: '/trees/a', branch: 'b', locked: true }],
    [{ path: '/trees/a', branch: 'b', locked: true, prunable: true }],
    [],
  ]) {
    const issued = h.store.position().issued
    h.answer([repo(trees)])
    expect(await h.watch.check()).toBe(true)
    expect(h.store.position().issued).toBeGreaterThan(issued)
  }
})

it('offline edits wait through a daemon restart and arrive after reconnect without a scan request', async () => {
  const h = harness()
  h.answer([repo([{ path: '/trees/removed' }])])
  await h.roots([ROOT])
  await h.up()
  h.down()
  h.answer([repo([{ path: '/trees/added' }])])
  await h.watch.check()
  h.close()
  const restarted = harness({ dir: h.dir, server: h.server })
  restarted.answer([repo([{ path: '/trees/added' }])])
  const issued = restarted.store.position().issued
  await restarted.watch.check()
  await restarted.up()
  expect(restarted.store.position().issued).toBe(issued)
  expect(restarted.reportsSent()).toEqual([
    expect.objectContaining({
      path: ROOT,
      worktrees: [{ path: '/trees/added', locked: false, prunable: false }],
    }),
  ])
})

it('an unchanged daemon restart sends no report', async () => {
  const h = harness()
  await h.roots([ROOT])
  await h.up()
  h.close()
  const restarted = harness({ dir: h.dir, server: h.server })
  await restarted.watch.check()
  await restarted.up()
  expect(restarted.reportsSent()).toEqual([])
})

it('machine.refresh checks checkouts at once and answers only whether reports changed', async () => {
  const h = harness()
  await h.roots([ROOT])
  h.answer([repo([{ path: '/trees/new' }])])
  const handler = machineQueryKinds.get('machine.refresh')?.handler
  if (!handler) throw new Error('machine.refresh is not registered')
  const context = {
    signal: new AbortController().signal,
    refreshCheckouts: () => h.watch.check(),
  } as QueryRunContext
  expect(await handler({ what: ['checkouts'] }, context)).toEqual({ changed: true })
  expect(h.values()).toEqual([
    expect.objectContaining({
      worktrees: [{ path: '/trees/new', locked: false, prunable: false }],
    }),
  ])
  expect(await handler({ what: ['checkouts'] }, context)).toEqual({ changed: false })
})

it('machine.refresh preserves quota-only and combined inventory, model and checkout scopes', async () => {
  const handler = machineQueryKinds.get('machine.refresh')?.handler
  if (!handler) throw new Error('machine.refresh is not registered')
  const refreshInventory = vi.fn(async () => ({ changed: true }))
  const refreshCheckouts = vi.fn(async () => false)
  const signal = new AbortController().signal
  const context = { signal, refreshInventory, refreshCheckouts } as unknown as QueryRunContext
  expect(await handler({ what: ['quota'] }, context)).toEqual({ changed: true })
  expect(refreshInventory).toHaveBeenLastCalledWith({ what: ['quota'] }, signal)
  expect(refreshCheckouts).not.toHaveBeenCalled()
  expect(await handler({ what: ['quota', 'checkouts', 'models', 'inventory'] }, context)).toEqual({
    changed: true,
  })
  expect(refreshInventory).toHaveBeenLastCalledWith(
    { what: ['quota', 'models', 'inventory'] },
    signal,
  )
  expect(refreshCheckouts).toHaveBeenCalledOnce()
})

it('a root removed while git runs is forgotten without publishing the late look', async () => {
  const h = harness()
  await h.roots([ROOT])
  let release!: (value: { repositories: GitRepositoryWire[] }) => void
  let started!: () => void
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  h.scan.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
        started()
      }),
  )
  const look = h.watch.check()
  await entered
  h.settings.receive({
    type: 'machineSettingDrop',
    scope: 'machine',
    scopeId: MACHINE,
    key: REGISTERED_REPOSITORIES_SETTING_KEY,
  })
  await h.settings.idle()
  release({ repositories: [repo([{ path: '/trees/late' }])] })
  await look
  expect(h.values()).toEqual([])
})

it('a missing folder is an explicit value and a dropped setting forgets it and stops the timer', async () => {
  vi.useFakeTimers()
  const h = harness()
  await h.roots([ROOT])
  h.answer([])
  await vi.advanceTimersByTimeAsync(30_000)
  expect(h.values()).toEqual([{ path: ROOT, missing: true }])
  h.settings.receive({
    type: 'machineSettingDrop',
    scope: 'machine',
    scopeId: MACHINE,
    key: REGISTERED_REPOSITORIES_SETTING_KEY,
  })
  await h.settings.idle()
  await h.watch.check()
  expect(h.values()).toEqual([])
  h.scan.mockClear()
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(h.scan).not.toHaveBeenCalled()
})

it('an idle hour stores and sends no reports while the machine alone looks every 30 seconds', async () => {
  vi.useFakeTimers()
  const h = harness()
  await h.roots([ROOT])
  await h.up()
  const issued = h.store.position().issued
  h.sent.length = 0
  h.scan.mockClear()
  await vi.advanceTimersByTimeAsync(3_600_000)
  await h.flush()
  expect(h.scan).toHaveBeenCalledTimes(120)
  expect(h.store.position().issued).toBe(issued)
  expect(h.sent).toEqual([])
})

it('real git: commits are equal, and adding, rebranching, locking and removing a worktree differ', async () => {
  const root = directory()
  const tree = join(directory(), 'tree')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Person')
  git('config', 'user.email', 'person@example.com')
  git('commit', '--allow-empty', '-m', 'Initial')
  const h = harness({ realScan: true })
  await h.roots([root])
  git('commit', '--allow-empty', '-m', 'Another commit')
  expect(await h.watch.check()).toBe(false)
  git('worktree', 'add', '-b', 'feature', tree)
  expect(await h.watch.check()).toBe(true)
  execFileSync('git', ['-C', tree, 'checkout', '-b', 'other'], { stdio: 'pipe' })
  expect(await h.watch.check()).toBe(true)
  git('worktree', 'lock', tree)
  expect(await h.watch.check()).toBe(true)
  git('worktree', 'unlock', tree)
  git('worktree', 'remove', tree)
  expect(await h.watch.check()).toBe(true)
  rmSync(root, { recursive: true, force: true })
  await h.watch.check()
  expect(h.values()).toEqual([{ path: root, missing: true }])
})

it('allows a busy repository with 500 worktrees and room beyond the old 64 KiB assumption', () => {
  const value = repositoryCheckoutsValue(
    repo(
      Array.from({ length: 500 }, (_, n) => ({
        path: `/repos/project/.worktrees/issue-${n}-registered-repository-checkout-reports`,
        branch: `issue/${n}-registered-repository-checkout-reports`,
      })),
    ),
  )
  const bytes = Buffer.byteLength(JSON.stringify(value))
  console.info(
    `repositoryCheckouts fixture: 500 worktrees, ${bytes} bytes; bound ${REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES}`,
  )
  expect(bytes).toBeGreaterThan(64 * 1024)
  expect(bytes).toBeLessThan(REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES / 2)
})

it('keeps a registered symlink as the key while matching the root the scanner resolves', async () => {
  const root = directory()
  const alias = join(directory(), 'registered-repo')
  const tree = join(directory(), 'tree')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Person')
  git('config', 'user.email', 'person@example.com')
  git('commit', '--allow-empty', '-m', 'Initial')
  git('worktree', 'add', '-b', 'feature', tree)
  symlinkSync(root, alias, 'dir')
  const h = harness({ realScan: true })
  await h.roots([alias])
  expect(h.values()).toEqual([
    expect.objectContaining({
      path: alias,
      kind: 'repository',
      worktrees: [expect.objectContaining({ path: tree, branch: 'feature' })],
    }),
  ])
  expect(await h.watch.check()).toBe(false)
})
