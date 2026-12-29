/**
 * THE END OF A SANDBOX AND ITS RETURN, WITH REAL REPOSITORIES (POD-9333; docs/design/
 * cloud-sandboxes.md 3.10).
 *
 * A server's real entry points, rows and background jobs, a control plane that is only told, and
 * one hand for every sandbox: it takes the open machine commands in order and runs the daemon's own
 * code for them (the save, the restore, the work folder) in real git repositories. Deleting a
 * sandbox removes its folder, so what comes back came from Podium. No agent runs; the test makes
 * the changes an agent would.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import { harnessResumeKind, transcriptRecordMapperFor } from '@podium/harness/metadata'
import { fileByteSource, fileIdFor, readFileItems } from '@podium/harness/store'
import {
  asMachineId,
  asUserId,
  BUILTIN_HARNESS_KINDS,
  type IssueId,
  type MachineId,
  mintDeviceId,
  type SessionId,
} from '@podium/model'
import {
  PrepareSleepBody,
  RepoCloneCommandBody,
  SandboxRestoreCommandBody,
  SessionRunCommandBody,
  type SessionRunCommandResult,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  CommandRunContext,
  CommandRunOutcome,
} from '../../apps/daemon/src/machine-commands/kinds'
import { ensureWorkFolder } from '../../apps/daemon/src/runtime/work-folder'
import { workFolderPlanOf } from '../../apps/daemon/src/runtime/worktree-ensure-command'
import { sandboxRestoreKind } from '../../apps/daemon/src/sandbox-work/restore'
import { createSandboxSave } from '../../apps/daemon/src/sandbox-work/save'
import {
  CloudControlPlaneError,
  type CloudOperation,
  type CloudOperationKind,
  type CloudRuntime,
  type CloudRuntimeProvider,
} from '../../apps/server/src/cloud-runtime'
import { userCommandPrincipal } from '../../apps/server/src/command-principal'
import { SessionRegistry } from '../../apps/server/src/live/relay'
import { heldBranchId } from '../../apps/server/src/modules/cloud/agent-branches'
import { continuedChat } from '../../apps/server/src/modules/cloud/continued-chat'
import { endSandboxesOf, judgeSandbox } from '../../apps/server/src/modules/cloud/end'
import { defineCloudMachineJobs } from '../../apps/server/src/modules/cloud/jobs'
import { CLOUD_MACHINE_JOBS } from '../../apps/server/src/modules/cloud/jobs-refs'
import { observeCloudMachine } from '../../apps/server/src/modules/cloud/observe'
import { SANDBOX_AWAY } from '../../apps/server/src/modules/cloud/placement'
import { defineReturnToldJob } from '../../apps/server/src/modules/cloud/return-told'
import { SANDBOX_RETURN_TOLD } from '../../apps/server/src/modules/cloud/return-told-refs'
import { saveRequestOf, UNREACHABLE_TEXT } from '../../apps/server/src/modules/cloud/saves'
import { bindFileJobStorage } from '../../apps/server/src/modules/files/job-storage'
import { createJobKinds } from '../../apps/server/src/modules/jobs/kinds'
import {
  announceEnded,
  commandEndedContext,
  createMachineCommand,
} from '../../apps/server/src/modules/machine-commands'
import { answerCommandFileRead } from '../../apps/server/src/modules/machine-commands/command-file-reads'
import { answerCommandFileWrite } from '../../apps/server/src/modules/machine-commands/command-file-writes'
import {
  MOVE_FROM_DELETED_SANDBOX,
  openMove,
} from '../../apps/server/src/modules/sessions/handoff/move-open'
import { envelope } from '../../apps/server/src/modules/sync-write/outbox-test-support'
import { asSystemWrite } from '../../apps/server/src/plain-command-scope'
import { appRouter } from '../../apps/server/src/router'
import { cloudMachineWireOf } from '../../apps/server/src/store/cloud-machine-row'
import { memberFacts } from '../../apps/server/src/store/fixtures/test-support'
import { reportInventoryToServer } from '../../apps/server/src/test-support/daemon-inventory'
import { runJobNow } from '../../apps/server/src/test-support/jobs'
import { requestPartsOf } from '../../apps/server/src/test-support/request-parts'
import { openWorkspaceStores } from '../../apps/server/src/test-support/workspace-stores'

const AT = '2026-12-28T10:00:00.000Z'
const ORIGIN = 'https://git.example.com/team/shared.git'
/** An agent of the sandbox image that runs without a login. */
const AGENT = 'opencode'
const DAY = 86_400_000
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'person@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'person@example.com',
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim()

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

