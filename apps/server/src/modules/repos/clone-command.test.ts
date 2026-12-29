/**
 * CLONING A REPOSITORY ONTO A MACHINE IS THE MACHINE COMMAND `repo.clone` (POD-8082).
 *
 * Three settings:
 *  - a store with its ledger composed and nothing else (what an api process and the background
 *    worker hold): the creation, the address refusal and every end of the kind;
 *  - the composed server (the oracle), whose fixture daemon takes the command: a person's clone
 *    through `effects.create` and the `repos.cloneGithub` route, an offline machine, a cancel;
 *  - two stores on one database: the api side creates, a registry on the other handle (the
 *    machine process) applies the machine's report, and another after a restart.
 * The machine is played by the test: the daemon's own work is `apps/daemon/.../clone.test.ts`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asMutationId,
  asUserId,
  firstAdminMemberId,
  type MachineId,
  mintDeviceId,
  type UserId,
} from '@podium/model'
import {
  commandStatusText,
  repoCloneStatus,
  SECRET_IN_URL_TEXT,
} from '@podium/protocol/command-status'
import type { RepoCloneCommandBody } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { commandRecordInput } from '../effects/published-input'
import {
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
  MachineCommandRefusedError,
  machineCommandKinds,
} from '../machine-commands'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import {
  createRepoCloneCommand,
  managedDestination,
  originUrlHoldsSecret,
  REPO_CLONE_KIND,
  RepoCloneRefusedError,
  recordEndOfClone,
  repoCloneCommand,
} from './clone-command'
import { cloneRecordText } from './clone-route'
import { managedCloneFolder } from './managed-folder'

const HOST = asMachineId('m-8082-host')
const SERVER_ONLY = asMachineId('m-8082-server-only')
const ORIGIN = 'git@github.com:acme/project.git'
const PATH = '/home/u/src/project'

const named = (machineId: MachineId = HOST): Parameters<typeof createRepoCloneCommand>[1] => ({
  machineId,
  repository: { originUrl: ORIGIN },
  destination: { parentPath: '/home/u/src', name: 'project' },
})

async function addMachines(store: SessionStore, owner: UserId | null = null): Promise<void> {
  await store.machines.upsertMachine({
    id: HOST,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'build-box',
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.upsertMachine({
    id: SERVER_ONLY,
    name: 'server-only',
    hostname: 'server-only',
    tokenHash: 'server-only',
    ownerUserId: owner,
    assignment: { server: true, agentExecution: false },
  })
}

const recordOf = async (store: SessionStore, commandId: string) =>
  await store.effects.get(effectIdOfCommand(commandId) as string)

const succeededAt = (path: string, extra: Record<string, unknown> = {}) => ({
  state: 'succeeded' as const,
  result: { path, originUrl: ORIGIN, head: 'a'.repeat(40), existed: false, ...extra },
})

describe('the address refusal and the partition (pure)', () => {
  it.each([
    ['https://user:secret@example.test/acme/project.git', true],
    ['https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/acme/project.git', true],
    ['https://x-access-token@github.com/acme/project.git', true],
    ['http://oauth2:glpat-abc@gitlab.example.test/acme/project.git', true],
    ['ssh://git:secret@example.test/acme/project.git', true],
    ['git@github.com:acme/project.git', false],
    ['ssh://git@example.test/acme/project.git', false],
    ['https://github.com/acme/project.git', false],
    ['https://alice@example.test/acme/project.git', false],
    ['/srv/git/project.git', false],
  ] as const)('%s holds a secret: %s', (url, secret) => {
    expect(originUrlHoldsSecret(url)).toBe(secret)
  })

  it('a named folder is ordered by the folder; a managed one by the repository', () => {
    const first = repoCloneCommand(named())
    expect(first).toMatchObject({ partition: `path:${HOST}:/home/u/src/project` })
    const folder = managedCloneFolder({ originUrl: ORIGIN, repoId: 'repo_36de69e67e87fbaf' })
    expect(folder).toEqual({ name: 'project', suffix: '7e87fbaf' })
    const managed = (repoId?: string) =>
      repoCloneCommand({
        machineId: HOST,
        repository: { originUrl: ORIGIN },
        destination: managedDestination({ originUrl: ORIGIN, repoId: 'repo_36de69e67e87fbaf' }),
        ...(repoId === undefined ? {} : { repoId }),
      })
    // Two managed clones of one repository name the same folder and wait in one partition.
    expect(managed('repo_36de69e67e87fbaf')).toEqual(managed('repo_36de69e67e87fbaf'))
    expect(managed('repo_36de69e67e87fbaf')).toMatchObject({
      partition: `clone:${HOST}:repo_36de69e67e87fbaf`,
      body: { destination: { managed: { name: 'project', suffix: '7e87fbaf' } } },
    })
    // A repository with no row: its origin names the partition.
    expect(managed()).toMatchObject({ partition: `clone:${HOST}:github.com/acme/project` })
  })

  it('the feed shows the repository and the folder, never a user part of an address', () => {
    const body = (repository: RepoCloneCommandBody['repository']): RepoCloneCommandBody => ({
      machineId: HOST,
      repository,
      destination: { parentPath: '/home/u/src', name: 'project' },
    })
    expect(commandRecordInput(REPO_CLONE_KIND, body({ originUrl: ORIGIN }))).toEqual({
      repository: { originUrl: 'github.com:acme/project.git' },
      destination: { parentPath: '/home/u/src', name: 'project' },
    })
    expect(
      commandRecordInput(REPO_CLONE_KIND, body({ originUrl: 'https://alice@example.test/p.git' })),
    ).toMatchObject({ repository: { originUrl: 'https://example.test/p.git' } })
    expect(commandRecordInput(REPO_CLONE_KIND, body({ github: 'acme/project' }))).toMatchObject({
      repository: { github: 'acme/project' },
    })
  })
})

describe('with the ledger composed and no registry (an api process, the background worker)', () => {
  let store: SessionStore

  beforeEach(async () => {
    store = await openTestStore(':memory:')
    await addMachines(store)
    await store.attachChangeLog()
    composeWorkspaceLedger(store, { now: Date.now })
  })

  afterEach(async () => {
    await store.close()
  })

  it('11: an address with a password or a token is refused before any row is written', async () => {
    const before = (await store.machineCommands.openOfKind(HOST, REPO_CLONE_KIND)).length
    const asked = createRepoCloneCommand(store, {
      ...named(),
      repository: { originUrl: 'https://person:hunter2@example.test/acme/project.git' },
    })
    await expect(asked).rejects.toBeInstanceOf(RepoCloneRefusedError)
    await expect(asked).rejects.toMatchObject({
      refusal: 'secret-in-url',
      message: SECRET_IN_URL_TEXT,
    })
    expect(await store.machineCommands.openOfKind(HOST, REPO_CLONE_KIND)).toHaveLength(before)
  })

  it('a clone on a cloud sandbox says so in its body, read from its row (POD-9341)', async () => {
    const plain = await createRepoCloneCommand(store, named())
    expect(plain.command.body).not.toHaveProperty('sandbox')
    await store.cloudMachines.insert({
      machineId: HOST,
      madeForIssueId: null,
      purpose: 'sandbox',
      provider: null,
      size: 'medium',
      createdByUserId: asUserId('mem_1AAAAAAAAAAAAAAAAAAAAAAAAAA'),
      createdAt: '2026-12-28T10:00:00.000Z',
    })
    const cloud = await createRepoCloneCommand(store, {
      ...named(),
      destination: { parentPath: '/home/u/src', name: 'second' },
    })
    expect(cloud.command.body).toMatchObject({ sandbox: true, repository: { originUrl: ORIGIN } })
  })

  it('creates the command and its record; no start-by: it waits for its machine', async () => {
    const { command, created, effectId } = await createRepoCloneCommand(store, named())
    expect(created).toBe(true)
    expect(command).toMatchObject({
      kind: REPO_CLONE_KIND,
      partition: `path:${HOST}:/home/u/src/project`,
      state: 'waiting',
    })
    expect((await store.machineCommands.get(command.id))?.startBy).toBeNull()
    expect(await store.effects.get(effectId as string)).toMatchObject({
      status: 'pending',
      target: { kind: 'machine', id: HOST },
      machineId: HOST,
    })
    // The expiry job never ends a clone that waits: it has no start-by.
    await store.transact(
      async () => await expireDueCommands(store, 100, { now: () => Date.now() + 86_400_000 }),
    )
    expect((await getMachineCommand(store, command.id))?.state).toBe('waiting')
  })

  it('1, 5: a succeeded clone registers once with its origin; the record reads "Cloned to"', async () => {
    const { command } = await createRepoCloneCommand(store, named())
    await endCommandAsMachine(store, command.id, succeededAt(PATH))
    expect(await store.repos.listRepos(HOST)).toMatchObject([{ path: PATH, originUrl: ORIGIN }])
    const record = await recordOf(store, command.id)
    expect(record?.status).toBe('succeeded')
    expect(
      commandStatusText(repoCloneStatus, { ...recordInput(record), kind: REPO_CLONE_KIND }),
    ).toMatchObject({ line: `Cloned to ${PATH}`, tone: 'success' })
    // The same end again (a second clone of the folder, a repeated report): one row.
    const again = await createRepoCloneCommand(store, named())
    await endCommandAsMachine(store, again.command.id, succeededAt(PATH, { existed: true }))
    expect(await store.repos.listRepos(HOST)).toHaveLength(1)
    expect((await recordOf(store, again.command.id))?.status).toBe('succeeded')
  })

  it('12: a machine that can no longer hold repositories at the end: not-allowed-here, nothing registered, no throw', async () => {
    const { command } = await createRepoCloneCommand(store, named())
    await store.machines.setServiceAssignment(HOST, { server: true, agentExecution: false })
    await endCommandAsMachine(store, command.id, succeededAt(PATH))
    expect(await store.repos.listRepos(HOST)).toEqual([])
    const record = await recordOf(store, command.id)
    expect(record).toMatchObject({ status: 'failed', error: { code: 'not-allowed-here' } })
    expect(record?.error?.message).toContain('The folder stays on')
    expect((record?.result as { detail?: string }).detail).toMatch(/build-box/u)
    // The command keeps what the machine reported.
    expect((await getMachineCommand(store, command.id))?.state).toBe('succeeded')
  })

  it('B: its own end with the machine row gone, and the same end twice: values, never a throw', async () => {
    const { command } = await createRepoCloneCommand(store, named())
    const ctx = commandEndedContext(store)
    const ended = { ...command, ...succeededAt(PATH) }
    const gone = await store.transact(
      async () => await recordEndOfClone({ ...ended, machineId: asMachineId('m-gone') }, ctx),
    )
    expect(gone).toMatchObject({ state: 'failed', reason: 'machine-unknown' })
    const twice = await store.transact(async () => [
      await recordEndOfClone(ended, ctx),
      await recordEndOfClone(ended, ctx),
    ])
    expect(twice).toMatchObject([{ state: 'succeeded' }, { state: 'succeeded' }])
    expect(await store.repos.listRepos(HOST)).toHaveLength(1)
    // Any end that did not succeed registers nothing and keeps the command's own end.
    expect(
      await recordEndOfClone({ ...ended, state: 'failed', reason: 'clone' }, ctx),
    ).toBeUndefined()
  })

  it('B: a report with no path, or another shape: the record fails as a value', async () => {
    const { command } = await createRepoCloneCommand(store, named())
    await endCommandAsMachine(store, command.id, { state: 'succeeded', result: { nope: 1 } })
    expect(await recordOf(store, command.id)).toMatchObject({
      status: 'failed',
      error: { code: 'clone' },
    })
    expect(await store.repos.listRepos()).toEqual([])
  })

  it.each([
    ['failed', 'clone', /could not clone/u],
    ['failed', 'exists', /already there/u],
    ['failed', 'timed-out', /30 minutes/u],
    ['failed', 'interrupted', /restarted during the clone/u],
    ['failed', 'not-started', /before the clone began/u],
    ['failed', 'repo-busy', /The repository was busy; try again/u],
    ['failed', 'not-signed-in', /gh auth login/u],
    ['cancelled', undefined, /^Cancelled$/u],
  ] as const)('14: a clone that ended %s %s registers nothing and reads its sentence', async (state, reason, text) => {
    const { command } = await createRepoCloneCommand(store, named())
    await endCommandAsMachine(store, command.id, {
      state,
      ...(reason === undefined ? {} : { reason }),
      result: { path: PATH, output: 'fatal: the end\n' },
    })
    expect(await store.repos.listRepos()).toEqual([])
    const record = await recordOf(store, command.id)
    const shown = commandStatusText(repoCloneStatus, {
      ...recordInput(record),
      kind: REPO_CLONE_KIND,
      machineName: 'build-box',
    })
    expect(shown.line).toMatch(text)
    if (reason !== undefined) expect(record?.error?.code).toBe(reason)
  })

  it("B: the background worker's expiry job ends a clone with a start-by in a worker composition", async () => {
    const worker = await openTestStore(':memory:')
    try {
      await addMachines(worker)
      // As the background worker composes its stores: a ledger, no registry, no link.
      await testRecordWritingStores(worker.database, {
        now: Date.now,
        effectExecutors: { get: () => undefined },
      }).store(worker.workspaceId)
      const T = Date.now()
      // A caller may give a clone a start-by; the expiry is one of its ends.
      const built = repoCloneCommand(named())
      if ('refused' in built) throw new Error('refused')
      const { command } = await createMachineCommand(
        worker,
        { kind: REPO_CLONE_KIND, ...built, startBy: T + 1_000 },
        { now: T },
      )
      await worker.transact(
        async () => await expireDueCommands(worker, 10, { now: () => T + 2_000 }),
      )
      expect(await recordOf(worker, command.id)).toMatchObject({
        status: 'expired',
        error: { code: 'start-by-passed' },
      })
      expect(await worker.repos.listRepos()).toEqual([])
    } finally {
      await worker.close()
    }
  })

  it('6: a cancel while it waits (an api process) ends it cancelled at once, nothing registered', async () => {
    const { command } = await createRepoCloneCommand(store, named())
    await cancelMachineCommand(store, command.id)
    expect((await getMachineCommand(store, command.id))?.state).toBe('cancelled')
    expect((await recordOf(store, command.id))?.status).toBe('cancelled')
    expect(await store.repos.listRepos()).toEqual([])
  })

  it('a refused creation (a full partition, a revoked machine) is the caller’s error, no row', async () => {
    const backlog = { machine: 100, partition: 1 }
    await createRepoCloneCommand(store, named(), { backlog })
    const full = createRepoCloneCommand(store, named(), { backlog })
    await expect(full).rejects.toBeInstanceOf(MachineCommandRefusedError)
    await expect(full).rejects.toMatchObject({ refusal: 'partition-backlog-full' })
    await store.machines.revokeMachine(HOST)
    await expect(
      createRepoCloneCommand(store, { ...named(), destination: { parentPath: '/x', name: 'y' } }),
    ).rejects.toMatchObject({ refusal: 'machine-unknown' })
    expect(await store.machineCommands.openOfKind(HOST, REPO_CLONE_KIND)).toHaveLength(1)
  })
})

/** What `commandStatusText` reads of a record. */
function recordInput(record: Awaited<ReturnType<SessionStore['effects']['get']>>) {
  if (record === undefined) throw new Error('no record')
  return {
    status: record.status,
    ...(record.error === undefined ? {} : { error: record.error }),
    ...(record.result === undefined ? {} : { result: record.result }),
    cancelRequested: record.cancelRequested,
  }
}

