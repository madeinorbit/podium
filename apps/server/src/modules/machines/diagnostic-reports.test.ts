import { asMachineId, firstAdminMemberId } from '@podium/model'
import type { ControlMessage, MachineReportKindSpec } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { crashBetweenEffectAndFinish, runJobTwice, testJobRunner } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { openTestIdentity } from '../../test-support/test-identity'
import { createJobKinds } from '../jobs/kinds'
import {
  type MachineReportPorts,
  machineDiagnosticReport,
  machineHarnessVersionReport,
} from '../machine-reports/definitions'
import { createReportKindRegistry, type ReportKindDefinition } from '../machine-reports/registry'
import { MachineReportService } from '../machine-reports/service'
import { defineMachineDiagnosticJob, machineDiagnosticRouterDeps } from './diagnostic-job'
import { machineDiagnosticJobKey } from './diagnostic-job-ref'
import { MachinesService } from './service'

const MACHINE = asMachineId('report-machine')
const diagnostic = {
  code: 'hooks-unavailable',
  title: 'Hooks unavailable',
  body: 'The hook integration failed.',
  description: 'Hook observations may be missing.',
  observedVersion: '1.2.3',
}
const closers: Array<() => Promise<unknown> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

async function fixture(withRepository = true) {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  await store.attachChangeLog()
  const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
  const identity = await openTestIdentity(store)
  const owner = await identity.addMember({ name: 'Owner', email: 'person@example.com' })
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'build box',
    hostname: 'build-box',
    tokenHash: 'hash',
    ownerUserId: owner,
  })
  if (withRepository) await store.repos.addRepo('/repo', MACHINE)
  const machines = new MachinesService({ store, instanceId: 'default', hostMachine: null })
  closers.push(() => machines.dispose())
  const sent: ControlMessage[] = []
  let stopped = false
  const service = () =>
    new MachineReportService({
      store,
      // These two definitions use only the machine port. No session objects or live registry.
      kinds: createReportKindRegistry<Pick<MachineReportPorts, 'machines'>>([
        machineHarnessVersionReport,
        machineDiagnosticReport,
      ] as ReportKindDefinition<MachineReportKindSpec, Pick<MachineReportPorts, 'machines'>>[]),
      ports: { machines },
      sessions: {
        owned: async () => new Map(),
        hold: async (_load, _write, run, after) => {
          await after(await run())
        },
        freshen: () => {},
      },
      send: (_machineId, message) => {
        if (stopped) throw new Error('server stopped after commit')
        sent.push(message)
      },
    })
  const reports = service()
  await reports.onState(MACHINE, {
    type: 'machineReportsState',
    databaseId: 'test-database',
    epoch: 0,
    issued: 0,
    confirmed: 0,
    waiting: 0,
  })
  const epoch = (await store.machineReports.heads(MACHINE, Date.now())).epoch
  const batch = {
    type: 'machineReports' as const,
    epoch,
    items: [{ seq: 1, kind: 'machineDiagnostic', body: diagnostic }],
  }
  const push = vi.fn()
  const registry = createJobKinds()
  const routerDeps = { ...machineDiagnosticRouterDeps(store), notify: push }
  const kind = defineMachineDiagnosticJob(registry, {
    holdMs: 1_000,
    deps: () => routerDeps,
  })
  const key = machineDiagnosticJobKey({ machineId: MACHINE, diagnostic })
  const target = { kind: kind.kind, workspace: store.workspaceId, key }
  return {
    store,
    reports,
    service,
    batch,
    push,
    registry,
    routerDeps,
    target,
    owner,
    stop: () => {
      stopped = true
    },
    ledger,
  }
}

async function expectEffects(store: SessionStore) {
  const issues = await store.issues.listIssueRows('/repo')
  expect(issues).toHaveLength(2)
  expect(new Set(issues.map((row) => row.ownerUserId)).size).toBe(2)
  for (const issue of issues) {
    expect(issue.visibility).toBe('personal')
    expect(issue.description).toBe(diagnostic.description)
    expect(await store.issues.listIssueMessages(issue.id)).toHaveLength(1)
    expect((await store.issues.listIssueTextRevisions(issue.id, 'description'))[0]?.body).toBe(
      diagnostic.description,
    )
  }
}

