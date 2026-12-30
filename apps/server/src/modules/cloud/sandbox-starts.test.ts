/**
 * A TASK STARTED IN THE CLOUD, ON ROWS (POD-9344; docs/design/cloud-sandboxes.md 3.1 to 3.3 and 4),
 * through a registry's real entry points with a control plane that is only told: which sandbox a
 * start uses, what a failed sandbox leaves, and the two ways on from there. The whole path with a
 * real daemon is `tests/e2e/cloud-sandbox.e2e.test.ts`.
 */
import { CLOUD_MACHINE_CONTRACTS } from '@podium/commands'
import {
  asMachineId,
  asUserId,
  type CloudPlace,
  type IssueId,
  type MachineId,
  mintDeviceId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import type { WorkspaceLimits } from '../../plugins'
import { memberFacts } from '../../store/fixtures/test-support'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { NO_ORIGIN_TEXT } from '../repos/ensure-on-machine'
import { releaseStartWaits } from '../sessions/login-start'
import { envelope } from '../sync-write/outbox-test-support'
import { judgeSandbox } from './end'
import { observeCloudMachine } from './observe'
import { SANDBOX_NO_PARENT, SANDBOX_OF_ANOTHER_MEMBER, sandboxLacksAgent } from './placement'
import { orderSleep, prepareId } from './prepare-sleep'
import { projectEnvironment, projectLog, setupNotice } from './project-environment'
import { setupHoldOf } from './project-hooks'

const AT = '2026-12-28T10:00:00.000Z'
const ORIGIN = 'https://git.example.com/team/shared.git'
const REPO = '/home/person/shared'
const REFUSED = 'This sandbox could not start.'

const open: { close(): Promise<void> }[] = []
afterEach(async () => {
  for (const each of open.splice(0)) await each.close()
})

async function world(options: { limits?: WorkspaceLimits | null; origin?: string } = {}) {
  const [store] = await openWorkspaceStores(['ws_sandbox_starts'], { path: ':memory:' })
  const member = async (id: string, role: 'admin' | 'member'): Promise<UserId> => {
    const user = asUserId(id)
    await memberFacts(store).create({
      id: user,
      displayName: id,
      email: null,
      role,
      createdAt: AT,
      disabledAt: null,
    })
    return user
  }
  const alice =
    (await store.users.earliestAdmin())?.id ?? (await member('usr_alice_sandbox', 'admin'))
  const bob = await member('usr_bob_sandbox', 'member')
  const laptop = asMachineId('laptop')
  await store.machines.enrollMachine({
    id: laptop,
    name: 'Laptop',
    hostname: 'laptop',
    tokenHash: 'x',
    ownerUserId: asUserId(alice),
    podiumManaged: true,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1, source: 'test', requestId: 'laptop' },
  })
  await store.repos.addRepo(REPO, laptop, options.origin ?? ORIGIN)
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    cloud: { configured: true },
    ...(options.limits === undefined
      ? {}
      : { workspaceLimits: async () => options.limits ?? null }),
  })
  open.push({ close: async () => await store.close() })
  const submit = async (user: UserId, command: string, input: unknown, version = 1) =>
    (
      await registry.services.syncWrite.submitDetailed(
        envelope(command, input, `mut_${crypto.randomUUID()}`, { version }),
        userCommandPrincipal(store.workspaceId, user, user === alice ? 'admin' : 'member'),
        'trpc',
      )
    ).reply
  const file = async (place?: CloudPlace, fields: Record<string, unknown> = {}) => {
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: REPO,
      title: 'Fix the login page',
      description: 'Make it work.',
      startNow: false,
      defaultAgent: 'claude-code',
      ownerUserId: asUserId(alice),
      ...(place ? { cloudPlace: place } : {}),
      ...fields,
    })
    return issue.id as IssueId
  }
  const start = async (issueId: IssueId, user: UserId = asUserId(alice)) => {
    const sessionId = crypto.randomUUID() as SessionId
    await registry.issues.gitWorkflow.start(issueId, undefined, { sessionId, onBehalfOf: user })
    await waiting(sessionId)
    return sessionId
  }
  /** The start's launch record became the session's row, which waits. */
  const waiting = async (sessionId: SessionId) =>
    await vi.waitFor(
      async () => {
        const row = await store.sessions.getSession(sessionId)
        expect(row?.startWaitsOn).toBeTruthy()
        return row
      },
      { timeout: 10_000 },
    )
  const sandboxOf = async (issueId: IssueId) =>
    asMachineId((await store.issues.getIssue(issueId))?.machineId ?? '')
  const fail = async (machineId: MachineId) =>
    await store.transact(async () => {
      const row = await store.cloudMachines.get(machineId)
      if (!row) throw new Error('no sandbox')
      await observeCloudMachine(store, row, {
        powerObserved: 'failed',
        observedAt: AT,
        failureCode: 'provider-refused',
        failureReason: REFUSED,
      })
    })
  return {
    store,
    registry,
    alice: asUserId(alice),
    bob,
    laptop,
    submit,
    file,
    start,
    waiting,
    sandboxOf,
    fail,
  }
}

