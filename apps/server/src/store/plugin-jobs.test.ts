import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkspaceId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { type BackgroundWorker, startBackgroundWorker } from '../background-worker'
import { createJobKinds, type JobKindRef, NO_PAYLOAD } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import { loadPluginJobKinds } from '../plugin-job-kinds'
import { pluginJobs } from '../plugin-jobs'
import type { PluginJobKindDefinition, PodiumPlugin, ServerErrorReport } from '../plugins'
import type { SessionStore } from '../store'
import { openTestStore, testStoreLocation } from '../test-support/open-test-store'

const definition = (kind = 'test.ping'): PluginJobKindDefinition<undefined> => ({
  kind,
  payload: NO_PAYLOAD,
  maxItems: 1,
  run: async () => 'done',
})

const plugin = (kind = 'test.ping'): PodiumPlugin => ({
  name: 'test',
  jobKinds: (registry) => void registry.define(definition(kind)),
  register: () => undefined,
})

describe('plugin job declarations', () => {
  it('refuses a name outside the plugin prefix', () => {
    expect(() => loadPluginJobKinds([plugin('other.ping')], createJobKinds())).toThrow(
      "plugin 'test': job kind 'other.ping' must start with 'test.'",
    )
  })

  it('refuses two plugins defining the same kind', () => {
    expect(() => loadPluginJobKinds([plugin(), plugin()], createJobKinds())).toThrow(
      "job kind 'test.ping' is defined twice",
    )
  })

  it('refuses a clash with a core kind', () => {
    const core = createJobKinds()
    core.define(definition())
    expect(() => loadPluginJobKinds([plugin()], core)).toThrow(
      "job kind 'test.ping' is defined twice",
    )
  })

  it.each([
    { lane: 'identity' },
    { lane: 'machine-link' },
    { needsIdentity: true },
    { needsMachineLink: { removedBy: 'POD-0000' } },
  ])('refuses privileged lanes at runtime: %j', (flags) => {
    const invalid: PodiumPlugin = {
      ...plugin(),
      jobKinds: (registry) => {
        // A JavaScript caller cannot bypass the worker-only declaration type.
        registry.define({ ...definition(), ...flags } as PluginJobKindDefinition<undefined>)
      },
    }
    expect(() => loadPluginJobKinds([invalid], createJobKinds())).toThrow(
      "plugin 'test': job kind 'test.ping' must use lane 'worker'",
    )
  })

  it('keeps definitions local to a boot and preserves core kinds with no plugins', () => {
    const core = createJobKinds()
    expect(loadPluginJobKinds(undefined, core)).toBe(core)
    const first = loadPluginJobKinds([plugin()], core)
    const second = loadPluginJobKinds([plugin()], core)
    expect(first.get('test.ping')).toBeDefined()
    expect(second.get('test.ping')).toBeDefined()
    expect(core.get('test.ping')).toBeUndefined()
  })
})

