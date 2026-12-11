/**
 * A WORKSPACE'S TWO COMPOSITIONS ON SQLITE (POD-8101, acceptance 4 to 6).
 *
 * `composeData` alone, with no registry built, opens the identity (a self-hosted store adopts
 * its member, a member write that commits through the data composition's ledger) and resolves
 * a member's request. `composeLive` then builds the registry on that same ledger composition:
 * no second one is composed, and the registry's effect families register on the data
 * composition's executor registry. The Postgres half is `workspace-composition.pg.bun.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  parseMachineAccessRowId,
} from '@podium/model'
import { loadConfig, type ServerProcessRole } from '@podium/runtime/config'
import { readOrCreateUpdateSigningKey } from '@podium/runtime/update-signing-key'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { userCommandPrincipal } from './command-principal'
import { composedLedgerOf } from './composed-ledger'
import { LifecyclePort } from './composition/lifecycle-port'
import { createServerFileStorage } from './file-storage'
import type { HostMachine } from './host-machine'
import type { MemberOfRequest } from './identity/member-of-request'
import { InstallationChildren, startInstallation } from './installation'
import { composeLive, type LiveComposition } from './live/live-composition'
import { MachineRoleRequired } from './machine-role-required'
import { MACHINE_SCAN_KIND } from './modules/fleet/discovery-effects'
import { createWorktreeEnsure } from './modules/issues/worktree-ensure-command'
import { orderWorktreeRemoval } from './modules/issues/worktree-remove-command'
import {
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  createMachineCommandKinds,
  expireDueCommands,
  machineCommandKinds,
} from './modules/machine-commands'
import { MACHINE_SETTINGS_NUDGE } from './modules/machine-settings/service'
import { type RegisterClonedRepoOutcome, registerClonedRepo } from './modules/repos/register-cloned'
import { PortableStateFence } from './modules/server-transfer/portable-fence'
import { stopSessionRows } from './modules/sessions/stop-rows'
import { openChannelTargets } from './modules/updates/channel-targets'
import { openProcessLogWriters } from './process-log-writers'
import { resolveServerRole } from './roles'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { serverCapabilities } from './server-mode'
import {
  type InstallationFacts,
  type ServerProcess,
  SocketPlanePort,
} from './server-process-context'
import { StoreDatabase } from './store'
import { issueRowFixture } from './test-support/issue-row'
import { endCommandAsMachine } from './test-support/machine-command-end'
import { testRecordWritingStores } from './test-support/record-writing-stores'
import { seedRows } from './test-support/seed-rows'
import { composeData, type DataComposition } from './workspace-composition'

const HOST: NonNullable<HostMachine> = { id: asMachineId('m-workspace-composition') }
const SEEDED_MACHINE = 'm-workspace-composition-seeded'

/** The process a self-hosted all-in-one start describes, over `database`. */
function selfHostedProcess(
  database: StoreDatabase,
  location: string,
  stateDir: string,
): ServerProcess {
  const fence = new PortableStateFence()
  const fileStorage = createServerFileStorage({ backend: 'local' }, { stateDir, fence })
  const roles = new Set<ServerProcessRole>(['api', 'machine'])
  const process_: ServerProcess = {
    machineQueryPipe: undefined,
    get children() {
      return children
    },
    sockets: new SocketPlanePort(),
    options: {},
    config: loadConfig(),
    database,
    databaseLocation: location,
    fileStorage,
    files: fileStorage.storage,
    fence,
    capabilities: serverCapabilities({}),
    role: resolveServerRole(),
    roles,
    runs: { api: true, machine: true, worker: false },
    rolesNamed: true,
    recoveryOnly: false,
    rehearsal: false,
    instanceId: 'workspace-composition-test',
    appVersion: '0.0.0-test',
    hostMachine: HOST,
    serverPlacement: { kind: 'fleet', machineId: HOST.id },
    fleetOnly: false,
    trustedProxyHops: 0,
    started: new Set(),
    bootEnteredAt: Date.now(),
    port: () => 0,
    claimedPublicUrl: () => undefined,
    mcpUrl: () => undefined,
    dataPlane: { deferred: false },
    desktopSupervised: false,
    allowedOrigins: new Set(),
    observedRequest: (request) => request,
    memberOfRequest: new LifecyclePort<MemberOfRequest>('member of a bound request'),
    logWriters: openProcessLogWriters(),
    channelTargets: openChannelTargets({ now: Date.now, devChannelFeed: () => undefined }),
    installation: new LifecyclePort<InstallationFacts>('installation facts'),
  }
  const children: InstallationChildren = new InstallationChildren(process_, 'off')
  return process_
}

