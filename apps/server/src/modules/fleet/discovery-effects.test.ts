/**
 * SCANS AND CLONES AS EFFECT RECORDS (POD-6396).
 *
 * Through the composed server: the old routes create `folder.scan`,
 * `machine.scan` and `repo.clone` records, the executors talk to the daemon
 * through its RPC (stubbed here: the one boundary these tests do not cross),
 * and the routes answer as before. The machine's last scan is its newest
 * succeeded record.
 */

import type { GitRepositoryWire } from '@podium/model'
import { asMachineId, mintDeviceId } from '@podium/model'
import { connectScanRunKey } from '@podium/protocol'
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ScanReposResult } from '../checkouts/query'
import { EffectsRunner } from '../effects/runner'
import { defineHousekeepingJobs } from '../housekeeping/jobs'
import { registerMachineHousekeeping } from '../housekeeping/machine-work'
import { housekeepingJob, scheduleHousekeeping } from '../housekeeping/schedule'
import { createJobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { localRefreshOf } from '../local-refresh'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { changeRows } from '../sync-write/outbox-test-support'
import {
  connectScanThroughEffect,
  FOLDER_SCAN_KIND,
  GITHUB_CLI_TIMEOUT,
  MACHINE_SCAN_KIND,
  MAX_KEPT,
  REPO_CLONE_KIND,
} from './discovery-effects'

afterEach(() => {
  vi.restoreAllMocks()
  return disposeOracles()
})

const rpc = (o: Oracle) => o.reg.modules.rpc

const repo = (path: string, originUrl?: string): GitRepositoryWire => ({
  path,
  kind: 'repository',
  worktrees: [],
  ...(originUrl ? { originUrl } : {}),
})

const scanned = (repositories: GitRepositoryWire[]): ScanReposResult => ({
  repositories,
  diagnostics: [],
})

const READY = { state: 'ready' as const, login: 'mike' }

async function records(o: Oracle) {
  const ids = [
    ...new Set(
      (await changeRows(o)).filter((row) => row.entity === 'effect').map((row) => row.entityId),
    ),
  ]
  return await Promise.all(ids.map(async (id) => await o.store.effects.get(id)))
}

async function stoppedRunner(o: Oracle) {
  const effects = o.reg.modules.effects
  if (effects === undefined) throw new Error('no effects module')
  await effects.runner.stop()
  return {
    effects,
    sweep: async () => {
      const runner = new EffectsRunner({
        writer: fixtureCommitWriter(),
        repo: o.store.effects,
        localRefresh: localRefreshOf(o.store),
        registry: effects.executors,
        now: Date.now,
        every: () => () => undefined,
      })
      await runner.sweep()
      await runner.idle()
    },
  }
}

async function leftRunning(o: Oracle, kind: string, input: unknown): Promise<string> {
  const id = mintDeviceId('eff_')
  await o.store.effects.insert(
    fixtureWriteScope(),
    {
      id,
      kind,
      target: { kind: 'machine', id: o.store.hostMachine!.id },
      input,
      deadlineAt: Date.now() + 60_000,
      createdBy: null,
    },
    Date.now(),
  )
  await o.store.effects.claim(fixtureWriteScope(), id, Date.now())
  return id
}

describe('discovery.scanFolder runs as a folder.scan record', () => {
  it('answers the scan, and the record holds it on the machine it scanned', async () => {
    const o = await makeOracle()
    const scan = vi
      .spyOn(o.reg.modules.machineQueries, 'ask')
      .mockResolvedValue(scanned([repo('/src/a')]))
    const answer = await o.call.discovery.scanFolder({ path: '/src' })
    expect(answer).toEqual(scanned([repo('/src/a')]))
    expect(scan).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'checkout.scan' }),
      o.store.hostMachine!.id,
      { roots: ['/src'], includeHome: false, maxDepth: 6 },
      { signal: expect.any(AbortSignal) },
    )
    const [record] = await records(o)
    expect([record?.kind, record?.status]).toEqual([FOLDER_SCAN_KIND, 'succeeded'])
    expect(record?.target).toEqual({ kind: 'machine', id: o.store.hostMachine!.id })
    expect(record?.input).toEqual({ path: '/src' })
  })

  it('keeps a bounded result and says what it left out', async () => {
    const o = await makeOracle()
    const many = Array.from({ length: MAX_KEPT + 7 }, (_, i) => repo(`/src/r${i}`))
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(scanned(many))
    const answer = await o.call.discovery.scanFolder({ path: '/src' })
    expect(answer.repositories).toHaveLength(MAX_KEPT)
    expect(answer.diagnostics).toEqual([
      expect.objectContaining({ severity: 'warning', message: expect.stringContaining('7 more') }),
    ])
  })
})