describe('plugin jobs on the background worker', () => {
  let directory: string
  let path: string
  let store: SessionStore
  let worker: BackgroundWorker | undefined

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'plugin-jobs-'))
    path = join(directory, 'store.db')
    store = await openTestStore(path)
    // A real second writer waits until its primary has installed change capture.
    await store.database.attachChangeLog()
  })

  afterEach(async () => {
    await worker?.close()
    worker = undefined
    await store?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  async function start(plugins: readonly PodiumPlugin[]) {
    const location = await testStoreLocation(path)
    worker = await startBackgroundWorker({
      location,
      hostMachine: null,
      secondWriter: !location.startsWith('postgres'),
      effectKinds: [],
      plugins,
      runner: { pollMs: 50 },
    })
    return worker
  }

  it('fails worker boot for a kind outside the plugin prefix', async () => {
    await expect(start([plugin('other.ping')])).rejects.toThrow(
      "plugin 'test': job kind 'other.ping' must start with 'test.'",
    )
  })

  it('a failed background job reports job-failed with its kind and workspace, without user text', async () => {
    const reports: ServerErrorReport[] = []
    const test: PodiumPlugin = {
      name: 'test',
      register() {},
      onServerError(report) {
        reports.push(report)
      },
      jobKinds(registry) {
        registry.define({
          ...definition('test.fails'),
          retry: { limit: 1 },
          run: async () => {
            throw new TypeError('private job user text')
          },
        })
      },
    }
    const background = await start([test])
    await store.database.jobs.schedule({
      workspace: store.workspaceId,
      kind: 'test.fails',
      key: '',
      lane: 'worker',
      delayMs: 0,
      payloadJson: null,
    })
    background.runner.kick()
    await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 10_000 })
    expect(reports[0]).toMatchObject({
      kind: 'job-failed',
      jobKind: 'test.fails',
      workspaceId: store.workspaceId,
      role: 'worker',
      errorClass: 'TypeError',
    })
    expect(JSON.stringify(reports)).not.toContain('private job user text')
  })

  it('a worker boot failure reports boot-failed', async () => {
    const reports: ServerErrorReport[] = []
    await expect(
      start([
        {
          ...plugin('other.ping'),
          onServerError(report) {
            reports.push(report)
          },
        },
      ]),
    ).rejects.toThrow('must start with')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ kind: 'boot-failed', role: 'worker' })
  })

  it('fails worker boot when two plugins define the same kind', async () => {
    await expect(start([plugin(), plugin()])).rejects.toThrow(
      "job kind 'test.ping' is defined twice",
    )
  })

  it('runs test.ping once install-level and once per workspace, with prefixed diagnostics', async () => {
    let ping: JobKindRef<{ n: number }> | undefined
    const runs: { workspaceId: WorkspaceId | undefined; n: number; hasStore: boolean }[] = []
    const test: PodiumPlugin = {
      name: 'test',
      jobKinds: (registry) => {
        ping = registry.define({
          kind: 'test.ping',
          payload: z.object({ n: z.number() }),
          maxItems: 1,
          run: async (ctx) => {
            expect(ctx.machine).toBeUndefined()
            expect(ctx.identity).toBeUndefined()
            runs.push({
              workspaceId: ctx.workspaceId,
              n: ctx.payload.n,
              hasStore: ctx.store !== undefined,
            })
            return 'done'
          },
        })
      },
      register: () => undefined,
    }
    const background = await start([test])
    if (!ping) throw new Error('plugin kinds were not declared before worker start')
    const jobs = pluginJobs(store.database, loadPluginJobKinds([test], createJobKinds()))
    const dueAt = Date.now() - 1_000
    await jobs.schedule(ping, { key: 'ping', payload: { n: 1 }, dueAt })
    await jobs.schedule(ping, {
      workspaceId: store.workspaceId,
      key: 'ping',
      payload: { n: 2 },
      dueAt,
    })
    await vi.waitFor(
      () =>
        expect(background.runner.diagnostics().kinds['test.ping']).toMatchObject({
          runs: 2,
          done: 2,
        }),
      { timeout: 10_000 },
    )
    expect(runs).toEqual(
      expect.arrayContaining([
        { workspaceId: undefined, n: 1, hasStore: false },
        { workspaceId: store.workspaceId, n: 2, hasStore: true },
      ]),
    )
    expect(runs).toHaveLength(2)
    expect(await store.database.jobs.get('', ping.kind, 'ping')).toBeUndefined()
    expect(await store.database.jobs.get(store.workspaceId, ping.kind, 'ping')).toBeUndefined()
    expect(background.runner.diagnostics().unknownKinds).not.toContain('test.ping')
  })

  it('retries a thrown plugin handler after its declared backoff', async () => {
    let retry: JobKindRef<undefined> | undefined
    const attempts: number[] = []
    const test: PodiumPlugin = {
      name: 'test',
      jobKinds: (registry) => {
        retry = registry.define({
          ...definition('test.retry'),
          retry: { limit: 3, baseMs: 60_000, maxMs: 60_000 },
          run: async (ctx) => {
            attempts.push(ctx.attempt)
            if (ctx.attempt === 1) throw new Error('try again')
            return 'done'
          },
        })
      },
      register: () => undefined,
    }
    const background = await start([test])
    if (!retry) throw new Error('plugin kinds were not declared')
    const jobs = pluginJobs(store.database, loadPluginJobKinds([test], createJobKinds()))
    await jobs.schedule(retry, { key: 'retry', payload: undefined })
    await vi.waitFor(
      () =>
        expect(background.runner.diagnostics().kinds['test.retry']).toMatchObject({ failed: 1 }),
      { timeout: 10_000 },
    )
    const row = await store.database.jobs.get('', retry.kind, 'retry')
    expect(row).toMatchObject({ attempt: 1, holder: null, lastError: 'try again' })
    const delay = (row?.dueAt ?? 0) - (row?.updatedAt ?? 0)
    expect(delay).toBeGreaterThanOrEqual(48_000)
    expect(delay).toBeLessThanOrEqual(60_000)
    // The failed row is not claimable until its backoff ends.
    expect(await background.runner.runNow(retry.kind, '', 'retry')).toBeUndefined()
    expect(attempts).toEqual([1])
    await jobs.schedule(retry, { key: 'retry', payload: undefined, dueAt: 0 })
    await vi.waitFor(
      () =>
        expect(background.runner.diagnostics().kinds['test.retry']).toMatchObject({
          runs: 2,
          done: 1,
          failed: 1,
        }),
      { timeout: 10_000 },
    )
    expect(attempts).toEqual([1, 2])
  })

  it('keeps payload validation, recurring cadence and parked diagnostics', async () => {
    const kinds = loadPluginJobKinds(
      [
        {
          ...plugin(),
          jobKinds: (registry) => {
            registry.define({
              ...definition(),
              payload: z.object({ n: z.number() }),
              retry: { limit: 1 },
              run: async () => {
                throw new Error('parked plugin')
              },
            })
            registry.define({ ...definition('test.recurring'), recurring: { everyMs: 60_000 } })
          },
        },
      ],
      createJobKinds(),
    )
    const jobs = pluginJobs(store.database, kinds)
    const ping = kinds.get('test.ping')
    const recurring = kinds.get('test.recurring')
    if (!ping || !recurring) throw new Error('plugin kinds were not declared')
    await expect(jobs.schedule(ping, { key: 'invalid', payload: { n: 'bad' } })).rejects.toThrow(
      /schema/,
    )
    await jobs.schedule(ping, { key: 'park', payload: { n: 1 } })
    await jobs.schedule(recurring, { key: 'recurring', payload: undefined })
    const runner = new JobRunner({ database: store.database, kinds, lane: 'worker' })
    try {
      expect(await runner.runNow('test.ping', '', 'park')).toMatchObject({ outcome: 'parked' })
      expect(await runner.parked()).toContainEqual({
        kind: 'test.ping',
        parked: 1,
        lastError: 'parked plugin',
      })
      expect(await runner.runNow('test.recurring', '', 'recurring')).toMatchObject({
        outcome: 'again',
      })
      const row = await store.database.jobs.get('', 'test.recurring', 'recurring')
      expect((row?.dueAt ?? 0) - (row?.updatedAt ?? 0)).toBe(60_000)
    } finally {
      await runner.close()
    }
  })
})
