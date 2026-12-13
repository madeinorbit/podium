import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId, type SessionMeta } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiServices } from './api-services'
import { systemPrincipal } from './command-principal'
import { defineHousekeepingJobs } from './modules/housekeeping/jobs'
import { housekeepingJob, scheduleHousekeeping } from './modules/housekeeping/schedule'
import { type IssueDeps, IssueService } from './modules/issues/service'
import { issueTestPlumbing } from './modules/issues/service/test-plumbing'
import { createJobKinds, type JobKindDefinition, type JobKinds } from './modules/jobs/kinds'
import { JobRunner } from './modules/jobs/runner'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { type StewardDeps, StewardService } from './steward'
import type { SessionStore } from './store'
import { crashBetweenEffectAndFinish } from './test-support/jobs'
import { TEST_MACHINE_ID } from './test-support/machine-id'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { sessionReadPorts } from './test-support/session-facts'

/**
 * One database job hold guards the steward cursor across service instances. These are
 * service-level contenders during hand-over, not two machine-role Core processes.
 */
describe('the steward poll job hold', () => {
  const stores: SessionStore[] = []
  const directories: string[] = []
  afterEach(async () => {
    for (const store of stores.splice(0).reverse()) await store.close()
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true })
  })

  async function pair() {
    const directory = mkdtempSync(join(tmpdir(), 'steward-job-'))
    directories.push(directory)
    const path = join(directory, 'store.db')
    const vaultKeyFile = join(directory, 'vault.key')
    const first = await openTestStore(path, TEST_MACHINE_ID, { vaultKeyFile })
    stores.push(first)
    await first.events.activateBackgroundSteward()
    await first.events.setStewardState('cursor', '0')
    // A SQLite second writer waits for the booting store to install change capture.
    await first.attachChangeLog()
    const second = await openTestStore(path, null, {
      secondWriter: testStoreEngine() === 'sqlite',
      vaultKeyFile,
    })
    stores.push(second)
    return [await harness(first), await harness(second)] as const
  }

  async function harness(store: SessionStore) {
    const sessions: SessionMeta[] = []
    const settings = normalizeSettings({
      steward: { enabled: true },
      gitWorkflow: { defaultParentBranch: '', autoRebaseBeforeMerge: true },
      sessionDefaults: { agent: 'claude-code' },
    })
    let clockMs = Date.parse('2026-07-02T00:00:00.000Z')
    const now = () => new Date(clockMs++).toISOString()
    const issueDeps: IssueDeps = {
      resolveMachine: async () => TEST_MACHINE_ID,
      store,
      ...sessionReadPorts(() => sessions),
      getSettings: async () => settings,
      spawnSession: vi.fn(async () => ({
        sessionId: asSessionId('s1'),
        machine: 'machine-under-test',
      })),
      readRepo: vi.fn(async () => ({ ok: true, output: '' })),
      ...issueTestPlumbing(undefined, { store }),
      now,
    }
    const issues = await IssueService.create(issueDeps)

    let listEventsSinceCalls = 0
    const listedSince: unknown[] = []
    let onListEvents: () => Promise<void> = async () => {}
    const events = new Proxy(store.events, {
      get(target, prop, receiver) {
        if (prop === 'listEventsSince') {
          return async (...args: unknown[]) => {
            listEventsSinceCalls += 1
            listedSince.push(args[0])
            await onListEvents()
            return await (target.listEventsSince as (...a: unknown[]) => Promise<unknown>)(...args)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const deps: StewardDeps = {
      principal: systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'steward'),
      writer: issues.reports.store.serverWriter,
      store: events,
      facts: store.notificationFacts,
      messages: store.messages,
      issues,
      readRunningFacts: async () => sessionReadPorts(() => sessions).residentRunningFacts(),
      readSessionFactsByIds: async (ids) =>
        await sessionReadPorts(() => sessions).readSessionFactsByIds(ids),
      sessionById: async (sessionId) => sessions.find((x) => x.sessionId === sessionId),
      sendNotice: vi.fn(),
      notify: vi.fn(),
      getSettings: () => settings,
      now,
    }
    const kinds = createJobKinds()
    const fast: JobKinds = {
      ...kinds,
      define: <P>(definition: JobKindDefinition<P>) =>
        kinds.define({ ...definition, holdMs: 1_000 }),
    }
    defineHousekeepingJobs(fast)
    const services = async () =>
      ({
        runStewardTick: async () => await new StewardService(deps).tick({ owner: 'job' }),
      }) as ApiServices
    return {
      store,
      kinds,
      services,
      runner: (holder: string) =>
        new JobRunner({
          database: store.database,
          kinds,
          lane: 'worker',
          workspaceStore: async () => ({ store, services, release: () => undefined }),
          holder,
        }),
      calls: () => listEventsSinceCalls,
      /** The cursor each poll read past, in order. */
      listedSince: () => [...listedSince],
      setOnListEvents: (fn: () => Promise<void>) => {
        onListEvents = fn
      },
    }
  }

  it('lets two runners over one database start exactly one tick per hold', async () => {
    const services = await pair()
    const { store } = services[0]
    const kind = housekeepingJob('steward-poll').kind
    await scheduleHousekeeping(store.database, store.workspaceId, 'steward-poll', '', 0)
    let enter = () => {}
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    for (const service of services)
      service.setOnListEvents(async () => {
        enter()
        await released
      })
    const runners = services.map((service, index) => service.runner(`runner-${index}`))
    const attempts = runners.map((runner) => runner.runNow(kind, store.workspaceId))
    try {
      await entered
      expect(await Promise.race(attempts)).toBeUndefined()
      expect(services.reduce((sum, service) => sum + service.calls(), 0)).toBe(1)
      release()
      const results = await Promise.all(attempts)
      expect(results.filter((result) => result?.outcome === 'done')).toHaveLength(1)
      expect(await store.database.jobs.get(store.workspaceId, kind, '')).toBeUndefined()
      // The other service takes a later hold, without sharing any service memory.
      const next = results[0] === undefined ? 0 : 1
      await scheduleHousekeeping(store.database, store.workspaceId, 'steward-poll', '', 0)
      expect((await runners[next]?.runNow(kind, store.workspaceId))?.outcome).toBe('done')
      expect(services.map((service) => service.calls())).toEqual([1, 1])
    } finally {
      release()
      await Promise.all(attempts)
      for (const runner of runners) await runner.close(0)
    }
  })

  it("advances the cursor in the poll job's finish transaction (POD-8659)", async () => {
    // One commit per poll: a run that dies before its finish leaves the cursor where it was,
    // and the run that takes the hold over reads the same window again.
    const [service] = await pair()
    const { store, kinds } = service
    const ids: number[] = []
    for (const subject of ['a', 'b', 'c'])
      ids.push(
        await store.events.appendEvent({
          ts: new Date().toISOString(),
          kind: 'steward.test.unmatched',
          subject,
        }),
      )
    const result = await crashBetweenEffectAndFinish(store.database, kinds, {
      kind: housekeepingJob('steward-poll').kind,
      workspace: store.workspaceId,
      services: service.services,
    })
    expect(result).toMatchObject({ attempt: 2, outcome: 'done' })
    expect(service.listedSince()).toEqual([0, 0])
    expect(await store.events.getStewardState('cursor')).toBe(String(ids.at(-1)))
  })

  it('runs a fresh service after a crashed tick leaves its hold unfinished', async () => {
    const [service] = await pair()
    const { store, kinds } = service
    const result = await crashBetweenEffectAndFinish(store.database, kinds, {
      kind: housekeepingJob('steward-poll').kind,
      workspace: store.workspaceId,
      services: service.services,
    })
    expect(result).toMatchObject({ attempt: 2, outcome: 'done' })
    expect(service.calls()).toBe(2)
    expect(
      await store.database.jobs.get(store.workspaceId, housekeepingJob('steward-poll').kind, ''),
    ).toBeUndefined()
  })
})
