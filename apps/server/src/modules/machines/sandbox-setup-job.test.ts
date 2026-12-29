import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { asMachineId, firstAdminMemberId, type MachineId } from '@podium/model'
import {
  type AnyMachineQueryKind,
  MACHINE_QUERY_KINDS as K,
  type SandboxSetupBundle,
} from '@podium/protocol'
import { expect, it } from 'vitest'
import { testRunner } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { CloudMachineService } from '../cloud/machines'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds } from '../jobs/kinds'
import type { MachineQueryService } from '../machine-queries/service'
import {
  SANDBOX_SETUP_PREFERENCE,
  SETUP_INSTALL,
  SETUP_REFRESH,
  sandboxSetupChanged,
  sandboxSetupForRun,
  setupKey,
  setupMachineConnected,
} from './sandbox-setup'
import { defineSandboxSetupJobs } from './sandbox-setup-job'
import { sandboxSetupReport } from './sandbox-setup-storage'

it('requires opt-in, keeps an encrypted snapshot while offline and installs a newer version on wake', async () => {
  const store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  const personal = asMachineId('my-machine'),
    sandbox = asMachineId('my-sandbox')
  const storage = new MemoryBlobStorage(new MemoryBucket())
  bindFileJobStorage(store.database, storage, { runWriter: async (fn) => await fn() })
  const files = storage.forWorkspace(store.workspaceId)
  const kinds = createJobKinds()
  defineSandboxSetupJobs(kinds)
  const received: string[] = []
  let installed = 0
  let text = 'private directions'
  const queries = {
    ask: async (
      kind: AnyMachineQueryKind,
      machine: MachineId,
      ask: { version: number; bundle?: SandboxSetupBundle; known?: string },
    ) => {
      if (kind === K.sandboxSetupExport && machine === personal) {
        return {
          bundle: {
            files: [{ path: 'AGENTS.md', text }],
            omitted: [{ path: 'note.md', reason: 'secret detected' }],
            servers: [],
          },
        }
      }
      if (kind === K.sandboxSetupInstall && machine === sandbox) {
        if (ask.bundle) {
          received.push(ask.bundle.files[0]?.text ?? '')
          installed = ask.version
        }
        return { version: installed }
      }
      throw new Error('wrong direction')
    },
  } as unknown as Pick<MachineQueryService, 'ask'>
  const runner = testRunner({
    database: store.database,
    kinds,
    lane: 'worker',
    holder: 'setup-worker',
    machineQueries: () => queries,
  })
  const refresh = async () => await runner.runNow(SETUP_REFRESH.kind, store.workspaceId, owner)
  const install = async () => await runner.runNow(SETUP_INSTALL.kind, store.workspaceId, sandbox)
  const toggle = async (enabled: boolean) =>
    await store.transact(async () => {
      await store.settings.applyPreferencePatch(
        owner,
        { [SANDBOX_SETUP_PREFERENCE]: enabled },
        new Date().toISOString(),
      )
      await sandboxSetupChanged(store, owner)
    })
  try {
    for (const id of [personal, sandbox]) {
      await store.machines.upsertMachine({
        id,
        name: id,
        hostname: id,
        tokenHash: id,
        ownerUserId: owner,
        assignment: { server: false, agentExecution: true },
      })
      await store.machineLinks.hold(id, 'holder', 'unix:/run/holder.sock', 1)
    }
    await store.cloudMachines.insert({
      machineId: sandbox,
      purpose: 'sandbox',
      size: 'medium',
      provider: null,
      madeForIssueId: null,
      createdByUserId: owner,
      createdAt: new Date().toISOString(),
    })
    await setupMachineConnected(store, personal)
    expect(
      await store.database.jobs.get(store.workspaceId, SETUP_REFRESH.kind, owner),
    ).toBeUndefined()
    expect(await sandboxSetupForRun(store, sandbox, owner)).toEqual({})
    await toggle(true)
    await refresh()
    const ref = await store.settings.sandboxSetup(owner)
    expect(ref.version).toBe(1)
    if (!ref.saved) throw new Error('missing setup')
    expect((await store.blobDeletions.pending([setupKey(ref.saved.id)])).size).toBe(0)
    const blob = await files.get(setupKey(ref.saved.id))
    const sealed = await new Response(blob?.body).text()
    expect(sealed).toMatch(/^vault:v1:/)
    expect(sealed).not.toContain(text)
    const report = await sandboxSetupReport(store, owner)
    expect(report?.files).toEqual(['AGENTS.md'])
    expect(report?.omitted).toEqual([{ path: 'note.md', reason: 'secret detected' }])
    expect(JSON.stringify(report)).not.toContain(text)
    await install()
    expect(received).toEqual([text])
    await setupMachineConnected(store, personal)
    await refresh()
    expect(await store.settings.sandboxSetup(owner)).toEqual(ref)
    await store.machineLinks.release(sandbox, 'holder')
    text = 'new directions'
    await setupMachineConnected(store, personal)
    await refresh()
    await store.machineLinks.release(personal, 'holder')
    await store.machineLinks.hold(sandbox, 'holder', 'unix:/run/holder.sock', 2)
    await setupMachineConnected(store, sandbox)
    expect(await sandboxSetupForRun(store, sandbox, owner)).toEqual({ sandboxSetupVersion: 2 })
    await install()
    await setupMachineConnected(store, sandbox)
    await install()
    expect(received).toEqual(['private directions', 'new directions'])
    await setupMachineConnected(store, sandbox)
    await toggle(false)
    expect((await store.settings.sandboxSetup(owner)).saved).toBeUndefined()
    expect(await sandboxSetupForRun(store, sandbox, owner)).toEqual({})
    installed = 0
    await install()
    expect(received).toHaveLength(2)
  } finally {
    await runner.close(0)
    await store.close()
  }
})