/** A control plane that is told, and whose operations end at once. */
function controlPlane(gone: (machineId: string) => void) {
  const calls: string[] = []
  const runtimes = new Map<string, CloudRuntime>()
  let n = 0
  let noRoom = false
  const ended = (runtimeId: string, kind: CloudOperationKind): CloudOperation => ({
    id: `op-${++n}`,
    runtimeId,
    kind,
    status: 'succeeded',
    error: null,
    createdAt: AT,
    finishedAt: AT,
  })
  const provider: CloudRuntimeProvider = {
    configured: true,
    capabilities: async () => ({
      enabled: true,
      sizes: ['small', 'medium', 'large'],
      providers: [],
      image: { harnesses: [] },
    }),
    createMachine: async (request) => {
      if (noRoom) throw new CloudControlPlaneError(429, 'quota_exceeded', 'No room for it now.')
      calls.push('create')
      const runtime: CloudRuntime = {
        id: `rt-${++n}`,
        tenantId: request.tenantId,
        ownerId: request.ownerId,
        podiumMachineId: request.podiumMachineId,
        size: request.size,
        provider: 'cloudkin',
        imageVersion: null,
        state: 'awake',
        failure: null,
        operation: null,
        createdAt: AT,
      }
      runtimes.set(runtime.id, runtime)
      return { runtime, operation: ended(runtime.id, 'create') }
    },
    requestOperation: async (runtimeId, { kind }) => {
      calls.push(kind)
      const runtime = runtimes.get(runtimeId)
      if (kind === 'delete' && runtime) {
        runtimes.delete(runtimeId)
        gone(runtime.podiumMachineId)
      }
      return { operation: ended(runtimeId, kind) }
    },
    listRuntimes: async () => [...runtimes.values()],
    getOperation: async () => null,
  }
  const full = (value: boolean) => {
    noRoom = value
  }
  return { provider, calls, runtimes, full }
}

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'podium-end-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const seed = join(root, 'seed')
  mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  writeFileSync(join(seed, 'page.txt'), 'one\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'base')
  const bare = join(root, 'shared.git')
  execFileSync('git', ['clone', '-q', '--bare', seed, bare])
  const laptopRepo = join(root, 'laptop', 'shared')
  execFileSync('git', ['clone', '-q', bare, laptopRepo])

  const [store] = await openWorkspaceStores(['ws_sandbox_end'], { path: ':memory:' })
  cleanups.push(async () => await store.close())
  const alice = asUserId((await store.users.earliestAdmin())?.id ?? 'usr_alice_end')
  if (!(await store.users.get(alice)))
    await memberFacts(store).create({
      id: alice,
      displayName: 'Alice',
      email: null,
      role: 'admin',
      createdAt: AT,
      disabledAt: null,
    })
  const laptop = asMachineId('laptop')
  await store.machines.enrollMachine({
    id: laptop,
    name: 'Laptop',
    hostname: 'laptop',
    tokenHash: 'x',
    ownerUserId: alice,
    podiumManaged: true,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1, source: 'test', requestId: 'laptop' },
  })
  await store.repos.addRepo(laptopRepo, laptop, ORIGIN)
  const storage = new MemoryBlobStorage(new MemoryBucket({ now: () => Date.now() }))
  bindFileJobStorage(store.database, storage, { runWriter: async (run) => await run() })
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    cloud: { configured: true },
  })
  cleanups.push(async () => await registry.dispose())
  await reportInventoryToServer(registry, laptop, {
    os: 'linux',
    arch: 'x64',
    homePath: join(root, 'laptop'),
    agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'out' as const },
    })),
    tools: [],
    runtimeDrivers: [{ harness: AGENT, id: 'opencode-pty', family: 'terminal' }],
  })
  const cloud = controlPlane((id) => rmSync(join(root, id), { recursive: true, force: true }))

  const clock = { now: Date.now() }

  // ---- the hand for the sandboxes ----
  const files = storage.forWorkspace(store.workspaceId)
  /** The conversations a harness keeps in files; empty: it keeps none. */
  const chats = { kept: false }
  /** The largest file of a save. */
  const limit = { bytes: 64 * 1024 * 1024 }
  /** The way to the repository: `down` ends every clone unfinished. */
  const net = { down: false }
  const daemonOf = (machineId: MachineId) => {
    const stateDir = join(root, machineId, 'state')
    const conversations = {
      locate: async ({ resumeValue }: { resumeValue: string }) => {
        const path = join(stateDir, `${resumeValue}.jsonl`)
        return existsSync(path) ? { stateDir, paths: [path] } : undefined
      },
      stateDir: async () => (chats.kept ? stateDir : undefined),
    }
    return {
      stateDir,
      save: createSandboxSave({
        stageDir: () => join(root, machineId, 'stage'),
        conversations,
        maxBytes: limit.bytes,
      }),
      restore: sandboxRestoreKind({ conversations }),
    }
  }
  const run = async (
    machineId: MachineId,
    id: string,
    kind: string,
    body: unknown,
  ): Promise<CommandRunOutcome> => {
    const generations = new Map<string, number>()
    const context = {
      signal: new AbortController().signal,
      progress: () => undefined,
      writeFile: async (name: string, from: { path: string }) => {
        const bytes = readFileSync(from.path)
        const generation = (generations.get(name) ?? 0) + 1
        generations.set(name, generation)
        const written = await answerCommandFileWrite({ store, files }, machineId, {
          type: 'machineCommandFileWrite',
          requestId: `w-${id}`,
          commandId: id,
          name,
          generation,
          restart: true,
          part: 0,
          dataBase64: bytes.toString('base64'),
          partSha256: createHash('sha256').update(bytes).digest('hex'),
          last: true,
          fileSize: bytes.length,
        })
        expect(written).toMatchObject({ ok: true })
      },
      readFileTo: async (name: string, path: string) => {
        const read = await answerCommandFileRead({ store, files }, machineId, {
          type: 'machineCommandFileRead',
          requestId: `r-${id}`,
          commandId: id,
          name,
          offset: 0,
          length: 1024 * 1024,
        })
        if (!read.ok) throw new Error(read.reason)
        writeFileSync(path, Buffer.from(read.dataBase64, 'base64'))
      },
    } as unknown as CommandRunContext
    const daemon = daemonOf(machineId)
    switch (kind) {
      case 'cloud.prepareSleep': {
        const request = PrepareSleepBody.parse(body).save
        if (!request) throw new Error('the stop does not say what to save')
        const before = await daemon.save.save(request, context)
        const saved = await daemon.save.save(request, context, before)
        return { state: 'succeeded', result: { saved } }
      }
      case 'cloud.projectSetup':
      case 'cloud.projectResume':
        return { state: 'succeeded', result: { ran: false, failed: false, log: '' } }
      case 'sandbox.restore':
        return await daemon.restore.run(SandboxRestoreCommandBody.parse(body), context)
      case 'repo.clone': {
        const { destination } = RepoCloneCommandBody.parse(body)
        const name = 'managed' in destination ? destination.managed.name : destination.name
        const path = join(root, machineId, name)
        if (net.down) return { state: 'failed', reason: 'interrupted', result: { path } }
        if (!existsSync(path)) execFileSync('git', ['clone', '-q', bare, path])
        return {
          state: 'succeeded',
          result: { path, originUrl: ORIGIN, head: git(path, 'rev-parse', 'HEAD') },
        }
      }
      case 'session.run': {
        const plan = SessionRunCommandBody.parse(body).wish.firstStart?.workFolder
        if (!plan) return { state: 'succeeded', result: { held: true } }
        const made = await ensureWorkFolder(workFolderPlanOf(plan))
        if (!made.ok) throw new Error(made.message)
        return {
          state: 'succeeded',
          result: {
            held: true,
            workFolder: { path: made.workFolder, branch: made.branch, created: made.created },
          } satisfies SessionRunCommandResult,
        }
      }
      default:
        return { state: 'succeeded' }
    }
  }
  const KINDS = [
    'cloud.prepareSleep',
    'cloud.projectSetup',
    'cloud.projectResume',
    'sandbox.restore',
    'repo.clone',
    'session.run',
    'session.park',
    'worktree.free',
  ] as const
  /** The kinds of the commands that ran, in order. */
  const ran: string[] = []
  const step = async (only: readonly string[] = KINDS): Promise<boolean> => {
    const open = []
    for (const { machineId } of await store.cloudMachines.all())
      for (const kind of only)
        for (const { id } of await store.machineCommands.openOfKind(machineId, kind)) {
          const command = await store.machineCommands.get(id)
          if (command) open.push(command)
        }
    const next = open.sort((a, b) => a.seq - b.seq)[0]
    if (next === undefined) return false
    const now = Date.now()
    let body = JSON.parse(next.bodyJson)
    // The hand-over adds it (`prepare`).
    if (next.kind === 'cloud.prepareSleep')
      body = { ...body, save: await saveRequestOf(store, next.machineId) }
    await store.transact(async () => {
      await store.machineCommands.handOver({
        id: next.id,
        afterSeq: next.seq - 1,
        epoch: 1,
        bodyJson: JSON.stringify(body),
        now,
      })
    })
    ran.push(next.kind)
    const outcome = await run(next.machineId, next.id, next.kind, body)
    await ended(next, outcome)
    return true
  }
  const ended = async (
    next: { readonly id: string; readonly machineId: MachineId },
    outcome: CommandRunOutcome | { readonly state: 'unknown' },
  ): Promise<void> => {
    const now = Date.now()
    await store.transact(async () => {
      const row = await store.machineCommands.endReported(next.id, next.machineId, {
        state: outcome.state,
        reason: ('reason' in outcome ? outcome.reason : undefined) ?? null,
        resultJson:
          'result' in outcome && outcome.result !== undefined
            ? JSON.stringify(outcome.result)
            : null,
        now,
      })
      if (!row) throw new Error(`${next.id} could not end`)
      await announceEnded(commandEndedContext(store), [row])
    })
  }
  /** The open stop of a sandbox was taken, and ended like this. */
  const end = async (machineId: MachineId, outcome: { readonly state: 'unknown' }) => {
    const [open] = await store.machineCommands.openOfKind(machineId, 'cloud.prepareSleep')
    const command = open && (await store.machineCommands.get(open.id))
    if (!command) throw new Error('there is no stop')
    await store.transact(async () => {
      await store.machineCommands.handOver({
        id: command.id,
        afterSeq: command.seq - 1,
        epoch: 1,
        bodyJson: command.bodyJson,
        now: Date.now(),
      })
    })
    await ended(command, outcome)
  }

  /** The daemon never took what waits for it. */
  const expire = async (machineId: MachineId) =>
    await store.transact(async () => {
      const late = clock.now + DAY
      const expired = await store.machineCommands.expireDueOfMachine(machineId, late)
      expect(expired).toHaveLength(1)
      await announceEnded(commandEndedContext(store), expired)
    })

  // ---- the background worker ----
  const kinds = createJobKinds()
  defineCloudMachineJobs(
    kinds,
    () => cloud.provider,
    () => clock.now,
  )
  defineReturnToldJob(kinds)
  const job = async (kind: string, machineId: MachineId) => {
    if (await store.database.jobs.get(store.workspaceId, kind, machineId))
      await runJobNow(store.database, kinds, {
        kind,
        workspace: store.workspaceId,
        key: machineId,
        services: async () => registry.services,
      })
  }
  /** Jobs and sandboxes do all their work. A new sandbox enrolls as soon as it runs. */
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 40; round++) {
      let did = false
      for (const { machineId } of await store.cloudMachines.all()) {
        const before = await store.cloudMachines.get(machineId)
        for (const kind of ['create', 'wake', 'sleep', 'delete'] as const)
          await job(CLOUD_MACHINE_JOBS[kind].kind, machineId)
        await job(SANDBOX_RETURN_TOLD.kind, machineId)
        const after = await store.cloudMachines.get(machineId)
        did ||= JSON.stringify(before) !== JSON.stringify(after)
        if (
          after?.powerObserved === 'awake' &&
          (await store.machines.awaitsEnrollment(machineId))
        ) {
          await store.machines.enrollPendingMachine({
            id: machineId,
            publicKey: `ed25519:${`${after.runtimeRef}`.padEnd(43, 'A')}`,
            hostname: 'sandbox',
          })
          did = true
        }
      }
      if (await step()) did = true
      if (!did) return
    }
    throw new Error('the cloud never came to rest')
  }
  const judge = async (machineId: MachineId) =>
    await store.transact(async () => await judgeSandbox(store, machineId, clock.now))

  // ---- what people and agents do ----
  const file = async (fields: Record<string, unknown> = {}): Promise<IssueId> => {
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: laptopRepo,
      title: 'Fix the page',
      startNow: false,
      defaultAgent: AGENT,
      parentBranch: 'main',
      ownerUserId: alice,
      cloudPlace: {},
      ...fields,
    })
    return issue.id as IssueId
  }
  const start = async (issueId: IssueId): Promise<SessionId> => {
    const sessionId = crypto.randomUUID() as SessionId
    await registry.issues.gitWorkflow.start(issueId, undefined, { sessionId, onBehalfOf: alice })
    await vi.waitFor(async () => expect(await store.sessions.getSession(sessionId)).toBeDefined())
    return sessionId
  }
  /** "Open terminal" in the task's sandbox, as a client app asks for it. */
  const add = async (issueId: IssueId, cwd: string) => {
    const sessionId = crypto.randomUUID() as SessionId
    const id = mintDeviceId('eff_')
    const { machineId } = await issue(issueId)
    const { reply } = await registry.services.syncWrite.submitDetailed(
      envelope(
        'effects.create',
        {
          id,
          kind: 'session.launch',
          target: { kind: 'session', id: sessionId },
          input: { cwd, agentKind: 'shell', issueId, machineId },
        },
        `mut_${crypto.randomUUID()}`,
        { version: 1 },
      ),
      userCommandPrincipal(store.workspaceId, alice, 'admin'),
      'trpc',
    )
    expect(reply).toMatchObject({ outcome: 'applied' })
    return await vi.waitFor(
      async () => {
        const [row, effect] = [
          await store.sessions.getSession(sessionId),
          await store.effects.get(id),
        ]
        expect(effect?.error ?? null).toBeNull()
        if (!row) throw new Error('the terminal has no row yet')
        return row
      },
      { timeout: 10_000 },
    )
  }
  const sessions = async (write: (scope: WriteScope) => Promise<unknown>) =>
    await asSystemWrite(
      async () =>
        await commandEndedContext(store)
          .ledger.writes.system('sessions.lifecycle')
          .commit({ write }),
    )
  /** The agent stopped: its session is parked with its conversation's id. */
  const park = async (
    sessionId: SessionId,
    status: 'hibernated' | 'exited' | 'live' = 'hibernated',
  ) =>
    await sessions(
      async (scope) =>
        await store.sessions.updateColumns(
          scope,
          sessionId,
          { status, resumeKind: 'opencode-session', resumeValue: `talk-${sessionId.slice(0, 4)}` },
          {},
        ),
    )
  const moved = async (sessionId: SessionId, issueId: IssueId, from: MachineId) =>
    await sessions(async (scope) => {
      await store.sessions.updateColumns(scope, sessionId, { machineId: laptop }, {})
      await store.issues.applyWorktreeEnd(issueId, { machineId: { wrote: from, to: laptop } }, AT)
    })
  /** Its start failed: the row still names what it waited for, and its first message is open. */
  const failStart = async (sessionId: SessionId) =>
    await sessions(
      async (scope) =>
        await store.sessions.updateColumns(
          scope,
          sessionId,
          { status: 'exited', startWaitsOn: 'login-copy:gone', spawnFailure: 'No room.' },
          {},
        ),
    )
  const drop = async (sessionId: SessionId) =>
    await sessions(
      async (scope) => await store.sessions.updateColumns(scope, sessionId, { deletedAt: AT }, {}),
    )
  const ranAs = async (sessionId: SessionId, agentKind: string) =>
    await sessions(
      async (scope) =>
        await store.sessions.updateColumns(
          scope,
          sessionId,
          {
            agentKind,
            resumeKind: harnessResumeKind(agentKind) ?? null,
          },
          {},
        ),
    )
  const close = async (issueId: IssueId) =>
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, issueId, {
      stage: 'done',
    })
  const principal = userCommandPrincipal(store.workspaceId, alice, 'admin')
  /** The person's client app. */
  const client = appRouter.createCaller({
    ...requestPartsOf(registry),
    repos: registry.services.repos,
    boundWorkspace: store.workspaceId,
    capability: principal.capability,
    principal,
  })
  const say = async (sessionId: SessionId, text: string) => {
    const queued = async () => (await store.sync.listQueuedMessages(sessionId)).length
    const before = await queued()
    expect(
      await client.sessions.sendText({
        sessionId,
        text,
        mutationId: mintDeviceId('msg_') as never,
      }),
    ).toMatchObject({ ok: true })
    // The answer comes before the message is in the agent's queue.
    await vi.waitFor(async () => expect(await queued()).toBe(before + 1))
  }
  const issue = async (id: IssueId) => {
    const row = await store.issues.getIssue(id)
    if (!row) throw new Error('no issue')
    return row
  }
  const box = async (id: MachineId) => {
    const row = await store.cloudMachines.get(id)
    if (!row) throw new Error('no sandbox')
    return row
  }
  /** A task that ran in a sandbox of its own, with its agent parked. */
  const task = async (fields: Record<string, unknown> = {}) => {
    const issueId = await file(fields)
    const sessionId = await start(issueId)
    await settle()
    await park(sessionId)
    const { machineId, worktreePath } = await issue(issueId)
    return {
      issueId,
      sessionId,
      machineId: machineId as MachineId,
      worktree: worktreePath as string,
    }
  }
  return {
    ...{ root, store, registry, cloud, clock, chats, limit, net, ran, alice, laptop, bare },
    ...{
      client,
      settle,
      step,
      end,
      expire,
      file,
      job,
      judge,
      start,
      add,
      park,
      moved,
      drop,
      failStart,
      ranAs,
      close,
      say,
      issue,
      box,
      task,
      daemonOf,
    },
  }
}