describe('a start in the cloud', () => {
  it('shares setup after the clone, and a failure releases login and run with a log', async () => {
    const w = await world()
    const { store, alice, bob, laptop } = w
    const issue = await w.file({})
    const sessionId = await w.start(issue)
    const machineId = await w.sandboxOf(issue)
    const [clone] = await store.machineCommands.openOfKind(machineId, 'repo.clone')
    if (!clone) throw new Error('missing clone')
    const path = '/workspace/shared'
    await endCommandAsMachine(store, clone.id, {
      state: 'succeeded',
      result: { path, originUrl: ORIGIN, head: 'a'.repeat(40), existed: false },
    })
    const row = await w.waiting(sessionId)
    const [setup] = await store.machineCommands.openOfKind(machineId, 'cloud.projectSetup')
    if (!setup || !row) throw new Error('setup should precede login')
    expect(row.startWaitsOn).toBe(setup.id)
    expect(JSON.parse(setup.bodyJson)).toMatchObject({ path, sessionId })
    expect(await setupHoldOf(store, row, machineId, path)).toEqual({ waitsOn: setup.id })
    expect(await setupHoldOf(store, row, laptop, REPO)).toBeUndefined()
    const repoId = await store.repos.resolveRepoIdForPath(path, machineId)
    const allow = async () => {}
    await store.secrets.setProjectValue(repoId, null, 'SHARED', 'workspace', allow)
    await store.secrets.setProjectValue(repoId, null, 'PREFERRED', 'workspace', allow)
    await store.secrets.setProjectValue(repoId, alice, 'PREFERRED', 'personal', allow)
    await store.secrets.setProjectValue(repoId, bob, 'OTHER', 'other', allow)
    expect(await projectEnvironment(store, machineId, alice, row.cwd)).toEqual({
      SHARED: 'workspace',
      PREFERRED: 'personal',
    })
    expect(await projectEnvironment(store, machineId, bob, path)).toBeUndefined()
    expect(await projectEnvironment(store, laptop, alice, REPO)).toBeUndefined()
    expect(await projectEnvironment(store, machineId, alice, '/workspace/other')).toBeUndefined()
    const report = { ran: true, failed: true, log: 'Exit code 3', logPath: '/logs/setup.log' }
    await endCommandAsMachine(store, setup.id, {
      state: 'failed',
      reason: 'script-failed',
      result: report,
    })
    const held = await w.waiting(sessionId)
    expect(held?.startWaitsOn).toMatch(/^login-sign-in:/)
    expect(await setupHoldOf(store, row, machineId, path)).toBeUndefined()
    expect(await projectLog(store, alice, sessionId)).toMatchObject({ setup: report })
    expect(await projectLog(store, bob, sessionId)).toBeNull()
    expect(await setupNotice(store, machineId, row.cwd)).toBe('Setup failed. See /logs/setup.log.')
    if (!held) throw new Error('missing login wait')
    const generation = await store.transact(async () => {
      const current = await store.cloudMachines.get(machineId)
      if (!current) throw new Error('missing sandbox')
      const generation = await store.cloudMachines.setDesired(
        machineId,
        'asleep',
        current.generation,
      )
      if (!generation) throw new Error('sleep refused')
      await orderSleep(store, machineId, generation, undefined, Date.now())
      return generation
    })
    expect((await store.cloudMachines.get(machineId))?.powerDesired).toBe('asleep')
    const [resume, ...others] = await store.machineCommands.openOfKind(
      machineId,
      'cloud.projectResume',
    )
    expect(others).toEqual([])
    if (!resume) throw new Error('missing resume')
    expect(JSON.parse(resume.bodyJson)).toEqual({ path, repoId, sessionId })
    expect(resume.bodyJson).not.toContain('personal')
    await endCommandAsMachine(store, prepareId(machineId, generation), {
      state: 'skipped',
      reason: 'busy',
    })
    expect(await store.machineCommands.openOfKind(machineId, 'cloud.projectResume')).toHaveLength(0)
    expect(await projectLog(store, alice, sessionId)).toMatchObject({
      setup: report,
      resume: undefined,
    })
    await releaseStartWaits(store, machineId, [held])
    expect(await store.machineCommands.openOfKind(machineId, 'session.run')).toHaveLength(1)
    // Even a stop by the provider with a run already queued must order resume.
    await store.transact(async () => {
      await store.cloudMachines.observe(machineId, {
        powerObserved: 'awake',
        observedAt: AT,
        failureCode: null,
        failureReason: null,
      })
      const live = await store.cloudMachines.get(machineId)
      if (!live) throw new Error('missing sandbox')
      await observeCloudMachine(store, live, {
        powerObserved: 'asleep',
        observedAt: AT,
        failureCode: null,
        failureReason: null,
      })
    })
    expect((await store.cloudMachines.get(machineId))?.powerDesired).toBe('awake')
    expect(await store.machineCommands.openOfKind(machineId, 'cloud.projectResume')).toHaveLength(1)
  })

  it('makes one sandbox for the task, and the next agent on it waits for the same worktree', async () => {
    const w = await world()
    const issueId = await w.file({ size: 'large', provider: 'boat' })
    const first = await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)

    expect(await w.store.cloudMachines.get(machineId)).toMatchObject({
      purpose: 'sandbox',
      madeForIssueId: issueId,
      size: 'large',
      provider: 'boat',
      powerObserved: 'provisioning',
    })
    const [clone] = await w.store.machineCommands.openOfKind(machineId, 'repo.clone')
    expect((await w.store.sessions.getSession(first))?.startWaitsOn).toBe(clone?.id)
    // Nothing for it may expire while the sandbox is being made.
    expect((await w.store.machineCommands.get(clone?.id ?? ''))?.startBy ?? null).toBeNull()

    const second = crypto.randomUUID() as SessionId
    await w.registry.issues.gitWorkflow.addSession(issueId, 'codex', { sessionId: second })
    const row = await w.waiting(second)
    expect(row).toMatchObject({
      machineId,
      startWaitsOn: `session-run:${first}:first-start`,
    })
    expect(await w.store.cloudMachines.all()).toHaveLength(1)
  })

  it('honors Automatic for a separate agent on a task with a pinned provider', async () => {
    const w = await world()
    const place = { provider: 'boat' }
    const id = await w.file(place)
    const sandbox = await w.registry.services.sandboxes.place({
      by: 'agent',
      owner: w.alice,
      place: { sandbox: 'own', size: 'medium' },
      task: { id, ref: 'TASK-1', place, machineId: w.laptop, started: true },
    })
    await w.store.transact(() => sandbox.create())
    expect(await w.store.cloudMachines.get(sandbox.machineId)).toMatchObject({
      requestedProvider: null,
    })
  })

  it('takes back the sleeping sandbox of a failed start only for the same task and wish', async () => {
    const w = await world()
    const { store, alice } = w
    const place = { provider: 'cloudkin', size: 'small' } as const
    const issueId = await w.file(place)
    await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)
    const [clone] = await store.machineCommands.openOfKind(machineId, 'repo.clone')
    if (!clone) throw new Error('missing clone')
    await endCommandAsMachine(store, clone.id, { state: 'failed', reason: 'interrupted' })
    expect(await store.issues.getIssue(issueId)).toMatchObject({ machineId: null, branch: null })
    await store.transact(async () => {
      await store.cloudMachines.setRuntimeRef(machineId, 'rt-task')
      await store.cloudMachines.setDesired(machineId, 'asleep', 1)
      await store.cloudMachines.observe(machineId, {
        powerObserved: 'asleep',
        observedAt: AT,
        failureCode: null,
        failureReason: null,
      })
      await judgeSandbox(store, machineId, Date.parse(AT))
    })
    expect((await store.cloudMachines.get(machineId))?.deleteAt).toBeTruthy()
    const resolve = (wish: CloudPlace, owner = alice) =>
      w.registry.services.sandboxes.place({
        by: 'start',
        owner,
        place: wish,
        task: { id: issueId, ref: 'TASK-1', machineId: null },
      })
    for (const other of [
      { ...place, provider: 'boat' },
      { ...place, size: 'large' },
      { ...place, sandbox: 'own' },
    ] as const)
      expect((await resolve(other)).isNew).toBe(true)
    expect((await resolve(place, w.bob)).isNew).toBe(true)
    const second = await w.start(issueId)
    expect((await store.sessions.getSession(second))?.machineId).toBe(machineId)
    expect(await store.cloudMachines.all()).toMatchObject([
      {
        machineId,
        powerDesired: 'awake',
        capacityWait: { kind: 'wake' },
        unusedSince: null,
        deleteAt: null,
      },
    ])
  })

  it('starts a session with no task yet: a draft in a sandbox of its own; a failed one leaves none', async () => {
    const w = await world()
    const launch = async (input: Record<string, unknown>) => {
      const sessionId = crypto.randomUUID() as SessionId
      const id = mintDeviceId('eff_')
      expect(
        await w.submit(w.alice, 'effects.create', {
          id,
          kind: 'session.launch',
          target: { kind: 'session', id: sessionId },
          input: { cwd: REPO, machineId: 'cloud', ...input },
        }),
      ).toMatchObject({ outcome: 'applied' })
      return { sessionId, id }
    }
    const { sessionId } = await launch({ agentKind: 'codex', initialPrompt: 'Look around.' })
    const row = await w.waiting(sessionId)
    const task = await w.store.issues.getIssue(row?.issueId as IssueId)
    expect(task).toMatchObject({ draft: true, cloudPlace: {} })
    expect(task?.machineId).toBe(row?.machineId)
    expect(await w.store.cloudMachines.get(asMachineId(row?.machineId ?? ''))).toMatchObject({
      purpose: 'sandbox',
      powerDesired: 'awake',
    })

    // A file that is no longer held: refused after its sandbox was made, which goes again.
    const failed = await launch({
      agentKind: 'codex',
      initialPrompt: 'With a file.',
      draftIssue: { repoPath: REPO },
      draftArtifactUploads: [{ id: `art_${crypto.randomUUID()}`, uploadId: crypto.randomUUID() }],
    })
    await vi.waitFor(
      async () => expect((await w.store.effects.get(failed.id))?.status).toBe('failed'),
      { timeout: 10_000 },
    )
    const wished = (await w.store.cloudMachines.all()).map((each) => each.powerDesired)
    expect(wished.sort()).toEqual(['awake', 'deleted'])
  })

  it('stores the wish of a task that has not started, and a machine chosen later replaces it', async () => {
    const w = await world()
    const issueId = await w.file()
    const update = async (patch: Record<string, unknown>) =>
      expect(await w.submit(w.alice, 'issues.update', { id: issueId, patch })).toMatchObject({
        outcome: 'applied',
      })
    await update({ machineId: 'cloud', cloud: { size: 'small' } })
    expect(await w.store.issues.getIssue(issueId)).toMatchObject({
      machineId: null,
      cloudPlace: { size: 'small' },
    })
    expect(await w.store.cloudMachines.all()).toEqual([])
    await update({ machineId: w.laptop })
    expect(await w.store.issues.getIssue(issueId)).toMatchObject({
      machineId: w.laptop,
      cloudPlace: null,
    })
  })

  it('refuses, writing nothing, what no sandbox can do', async () => {
    const w = await world()
    const refusal = async (issueId: IssueId, user = w.alice) => {
      const error = await w.registry.issues.gitWorkflow
        .start(issueId, undefined, { onBehalfOf: user })
        .catch((caught: unknown) => caught)
      return error instanceof Error ? error.message : 'started'
    }
    expect(await refusal(await w.file({ sandbox: 'parent' }))).toBe(SANDBOX_NO_PARENT)
    expect(await refusal(await w.file({}, { defaultAgent: 'hermes' }))).toBe(
      sandboxLacksAgent('hermes'),
    )
    expect(await w.store.cloudMachines.all()).toEqual([])

    // A named sandbox takes another task of the same member, never another member's.
    const issueId = await w.file({})
    await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)
    expect(await refusal(await w.file({ sandbox: machineId }, { ownerUserId: w.bob }), w.bob)).toBe(
      SANDBOX_OF_ANOTHER_MEMBER,
    )
    const joined = await w.file({ sandbox: machineId })
    const joinedSession = await w.start(joined)
    expect(await w.sandboxOf(joined)).toBe(machineId)
    expect(await w.store.cloudMachines.all()).toHaveLength(1)
    const ticket = await w.store.cloudMachines.get(machineId)
    expect(
      await w.submit(w.alice, 'cloud.cancelStart', { machineId, sessionId: joinedSession }),
    ).toMatchObject({ outcome: 'applied' })
    expect(await w.store.cloudMachines.get(machineId)).toEqual(ticket)
    expect(await w.store.machineCommands.openOfKind(machineId, 'repo.clone')).toHaveLength(1)
  })

  it('warns on the task when more agents share a sandbox than its size runs well', async () => {
    const w = await world()
    const first = await w.file({ size: 'small' })
    await w.start(first)
    const machineId = await w.sandboxOf(first)
    for (const [n, warned] of [false, true].entries()) {
      const next = await w.file({ sandbox: machineId })
      await w.start(next)
      const comments = await w.store.issues.listIssueComments(next)
      expect(comments.map(({ body }) => body.includes('small sandbox'))).toEqual(
        warned ? [true] : [],
      )
      expect(n).toBeLessThan(2)
    }
  })

  it("takes the member's default when nobody says who shares, and never lets it refuse", async () => {
    const w = await world()
    await w.store.settings.applyPreferencePatch(w.alice, { 'sandboxes.sandbox': 'parent' }, AT)
    const epic = await w.file({})
    await w.start(epic)
    const under = await w.file({}, { parentId: epic })
    await w.start(under)
    expect(await w.sandboxOf(under)).toBe(await w.sandboxOf(epic))
  })

  it('refuses a repository without an origin in the words a machine gets', async () => {
    const w = await world({ origin: '' })
    const issueId = await w.file({})
    await expect(
      w.registry.issues.gitWorkflow.start(issueId, undefined, { onBehalfOf: w.alice }),
    ).rejects.toThrow(NO_ORIGIN_TEXT)
    expect(await w.store.issues.getIssue(issueId)).toMatchObject({ machineId: null, branch: null })
  })

  it('is there for a server no plan limits, and not for a plan that does not name it', async () => {
    const free = await world()
    expect(await free.registry.services.cloudMachines.capabilities()).toMatchObject({
      enabled: true,
      sizes: ['small', 'medium', 'large'],
      sandboxChoices: ['task', 'own', 'parent', 'named'],
    })
    const limited = await world({ limits: { machines: 3 } })
    expect((await limited.registry.services.cloudMachines.capabilities()).enabled).toBe(false)
  })
})