describe('saved diagnostic reports', () => {
  it('parks without a due time, then registration wakes the saved job transactionally', async () => {
    const f = await fixture(false)
    await f.reports.onBatch(MACHINE, f.batch)
    const runner = testJobRunner(f.store.database, f.registry)
    closers.push(() => runner.close(0))
    const run = () => runner.runNow(f.target.kind, f.target.workspace, f.target.key)
    expect((await run())?.outcome).toBe('parked')
    const parked = await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key)
    expect(parked).toMatchObject({ dueAt: null, holder: null, pendingDueAt: null })
    expect(parked?.parkedAt).toEqual(expect.any(Number))
    expect(await run()).toBeUndefined()
    expect(f.push).not.toHaveBeenCalled()
    expect(await f.store.issues.listIssueRows()).toHaveLength(0)

    await f.store.effectsSettled()
    const publish = vi.spyOn(f.store.database.wakeUps, 'publishJob')
    await expect(
      f.store.transact(async () => {
        await f.store.repos.addRepo('/repo', MACHINE)
        expect(
          await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
        ).toMatchObject({ parkedAt: null, dueAt: expect.any(Number) })
        expect(publish).not.toHaveBeenCalled()
        throw new Error('registration rolled back')
      }),
    ).rejects.toThrow('registration rolled back')
    await f.store.effectsSettled()
    expect(publish).not.toHaveBeenCalled()
    expect(await f.store.repos.listRepoPaths()).toEqual([])
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
    ).toMatchObject({ dueAt: null, parkedAt: parked?.parkedAt })

    await f.store.repos.addRepo('/repo', MACHINE)
    await f.store.effectsSettled()
    expect(publish).toHaveBeenCalledWith(f.store.workspaceId)
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
    ).toMatchObject({ parkedAt: null, dueAt: expect.any(Number), payloadJson: parked?.payloadJson })
    const result = await crashBetweenEffectAndFinish(f.store.database, f.registry, f.target)
    expect(result?.outcome).toBe('done')
    await expectEffects(f.store)
    expect(f.push).toHaveBeenCalledTimes(2)
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
    ).toBeUndefined()
  })

  it('keeps a registration wake that races the running diagnostic before its park', async () => {
    const f = await fixture(false)
    await f.reports.onBatch(MACHINE, f.batch)
    const repoPath = f.routerDeps.repoPath
    f.routerDeps.repoPath = async (machineId) => {
      const path = await repoPath(machineId)
      await f.store.repos.addRepo('/repo', MACHINE)
      return path
    }
    const runner = testJobRunner(f.store.database, f.registry)
    closers.push(() => runner.close(0))
    const run = () => runner.runNow(f.target.kind, f.target.workspace, f.target.key)
    await run()
    expect(f.push).not.toHaveBeenCalled()
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
    ).toMatchObject({ parkedAt: null, dueAt: expect.any(Number), holder: null })
    f.routerDeps.repoPath = repoPath
    expect((await run())?.outcome).toBe('done')
    await expectEffects(f.store)
    expect(f.push).toHaveBeenCalledTimes(2)
  })

  it('a duplicate batch and two job runs create each recipient issue, mail and notice once', async () => {
    const f = await fixture()
    await f.reports.onBatch(MACHINE, f.batch)
    await f.reports.onBatch(MACHINE, f.batch)
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
    ).toBeDefined()
    const results = await runJobTwice(f.store.database, f.registry, f.target)
    expect(results.map((result) => result?.outcome)).toEqual(['done', 'done'])
    await expectEffects(f.store)
    expect(f.push.mock.calls.map(([recipient]) => recipient).sort()).toEqual(
      [f.owner, await firstAdminMemberId(f.store)].sort(),
    )
  })

  it('the routing job is saved when the server stops immediately after the report commit', async () => {
    const f = await fixture()
    f.stop()
    await f.reports.onBatch(MACHINE, f.batch).catch(() => {})
    expect((await f.store.machineReports.heads(MACHINE, Date.now())).savedThrough).toBe(1)
    expect(
      await f.store.database.jobs.get(f.store.workspaceId, f.target.kind, f.target.key),
    ).toBeDefined()
    await runJobTwice(f.store.database, f.registry, f.target)
    await expectEffects(f.store)
    expect(f.push).toHaveBeenCalledTimes(2)
  })

  it('a crash after the effects and before job finish repeats no recipient effect', async () => {
    const f = await fixture()
    await f.reports.onBatch(MACHINE, f.batch)
    const result = await crashBetweenEffectAndFinish(f.store.database, f.registry, f.target)
    expect(result?.outcome).toBe('done')
    await expectEffects(f.store)
    expect(f.push).toHaveBeenCalledTimes(2)
  })
})