const commit = (cwd: string, text: string): string => {
  writeFileSync(join(cwd, 'page.txt'), `${text}\n`)
  git(cwd, 'commit', '-q', '-am', text)
  return git(cwd, 'rev-parse', 'HEAD')
}

it('ends with its task, saved first, and a message brings the work back', async () => {
  const w = await world()
  const { issueId, sessionId, machineId, worktree } = await w.task()
  const tip = commit(worktree, 'not pushed')
  writeFileSync(join(worktree, 'page.txt'), 'not committed\n')
  writeFileSync(join(worktree, 'new.txt'), 'untracked\n')
  await w.judge(machineId)
  expect(await w.box(machineId)).toMatchObject({ powerDesired: 'awake', deleteAt: null })
  // No daemon answers here, and nothing is saved yet: the preview does not claim otherwise.
  expect(await w.client.cloud.deletePreview({ machineId })).toMatchObject({
    tasks: [expect.stringContaining('Fix the page')],
    saved: false,
  })

  // Done: it sleeps at once, and the date of its end is there to read.
  await w.close(issueId)
  await w.settle()
  await w.judge(machineId)
  await w.settle()
  expect(await w.box(machineId)).toMatchObject({
    powerObserved: 'asleep',
    workSaved: true,
    deleteAt: new Date(w.clock.now + 3 * DAY).toISOString(),
  })
  expect(w.ran.filter((kind) => kind === 'cloud.prepareSleep')).toHaveLength(1)

  expect(await w.client.cloud.deletePreview({ machineId })).toMatchObject({
    tasks: [],
    work: [expect.stringMatching(/1 commit not pushed, 2 files not committed \(as of /)],
    saved: true,
  })

  // Tidying up after the task wakes nothing.
  await w.store.transact(
    async () =>
      await createMachineCommand(w.store, {
        id: 'park:late',
        machineId,
        kind: 'session.park',
        partition: `session:${sessionId}`,
        body: { sessionId, durableLabel: 'late' },
      }),
  )
  expect((await w.box(machineId)).powerDesired).toBe('asleep')

  w.clock.now += 3 * DAY - 1
  await w.judge(machineId)
  expect((await w.box(machineId)).powerDesired).toBe('asleep')
  w.clock.now += 1
  await w.judge(machineId)
  await w.settle()
  expect(await w.box(machineId)).toMatchObject({ powerObserved: 'deleted' })
  const held = cloudMachineWireOf(await w.box(machineId))
  expect(held.savedWork).toBe('held')
  expect(existsSync(worktree)).toBe(false)
  expect(await w.client.cloud.deletePreview({ machineId })).toBeNull()
  // It slept with a whole save, so nothing woke it for another one.
  expect(w.cloud.calls).toEqual(['create', 'sleep', 'delete'])

  await w.say(sessionId, 'One more thing.')
  expect((await w.store.sessions.getSession(sessionId))?.startWaitsOn).toContain('sandbox-return')
  w.ran.length = 0
  await w.settle()
  expect(w.cloud.calls.at(-1)).toBe('create')
  // The agent runs only when everything is back.
  expect(w.ran.filter((kind) => kind !== 'cloud.prepareSleep')).toEqual([
    'repo.clone',
    'sandbox.restore',
    'cloud.projectSetup',
    'session.run',
  ])
  expect((await w.issue(issueId)).worktreePath).toBe(worktree)
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(readFileSync(join(worktree, 'page.txt'), 'utf8')).toBe('not committed\n')
  expect(git(worktree, 'status', '--porcelain').split('\n').sort()).toEqual([
    '?? new.txt',
    'M page.txt',
  ])
  expect(await w.box(machineId)).toMatchObject({ returnJson: null, powerObserved: 'awake' })
  expect(cloudMachineWireOf(await w.box(machineId))).toMatchObject({
    savedWork: 'restored',
    savedAt: held.savedAt,
  })
  // Its harness kept no file of the conversation: it is told of the one before.
  expect(await continuedChat(w.store, sessionId)).toContain(`podium session read ${sessionId}`)
}, 60_000)

it('makes room before falling back and restores the finished task from its save', async () => {
  const w = await world()
  const first = await w.task()
  const tip = commit(first.worktree, 'kept on the server')
  await w.close(first.issueId)
  await w.settle()
  await w.judge(first.machineId)
  await w.settle()
  expect((await w.box(first.machineId)).powerObserved).toBe('asleep')

  // The next task would otherwise land at the second provider. The offer
  // stays stale even after the first provider has its disk back.
  w.cloud.provider.capabilities = async () => ({
    enabled: true,
    sizes: ['medium'],
    image: { harnesses: [] },
    providers: [
      { id: 'cloudkin', name: 'First', sizes: ['medium'], available: false },
      { id: 'boat', name: 'Second', sizes: ['medium'], available: true },
    ],
  })
  const create = vi
    .spyOn(w.cloud.provider, 'createMachine')
    .mockRejectedValueOnce(
      new CloudControlPlaneError(429, 'no-capacity', 'All our sandbox hosts are full right now.'),
    )
  const second = await w.task({ title: 'The next task' })
  expect(create.mock.calls[0]?.[0].provider).toBe('cloudkin')
  expect(w.cloud.calls).toEqual(['create', 'sleep', 'delete', 'create'])
  expect((await w.box(second.machineId)).powerObserved).toBe('awake')
  expect(existsSync(first.worktree)).toBe(false)
  expect(cloudMachineWireOf(await w.box(first.machineId)).savedWork).toBe('held')

  await w.registry.issues.crud.update(w.registry.issues.reports.store.serverWriter, first.issueId, {
    stage: 'in_progress',
  })
  await w.say(first.sessionId, 'Continue.')
  await w.settle()
  expect(git(first.worktree, 'rev-parse', 'HEAD')).toBe(tip)
  expect(cloudMachineWireOf(await w.box(first.machineId)).savedWork).toBe('restored')
  expect((await w.store.issues.listIssueComments(first.issueId)).map((c) => c.body)).toContainEqual(
    expect.stringContaining('The sandbox was deleted'),
  )
}, 60_000)

it('lives as long as anybody uses it, and saves every branch in it', async () => {
  const w = await world()
  const first = await w.task({ title: 'First' })
  const second = await w.task({ title: 'Second', cloudPlace: { sandbox: first.machineId } })
  expect(second.machineId).toBe(first.machineId)
  const tips = [commit(first.worktree, 'first'), commit(second.worktree, 'second')]
  await w.close(first.issueId)
  await w.settle()
  await w.judge(first.machineId)
  expect(await w.box(first.machineId)).toMatchObject({ powerDesired: 'awake', unusedSince: null })

  await w.close(second.issueId)
  await w.settle()
  await w.judge(first.machineId)
  await w.settle()
  expect((await w.box(first.machineId)).powerObserved).toBe('asleep')
  // Work on one again before the date: nothing is deleted.
  await w.registry.issues.crud.update(
    w.registry.issues.reports.store.serverWriter,
    second.issueId,
    { stage: 'in_progress' },
  )
  w.clock.now += 4 * DAY
  await w.judge(first.machineId)
  expect(await w.box(first.machineId)).toMatchObject({ powerDesired: 'asleep', unusedSince: null })
  // Asleep for two weeks it goes all the same, with the resume that waits for its next wake.
  await w.store.transact(
    async () =>
      await createMachineCommand(
        w.store,
        {
          id: `session-run:${second.sessionId}:sleep:9`,
          machineId: first.machineId,
          kind: 'session.run',
          partition: `session:${second.sessionId}`,
          body: { sessionId: second.sessionId, wish: { origin: 'request' } },
        },
        { afterSleep: true },
      ),
  )
  w.clock.now += 14 * DAY
  await w.judge(first.machineId)
  await w.settle()
  expect((await w.box(first.machineId)).powerObserved).toBe('deleted')
  await w.say(second.sessionId, 'Go on.')
  await w.settle()
  expect([first, second].map(({ worktree }) => git(worktree, 'rev-parse', 'HEAD'))).toEqual(tips)
}, 60_000)

it('a delete waits for a save; a message meanwhile is not lost', async () => {
  const w = await world()
  const { sessionId, machineId, worktree } = await w.task()
  const tip = commit(worktree, 'the last minute')
  const plan = await w.registry.services.cloudMachines.plan()
  await w.store.transact(
    async () => await w.registry.services.cloudMachines.setPower(machineId, 'deleted', plan),
  )
  // Its job orders the last save; the person writes before it is done.
  await runDelete(w, machineId)
  expect(await w.box(machineId)).toMatchObject({ operationKind: 'preparing-end' })
  expect(w.cloud.calls).not.toContain('delete')
  await w.say(sessionId, 'Wait, one more.')
  await w.settle()
  expect(w.cloud.calls).toEqual(['create', 'delete', 'create'])
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(tip)
  expect((await w.store.sessions.getSession(sessionId))?.startWaitsOn ?? null).toBeNull()
  expect(await w.store.sync.listQueuedMessages(sessionId)).toHaveLength(1)
}, 60_000)

it('is not deleted when nobody can say that its work was saved', async () => {
  const w = await world()
  const { machineId, worktree } = await w.task()
  commit(worktree, 'at risk')
  const { cloudMachines } = w.registry.services
  const plan = await cloudMachines.plan()
  const ask = async (withoutSaving: boolean) =>
    await w.store.transact(
      async () => await cloudMachines.setPower(machineId, 'deleted', plan, withoutSaving),
    )
  await ask(false)
  await runDelete(w, machineId)
  // The daemon restarted while it saved.
  await w.end(machineId, { state: 'unknown' })
  await w.settle()
  expect(w.cloud.calls).toEqual(['create'])
  expect(await w.box(machineId)).toMatchObject({
    powerDesired: 'awake',
    failureCode: 'save-failed',
  })
  await ask(true)
  await w.settle()
  expect(w.cloud.calls).toEqual(['create', 'delete'])
}, 60_000)

it('is not deleted with a branch in it that is too large to save', async () => {
  const w = await world()
  const { issueId, machineId, worktree } = await w.task()
  w.limit.bytes = 2_000
  writeFileSync(join(worktree, 'page.txt'), randomBytes(20_000).toString('hex'))
  git(worktree, 'commit', '-q', '-am', 'too much')
  await w.close(issueId)
  await w.settle()
  await w.judge(machineId)
  await w.settle()
  expect(await w.box(machineId)).toMatchObject({
    powerObserved: 'asleep',
    workSaved: false,
    savedAt: null,
    saveProblem: expect.stringContaining('too large to save'),
  })
  // Never by itself, and a person's delete says why not.
  w.clock.now += 30 * DAY
  await w.judge(machineId)
  expect(await w.box(machineId)).toMatchObject({ powerDesired: 'asleep', deleteAt: null })
  expect(await w.client.cloud.deletePreview({ machineId })).toMatchObject({ saved: false })
  const { cloudMachines } = w.registry.services
  const plan = await cloudMachines.plan()
  await w.store.transact(async () => await cloudMachines.setPower(machineId, 'deleted', plan))
  await w.settle()
  expect(w.cloud.calls).not.toContain('delete')
  expect(existsSync(worktree)).toBe(true)
  expect((await w.box(machineId)).failureReason).toContain('too large to save')
}, 60_000)

it('saves a sandbox its provider stopped before it deletes it, and keeps one it cannot reach', async () => {
  const w = await world()
  const { issueId, machineId, sessionId, worktree } = await w.task()
  const tip = commit(worktree, 'written before it stopped')
  await w.close(issueId)
  await w.settle()
  // Nobody wished it asleep, so nothing was saved.
  await w.store.transact(async () => {
    await observeCloudMachine(w.store, await w.box(machineId), {
      powerObserved: 'asleep',
      observedAt: new Date(w.clock.now).toISOString(),
      failureCode: null,
      failureReason: null,
    })
  })
  await w.settle()
  expect(await w.box(machineId)).toMatchObject({ powerDesired: 'asleep', workSaved: false })
  await w.judge(machineId)
  w.clock.now += 3 * DAY
  await w.judge(machineId)
  // It takes its place in the line, then wakes; only then the wait for its daemon begins.
  for (let run = 0; run < 3; run++) await w.job(CLOUD_MACHINE_JOBS.delete.kind, machineId)
  expect(w.cloud.calls).toEqual(['create', 'wake'])
  // Its daemon never came.
  await w.expire(machineId)
  await w.settle()
  expect(w.cloud.calls).toEqual(['create', 'wake', 'sleep'])
  expect(await w.box(machineId)).toMatchObject({
    powerDesired: 'asleep',
    saveProblem: UNREACHABLE_TEXT,
  })
  await w.judge(machineId)
  expect((await w.box(machineId)).powerDesired).toBe('asleep')
  expect(existsSync(worktree)).toBe(true)
  // A day later it answers.
  w.clock.now += 2 * DAY
  await w.judge(machineId)
  await w.settle()
  expect(w.cloud.calls).toEqual(['create', 'wake', 'sleep', 'wake', 'delete'])
  expect((await w.box(machineId)).saveProblem).toBeNull()
  await w.say(sessionId, 'Go on.')
  await w.settle()
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(tip)
}, 60_000)

it('parks the idle agent of a sandbox its provider stopped, and a message wakes both', async () => {
  const w = await world()
  const { machineId, sessionId } = await w.task()
  await w.park(sessionId, 'live')
  await w.store.transact(async () => {
    await observeCloudMachine(w.store, await w.box(machineId), {
      powerObserved: 'asleep',
      observedAt: new Date(w.clock.now).toISOString(),
      failureCode: null,
      failureReason: null,
    })
  })
  expect(await w.store.sessions.getSession(sessionId)).toMatchObject({ status: 'hibernated' })
  expect((await w.box(machineId)).powerDesired).toBe('asleep')
  await w.say(sessionId, 'Go on.')
  await w.settle()
  expect(w.cloud.calls).toEqual(['create', 'wake'])
}, 60_000)

it('a sandbox its provider lost comes back from its last save, with the conversation', async () => {
  const w = await world()
  w.chats.kept = true
  const { issueId, sessionId, machineId, worktree } = await w.task()
  const talk = `talk-${sessionId.slice(0, 4)}.jsonl`
  mkdirSync(w.daemonOf(machineId).stateDir, { recursive: true })
  writeFileSync(join(w.daemonOf(machineId).stateDir, talk), '{"said":"hello"}\n')
  const saved = commit(worktree, 'saved')
  const plan = await w.registry.services.cloudMachines.plan()
  await w.store.transact(
    async () => await w.registry.services.cloudMachines.setPower(machineId, 'asleep', plan),
  )
  await w.settle()
  rmSync(join(w.root, machineId), { recursive: true })
  await w.store.transact(async () => {
    await observeCloudMachine(w.store, await w.box(machineId), {
      powerObserved: 'failed',
      observedAt: AT,
      failureCode: 'platform-lost',
      failureReason: 'lost',
    })
  })
  expect((await w.box(machineId)).powerObserved).toBe('deleted')
  const place = async (sandbox: 'own' | 'task') => {
    const { machineId: home, title } = await w.issue(issueId)
    return await w.registry.services.sandboxes.place({
      by: 'agent',
      owner: w.alice,
      place: { sandbox },
      task: { id: issueId, ref: title, machineId: home ?? null, started: true },
    })
  }
  await expect(place('own')).rejects.toThrow(SANDBOX_AWAY)
  expect(await place('task')).toMatchObject({ machineId, isNew: false, own: false })
  // A new agent, or a terminal, on the task brings it back as a message does.
  const terminal = await w.add(issueId, worktree)
  expect(terminal.startWaitsOn).toContain('sandbox-return')
  await w.settle()
  expect((await w.store.sessions.getSession(terminal.id))?.startWaitsOn ?? null).toBeNull()
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(saved)
  expect(readFileSync(join(w.daemonOf(machineId).stateDir, talk), 'utf8')).toContain('hello')
  expect(await continuedChat(w.store, sessionId)).toBeNull()
}, 60_000)

it.each([
  'claude-code',
  'codex',
  'pi',
] as const)('continues the stored %s chat after deleting and restoring its file', async (agentKind) => {
  const w = await world()
  w.chats.kept = true
  const { issueId, sessionId, machineId, worktree } = await w.task()
  await w.ranAs(sessionId, agentKind)
  const native = (await w.store.sessions.getSession(sessionId))?.resumeValue
  const parse = transcriptRecordMapperFor(agentKind)
  if (!native || !parse) throw new Error('missing native conversation')
  const dir = w.daemonOf(machineId).stateDir
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${native}.jsonl`)
  const writeReply = (text: string) => {
    const record =
      agentKind !== 'codex'
        ? {
            ...(agentKind === 'pi'
              ? { type: 'message', id: crypto.randomUUID() }
              : { type: 'assistant', sessionId: native, uuid: crypto.randomUUID() }),
            timestamp: AT,
            message: { role: 'assistant', content: [{ type: 'text', text }] },
          }
        : {
            type: 'response_item',
            timestamp: AT,
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text }],
            },
          }
    appendFileSync(file, JSON.stringify(record) + '\n')
  }
  // The fake machine re-reads the whole file through the harness's native grammar.
  // Codex has no native message id here. The stamp bound to the thread survives.
  const read = async (generation: number) => {
    const items = await readFileItems(fileByteSource(file), fileIdFor(native), parse)
    const segmentId =
      agentKind === 'claude-code'
        ? `claude:${native}:file-${generation}`
        : agentKind === 'pi'
          ? `driver:${sessionId}`
          : `codex-rollout:1:${generation}`
    const results = await w.registry.live.sessions.runtimeEventGate.recordBatch(
      sessionId,
      items.map((item, index) => ({
        t: 'item',
        item: { kind: 'complete', item },
        at: AT,
        provenance: 'live',
        observerGeneration: generation,
        turnEpoch: generation === 1 ? 3 : 0,
        cursor: { segmentId, components: { seq: index + 1 } },
      })),
    )
    expect(results.map((r) => r.kind)).toEqual(items.map(() => 'accepted'))
    return (await w.store.chatItems.newest(sessionId, 10)).items.map(({ item }) => item.text)
  }
  writeReply('before deletion')
  expect(await read(1)).toEqual(['before deletion'])
  const plan = await w.registry.services.cloudMachines.plan()
  await w.store.transact(
    async () => await w.registry.services.cloudMachines.setPower(machineId, 'deleted', plan),
  )
  await w.settle()
  expect(existsSync(file)).toBe(false)
  await w.add(issueId, worktree)
  await w.settle()
  expect(readFileSync(file, 'utf8')).toContain('before deletion')
  writeReply('after return')
  expect(await read(2)).toEqual(['before deletion', 'after return'])
}, 60_000)

it('neither stays nor comes back for an agent whose start failed', async () => {
  const w = await world()
  const { sessionId, machineId } = await w.task()
  await w.failStart(sessionId)
  await w.say(sessionId, 'never read')
  await w.failStart(sessionId)
  await w.store.transact(async () => {
    await observeCloudMachine(w.store, await w.box(machineId), {
      powerObserved: 'deleted',
      observedAt: AT,
      failureCode: null,
      failureReason: null,
    })
  })
  await w.settle()
  expect(await w.box(machineId)).toMatchObject({
    powerObserved: 'deleted',
    powerDesired: 'deleted',
  })
}, 60_000)

it('a message to an agent whose code never arrived brings the code, then starts it', async () => {
  const w = await world()
  w.net.down = true
  const issueId = await w.file()
  const sessionId = await w.start(issueId)
  await w.settle()
  const failed = await w.store.sessions.getSession(sessionId)
  expect(failed).toMatchObject({ status: 'exited' })
  expect(failed?.spawnFailure).toContain('interrupted')
  expect(w.ran.filter((kind) => kind === 'session.run')).toEqual([])
  w.net.down = false
  await w.say(sessionId, 'Try again.')
  await w.settle()
  const { worktreePath } = await w.issue(issueId)
  expect(worktreePath && existsSync(join(worktreePath, 'page.txt'))).toBe(true)
  expect(await w.store.sessions.getSession(sessionId)).toMatchObject({ spawnFailure: null })
}, 60_000)

it('says why it cannot come back, and tries again with the next message', async () => {
  const w = await world()
  const { sessionId, machineId, worktree } = await w.task()
  const tip = commit(worktree, 'kept')
  const { cloudMachines } = w.registry.services
  const plan = await cloudMachines.plan()
  await w.store.transact(async () => await cloudMachines.setPower(machineId, 'deleted', plan))
  await w.settle()
  expect((await w.box(machineId)).powerObserved).toBe('deleted')
  // An agent that can move, not while its folder is only in Podium.
  await w.ranAs(sessionId, 'claude-code')
  await expect(
    openMove(w.store, {
      sessionId,
      targetMachineId: w.laptop,
      effectId: 'eff_move',
      asker: { accountableMember: w.alice, requestedBy: w.alice },
    }),
  ).rejects.toThrow(MOVE_FROM_DELETED_SANDBOX)
  await w.ranAs(sessionId, AGENT)
  w.cloud.full(true)
  await w.say(sessionId, 'Go on.')
  await w.settle()
  const waiting = await w.store.sessions.getSession(sessionId)
  expect(waiting?.startWaitsOn ?? null).toBeNull()
  expect(waiting?.lifecycle?.failure?.reason).toContain('No room')
  w.cloud.full(false)
  await w.say(sessionId, 'And now?')
  await w.settle()
  expect(git(worktree, 'rev-parse', 'HEAD')).toBe(tip)
  // Both messages wait for the agent, in order.
  expect(await w.store.sync.listQueuedMessages(sessionId)).toMatchObject([
    { text: 'Go on.' },
    { text: 'And now?' },
  ])
}, 60_000)

it('is deleted at once when its last task and agent moved away', async () => {
  const w = await world()
  const { issueId, sessionId, machineId } = await w.task()
  // Where a move leaves the rows.
  await w.moved(sessionId, issueId, machineId)
  expect((await w.issue(issueId)).machineId).toBe(w.laptop)
  await w.judge(machineId)
  await w.settle()
  expect((await w.box(machineId)).powerObserved).toBe('deleted')
  expect(w.ran).toContain('cloud.prepareSleep')
}, 60_000)

it('lets the saved branch of an agent go with the agent', async () => {
  const w = await world()
  const { issueId, sessionId, machineId } = await w.task()
  await w.store.agentBranches.insert(
    { sessionId, issueId, machineId, branch: 'issue/1-x--agent' },
    Date.now(),
  )
  const held = async () => await w.store.machineCommandFiles.get(heldBranchId(sessionId), 'bundle')
  await w.store.machineCommandFiles.insert(
    heldBranchId(sessionId),
    [{ name: 'bundle', size: 1, sha256: 'x', storageKey: 'machine-command-files/x' }],
    Date.now(),
  )
  await w.judge(machineId)
  expect(await held()).toBeDefined()
  await w.drop(sessionId)
  await w.judge(machineId)
  expect(await held()).toBeUndefined()
  expect(await w.store.agentBranches.get(sessionId)).toBeUndefined()
}, 60_000)

it("a member's sandboxes and saves go with the member", async () => {
  const w = await world()
  const { machineId, worktree } = await w.task()
  commit(worktree, 'theirs')
  const plan = await w.registry.services.cloudMachines.plan()
  await w.store.transact(
    async () => await w.registry.services.cloudMachines.setPower(machineId, 'asleep', plan),
  )
  await w.settle()
  expect(await w.store.sandboxSaves.ofMachine(machineId)).not.toEqual([])
  await w.store.transact(async () => await endSandboxesOf(w.store, w.alice))
  await w.settle()
  expect(await w.store.sandboxSaves.ofMachine(machineId)).toEqual([])
  expect(w.cloud.calls).toEqual(['create', 'sleep', 'delete'])
}, 60_000)

async function runDelete(w: Awaited<ReturnType<typeof world>>, machineId: MachineId) {
  const kinds = createJobKinds()
  defineCloudMachineJobs(kinds, () => w.cloud.provider)
  await runJobNow(w.store.database, kinds, {
    kind: CLOUD_MACHINE_JOBS.delete.kind,
    workspace: w.store.workspaceId,
    key: machineId,
    services: async () => w.registry.services,
  })
}