describe('composeData and composeLive on SQLite', () => {
  let stateDir: string
  let priorStateDir: string | undefined
  let database: StoreDatabase
  let process_: ServerProcess
  let api: DataComposition | undefined
  let machine: LiveComposition | undefined

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-workspace-composition-'))
    priorStateDir = process.env.PODIUM_STATE_DIR
    process.env.PODIUM_STATE_DIR = stateDir
    const location = join(stateDir, 'podium.db')
    // An enrolled machine with no custodian, seeded before any change log attaches: an
    // administrator's arrival moves its access record, which is how a member change is on the feed.
    const seeding = await StoreDatabase.open(location, HOST, {
      bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
      changeCapture: 'whenLogAttaches',
    })
    await (await seeding.workspace(SELF_HOSTED_WORKSPACE_ID)).machines.upsertMachine({
      id: SEEDED_MACHINE,
      name: SEEDED_MACHINE,
      hostname: SEEDED_MACHINE,
      tokenHash: 'seeded',
      ownerUserId: null,
    })
    await seeding.close()
    // An installation with an enrolled machine already has its update key.
    readOrCreateUpdateSigningKey(stateDir)
    database = await StoreDatabase.open(location, HOST, {
      bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
    })
    process_ = selfHostedProcess(database, location, stateDir)
  })

  afterEach(async () => {
    if (machine) await machine.close()
    else await api?.close()
    machine = undefined
    api = undefined
    await process_.logWriters.close()
    await database.close()
    if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('opens the identity with no registry: the store adopts its member, through the ledger', async () => {
    const member = firstAdminMemberId()
    const before = await (await database.workspace(SELF_HOSTED_WORKSPACE_ID)).users.get(member)
    expect(before?.accountId ?? null).toBeNull()

    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)

    // The upgrade adopted the sole member: its row now names its account.
    expect(api.identity.local).toBe(true)
    expect((await api.store.users.get(member))?.accountId).toEqual(expect.any(String))
    expect(await api.identity.workspace.memberships.list()).toMatchObject([
      { memberId: member, status: 'active' },
    ])
    // The adoption keeps the member's role and disabled state, so it moves no access record.
    // A member who joins through this identity does: the write commits through the data
    // composition's ledger, and the member change is on the feed (one read of the change log).
    const { invitation } = await api.identity.workspace.memberships.invite({
      actor: { memberId: member },
      role: 'admin',
      email: 'second@example.com',
    })
    const joined = await api.identity.workspace.memberships.accept({
      token: invitation.token,
      account: { kind: 'new', name: 'Second admin', email: 'second@example.com' },
    })
    const access = (await api.store.sync.changesSince(0))
      .filter((change) => change.entity === 'machineAccess')
      .map((change) => ({ op: change.op, ...parseMachineAccessRowId(change.entityId) }))
    expect(access).toContainEqual({
      op: 'upsert',
      userId: joined.memberId,
      machineId: SEEDED_MACHINE,
    })
    // The ledger composition is the store's, and nothing has registered an effect kind.
    expect(composedLedgerOf(api.store)).toBe(api.ledger)
    expect(api.effectExecutors.kinds()).toEqual([])
  })

  it("resolves a member's request with the data composition alone", async () => {
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    // The same-machine rule admits the sole member's request from this computer.
    const resolution = await api.memberOfRequest(
      new Request('http://127.0.0.1:18787/trpc/x', {
        headers: { 'x-podium-peer-address': '127.0.0.1' },
      }),
    )
    expect(resolution).toMatchObject({ kind: 'member', memberId: firstAdminMemberId() })
  })

  it('creates a system attention issue with the data composition alone', async () => {
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    await api.store.repos.addRepo('/repo', asMachineId(SEEDED_MACHINE))
    const issue = await api.issueCreator.create(api.ledger.writes.system('issues.server'), {
      repoPath: '/repo',
      title: 'Hooks unavailable',
      description: 'Hook observations may be missing.',
      startNow: false,
      ownerUserId: await firstAdminMemberId(api.store),
      visibility: 'personal',
      createdByActor: 'system:machine-diagnostic',
      createdByOnBehalfOf: null,
    })
    expect((await api.store.issues.getIssue(issue.id))?.description).toBe(
      'Hook observations may be missing.',
    )
    expect((await api.store.issues.listIssueTextRevisions(issue.id, 'description'))[0]?.body).toBe(
      'Hook observations may be missing.',
    )
    expect(
      (await api.store.sync.changesSince(0)).some(
        (row) => row.entity === 'issueProjection' && row.entityId === issue.id,
      ),
    ).toBe(true)
    expect(api.effectExecutors.kinds()).toEqual([])
  })

  it('registers, renames and removes a repository with the data composition alone (POD-8196)', async () => {
    const REPO_HOST = asMachineId('m-workspace-composition-repo-host')
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    const { repos } = api.services
    await api.store.machines.upsertMachine({
      id: REPO_HOST,
      name: 'repo host',
      hostname: 'repo-host',
      tokenHash: 'repo-host',
      ownerUserId: null,
      assignment: { server: false, agentExecution: true },
    })
    const settingsNudges = async () =>
      (await api?.store.machineNudges.ofMachines([REPO_HOST]))?.filter(
        (row) => row.topic === MACHINE_SETTINGS_NUDGE,
      ) ?? []

    // No link anywhere: the `checkout.scan` query is refused, and the root is registered with a
    // path-derived id, as a combined process registers it for an offline machine.
    // Two adds of the same folder at the same moment: one row (the insert's conflict), no error.
    await Promise.all([
      repos.add(repos.serverWriter, '/srv/alone', REPO_HOST),
      repos.add(repos.serverWriter, '/srv/alone', REPO_HOST),
    ])
    expect(await repos.list(REPO_HOST)).toEqual(['/srv/alone'])
    expect(await api.store.checkouts.ofMachine(REPO_HOST)).toMatchObject([
      { path: '/srv/alone', kind: 'repository' },
    ])
    // The machine's registered repositories changed: a nudge row for the process with its link.
    expect(await settingsNudges()).toHaveLength(1)
    const added = (await settingsNudges())[0]?.version ?? 0

    await repos.setPrefix(repos.serverWriter, '/srv/alone', 'alo', REPO_HOST)
    expect(await api.store.repos.listRepos(REPO_HOST)).toMatchObject([
      { path: '/srv/alone', prefix: 'ALO' },
    ])
    // The branch is asked of the machine through `git.read`; with no link, its refusal.
    await expect(
      repos.verifyDefaultParentBranch('/srv/alone', 'main', REPO_HOST),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })

    // The row, its checkout root and the nudge go in one commit.
    await repos.remove(repos.serverWriter, '/srv/alone', REPO_HOST)
    expect(await repos.list(REPO_HOST)).toEqual([])
    expect(await api.store.checkouts.ofMachine(REPO_HOST)).toEqual([])
    expect((await settingsNudges())[0]?.version).toBeGreaterThan(added)

    // A write that names no machine reads the default machine: the machine process's port
    // until POD-8162 reads it from rows.
    await expect(repos.add(repos.serverWriter, '/srv/unnamed')).rejects.toBeInstanceOf(
      MachineRoleRequired,
    )
  })

  it('builds the registry on the data composition: one ledger, one executor registry', async () => {
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    const composition = api.ledger
    process_.memberOfRequest.install(api.memberOfRequest)
    await startInstallation(process_, api)

    // Held for the test's whole life: no host, so no hold to release.
    machine = await composeLive(process_, api, {
      releaseData: () => {},
      effect: async () => () => {},
      recovery: async () => () => {},
    })

    expect(machine.data).toBe(api)
    // No second composition replaced the data composition's on the store.
    expect(composedLedgerOf(api.store)).toBe(composition)
    const registry = machine.registry as unknown as { ledger: unknown; writes: unknown }
    expect(registry.ledger).toBe(composition.ledger)
    expect(registry.writes).toBe(composition.writes)
    // The registry's effect families registered on the data composition's executor registry.
    expect(machine.registry.modules.effects?.executors).toBe(api.effectExecutors)
    expect(api.effectExecutors.get(MACHINE_SCAN_KIND)).toBeDefined()
  })

  it('hands every end handler the ledger its role composed, and registers a clone from it (POD-8177)', async () => {
    const CLONE_HOST = asMachineId('m-workspace-composition-clone-host')
    // The command kind of the test, with an end handler that registers what the command made.
    const kinds = createMachineCommandKinds()
    kinds.define({ kind: 'test.probe', schema: z.object({ path: z.string() }) })
    const answers: RegisterClonedRepoOutcome[] = []
    kinds.onEnded('test.probe', async (command, ctx) => {
      answers.push(
        await registerClonedRepo(ctx, {
          machineId: command.machineId,
          path: (command.body as { path: string }).path,
          originUrl: 'git@github.com:acme/clone.git',
          causationId: command.id,
        }),
      )
    })
    const create = async (id: string, path: string, startBy?: number) => {
      if (api === undefined) throw new Error('compose the data composition first')
      return await createMachineCommand(
        api.store,
        {
          id,
          machineId: CLONE_HOST,
          kind: 'test.probe',
          partition: `repo:${path}`,
          body: { path },
          ...(startBy === undefined ? {} : { startBy }),
        },
        { kinds },
      )
    }

    // THE API ROLE: a data composition alone. An end there (a cancel) registers through it.
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    expect(commandEndedContext(api.store).ledger).toBe(api.ledger)
    await api.store.machines.upsertMachine({
      id: CLONE_HOST,
      name: 'clone host',
      hostname: 'clone-host',
      tokenHash: 'clone-host',
      ownerUserId: null,
      assignment: { server: false, agentExecution: true },
    })
    await create('clone-api', '/clones/at-cancel')
    await cancelMachineCommand(api.store, 'clone-api', { kinds })
    expect(answers).toMatchObject([{ outcome: 'registered', path: '/clones/at-cancel' }])

    // THE BACKGROUND WORKER: another process's database on the same file, its store composed
    // by the job runner's `recordWritingStores`, no data or live composition. The expiry job's
    // end registers through that composition.
    // The worker's database opens in this process and waits for the file's lock synchronously:
    // the api store's post-commit effects settle first, as they do between two processes.
    await api.store.effectsSettled()
    // Opened as the background worker opens it (background-worker.ts): a second writer of the
    // file the serving process booted, which migrates nothing.
    const workerDatabase = await StoreDatabase.open(join(stateDir, 'podium.db'), HOST, {
      bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
      migrateAtBoot: false,
      secondWriter: true,
    })
    try {
      // No effect kinds run in the worker: its effects are published, not run.
      const workerStores = testRecordWritingStores(workerDatabase, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      })
      const workerStore = await workerStores.store(SELF_HOSTED_WORKSPACE_ID)
      const workerLedger = commandEndedContext(workerStore).ledger
      expect(workerLedger).toBe(composedLedgerOf(workerStore))
      expect(workerLedger).not.toBe(api.ledger)
      const now = Date.now()
      await create('clone-worker', '/clones/at-expiry', now - 1)
      await workerStore.transact(
        async () => await expireDueCommands(workerStore, 100, { kinds, now: () => now }),
      )
      expect(answers.at(-1)).toMatchObject({ outcome: 'registered', path: '/clones/at-expiry' })
      await workerStore.effectsSettled()
      await workerStores.close()
    } finally {
      await workerDatabase.close()
    }
    // Both registrations are rows, records and checkout roots, read from the api's store.
    expect((await api.store.repos.listRepoPaths(CLONE_HOST)).sort()).toEqual([
      '/clones/at-cancel',
      '/clones/at-expiry',
    ])
    expect((await api.store.checkouts.ofMachine(CLONE_HOST)).map((row) => row.path).sort()).toEqual(
      ['/clones/at-cancel', '/clones/at-expiry'],
    )
    const changes = await api.store.sync.changesSince(0)
    expect(changes.filter((change) => change.entity === 'checkout')).toHaveLength(2)
    expect(changes.some((change) => change.entity === 'repo')).toBe(true)

    // THE MACHINE ROLE: the live composition's registry ends commands on the same store, so its
    // end handlers get the data composition's ledger.
    process_.memberOfRequest.install(api.memberOfRequest)
    await startInstallation(process_, api)
    // Held for the test's whole life: no host, so no hold to release.
    machine = await composeLive(process_, api, {
      releaseData: () => {},
      effect: async () => () => {},
      recovery: async () => () => {},
    })
    expect(commandEndedContext(machine.registry.sessionStore).ledger).toBe(api.ledger)
  })
  it('folder requests build from api rows and register from a second worker store with no live composition', async () => {
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    const member = firstAdminMemberId()
    const principal = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, member, 'admin')
    await api.store.machines.upsertMachine({
      id: HOST.id,
      name: 'Folder machine',
      hostname: 'folder-machine',
      tokenHash: 'test',
      ownerUserId: member,
      assignment: { server: false, agentExecution: true },
    })
    const make = async (id: string, name: string) => {
      const request = machineCommandKinds.get('repo.create')!.status!.request!
      // A DataComposition has no registry or machine link. Neither build nor authorization
      // reads modules; the throwing proxy proves that boundary.
      const context = {
        store: api!.store,
        modules: new Proxy(
          {},
          {
            get: () => {
              throw new Error('api request reached a live module')
            },
          },
        ) as never,
        staged: {},
        writer: {
          commit: () => Promise.reject(new Error('repo.create writes nothing in its build')),
        } as never,
        now: Date.now(),
      }
      const target = { kind: 'machine' as const, id: HOST.id }
      expect(await request.allowed(target, principal, context)).toBeDefined()
      const built = await request.build(
        { parentPath: '/folders', name },
        target,
        principal,
        context,
      )
      if ('kind' in built || 'answered' in built) throw new Error('folder build refused')
      await createMachineCommand(api!.store, {
        effectId: id,
        kind: 'repo.create',
        ...built,
        onBehalfOf: member,
      })
      return `effect:${id}`
    }
    const completed = await make('eff_folder-worker', 'new')
    const expired = await make('eff_folder-expired', 'expired')
    await api.store.effectsSettled()
    const workerDatabase = await StoreDatabase.open(join(stateDir, 'podium.db'), HOST, {
      bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
      migrateAtBoot: false,
      secondWriter: true,
    })
    try {
      const workerStores = testRecordWritingStores(workerDatabase, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      })
      const workerStore = await workerStores.store(SELF_HOSTED_WORKSPACE_ID)
      await endCommandAsMachine(workerStore, completed, {
        state: 'succeeded',
        result: { path: '/folders/new' },
      })
      const waiting = (await workerStore.machineCommands.get(expired))!
      await workerStore.transact(() =>
        expireDueCommands(workerStore, 100, { now: () => waiting.startBy! + 1 }),
      )
      expect(await workerStore.effects.get('eff_folder-worker')).toMatchObject({
        status: 'succeeded',
        result: { path: '/folders/new', registered: true },
      })
      expect(await workerStore.effects.get('eff_folder-expired')).toMatchObject({
        status: 'expired',
        error: { code: 'start-by-passed' },
      })
      expect(await workerStore.repos.listRepoPaths(HOST.id)).toEqual(['/folders/new'])
      await workerStore.effectsSettled()
      await workerStores.close()
    } finally {
      await workerDatabase.close()
    }
    expect(await api.store.repos.listRepoPaths(HOST.id)).toEqual(['/folders/new'])
    const forMachine = await make('eff_folder-machine', 'machine')
    process_.memberOfRequest.install(api.memberOfRequest)
    await startInstallation(process_, api)
    // Held for the test's whole life: no host, so no hold to release.
    machine = await composeLive(process_, api, {
      releaseData: () => {},
      effect: async () => () => {},
      recovery: async () => () => {},
    })
    const row = (await api.store.machineCommands.get(forMachine))!
    const { epoch } = await api.store.machineCommands.heads(HOST.id, Date.now())
    await api.store.transact(async () => {
      await api!.store.machineCommands.handOver({
        id: row.id,
        afterSeq: row.seq - 1,
        epoch,
        bodyJson: row.bodyJson,
        now: Date.now(),
      })
      await machine!.registry.machineCommands.reportResult(HOST.id, {
        epoch,
        id: row.id,
        state: 'succeeded',
        result: { path: '/folders/machine' },
      })
    })
    expect(await api.store.effects.get('eff_folder-machine')).toMatchObject({ status: 'succeeded' })
  })

  it('a worktree.ensure from the api role ends in another process by the one table (POD-8068)', async () => {
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    // Every role defines the kinds and their end handlers at module load.
    expect(machineCommandKinds.get('worktree.ensure')).toBeDefined()
    expect(machineCommandKinds.get('session.run')).toBeDefined()
    const member = firstAdminMemberId()
    await api.store.machines.upsertMachine({
      id: HOST.id,
      name: 'Worktree machine',
      hostname: 'worktree-machine',
      tokenHash: 'test',
      ownerUserId: member,
      assignment: { server: false, agentExecution: true },
    })
    const store = api.store
    /** An issue a start planned: the path written, pending, the branch already there. */
    const planned = async (name: string, seq: number, path: string) => {
      const id = asIssueId(name)
      const pendingSince = new Date(Date.now() + seq).toISOString()
      const before = {
        worktreePath: null,
        pendingSince: null,
        branch: `issue/${seq}`,
        machineId: HOST.id,
        repoPath: '/r',
        stage: 'in_progress',
      }
      const wrote = { ...before, worktreePath: path, pendingSince }
      await seedRows(
        store,
        async () =>
          await store.issues.upsertIssue(fixtureWriteScope(), {
            ...issueRowFixture({
              id,
              repoPath: '/r',
              seq,
              ownerUserId: member,
              createdByActor: member,
              createdByOnBehalfOf: member,
              branch: `issue/${seq}`,
              worktreePath: path,
              machineId: HOST.id,
              stage: 'in_progress',
              parentId: null,
              humanQuestionAskedBy: null,
            }),
            repoId: undefined,
            worktreePendingSince: pendingSince,
          } as never),
      )
      const command = await createWorktreeEnsure(store, {
        machineId: HOST.id,
        plan: { issueId: id, repoPath: '/r', path, branch: `issue/${seq}` },
        issueWorktree: { issueId: id, before, wrote },
        sessions: [],
      })
      return command.id
    }
    const made = await planned('iss_ensure_worker', 1, '/r/.worktrees/one')
    const failed = await planned('iss_ensure_machine', 2, '/r/.worktrees/two')
    await api.store.effectsSettled()

    // THE BACKGROUND WORKER: a second writer of the file, its store composed by the job runner,
    // ends the first command as its machine's report would.
    const workerDatabase = await StoreDatabase.open(join(stateDir, 'podium.db'), HOST, {
      bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
      migrateAtBoot: false,
      secondWriter: true,
    })
    try {
      const workerStores = testRecordWritingStores(workerDatabase, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      })
      const workerStore = await workerStores.store(SELF_HOSTED_WORKSPACE_ID)
      await endCommandAsMachine(workerStore, made, {
        state: 'succeeded',
        result: { path: '/r/.worktrees/one' },
      })
      await workerStore.effectsSettled()
      await workerStores.close()
    } finally {
      await workerDatabase.close()
    }
    const one = (await store.issues.getIssue('iss_ensure_worker'))!
    expect(one.worktreePath).toBe('/r/.worktrees/one')
    expect(one.worktreePendingSince ?? null).toBeNull()

    // THE MACHINE ROLE: the live composition applies the second command's report.
    process_.memberOfRequest.install(api.memberOfRequest)
    await startInstallation(process_, api)
    machine = await composeLive(process_, api, {
      releaseData: () => {},
      effect: async () => () => {},
      recovery: async () => () => {},
    })
    const row = (await store.machineCommands.get(failed))!
    const { epoch } = await store.machineCommands.heads(HOST.id, Date.now())
    await store.transact(async () => {
      await store.machineCommands.handOver({
        id: row.id,
        afterSeq: row.seq - 1,
        epoch,
        bodyJson: row.bodyJson,
        now: Date.now(),
      })
      await machine!.registry.machineCommands.reportResult(HOST.id, {
        epoch,
        id: row.id,
        state: 'failed',
        reason: 'missing-branch',
        result: { reason: 'missing-branch', detail: { branch: 'issue/2' } },
      })
    })
    const two = (await store.issues.getIssue('iss_ensure_machine'))!
    expect(two.worktreePath ?? null).toBeNull()
    expect(two.branch).toBe('issue/2')
    expect(two.worktreePendingSince ?? null).toBeNull()
    expect(
      (await store.issues.listIssueComments('iss_ensure_machine' as never)).map((c) => c.body),
    ).toEqual([
      'The worktree was not made: issue/2 is not on Worktree machine. The sessions stay in their folders.',
    ])
  })
  it('cleanup and stop created by composeData finish through worker and live compositions (POD-8069)', async () => {
    api = await composeData(process_, SELF_HOSTED_WORKSPACE_ID)
    const store = api.store
    const member = firstAdminMemberId()
    await store.machines.upsertMachine({
      id: HOST.id,
      name: 'Worktree machine',
      hostname: 'worktree-machine',
      tokenHash: 'test',
      ownerUserId: member,
      assignment: { server: false, agentExecution: true },
    })
    const id = asIssueId('iss_cleanup_compositions')
    const sid = asSessionId('session_cleanup_compositions')
    await seedRows(store, async () => {
      await store.issues.upsertIssue(fixtureWriteScope(), {
        ...issueRowFixture({
          id,
          seq: 8069,
          ownerUserId: member,
          createdByActor: member,
          createdByOnBehalfOf: member,
          repoPath: '/r',
          worktreePath: '/r/.worktrees/test',
          branch: 'issue/test',
          parentId: null,
          humanQuestionAskedBy: null,
          machineId: HOST.id,
          stage: 'done',
          closedAt: '2026-12-10T00:00:00.000Z',
        }),
        repoId: undefined,
      } as never)
      await store.sessions.insertSession(fixtureWriteScope(), {
        id: sid,
        ownerUserId: member,
        agentKind: 'shell',
        cwd: '/r/.worktrees/test',
        title: 'Shell',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: 'shell-compositions',
        createdAt: '2026-12-10T00:00:00.000Z',
        lastActiveAt: '2026-12-10T00:00:00.000Z',
        lastResumedAt: null,
        machineId: HOST.id,
        issueId: id,
        archived: false,
        workState: null,
      })
    })
    expect(
      await orderWorktreeRemoval(
        store,
        id,
        userCommandPrincipal(store.workspaceId, member, 'admin'),
      ),
    ).toMatchObject({ ok: true })
    expect(
      await stopSessionRows(
        { store, writer: api.ledger.writes.system('sessions.lifecycle'), now: Date.now },
        { sessionId: sid },
      ),
    ).toMatchObject({ ok: true, worktreeFreed: 'asked' })
    const cleanup = (await store.machineCommands.openOfKind(HOST.id, 'issue.cleanup'))[0]!
    const park = (await store.machineCommands.openOfKind(HOST.id, 'session.park'))[0]!
    const workerDatabase = await StoreDatabase.open(join(stateDir, 'podium.db'), HOST, {
      bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
      migrateAtBoot: false,
      secondWriter: true,
    })
    try {
      const workerStore = await testRecordWritingStores(workerDatabase, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      }).store(SELF_HOSTED_WORKSPACE_ID)
      await endCommandAsMachine(workerStore, park.id, { state: 'succeeded' })
      // The removal shares the worktree partition with the free. Finish it first.
      await endCommandAsMachine(workerStore, cleanup.id, {
        state: 'succeeded',
        result: {
          outcome: 'removed',
          worktreeRemoved: true,
          branchDeleted: true,
          branch: 'issue/test',
        },
      })
    } finally {
      await workerDatabase.close()
    }
    process_.memberOfRequest.install(api.memberOfRequest)
    await startInstallation(process_, api)
    machine = await composeLive(process_, api, {
      releaseData: () => {},
      effect: async () => () => {},
      recovery: async () => () => {},
    })
    const free = (await store.machineCommands.openOfKind(HOST.id, 'worktree.free'))[0]!
    const row = (await store.machineCommands.get(free.id))!
    const { epoch } = await store.machineCommands.heads(HOST.id, Date.now())
    await store.transact(async () => {
      await store.machineCommands.handOver({
        id: row.id,
        afterSeq: row.seq - 1,
        epoch,
        bodyJson: row.bodyJson,
        now: Date.now(),
      })
      await machine!.registry.machineCommands.reportResult(HOST.id, {
        epoch,
        id: row.id,
        state: 'succeeded',
        result: { outcome: 'gone' },
      })
    })
    expect((await store.issues.getIssue(id))?.worktreePath).toBeNull()
    expect(await store.machineCommands.openOfKind(HOST.id, 'session.remove')).toHaveLength(1)
    expect(
      (await store.issues.listIssueComments(id)).filter(
        (comment) => comment.author === 'system:cleanup',
      ),
    ).toHaveLength(1)
  })
})