describe('discovery.scanMachine runs as a machine.scan record', () => {
  it('auto-registers origin matches, and the record is the last scan of that machine', async () => {
    const other = asMachineId('other-box')
    const o = await makeOracle({ offlineMachines: [{ id: other, name: 'other' }] })
    await o.store.repos.addRepo('/home/u/src/x', other, 'git@github.com:o/x.git')
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockImplementation(
      async (_kind, _machineId, { roots }: { roots: string[] }) =>
        roots.includes('/home/u/src/x')
          ? scanned([repo('/home/u/src/x', 'https://github.com/o/x.git')])
          : scanned([]),
    )
    const host = o.store.hostMachine!.id
    expect(await o.call.discovery.lastMachineScan({ machineId: host })).toBeNull()
    const answer = await o.call.discovery.scanMachine({ machineId: host, deep: false })
    expect(answer.repos).toEqual([
      expect.objectContaining({ path: '/home/u/src/x', status: 'auto-registered' }),
    ])
    expect((await o.store.repos.listRepos(host)).map((r) => r.path)).toContain('/home/u/src/x')
    expect(await o.call.discovery.lastMachineScan({ machineId: host })).toEqual(answer)
    const [record] = await records(o)
    expect([record?.kind, record?.status]).toEqual([MACHINE_SCAN_KIND, 'succeeded'])
  })

  it('a second ask for the same scan joins the one running there', async () => {
    const o = await makeOracle()
    let release: (r: ScanReposResult) => void = () => {}
    const gate = new Promise<ScanReposResult>((resolve) => {
      release = resolve
    })
    const scan = vi
      .spyOn(o.reg.modules.machineQueries, 'ask')
      .mockImplementation(async () => await gate)
    const host = o.store.hostMachine!.id
    const first = o.call.discovery.scanMachine({ machineId: host, deep: true })
    await vi.waitFor(() => expect(scan).toHaveBeenCalled())
    const second = o.call.discovery.scanMachine({ machineId: host, deep: true })
    // A different scan of the same machine does not join.
    const other = o.call.discovery.scanMachine({ machineId: host, deep: true, atPath: '/a' })
    await vi.waitFor(async () => expect(await records(o)).toHaveLength(2))
    release(scanned([]))
    const [a, b] = await Promise.all([first, second, other])
    expect(b).toEqual(a)
    expect(await records(o)).toHaveLength(2)
  })

  it("the server's connect scan is a record with no creator, read as the last scan", async () => {
    const o = await makeOracle()
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(scanned([]))
    const host = o.store.hostMachine!.id
    await connectScanThroughEffect(o.reg.modules, host)
    const record = await o.store.effects.newestOnTarget(
      MACHINE_SCAN_KIND,
      { kind: 'machine', id: host },
      'succeeded',
    )
    expect([record?.kind, record?.status, record?.createdBy]).toEqual([
      MACHINE_SCAN_KIND,
      'succeeded',
      null,
    ])
    expect(record?.actor).toBe('system:repo-discovery.connect-scan')
    expect(await o.call.discovery.lastMachineScan({ machineId: host })).toMatchObject({
      machineId: host,
      deep: false,
    })
  })

  it('stops a pending connect scan within 200 ms and leaves it due for a later runner', async () => {
    const o = await makeOracle()
    const host = o.store.hostMachine!.id
    // A shallow connect scan walks around known repositories.
    await o.store.repos.addRepo('/src/project/repo', host)
    const effects = o.reg.modules.effects!
    let release: (result: ScanReposResult) => void = () => {}
    const gate = new Promise<ScanReposResult>((resolve) => {
      release = resolve
    })
    const scan = vi
      .spyOn(o.reg.modules.machineQueries, 'ask')
      .mockImplementation(async () => await gate)
    const wait = vi.spyOn(effects, 'awaitSettled')
    registerMachineHousekeeping(o.store, {
      modules: o.reg.modules,
      stewardTick: async () => {},
      connectScan: async (id, signal) => await connectScanThroughEffect(o.reg.modules, id, signal),
    })
    const kinds = createJobKinds()
    defineHousekeepingJobs(kinds)
    const runners: JobRunner[] = []
    const pending: Array<ReturnType<JobRunner['runNow']>> = []
    const runner = () => {
      const run = new JobRunner({
        database: o.store.database,
        kinds,
        lane: 'machine-link',
        workspace: o.store.workspaceId,
        modules: o.reg.modules,
        workspaceStore: async () => o.store,
      })
      runners.push(run)
      return run
    }
    const kind = housekeepingJob('connect-scans').kind
    const target = { kind: 'machine', id: host } as const
    const machine = await o.store.machines.getMachine(host)
    const runKey = connectScanRunKey({
      machineId: host,
      lastSeenAt: machine!.lastSeenAt,
      deep: false,
    })
    const job = () => o.store.database.jobs.get(o.store.workspaceId, kind, host)
    const receipt = () => o.store.maintenance.getCommand('connect-scan', runKey)
    try {
      expect(machine).toMatchObject({ id: host, revokedAt: null })
      expect(o.reg.modules.machines.onlineMachineIds()).toContain(host)
      expect(await receipt()).toBeUndefined()
      await scheduleHousekeeping(o.store.database, o.store.workspaceId, 'connect-scans', host)
      const first = runner()
      const running = first.runNow(kind, o.store.workspaceId, host)
      pending.push(running)
      let finished: Awaited<typeof running>
      void running.then((result) => {
        finished = result
      })
      await vi.waitFor(() => {
        expect(finished).toBeUndefined()
        expect(scan).toHaveBeenCalled()
        expect(wait).toHaveBeenCalledOnce()
      })
      const effect = await effects.newestOnTarget(MACHINE_SCAN_KIND, target, 'active')
      expect(effect?.status).toBe('running')

      const stoppingAt = performance.now()
      await first.close()
      expect(performance.now() - stoppingAt).toBeLessThan(200)
      expect((await running)?.outcome).toBe('released')
      expect(await job()).toMatchObject({ holder: null, parkedAt: null })
      expect((await job())!.dueAt).toBeLessThanOrEqual(Date.now())
      expect(await receipt()).toBeUndefined()
      expect((await effects.get(effect!.id))?.status).toBe('running')

      const retrying = runner().runNow(kind, o.store.workspaceId, host)
      pending.push(retrying)
      await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2))
      expect((await effects.newestOnTarget(MACHINE_SCAN_KIND, target, 'active'))?.id).toBe(
        effect!.id,
      )
      release(scanned([]))
      expect((await retrying)?.outcome).toBe('done')
      expect((await effects.get(effect!.id))?.status).toBe('succeeded')
      expect(await receipt()).toBeDefined()
      expect(await job()).toBeUndefined()
    } finally {
      release(scanned([]))
      await Promise.allSettled(pending)
      for (const run of runners) await run.close(0)
    }
  })

  it("an hour of connect scans adds no effect row to the log; a person's scan still does (POD-6941)", async () => {
    const o = await makeOracle()
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(scanned([repo('/src/a')]))
    const host = o.store.hostMachine!.id
    const effectRows = async () => (await changeRows(o)).filter((row) => row.entity === 'effect')
    // The janitor scans each connected machine about once a minute.
    for (let minute = 0; minute < 60; minute++) await connectScanThroughEffect(o.reg.modules, host)
    const last = await o.store.effects.newestOnTarget(
      MACHINE_SCAN_KIND,
      { kind: 'machine', id: host },
      'succeeded',
    )
    expect(last?.createdBy).toBeNull()
    expect(await effectRows()).toEqual([])
    // A scan someone asked for still moves on their devices, start to result.
    await o.call.discovery.scanMachine({ machineId: host, deep: false })
    const rows = await effectRows()
    const statuses = rows.map(
      (row) => (JSON.parse(row.payload ?? 'null') as { effect: { status: string } }).effect.status,
    )
    expect(new Set(rows.map((row) => row.entityId)).size).toBe(1)
    expect([statuses[0], statuses.at(-1)]).toEqual(['pending', 'succeeded'])
    const [record] = await records(o)
    expect([record?.kind, record?.createdBy === null]).toEqual([MACHINE_SCAN_KIND, false])
  })

  it('a scan left running by a stopped server fails as interrupted, never re-run', async () => {
    const o = await makeOracle()
    const { sweep } = await stoppedRunner(o)
    const id = await leftRunning(o, MACHINE_SCAN_KIND, { deep: true })
    const scan = vi.spyOn(o.reg.modules.machineQueries, 'ask')
    await sweep()
    const row = await o.store.effects.get(id)
    expect([row?.status, row?.error?.code]).toEqual(['failed', 'interrupted'])
    expect(scan).not.toHaveBeenCalled()
  })
})