it('polls only for an opted-in member with an existing or recently deleted sandbox', async () => {
  const store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  const kinds = createJobKinds()
  defineSandboxSetupJobs(kinds)
  const runner = testRunner({
    database: store.database,
    kinds,
    lane: 'worker',
    holder: 'setup-worker',
    machineQueries: () => ({
      ask: async () => {
        throw new Error('no connected machine')
      },
    }),
  })
  const pending = () => store.database.jobs.get(store.workspaceId, SETUP_REFRESH.kind, owner)
  const run = async () => {
    expect(await runner.runNow(SETUP_REFRESH.kind, store.workspaceId, owner)).toBeDefined()
    return await pending()
  }
  const cloud = new CloudMachineService({
    store,
    cloudConfigured: true,
    hosted: false,
    now: Date.now,
  })
  const machineId = asMachineId('shared-setup-test')
  try {
    const plan = await cloud.plan()
    await store.transact(async () => {
      await cloud.createMachine(owner, { name: 'Regular machine', size: 'medium' }, plan)
      await store.settings.userPreferences.set(
        owner,
        SANDBOX_SETUP_PREFERENCE,
        true,
        new Date().toISOString(),
      )
      await sandboxSetupChanged(store, owner)
    })
    // Opting in can snapshot once, but a regular machine cannot start polling.
    expect(await run()).toBeUndefined()
    const start = Date.now()
    await store.transact(async () => {
      await cloud.createSandbox(
        owner,
        {
          machineId,
          name: 'Sandbox',
          size: 'medium',
          provider: null,
          madeForIssueId: null,
        },
        plan,
      )
    })
    expect((await run())?.dueAt).toBeGreaterThanOrEqual(start + 5 * 60_000)
    for (const days of [6, 8]) {
      await store.cloudMachines.observe(machineId, {
        powerObserved: 'deleted',
        observedAt: new Date(start - days * 86_400_000).toISOString(),
        failureCode: null,
        failureReason: null,
      })
      await sandboxSetupChanged(store, owner)
      expect(!!(await run())).toBe(days === 6)
    }
  } finally {
    await runner.close(0)
    await store.close()
  }
})