describe('a sandbox that could not be made', () => {
  it('fails the starts in it with its own sentence, and a retry starts the same sessions again', async () => {
    const w = await world()
    const issueId = await w.file({})
    const first = await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)
    const second = crypto.randomUUID() as SessionId
    await w.registry.issues.gitWorkflow.addSession(issueId, 'codex', { sessionId: second })
    await w.waiting(second)

    await w.fail(machineId)
    for (const id of [first, second]) {
      expect(await w.store.sessions.getSession(id)).toMatchObject({
        status: 'exited',
        spawnFailure: `Couldn't start: ${REFUSED}`,
      })
    }
    // The task is as before its start, and nothing waits for a machine that will never come.
    expect(await w.store.issues.getIssue(issueId)).toMatchObject({
      machineId: null,
      worktreePath: null,
      branch: null,
      cloudPlace: {},
    })
    expect(await w.store.machineCommands.openOfKind(machineId, 'repo.clone')).toEqual([])

    const deadline = Date.parse(AT) + 86_400_000
    await w.store.transact(async () => await judgeSandbox(w.store, machineId, deadline - 1))
    const retry = async () =>
      await w.submit(w.alice, 'cloud.retry', { machineId }, CLOUD_MACHINE_CONTRACTS.retry.version)
    expect(await retry()).toMatchObject({ outcome: 'applied', result: { generation: 2 } })
    // The failed sandbox's old deadline must not expire the retry in the queue.
    await w.store.transact(async () => await judgeSandbox(w.store, machineId, deadline))
    expect(await w.store.cloudMachines.get(machineId)).toMatchObject({
      powerDesired: 'awake',
      capacityWait: { kind: 'create' },
      deleteAt: null,
      powerObserved: 'provisioning',
      failureReason: null,
    })
    const [clone] = await w.store.machineCommands.openOfKind(machineId, 'repo.clone')
    expect(await w.store.sessions.getSession(first)).toMatchObject({
      status: 'starting',
      machineId,
      startWaitsOn: clone?.id,
    })
    expect(await w.store.sessions.getSession(second)).toMatchObject({
      status: 'starting',
      startWaitsOn: `session-run:${first}:first-start`,
    })
    expect(await w.store.issues.getIssue(issueId)).toMatchObject({
      machineId,
      stage: 'in_progress',
    })
    // It has not failed now: a second retry has nothing to do.
    expect((await retry()).outcome).not.toBe('applied')
  })

  it('cancels the queued start and its clone, restores the task and rejects stale cancellation', async () => {
    const w = await world()
    const issueId = await w.file({})
    const sessionId = await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)
    const cancel = async () =>
      await w.submit(w.alice, 'cloud.cancelStart', { machineId, sessionId })
    expect(await cancel()).toMatchObject({ outcome: 'applied' })
    expect(await w.store.cloudMachines.get(machineId)).toMatchObject({
      powerDesired: 'deleted',
      capacityWait: null,
    })
    expect(await w.store.issues.getIssue(issueId)).toMatchObject({ machineId: null, branch: null })
    expect(await w.store.sessions.getSession(sessionId)).toMatchObject({
      status: 'exited',
      stopReason: 'self',
    })
    expect(await w.store.machineCommands.openOfKind(machineId, 'repo.clone')).toEqual([])
    expect(await cancel()).toMatchObject({ outcome: 'rejected' })
  })

  it('deletes only a failure still present after the retry day', async () => {
    const w = await world()
    const issueId = await w.file({})
    await w.start(issueId)
    const id = await w.sandboxOf(issueId)
    await w.fail(id)
    const deadline = Date.parse(AT) + 86_400_000
    const sweep = async (now: number) =>
      await w.store.transact(async () => await judgeSandbox(w.store, id, now))
    await sweep(deadline - 1)
    expect(await w.store.cloudMachines.get(id)).toMatchObject({
      powerDesired: 'awake',
      deleteAt: new Date(deadline).toISOString(),
    })
    await sweep(deadline)
    expect((await w.store.cloudMachines.get(id))?.powerDesired).toBe('deleted')
  })

  it('redirects an unsent first run behind a wake and keeps the existing disk', async () => {
    const w = await world()
    const issueId = await w.file({})
    const sessionId = await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)
    // The code and login are already present when a first run queues a wake.
    const { commandEndedContext } = await import('../machine-commands')
    const { placePlanned, plannedStartOf } = await import('../sessions/clone-start')
    await w.store.repos.addRepo(REPO, machineId, ORIGIN)
    const writer = commandEndedContext(w.store).ledger.writes.system('sessions.lifecycle')
    await writer.commit({
      write: async (scope) => {
        const row = await w.store.sessions.getSession(sessionId)
        const plan = row && plannedStartOf(row)
        if (!row || !plan) throw new Error('Missing start')
        await w.store.cloudMachines.setRuntimeRef(machineId, 'rt-sleeping')
        await w.store.cloudMachines.setCapacity(machineId, 1, {
          kind: 'wake',
          reason: 'limit',
          awake: 1,
          limit: 1,
        })
        await w.store.cloudMachines.observe(machineId, {
          powerObserved: 'asleep',
          observedAt: AT,
          failureCode: null,
          failureReason: null,
        })
        await placePlanned(w.store, scope, row, {
          machineId,
          plan,
          signedIn: true,
          waiting: { machineId },
        })
      },
    })
    expect(await w.store.machineCommands.openOfKind(machineId, 'session.run')).toHaveLength(1)
    const { startOnTargetInstead } = await import('../sessions/handoff/move-open')
    expect(
      await startOnTargetInstead(w.store, {
        sessionId,
        targetMachineId: w.laptop,
        asker: { requestedBy: `user:${w.alice}`, accountableMember: w.alice },
      }),
    ).toBe(true)
    expect(await w.store.machineCommands.openOfKind(machineId, 'session.run')).toEqual([])
    expect(await w.store.machineCommands.openOfKind(w.laptop, 'session.run')).toHaveLength(1)
    expect(await w.store.cloudMachines.get(machineId)).toMatchObject({
      runtimeRef: 'rt-sleeping',
      powerDesired: 'asleep',
      capacityWait: null,
    })
  })

  it.each([
    'queued',
    'failed',
  ])('lets the %s start run on a machine instead, as the same session', async (state) => {
    const w = await world()
    const issueId = await w.file({})
    const sessionId = await w.start(issueId)
    const machineId = await w.sandboxOf(issueId)
    const helper = crypto.randomUUID() as SessionId
    if (state === 'failed') await w.fail(machineId)
    else {
      await w.registry.issues.gitWorkflow.addSession(issueId, 'codex', { sessionId: helper })
      await w.waiting(helper)
    }

    const { startOnTargetInstead } = await import('../sessions/handoff/move-open')
    expect(
      await startOnTargetInstead(w.store, {
        sessionId: state === 'queued' ? helper : sessionId,
        targetMachineId: w.laptop,
        asker: { requestedBy: `user:${w.alice}`, accountableMember: w.alice },
      }),
    ).toBe(true)

    if (state === 'queued')
      expect((await w.store.cloudMachines.get(machineId))?.powerDesired).toBe('deleted')
    const row = await w.store.sessions.getSession(sessionId)
    const issue = await w.store.issues.getIssue(issueId)
    expect(row).toMatchObject({ status: 'starting', machineId: w.laptop })
    expect(row?.startWaitsOn ?? null).toBeNull()
    expect(issue).toMatchObject({ machineId: w.laptop, repoPath: REPO })
    expect(row?.cwd).toBe(issue?.worktreePath)
    const [run] = await w.store.machineCommands.openOfKind(w.laptop, 'session.run')
    expect(run?.id).toBe(`session-run:${sessionId}:first-start`)
    if (state === 'queued')
      expect(await w.store.sessions.getSession(helper)).toMatchObject({
        status: 'starting',
        machineId: w.laptop,
        startWaitsOn: run?.id,
      })
  })
})