describe('repos.cloneGithub runs as a repo.clone record', () => {
  const input = (o: Oracle) => ({
    machineId: o.store.hostMachine!.id,
    repository: 'octo/app',
    destination: '/src/app',
  })

  it('clones, registers the checkout with its origin, and answers as before', async () => {
    const o = await makeOracle()
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(scanned([]))
    const clone = vi
      .spyOn(rpc(o), 'githubCli')
      .mockResolvedValue({ status: READY, path: '/src/app' })
    const answer = await o.call.repos.cloneGithub(input(o))
    expect(clone).toHaveBeenCalledWith('clone', o.store.hostMachine!.id, {
      repository: 'octo/app',
      destination: '/src/app',
    })
    expect(answer.path).toBe('/src/app')
    expect(answer.repos).toContain('/src/app')
    const registered = await o.store.repos.listRepos(o.store.hostMachine!.id)
    expect(registered.find((r) => r.path === '/src/app')?.originUrl).toBe(
      'https://github.com/octo/app.git',
    )
    const [record] = await records(o)
    expect([record?.kind, record?.status]).toEqual([REPO_CLONE_KIND, 'succeeded'])
  })

  it("the GitHub CLI's refusal answers as the precondition it always was", async () => {
    const o = await makeOracle()
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(scanned([]))
    vi.spyOn(rpc(o), 'githubCli').mockResolvedValue({ status: { state: 'logged-out' } })
    await expect(o.call.repos.cloneGithub(input(o))).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'GitHub CLI is not signed in on this machine',
    })
    const [record] = await records(o)
    expect([record?.status, record?.error?.code]).toEqual(['failed', 'clone'])
  })

  it('a timed-out clone is checked: a checkout of that repository there is registered', async () => {
    const o = await makeOracle()
    const probe = vi
      .spyOn(o.reg.modules.machineQueries, 'ask')
      .mockResolvedValueOnce(scanned([]))
      .mockResolvedValue(scanned([repo('/src/app', 'git@github.com:octo/app.git')]))
    vi.spyOn(rpc(o), 'githubCli').mockResolvedValue({
      status: { state: 'logged-out' },
      error: GITHUB_CLI_TIMEOUT,
    })
    expect((await o.call.repos.cloneGithub(input(o))).path).toBe('/src/app')
    expect(probe).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'checkout.scan' }),
      o.store.hostMachine!.id,
      { roots: ['/src/app'], includeHome: false, maxDepth: 0 },
      undefined,
    )
    expect((await o.store.repos.listRepos(o.store.hostMachine!.id)).map((r) => r.path)).toContain(
      '/src/app',
    )
  })

  it('a checkout of another repository at the destination is not taken for the clone', async () => {
    const o = await makeOracle()
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(
      scanned([repo('/src/app', 'https://github.com/someone/else.git')]),
    )
    vi.spyOn(rpc(o), 'githubCli').mockResolvedValue({
      status: { state: 'logged-out' },
      error: GITHUB_CLI_TIMEOUT,
    })
    await expect(o.call.repos.cloneGithub(input(o))).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    })
    const [record] = await records(o)
    expect([record?.status, record?.error?.code]).toEqual(['unknown', 'lost-track'])
    expect(
      (await o.store.repos.listRepos(o.store.hostMachine!.id)).map((r) => r.path),
    ).not.toContain('/src/app')
  })

  it('a clone left running by a stopped server is registered when the checkout is there', async () => {
    const o = await makeOracle()
    const { sweep } = await stoppedRunner(o)
    const id = await leftRunning(o, REPO_CLONE_KIND, {
      repository: 'octo/app',
      destination: '/src/app',
    })
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(
      scanned([repo('/src/app', 'https://github.com/octo/app.git')]),
    )
    const clone = vi.spyOn(rpc(o), 'githubCli')
    await sweep()
    const row = await o.store.effects.get(id)
    expect(row?.status).toBe('succeeded')
    expect(row?.result).toEqual({ path: '/src/app' })
    expect((await o.store.repos.listRepos(o.store.hostMachine!.id)).map((r) => r.path)).toContain(
      '/src/app',
    )
    // Checked, never cloned again.
    expect(clone).not.toHaveBeenCalled()
  })

  it('a clone left running with nothing at the destination is unknown', async () => {
    const o = await makeOracle()
    const { sweep } = await stoppedRunner(o)
    const id = await leftRunning(o, REPO_CLONE_KIND, {
      repository: 'octo/app',
      destination: '/src/app',
    })
    vi.spyOn(o.reg.modules.machineQueries, 'ask').mockResolvedValue(scanned([]))
    await sweep()
    expect((await o.store.effects.get(id))?.status).toBe('unknown')
  })
})

