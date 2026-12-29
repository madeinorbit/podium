/**
 * WHO SHARES A SANDBOX, WITH REAL REPOSITORIES (POD-9345; docs/design/cloud-sandboxes.md 3.1).
 *
 * A server's real entry points and rows, a control plane that is only told, and one hand for every
 * machine: it takes the open machine commands in order and runs the daemon's own code for them (the
 * branch export and import, the work folder) in real git repositories, one folder per machine. No
 * agent runs; the test makes the commits an agent would, and says when it settled.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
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
import { spawnAgentContract } from '@podium/commands'
import {
  asMachineId,
  asUserId,
  BUILTIN_HARNESS_KINDS,
  type CloudPlace,
  type IssueId,
  type MachineId,
  mintDeviceId,
  type SessionId,
  type UserId,
} from '@podium/model'
import {
  RepoCloneCommandBody,
  SessionRunCommandBody,
  type SessionRunCommandResult,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { branchTransferKinds } from '../../apps/daemon/src/machine-commands/branch-transfer'
import type { CommandRunOutcome } from '../../apps/daemon/src/machine-commands/kinds'
import { ensureWorkFolder } from '../../apps/daemon/src/runtime/work-folder'
import { workFolderPlanOf } from '../../apps/daemon/src/runtime/worktree-ensure-command'
import { userCommandPrincipal } from '../../apps/server/src/command-principal'
import { SessionRegistry } from '../../apps/server/src/live/relay'
import { AGENT_BRANCH_TOLD } from '../../apps/server/src/modules/cloud/agent-branches-refs'
import { SANDBOX_OF_ANOTHER_MEMBER } from '../../apps/server/src/modules/cloud/placement'
import { bindFileJobStorage } from '../../apps/server/src/modules/files/job-storage'
import { jobKinds } from '../../apps/server/src/modules/jobs/kinds'
import { announceEnded, commandEndedContext } from '../../apps/server/src/modules/machine-commands'
import { answerCommandFileRead } from '../../apps/server/src/modules/machine-commands/command-file-reads'
import { answerCommandFileWrite } from '../../apps/server/src/modules/machine-commands/command-file-writes'
import { envelope } from '../../apps/server/src/modules/sync-write/outbox-test-support'
import { memberFacts } from '../../apps/server/src/store/fixtures/test-support'
import { reportInventoryToServer } from '../../apps/server/src/test-support/daemon-inventory'
import { runJobNow } from '../../apps/server/src/test-support/jobs'
import { openWorkspaceStores } from '../../apps/server/src/test-support/workspace-stores'
import '../../apps/server/src/modules/cloud/agent-branches-told'

const AT = '2026-12-28T10:00:00.000Z'
const ORIGIN = 'https://git.example.com/team/shared.git'
/** An agent of the sandbox image that runs without a login. */
const AGENT = 'opencode'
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

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'podium-own-')))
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

  const [store] = await openWorkspaceStores(['ws_own_sandbox'], { path: ':memory:' })
  cleanups.push(async () => await store.close())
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
  const alice = asUserId(
    (await store.users.earliestAdmin())?.id ?? (await member('usr_alice_own', 'admin')),
  )
  const bob = await member('usr_bob_own', 'member')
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
      // Signed out: a start in a sandbox has no login to wait for.
      login: { state: 'out' as const },
    })),
    tools: [],
    runtimeDrivers: [{ harness: AGENT, id: 'opencode-pty', family: 'terminal' }],
  })

  // ---- the hand for the machines ----
  const files = storage.forWorkspace(store.workspaceId)
  const branches = branchTransferKinds({ homeDir: () => join(root, 'daemon') })
  const run = async (
    machineId: MachineId,
    id: string,
    kind: string,
    body: unknown,
  ): Promise<CommandRunOutcome> => {
    const context = {
      signal: new AbortController().signal,
      progress: () => undefined,
      writeFile: async (name: string, from: { path: string }) => {
        const bytes = readFileSync(from.path)
        const written = await answerCommandFileWrite({ store, files }, machineId, {
          type: 'machineCommandFileWrite',
          requestId: `w-${id}`,
          commandId: id,
          name,
          generation: 1,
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
    } as never
    switch (kind) {
      case 'cloud.projectSetup':
        return { state: 'succeeded', result: { ran: false, failed: false, log: '' } }
      case 'branch.tips':
        return await branches.tips.run(body as never, context)
      case 'branch.export':
        return await branches.export.run(body as never, context)
      case 'branch.import':
        return await branches.import.run(body as never, context)
      case 'repo.clone': {
        const { destination } = RepoCloneCommandBody.parse(body)
        const name = 'managed' in destination ? destination.managed.name : destination.name
        const path = join(root, machineId, name)
        const existed = existsSync(path)
        if (!existed) execFileSync('git', ['clone', '-q', bare, path])
        return {
          state: 'succeeded',
          result: { path, originUrl: ORIGIN, head: git(path, 'rev-parse', 'HEAD'), existed },
        }
      }
      default: {
        const { wish } = SessionRunCommandBody.parse(body)
        const plan = wish.firstStart?.workFolder
        if (!plan) return { state: 'succeeded', result: { held: true } }
        const made = await ensureWorkFolder(workFolderPlanOf(plan))
        if (!made.ok)
          return {
            state: 'failed',
            reason: made.message,
            result: { step: 'work-folder', reason: made.reason, detail: made.detail },
          }
        const { workFolder: path, branch, created, commit } = made
        return {
          state: 'succeeded',
          result: {
            held: true,
            workFolder: { path, branch, created, ...(commit ? { commit } : {}) },
          } satisfies SessionRunCommandResult,
        }
      }
    }
  }
  const KINDS = [
    'repo.clone',
    'cloud.projectSetup',
    'branch.tips',
    'branch.export',
    'branch.import',
    'session.run',
  ]
  /** Every machine but `away` does all its open work, in order, until nothing is left. */
  const work = async (away: readonly MachineId[] = []): Promise<void> => {
    for (let round = 0; round < 60; round++) {
      const open = []
      for (const { id: machineId } of await store.machines.listMachines()) {
        if (away.includes(machineId)) continue
        for (const kind of KINDS)
          for (const { id } of await store.machineCommands.openOfKind(machineId, kind)) {
            const command = await store.machineCommands.get(id)
            if (command) open.push(command)
          }
      }
      const next = open.sort((a, b) => a.seq - b.seq)[0]
      if (next === undefined) return
      const now = Date.now()
      await store.transact(async () => {
        await store.machineCommands.handOver({
          id: next.id,
          afterSeq: next.seq - 1,
          epoch: 1,
          bodyJson: next.bodyJson,
          now,
        })
      })
      const outcome = await run(next.machineId, next.id, next.kind, JSON.parse(next.bodyJson))
      await store.transact(async () => {
        const ended = await store.machineCommands.endReported(next.id, next.machineId, {
          state: outcome.state,
          reason: ('reason' in outcome ? outcome.reason : undefined) ?? null,
          resultJson:
            'result' in outcome && outcome.result !== undefined
              ? JSON.stringify(outcome.result)
              : null,
          now,
        })
        if (!ended) throw new Error(`${next.id} could not end`)
        await announceEnded(commandEndedContext(store), [ended])
      })
    }
    throw new Error('the machines never ran out of work')
  }

  // ---- what people and agents do ----
  const file = async (fields: Record<string, unknown> = {}): Promise<IssueId> => {
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: laptopRepo,
      title: 'Fix the page',
      startNow: false,
      defaultAgent: AGENT,
      parentBranch: 'main',
      ownerUserId: alice,
      ...fields,
    })
    return issue.id as IssueId
  }
  const planned = async (sessionId: SessionId) =>
    await vi.waitFor(
      async () => {
        const row = await store.sessions.getSession(sessionId)
        if (!row) throw new Error('the session has no row yet')
        return row
      },
      { timeout: 10_000 },
    )
  const start = async (issueId: IssueId, user: UserId = alice): Promise<SessionId> => {
    const sessionId = crypto.randomUUID() as SessionId
    await registry.issues.gitWorkflow.start(issueId, undefined, { sessionId, onBehalfOf: user })
    await planned(sessionId)
    return sessionId
  }
  /** "Add agent" in the cloud, as a client app asks for it. */
  const addInCloud = async (
    issueId: IssueId,
    cloud: CloudPlace,
    user: UserId = alice,
  ): Promise<{ sessionId: SessionId; refused?: string }> => {
    const sessionId = crypto.randomUUID() as SessionId
    const id = mintDeviceId('eff_')
    const issue = await store.issues.getIssue(issueId)
    const { reply } = await registry.services.syncWrite.submitDetailed(
      envelope(
        'effects.create',
        {
          id,
          kind: 'session.launch',
          target: { kind: 'session', id: sessionId },
          input: {
            cwd: issue?.worktreePath ?? laptopRepo,
            agentKind: AGENT,
            issueId,
            machineId: 'cloud',
            cloud,
          },
        },
        `mut_${crypto.randomUUID()}`,
        { version: 1 },
      ),
      userCommandPrincipal(store.workspaceId, user, user === alice ? 'admin' : 'member'),
      'trpc',
    )
    expect(reply).toMatchObject({ outcome: 'applied' })
    const effect = await vi.waitFor(
      async () => {
        const record = await store.effects.get(id)
        expect(['succeeded', 'failed']).toContain(record?.status)
        return record
      },
      { timeout: 10_000 },
    )
    return effect?.status === 'failed'
      ? { sessionId, refused: JSON.stringify(effect.error) }
      : { sessionId }
  }
  /** `podium agent spawn --issue … --title … --machine cloud --sandbox own`. */
  const spawn = async (issueId: IssueId, title: string): Promise<SessionId> => {
    const { reply } = await registry.services.syncWrite.submitDetailed(
      envelope(
        'mail.spawnAgent',
        { issue: issueId, prompt: 'Try it.', title, harness: AGENT, cloud: { sandbox: 'own' } },
        `mut_${crypto.randomUUID()}`,
        { version: spawnAgentContract.version },
      ),
      userCommandPrincipal(store.workspaceId, alice, 'admin'),
      'trpc',
    )
    expect(reply).toMatchObject({ outcome: 'applied', result: { ok: true, machine: 'cloud' } })
    const { sessionId } = (reply as { result: { sessionId: SessionId } }).result
    await planned(sessionId)
    return sessionId
  }
  const settle = async (sessionId: SessionId): Promise<void> => {
    await registry.issues.gitWorkflow.onSessionTurnEnd(sessionId)
    await vi.waitFor(async () =>
      expect((await store.agentBranches.get(sessionId))?.exportCommand).not.toBeNull(),
    )
  }
  const tell = async (sessionId: SessionId): Promise<void> => {
    await runJobNow(store.database, jobKinds, {
      kind: AGENT_BRANCH_TOLD.kind,
      workspace: store.workspaceId,
      key: sessionId,
      services: async () => registry.services,
    })
  }
  const own = async (sessionId: SessionId) => {
    const row = await store.agentBranches.get(sessionId)
    if (!row) throw new Error('the session has no branch of its own')
    return row
  }
  const change = (cwd: string, text: string, message: string): string => {
    writeFileSync(join(cwd, 'page.txt'), `${text}\n`)
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-q', '-m', message)
    return git(cwd, 'rev-parse', 'HEAD')
  }
  const sandboxes = async () => (await store.cloudMachines.all()).map((row) => row.machineId)
  const issue = async (id: IssueId) => {
    const row = await store.issues.getIssue(id)
    if (!row) throw new Error('no issue')
    return row
  }
  return {
    store,
    registry,
    alice,
    bob,
    laptop,
    laptopRepo,
    work,
    file,
    start,
    addInCloud,
    spawn,
    settle,
    tell,
    own,
    change,
    sandboxes,
    issue,
    planned,
  }
}