describe('a person’s clone through the composed server', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    await disposeOracles()
  })

  const submit = async (o: Oracle, command: string, input: unknown) =>
    await o.reg.services.syncWrite.submit(
      { mutationId: asMutationId(mintDeviceId('mut_')), command, version: 1, input },
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, await firstAdminMemberId(o.store), 'admin'),
      'trpc',
    )

  /** The machine takes the command and reports its start and its end in one batch. */
  async function endOnMachine(o: Oracle, id: string, end: Record<string, unknown>) {
    await vi.waitFor(async () =>
      expect((await o.store.machineCommands.get(id))?.sentAt).not.toBeNull(),
    )
    const row = await o.store.machineCommands.get(id)
    if (row?.epoch == null) throw new Error(`machine command ${id} was not handed over`)
    await reportBatchToServer(o.reg, row.machineId, [
      { kind: 'machineCommandStarted', body: { epoch: row.epoch, id } },
      { kind: 'machineCommandResult', body: { epoch: row.epoch, id, ...end } },
    ])
  }

  const openClones = async (o: Oracle, machineId: MachineId) =>
    (await o.store.machineCommands.openOfKind(machineId, REPO_CLONE_KIND)).map((c) => c.id)

  it('1: effects.create asks for it; the machine’s report registers it once, nothing parked', async () => {
    const o = await makeOracle()
    const machineId = o.store.hostMachine!.id
    const id = mintDeviceId('eff_')
    const reply = await submit(o, 'effects.create', {
      id,
      kind: REPO_CLONE_KIND,
      target: { kind: 'machine', id: machineId },
      input: { repository: 'octo/app', destination: '/src/app' },
    })
    expect(reply.outcome).toBe('applied')
    const command = await o.store.machineCommands.get(`effect:${id}`)
    expect(JSON.parse(command!.bodyJson)).toEqual({
      machineId,
      repository: { github: 'octo/app' },
      destination: { parentPath: '/src', name: 'app' },
    })
    expect(command?.onBehalfOf).toBe(await firstAdminMemberId(o.store))
    expect(command?.partition).toBe(`path:${machineId}:/src/app`)
    // The executor is gone: no effect runner takes the record.
    expect(o.reg.live.effects?.executors.get(REPO_CLONE_KIND)).toBeUndefined()
    await endOnMachine(o, `effect:${id}`, {
      state: 'succeeded',
      result: {
        path: '/src/app',
        originUrl: 'https://github.com/octo/app.git',
        head: 'b'.repeat(40),
        existed: false,
      },
    })
    expect(await o.store.effects.get(id)).toMatchObject({ status: 'succeeded' })
    const registered = (await o.store.repos.listRepos(machineId)).filter(
      (r) => r.path === '/src/app',
    )
    expect(registered).toMatchObject([{ originUrl: 'https://github.com/octo/app.git' }])
    expect(await o.reg.machineReports.parked()).toEqual([])
  })

  it('the repos.cloneGithub route waits for the record and answers as before', async () => {
    const o = await makeOracle()
    const machineId = o.store.hostMachine!.id
    const answer = o.call.repos.cloneGithub({
      machineId,
      repository: 'octo/app',
      destination: '/src/app',
    })
    await vi.waitFor(async () => expect(await openClones(o, machineId)).toHaveLength(1))
    const [id] = await openClones(o, machineId)
    await endOnMachine(o, id!, {
      state: 'succeeded',
      result: { path: '/src/app', originUrl: 'https://github.com/octo/app.git', existed: false },
    })
    const done = await answer
    expect(done.path).toBe('/src/app')
    expect(done.repos).toContain('/src/app')
  })

  it("14: the route's refusal is the machine's sentence (not-signed-in)", async () => {
    const o = await makeOracle()
    const machineId = o.store.hostMachine!.id
    const answer = o.call.repos.cloneGithub({
      machineId,
      repository: 'octo/app',
      destination: '/src/app',
    })
    const caught = answer.catch((error: unknown) => error)
    await vi.waitFor(async () => expect(await openClones(o, machineId)).toHaveLength(1))
    const [id] = await openClones(o, machineId)
    await endOnMachine(o, id!, { state: 'failed', reason: 'not-signed-in' })
    expect(await caught).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('gh auth login'),
    })
  })

  it('12: a machine that can not hold repositories is refused at the request, no row', async () => {
    const SERVER = asMachineId('server-box')
    const o = await makeOracle()
    await o.store.machines.upsertMachine({
      id: SERVER,
      name: 'Server box',
      hostname: 'server-box',
      tokenHash: 'server-box',
      ownerUserId: await firstAdminMemberId(o.store),
      assignment: { server: true, agentExecution: false },
    })
    await expect(
      o.call.repos.cloneGithub({
        machineId: SERVER,
        repository: 'octo/app',
        destination: '/src/app',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' })
    const id = mintDeviceId('eff_')
    const reply = await submit(o, 'effects.create', {
      id,
      kind: REPO_CLONE_KIND,
      target: { kind: 'machine', id: SERVER },
      input: { repository: 'octo/app', destination: '/src/app' },
    })
    expect(reply.outcome).toBe('rejected')
    expect(await o.store.effects.get(id)).toBeUndefined()
    expect(await openClones(o, SERVER)).toEqual([])
  })

  it('6, 14: an offline machine: "Waiting for <machine> (offline)"; a cancel ends it', async () => {
    const OTHER = asMachineId('other-box')
    const o = await makeOracle({ offlineMachines: [{ id: OTHER, name: 'Other box' }] })
    await o.store.machines.setAvailability(OTHER, {
      epoch: 'e1',
      server: false,
      daemon: false,
      supervisor: false,
    })
    const id = mintDeviceId('eff_')
    expect(
      (
        await submit(o, 'effects.create', {
          id,
          kind: REPO_CLONE_KIND,
          target: { kind: 'machine', id: OTHER },
          input: { repository: 'octo/app', destination: '/src/app' },
        })
      ).outcome,
    ).toBe('applied')
    const record = await o.store.effects.get(id)
    expect(record?.status).toBe('pending')
    expect(await cloneRecordText(o.store, record!)).toBe('Waiting for Other box (offline)')
    // Not handed over: the clone waits for its machine, with no start-by.
    expect((await o.store.machineCommands.get(`effect:${id}`))?.sentAt).toBeNull()
    expect((await submit(o, 'effects.cancel', { id })).outcome).toBe('applied')
    expect(await o.store.effects.get(id)).toMatchObject({ status: 'cancelled' })
    expect((await getMachineCommand(o.store, `effect:${id}`))?.state).toBe('cancelled')
  })

  it('8, 14: a cancel while it runs is sent to the machine; its report ends it cancelled', async () => {
    const o = await makeOracle()
    const machineId = o.store.hostMachine!.id
    const id = mintDeviceId('eff_')
    await submit(o, 'effects.create', {
      id,
      kind: REPO_CLONE_KIND,
      target: { kind: 'machine', id: machineId },
      input: { repository: 'octo/app', destination: '/src/app' },
    })
    await vi.waitFor(async () =>
      expect((await o.store.machineCommands.get(`effect:${id}`))?.sentAt).not.toBeNull(),
    )
    const epoch = (await o.store.machineCommands.get(`effect:${id}`))?.epoch ?? -1
    await reportBatchToServer(o.reg, machineId, [
      { kind: 'machineCommandStarted', body: { epoch, id: `effect:${id}` } },
    ])
    const running = await o.store.effects.get(id)
    expect(await cloneRecordText(o.store, running!)).toBe('Cloning…')
    // Cancel `any-time`: accepted while it runs.
    expect((await submit(o, 'effects.cancel', { id })).outcome).toBe('applied')
    expect((await o.store.machineCommands.get(`effect:${id}`))?.cancelRequested).toBe(true)
    await reportBatchToServer(o.reg, machineId, [
      {
        kind: 'machineCommandResult',
        body: { epoch, id: `effect:${id}`, state: 'cancelled' },
      },
    ])
    expect(await o.store.effects.get(id)).toMatchObject({ status: 'cancelled' })
    expect(await o.store.repos.listRepos(machineId)).not.toContainEqual(
      expect.objectContaining({ path: '/src/app' }),
    )
  })
})

describe('2, 5 (A): asked in an api process, ended in the machine process, and again after a restart', () => {
  const registries: SessionRegistry[] = []
  const stores: SessionStore[] = []
  afterEach(async () => {
    for (const reg of registries.splice(0)) await reg.dispose()
    for (const store of stores.splice(0)) await store.close()
  })

  it('the end registers the repository once, wherever the machine process runs', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'repo-clone-two-processes-')), 'podium.db')
    // THE API PROCESS: the data composition only (a ledger; no registry, no link, no runner).
    const api = await openTestStore(file)
    stores.push(api)
    await addMachines(api, await firstAdminMemberId(api))
    await testRecordWritingStores(api.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(api.workspaceId)
    const { command, effectId } = await createRepoCloneCommand(api, {
      ...named(),
      onBehalfOf: await firstAdminMemberId(api),
    })

    // THE MACHINE PROCESS: its own store handle and its live composition.
    const machineStore = await openTestStore(file)
    stores.push(machineStore)
    const machine = await SessionRegistry.create(machineStore, undefined, { instanceId: 'default' })
    registries.push(machine)
    const { epoch } = await machineStore.machineCommands.heads(HOST, Date.now())
    await machineStore.transact(async () => {
      const row = await machineStore.machineCommands.get(command.id)
      await machineStore.machineCommands.handOver({
        id: command.id,
        afterSeq: (row?.seq ?? 1) - 1,
        epoch,
        bodyJson: row?.bodyJson ?? 'null',
        now: Date.now(),
      })
    })
    await reportBatchToServer(machine, HOST, [
      { kind: 'machineCommandStarted', body: { epoch, id: command.id } },
    ])
    expect((await api.effects.get(effectId as string))?.status).toBe('running')

    // The server restarts during the clone: the clone goes on on the machine, and the result
    // arrives at a new machine process.
    await machine.dispose()
    registries.splice(registries.indexOf(machine), 1)
    const restarted = await SessionRegistry.create(machineStore, undefined, {
      instanceId: 'default',
    })
    registries.push(restarted)
    const result = succeededAt(PATH)
    await reportBatchToServer(restarted, HOST, [
      { kind: 'machineCommandResult', body: { epoch, id: command.id, ...result } },
    ])
    // The same result again (a resent report): applied once.
    await reportBatchToServer(restarted, HOST, [
      { kind: 'machineCommandResult', body: { epoch, id: command.id, ...result } },
    ])
    expect(await restarted.machineReports.parked()).toEqual([])
    // The api process reads what the machine process wrote.
    expect(await api.repos.listRepos(HOST)).toMatchObject([{ path: PATH, originUrl: ORIGIN }])
    expect(await api.effects.get(effectId as string)).toMatchObject({ status: 'succeeded' })
  })
})

describe('the kind in every role', () => {
  it('is defined with its status, its request and its own end', () => {
    const kind = machineCommandKinds.get(REPO_CLONE_KIND)
    expect(kind?.status?.view).toBe(repoCloneStatus)
    expect(kind?.status?.request).toBeDefined()
    expect(kind?.status?.ended).toBeDefined()
    expect(kind?.recheck).toBe('use')
    expect(kind?.scrubOnEnd).toBeUndefined()
  })
})