it.each([
  'machine-offline',
  'timeout',
  'link-lost',
] as const)('scan effects fail with an unavailable query: %s', async (reason) => {
  const o = await makeOracle()
  vi.spyOn(o.reg.modules.machineQueries, 'ask').mockRejectedValue(new MachineQueryRefused(reason))
  const expected =
    reason === 'timeout'
      ? 'repos scan timed out'
      : reason === 'machine-offline'
        ? 'offline'
        : 'dropped'
  await expect(o.call.discovery.scanFolder({ path: '/src' })).rejects.toThrow(expected)
  await expect(
    o.call.discovery.scanMachine({
      machineId: o.store.hostMachine!.id,
      deep: false,
      atPath: '/src',
    }),
  ).rejects.toThrow(expected)
  const scans = (await records(o)).filter(
    (row) => row?.kind === FOLDER_SCAN_KIND || row?.kind === MACHINE_SCAN_KIND,
  )
  expect(scans).toHaveLength(2)
  expect(scans.every((row) => row?.status === 'failed')).toBe(true)
})

it.each([
  'machine-offline',
  'timeout',
  'link-lost',
] as const)('repository recovery keeps lost-track without a scan answer: %s', async (reason) => {
  const o = await makeOracle()
  const registered = await o.store.repos.listRepos(o.store.hostMachine!.id)
  const { sweep } = await stoppedRunner(o)
  vi.spyOn(o.reg.modules.machineQueries, 'ask').mockRejectedValue(new MachineQueryRefused(reason))
  for (const [kind, input] of [
    [REPO_CLONE_KIND, { repository: 'octo/app', destination: '/src/app' }],
    ['repo.create', { parentPath: '/src', name: 'app' }],
  ] as const) {
    const id = await leftRunning(o, kind, input)
    await sweep()
    expect(await o.store.effects.get(id)).toMatchObject({
      status: 'unknown',
      error: { code: 'lost-track' },
    })
  }
  expect(await o.store.repos.listRepos(o.store.hostMachine!.id)).toEqual(registered)
})