describe('an agent with a sandbox of its own', () => {
  it('two on one task change the same file, and both branches come back, unmerged', async () => {
    const w = await world()
    const issueId = await w.file({ machineId: w.laptop })
    const main = await w.start(issueId)
    await w.work()
    const task = await w.issue(issueId)
    const worktree = task.worktreePath as string
    const unpushed = w.change(worktree, 'unpushed', 'not on any origin')

    const agents = [
      await w.addInCloud(issueId, { sandbox: 'own' }),
      await w.addInCloud(issueId, { sandbox: 'own' }),
    ].map(({ sessionId, refused }) => {
      expect(refused).toBeUndefined()
      return sessionId
    })
    await w.work()
    // Two sandboxes; the task's own machine, worktree and branch are as they were.
    expect(await w.sandboxes()).toHaveLength(2)
    expect(await w.issue(issueId)).toMatchObject({
      machineId: w.laptop,
      worktreePath: worktree,
      branch: task.branch,
      stage: 'in_progress',
    })
    const tips: string[] = []
    for (const [n, sessionId] of agents.entries()) {
      const row = await w.own(sessionId)
      expect(row.branch).toBe(`${task.branch}--${AGENT}-${sessionId.slice(0, 4)}`)
      expect(row.baseCommit).toBe(unpushed)
      const cwd = row.worktreePath as string
      expect((await w.planned(sessionId)).cwd).toBe(cwd)
      expect(git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(row.branch)
      expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('unpushed\n')
      tips.push(w.change(cwd, `attempt ${n}`, `attempt ${n}`))
      if (n === 1) writeFileSync(join(cwd, 'scratch.txt'), 'not committed\n')
      await w.settle(sessionId)
    }
    await w.work()

    const head = git(worktree, 'rev-parse', 'HEAD')
    expect(head).toBe(unpushed)
    for (const [n, sessionId] of agents.entries()) {
      const { branch } = await w.own(sessionId)
      expect(git(worktree, 'rev-parse', branch)).toBe(tips[n])
      await w.tell(sessionId)
    }
    git(worktree, 'merge', '-q', (await w.own(agents[0] as SessionId)).branch)
    expect(readFileSync(join(worktree, 'page.txt'), 'utf8')).toBe('attempt 0\n')

    // The person reads it on the task; the agent in the task's worktree gets it as mail.
    const second = (await w.own(agents[1] as SessionId)).branch
    const comments = await w.store.issues.listIssueComments(issueId)
    expect(comments).toHaveLength(2)
    const about = comments.find(({ body }) => body.includes(second))?.body
    expect(about).toContain('1 commit ')
    expect(about).toContain(`git merge ${second}`)
    expect(about).toContain('1 file is not committed')
    const mail = await w.store.messages.getMessage(
      `msg_agent-branch-${agents[1]}-${(await w.own(agents[1] as SessionId)).asks}`,
    )
    expect(mail).toMatchObject({ toKind: 'session', toId: main })
  })

  it('moves its branch on with the next commits, and leaves one somebody else changed alone', async () => {
    const w = await world()
    const issueId = await w.file({ machineId: w.laptop })
    await w.start(issueId)
    await w.work()
    const worktree = (await w.issue(issueId)).worktreePath as string
    const { sessionId } = await w.addInCloud(issueId, { sandbox: 'own' })
    await w.work()
    const { branch, worktreePath } = await w.own(sessionId)
    const cwd = worktreePath as string

    w.change(cwd, 'first', 'first')
    await w.settle(sessionId)
    await w.work()
    await w.tell(sessionId)
    const second = w.change(cwd, 'second', 'second')
    await w.settle(sessionId)
    await w.work()
    await w.tell(sessionId)
    expect(git(worktree, 'rev-parse', branch)).toBe(second)
    const [comment, ...more] = await w.store.issues.listIssueComments(issueId)
    expect(more).toEqual([])
    expect(comment?.body).toContain('2 commits')

    // A settle with nothing new asks, finds nothing, and tells nobody.
    await w.settle(sessionId)
    await w.work()
    expect(await w.own(sessionId)).toMatchObject({ savedTip: second, broughtTip: second })

    // The person worked on the branch themselves: their commit stays.
    git(worktree, 'checkout', '-q', branch)
    const theirs = w.change(worktree, 'by hand', 'by hand')
    const third = w.change(cwd, 'third', 'third')
    await w.settle(sessionId)
    await w.work()
    expect(git(worktree, 'rev-parse', branch)).toBe(theirs)
    expect(git(worktree, 'rev-parse', `${branch}-2`)).toBe(third)
    expect((await w.own(sessionId)).broughtBranch).toBe(`${branch}-2`)
  })

  it('saves its commits in Podium while the task has no worktree, and brings them once it has', async () => {
    const w = await world()
    const issueId = await w.file({ machineId: w.laptop })
    const sessionId = await w.spawn(issueId, 'Risky attempt')
    await w.work()
    expect(await w.issue(issueId)).toMatchObject({ worktreePath: null, branch: null })
    const { worktreePath, branch } = await w.own(sessionId)
    expect(branch).toBe(`issue/1-fix-the-page--risky-attempt-${sessionId.slice(0, 4)}`)
    const tip = w.change(worktreePath as string, 'early', 'early')
    await w.settle(sessionId)
    await w.work()
    expect(await w.own(sessionId)).toMatchObject({ savedTip: tip, broughtTip: null })
    await w.tell(sessionId)
    expect((await w.store.issues.listIssueComments(issueId))[0]?.body).toContain('saved in Podium')

    await w.start(issueId)
    await w.work()
    const task = await w.issue(issueId)
    expect(task.machineId).toBe(w.laptop)
    const row = await w.own(sessionId)
    expect(row.broughtTip).toBe(tip)
    expect(git(task.worktreePath as string, 'rev-parse', row.branch)).toBe(tip)
  })

  it('keeps its commits while the machine of the task is away', async () => {
    const w = await world()
    const issueId = await w.file({ machineId: w.laptop })
    await w.start(issueId)
    await w.work()
    const { sessionId } = await w.addInCloud(issueId, { sandbox: 'own' })
    await w.work()
    const { worktreePath, branch } = await w.own(sessionId)
    w.change(worktreePath as string, 'first save', 'first save')
    await w.settle(sessionId)
    await w.work([w.laptop])
    // The sandbox is gone for good before the laptop is back; a newer save replaced the older.
    const tip = w.change(worktreePath as string, 'second save', 'second save')
    await w.settle(sessionId)
    await w.work([w.laptop])
    rmSync(worktreePath as string, { recursive: true })
    expect(await w.own(sessionId)).toMatchObject({ savedTip: tip, broughtTip: null })
    expect(await w.store.machineCommands.openOfKind(w.laptop, 'branch.import')).toHaveLength(1)
    await w.work()
    expect(git(w.laptopRepo, 'rev-parse', branch)).toBe(tip)
  })
})

describe('sub-tasks that share their parent', () => {
  it('three run in one sandbox, each in its own worktree; the epic says so once, one overrides it', async () => {
    const w = await world()
    const epic = await w.file({ title: 'Epic' })
    await w.registry.issues.crud.update(w.registry.issues.reports.store.serverWriter, epic, {
      subtaskSandbox: 'parent',
    })
    const phase = await w.file({ title: 'Phase', parentId: epic })
    const tasks: IssueId[] = []
    for (const [n, parentId] of [epic, phase, phase].entries())
      tasks.push(await w.file({ title: `Part ${n}`, parentId, cloudPlace: {} }))
    // At once: they still make one sandbox.
    await Promise.all(tasks.map(async (id) => await w.start(id)))
    await w.work()
    expect(await w.sandboxes()).toHaveLength(1)
    const rows = await Promise.all(tasks.map(async (id) => await w.issue(id)))
    expect(new Set(rows.map((row) => row.machineId))).toEqual(new Set(await w.sandboxes()))
    expect(new Set(rows.map((row) => row.worktreePath)).size).toBe(3)
    for (const row of rows)
      expect(git(row.worktreePath as string, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(row.branch)
    expect(await w.store.cloudMachines.all()).toMatchObject([{ madeForIssueId: epic }])

    const apart = await w.file({
      title: 'Apart',
      parentId: epic,
      cloudPlace: { sandbox: 'task' },
    })
    await w.start(apart)
    expect((await w.issue(apart)).machineId).not.toBe(rows[0]?.machineId)
    // The epic starts in the sandbox its sub-tasks run in.
    await w.registry.issues.crud.update(w.registry.issues.reports.store.serverWriter, epic, {
      cloudPlace: {},
    })
    await w.start(epic)
    expect((await w.issue(epic)).machineId).toBe(rows[0]?.machineId)
  })
})

describe('another member on a shared task', () => {
  it('gets a sandbox of their own, and the branch comes back to the task; sharing is refused', async () => {
    const w = await world()
    const issueId = await w.file({ cloudPlace: {} })
    await w.start(issueId)
    await w.work()
    const task = await w.issue(issueId)
    const unpushed = w.change(task.worktreePath as string, 'by alice', 'by alice')

    for (const sandbox of ['parent', task.machineId as MachineId] as const) {
      const { refused } = await w.addInCloud(issueId, { sandbox }, w.bob)
      expect(refused).toContain(SANDBOX_OF_ANOTHER_MEMBER)
    }
    expect(await w.sandboxes()).toHaveLength(1)

    const { sessionId, refused } = await w.addInCloud(issueId, {}, w.bob)
    expect(refused).toBeUndefined()
    const session = await w.planned(sessionId)
    expect(session.machineId).not.toBe(task.machineId)
    expect(await w.store.machines.custodian(session.machineId)).toBe(w.bob)
    // Alice's sandbox sends her branch for her, never for Bob.
    await w.work([task.machineId as MachineId])
    const [out] = await w.store.machineCommands.openOfKind(
      task.machineId as MachineId,
      'branch.export',
    )
    expect((await w.store.machineCommands.get(out?.id ?? ''))?.onBehalfOf).toBe(w.alice)
    await w.work()
    const row = await w.own(sessionId)
    expect(row.baseCommit).toBe(unpushed)
    const tip = w.change(row.worktreePath as string, 'by bob', 'by bob')
    await w.settle(sessionId)
    await w.work()
    expect(git(task.worktreePath as string, 'rev-parse', row.branch)).toBe(tip)
    expect((await w.issue(issueId)).machineId).toBe(task.machineId)

    // The start of a sub-task in the sandbox of another member's epic is refused, too.
    const sub = await w.file({
      parentId: issueId,
      ownerUserId: w.bob,
      cloudPlace: { sandbox: 'parent' },
    })
    await expect(
      w.registry.issues.gitWorkflow.start(sub, undefined, { onBehalfOf: w.bob }),
    ).rejects.toThrow(SANDBOX_OF_ANOTHER_MEMBER)
  })
})
