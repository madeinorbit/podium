/**
 * "RUN THIS TASK IN THE CLOUD", ONCE, ALL THE WAY (POD-9344; docs/design/cloud-sandboxes.md 3.3 and
 * 3.5): a real server with its background worker, a fake control plane over HTTP, and in place of
 * a virtual machine an empty home directory in which the real CLI enrolls and a real daemon runs.
 *
 * The person's laptop is connected and signed in to the agent. The task, its sandbox and its session
 * exist at once and wait; the sandbox enrolls through the control plane's exec; its daemon connects,
 * clones the repository from its origin and gets the task's branch from the laptop; the laptop's
 * login is brought without its refresh token (POD-9336); only then the task's worktree is made and
 * the agent gets its prompt. A second agent on the task runs in the same sandbox and the same worktree.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import {
  asMachineId,
  asMutationId,
  CLOUD_PLACE,
  CLOUD_SLEEP_SETTING,
  type IssueId,
  type MachineId,
  mintDeviceId,
  preferredMachineChoices,
  type SessionId,
  sandboxStartProgress,
} from '@podium/model'
import { MACHINE_QUERY_KINDS, wireSchemaDigest } from '@podium/protocol'
import { type loadConfig, saveConfig } from '@podium/runtime/config'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
} from '@podium/runtime/machine-supervisor'
import { afterAll, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../apps/server/src/command-principal'
import { heldLogin } from '../../apps/server/src/modules/machines/sandbox-login'
import { loginWaitOf } from '../../apps/server/src/modules/machines/sandbox-login-refs'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { type DaemonProcessHandle, startDaemonProcess } from './daemon-restart-harness'
import { FAKE_CLAUDE_SOURCE } from './delivery/fake-claude'
import { freePort, waitFor } from './delivery/world'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

const ISOLATION_PORT = 9944
process.env.PODIUM_DEVELOPMENT = '1'
const harness = applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))

const ROOT = join(import.meta.dirname, '..', '..')
const ORIGIN = 'https://git.example.com/team/shared.git'
const CALLBACK_TOKEN = 'callback-token'

/** What must never be in the sandbox, and what must. Both obviously fake. */
const REFRESH = 'FAKE-e2e-refresh-token'
const ACCESS = 'FAKE-e2e-access-token'

/** The fake agent, which also answers `auth status` from the login file, as Claude Code does. */
const CLAUDE_WITH_LOGIN = `
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  const fs = require('node:fs'), path = require('node:path')
  const dir = process.env.CLAUDE_CONFIG_DIR
  const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} } }
  const login = read(path.join(dir || path.join(process.env.HOME, '.claude'), '.credentials.json'))
  const state = read(path.join(dir || process.env.HOME, '.claude.json'))
  const loggedIn = Boolean(login.claudeAiOauth && login.claudeAiOauth.accessToken)
  const email = state.oauthAccount && state.oauthAccount.emailAddress
  process.stdout.write(JSON.stringify({ loggedIn, ...(loggedIn && email ? { email } : {}) }))
  process.exit(loggedIn ? 0 : 1)
}
if (process.env.PODIUM_SESSION_ID && process.env.PODIUM_TEST_DELIVERY_HOME) {
  const fs = require('node:fs'), path = require('node:path')
  const dir = process.env.PODIUM_TEST_DELIVERY_HOME
  const prepared = fs.existsSync(path.join(dir, 'setup-ran'))
  const resumed = fs.existsSync(path.join(dir, 'resume-ran'))
  const name = process.env.PODIUM_SESSION_ID + (resumed ? '.resumed' : '.started')
  if (prepared && process.env.BUILD_CHANNEL === 'internal') fs.writeFileSync(path.join(dir, name), 'ready')
}
`

/** A machine's home with the fake agent on its PATH. */
function installAgent(home: string): void {
  for (const folder of ['records', 'bin']) mkdirSync(join(home, folder), { recursive: true })
  const script = join(home, 'fake-claude.cjs')
  writeFileSync(script, `${CLAUDE_WITH_LOGIN}\n${FAKE_CLAUDE_SOURCE}`)
  writeFileSync(
    join(home, 'bin', 'claude'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    { mode: 0o755 },
  )
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

const bodyOf = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** The control plane's surface Podium uses, with one runtime. */
async function fakeControlPlane() {
  const operations: string[] = []
  const creates: Record<string, unknown>[] = []
  const at = new Date().toISOString()
  const operation = { id: 'op-1', runtimeId: 'rt-1', kind: 'create', error: null, createdAt: at }
  const state = { value: 'provisioning' }
  const runtime = () => ({
    id: 'rt-1',
    tenantId: creates[0]?.tenantId,
    ownerId: creates[0]?.ownerId,
    podiumMachineId: creates[0]?.podiumMachineId,
    size: creates[0]?.size,
    provider: 'cloudkin',
    imageVersion: '1',
    state: state.value,
    failure: null,
    operation: { ...operation, status: 'running', finishedAt: null },
    createdAt: at,
  })
  const server = createServer(async (request, response) => {
    const body = await bodyOf(request)
    const answer = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (request.headers.authorization !== 'Bearer internal-token')
      return answer(401, { error: 'unauthorized' })
    if (request.method === 'POST' && request.url === '/v1/cloud-machines') {
      creates.push(body)
      return answer(202, { runtime: runtime(), operation: runtime().operation })
    }
    if (request.method === 'POST' && request.url === '/v1/runtimes/rt-1/operations') {
      operation.kind = String(body.kind)
      operations.push(operation.kind)
      operation.id = `op-${operations.length + 1}`
      state.value = operation.kind === 'sleep' ? 'sleeping' : 'waking'
      return answer(202, { runtime: runtime(), operation: runtime().operation })
    }
    if (request.method === 'GET' && request.url?.startsWith('/v1/runtimes?'))
      return answer(200, { runtimes: creates.length > 0 ? [runtime()] : [] })
    return answer(404, { error: 'not_found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    creates,
    operations,
    state,
    awake: () => {
      state.value = 'awake'
    },
    close: () => server.close(),
  }
}

// The server reads its control plane once per process: a second try would find the first one's.
it('starts a task in a sandbox, sleeps and wakes both agents on new messages', {
  retry: 0,
  timeout: 360_000,
}, async () => {
  const cloud = await fakeControlPlane()
  const port = await freePort()
  const serverHttp = `http://127.0.0.1:${port}`
  Object.assign(process.env, {
    PODIUM_CLOUD_PROVIDER: 'hosted',
    PODIUM_CLOUD_API_URL: cloud.url,
    PODIUM_CLOUD_INTERNAL_TOKEN: 'internal-token',
    PODIUM_CLOUD_CALLBACK_TOKEN: CALLBACK_TOKEN,
    PODIUM_PUBLIC_URL: serverHttp,
  })
  saveConfig({ mode: 'all-in-one' })
  const server = await startServer({ port, syncChild: 'off', backgroundWorker: 'inline' })
  const { sessionStore: store, live, services } = server.registry
  const processes: DaemonProcessHandle[] = []
  let supervisor: ReturnType<typeof createMachineSupervisorConnection> | undefined
  const runRoot = mkdtempSync(join(harness.base, 'cloud-'))
  const box = join(runRoot, 'box')
  const state = join(box, 'state')
  const records = (
    sessionId: string,
  ): Array<{ t: string; nativeId: string; event?: string; prompt?: string; cwd?: string }> => {
    const path = join(box, 'records', `${sessionId}.jsonl`)
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  }

  try {
    // The origin, and the person's checkout of it on their laptop.
    const bare = join(runRoot, 'shared.git')
    const seed = join(runRoot, 'seed')
    mkdirSync(seed)
    git(seed, 'init', '-q', '-b', 'main')
    git(seed, 'config', 'user.name', 'Test')
    git(seed, 'config', 'user.email', 'person@example.com')
    writeFileSync(join(seed, 'README.md'), 'shared\n')
    mkdirSync(join(seed, '.podium'))
    writeFileSync(
      join(seed, '.podium/setup'),
      'set -eu\ntest -f README.md\ntest "$BUILD_CHANNEL" = internal\necho ran >> "$HOME/setup-ran"\nexit 3\n',
    )
    writeFileSync(
      join(seed, '.podium/resume'),
      'set -eu\ntest -f README.md\ntest "$BUILD_CHANNEL" = internal\nsleep 1\necho ran >> "$HOME/resume-ran"\n',
    )
    git(seed, 'add', '.')
    git(seed, 'commit', '-q', '-m', 'base')
    execFileSync('git', ['clone', '-q', '--bare', seed, bare])
    const laptop = store.hostMachine?.id as MachineId
    const admin = (await store.users.activeAdminIds()).values().next().value
    if (admin === undefined) throw new Error('no admin')
    await store.machines.setMachineOwner(laptop, admin)
    const home = join(runRoot, 'laptop')
    const checkout = join(home, 'shared')
    mkdirSync(home)
    execFileSync('git', ['clone', '-q', bare, checkout])
    git(checkout, 'remote', 'set-url', 'origin', ORIGIN)
    await store.repos.addRepo(checkout, laptop, ORIGIN)
    const repoId = await store.repos.resolveRepoIdForPath(checkout, laptop)
    await store.transact(async () => {
      await store.secrets.setProjectValue(repoId, null, 'BUILD_CHANNEL', 'shared')
      await store.secrets.setProjectValue(repoId, admin, 'BUILD_CHANNEL', 'internal')
    })

    // ---- the laptop: a real daemon, signed in to the agent ----
    installAgent(home)
    mkdirSync(join(home, '.claude'), { recursive: true })
    const login = JSON.stringify({
      claudeAiOauth: {
        accessToken: ACCESS,
        refreshToken: REFRESH,
        expiresAt: Date.now() + 6 * 60 * 60_000,
        scopes: ['user:inference'],
      },
    })
    writeFileSync(join(home, '.claude', '.credentials.json'), login)
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'person@example.com' } }),
    )
    const laptopHooks = await freePort()
    processes.push(
      await startDaemonProcess({
        dir: join(home, 'process'),
        inheritEnv: false,
        env: {
          ...harness.env,
          HOME: home,
          PATH: `${join(home, 'bin')}:${harness.env.PATH ?? ''}`,
          PODIUM_DEVELOPMENT: '1',
          PODIUM_STATE_DIR: join(home, 'state'),
          PODIUM_NO_SCOPE: '1',
          ABDUCO_SOCKET_DIR: join(home, 'sockets'),
          PODIUM_HOST_SOCKET_DIR: join(runRoot, 'l'),
        },
        options: {
          serverUrl: `ws://127.0.0.1:${port}`,
          machineId: laptop,
          machineToken: server.machineToken,
          identityDir: join(home, 'state'),
          backend: 'host',
          discovery: {
            background: false,
            homeDir: home,
            cachePath: join(home, 'state', 'discovery.db'),
          },
          metrics: { background: false },
          harnessUpdates: false,
          hooks: { port: laptopHooks, settingsDir: join(home, 'hooks') },
          agentRelay: { port: 0 },
        },
        readyTimeoutMs: 60_000,
      }),
    )
    const claudeOn = async (id: MachineId) =>
      (await store.machines.getMachine(id))?.inventory?.agents.find(
        (agent) => agent.kind === 'claude-code',
      )?.login
    let laptopLogin = ''
    await waitFor(
      async () => {
        const reported = await claudeOn(laptop)
        laptopLogin = JSON.stringify(reported)
        return reported?.state === 'in' && reported.identity !== undefined
      },
      60_000,
      'the laptop reports its login',
      () => `${laptopLogin}\n${processes[0]?.output(4000) ?? ''}`,
    )

    // ---- the person asks for it, as the new-task dialog does ----
    const issueId = mintDeviceId('iss_') as IssueId
    const sessionId = crypto.randomUUID() as SessionId
    const effectId = mintDeviceId('eff_')
    const reply = await services.syncWrite.submit(
      {
        mutationId: `mut_${crypto.randomUUID()}` as never,
        command: 'effects.create',
        version: 1,
        input: {
          id: effectId,
          kind: 'issue.start',
          target: { kind: 'issue', id: issueId },
          input: {
            repoPath: checkout,
            title: 'Fix the login page',
            description: 'Make the login page work.',
            defaultAgent: 'claude-code',
            machineId: CLOUD_PLACE,
            cloud: { size: 'small' },
            sessionId,
          },
        },
      },
      userCommandPrincipal(store.workspaceId, admin, 'admin'),
      'trpc',
    )
    expect(reply.outcome, JSON.stringify(reply)).toBe('applied')

    // ---- everything exists and waits, before any sandbox does ----
    let seen = ''
    await waitFor(
      async () => {
        const session = await store.sessions.getSession(sessionId)
        const started = await store.effects.get(effectId)
        seen = JSON.stringify({ started, session }, null, 1)
        return session?.startWaitsOn != null
      },
      20_000,
      'the session waits for its code',
      () => seen,
    )
    const issue = await store.issues.getIssue(issueId)
    const machineId = asMachineId(issue?.machineId ?? '')
    const row = await store.cloudMachines.get(machineId)
    expect(row).toMatchObject({
      purpose: 'sandbox',
      madeForIssueId: issueId,
      size: 'small',
      powerDesired: 'awake',
      powerObserved: 'provisioning',
    })
    expect(await store.machines.awaitsEnrollment(machineId)).toBe(true)
    expect(await store.machines.custodian(machineId)).toBe(admin)
    expect(await store.sessions.getSession(sessionId)).toMatchObject({
      status: 'starting',
      machineId,
      issueId,
    })
    const progress = async (online: boolean) => {
      const cloudRow = await store.cloudMachines.get(machineId)
      const session = await store.sessions.getSession(sessionId)
      if (!cloudRow || !session) throw new Error('rows are gone')
      return sandboxStartProgress({
        cloud: cloudRow,
        online,
        codeOpen: Boolean(session.startWaitsOn) && loginWaitOf(session.startWaitsOn) === undefined,
        loginOpen: loginWaitOf(session.startWaitsOn) !== undefined,
        runOpen: session.status === 'starting',
        ...(session.spawnFailure ? { startFailure: session.spawnFailure } : {}),
      })
    }
    expect((await progress(false)).step).toBe('sandbox')
    // Never offered as a machine, nor picked as one.
    expect(
      preferredMachineChoices(await live.machines.listMachines()).map((machine) => machine.id),
    ).not.toContain(machineId)

    // ---- the control plane makes the sandbox and enrolls it through exec ----
    await waitFor(() => cloud.creates.length === 1, 30_000, 'the create job called the cloud')
    expect(cloud.creates[0]).toMatchObject({
      tenantId: store.workspaceId,
      ownerId: admin,
      podiumMachineId: machineId,
      size: 'small',
      purpose: 'sandbox',
    })
    await waitFor(
      async () => (await store.cloudMachines.get(machineId))?.runtimeRef === 'rt-1',
      10_000,
      'the runtime is stored',
    )
    installAgent(box)
    // The origin's address leads to the local bare repository.
    writeFileSync(
      join(box, '.gitconfig'),
      `[url "${bare}"]\n\tinsteadOf = ${ORIGIN}\n[user]\n\tname = Test\n\temail = person@example.com\n`,
    )
    const boxEnv = {
      ...harness.env,
      HOME: box,
      PATH: `${join(box, 'bin')}:${harness.env.PATH ?? ''}`,
      PODIUM_DEVELOPMENT: '1',
      PODIUM_STATE_DIR: state,
      PODIUM_NO_SCOPE: '1',
    }
    const podium = (args: string[], input?: string): string =>
      execFileSync(
        process.execPath,
        ['--conditions=@podium/source', join(ROOT, 'scripts/cli.ts'), ...args],
        { cwd: box, env: boxEnv, encoding: 'utf8', ...(input === undefined ? {} : { input }) },
      )
    const key = podium(['machine-key']).trim()
    expect(key).toMatch(/^ed25519:[A-Za-z0-9_-]{43}$/)
    const enrolled = await fetch(`${serverHttp}/internal/cloud-machines/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CALLBACK_TOKEN}` },
      body: JSON.stringify({
        workspaceId: store.workspaceId,
        runtimeRef: 'rt-1',
        machinePublicKey: key,
      }),
    })
    expect(enrolled.status).toBe(200)
    podium(['join-config', '-'], ((await enrolled.json()) as { join: string }).join)

    const config = JSON.parse(readFileSync(join(state, 'config.json'), 'utf8')) as ReturnType<
      typeof loadConfig
    >
    const supervisorState = loadSupervisorState(state)
    expect(supervisorState.machineId).toBe(machineId)
    let up = false
    supervisor = createMachineSupervisorConnection({
      liveDirectory: true,
      serverUrl: config.serverUrl as string,
      stateDir: state,
      state: supervisorState,
      pairCode: config.pairCode as string,
      name: 'sandbox',
      build: {
        appVersion: 'fixture',
        wireSchemaDigest: wireSchemaDigest(),
        supervisorGeneration: 1,
      },
      deliveryCaps: [],
      report: () => ({
        server: { policy: 'disabled', state: 'stopped', observedAt: new Date().toISOString() },
        agentExecution: {
          policy: 'enabled',
          state: up ? 'available' : 'starting',
          observedAt: new Date().toISOString(),
        },
      }),
      onGrant: () => {},
    })
    supervisor.start()
    expect(await supervisor.waitUntilConnected(15_000)).toBe(true)
    expect(await store.machines.awaitsEnrollment(machineId)).toBe(false)
    const hookPort = await freePort()
    processes.push(
      await startDaemonProcess({
        dir: join(box, 'process'),
        inheritEnv: false,
        env: {
          ...boxEnv,
          ABDUCO_SOCKET_DIR: join(box, 'sockets'),
          PODIUM_HOST_SOCKET_DIR: join(runRoot, 's'),
          PODIUM_TEST_DELIVERY_DIR: join(box, 'records'),
          PODIUM_TEST_DELIVERY_HOOK_PORT: String(hookPort),
          PODIUM_TEST_DELIVERY_HOME: box,
        },
        options: {
          serverUrl: config.serverUrl as string,
          machineId,
          identityDir: state,
          backend: 'host',
          discovery: {
            background: false,
            homeDir: box,
            cachePath: join(state, 'discovery.db'),
          },
          metrics: { background: false },
          harnessUpdates: false,
          hooks: { port: hookPort, settingsDir: join(box, 'hooks') },
          agentRelay: { port: 0 },
        },
        readyTimeoutMs: 60_000,
      }),
    )
    up = true
    supervisor.report()
    cloud.awake()
    const ended = await fetch(`${serverHttp}/internal/cloud-machines/operation-ended`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CALLBACK_TOKEN}` },
      body: JSON.stringify({
        workspaceId: store.workspaceId,
        runtimeRef: 'rt-1',
        operationId: 'op-1',
        kind: 'create',
        status: 'succeeded',
        state: 'awake',
        failure: null,
      }),
    })
    expect(ended.status).toBe(204)

    // ---- the code, the login, the worktree, the agent with its prompt ----
    const output = () => `${seen}\n${processes.at(-1)?.output(8000) ?? ''}`
    await waitFor(
      async () => {
        const { status, startWaitsOn, spawnFailure, cwd } =
          (await store.sessions.getSession(sessionId)) ?? {}
        seen = JSON.stringify({ status, startWaitsOn, spawnFailure, cwd })
        return records(sessionId).some((entry) => entry.t === 'submit')
      },
      90_000,
      'the agent got its first prompt',
      output,
    )
    // The sandbox is signed in as the person, with nothing it could renew; the laptop is as it was.
    const filesWith = (token: string): string[] =>
      spawnSync('grep', ['-rl', '-D', 'skip', token, box], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter(Boolean)
    expect(filesWith(ACCESS).filter((path) => path.endsWith('.credentials.json'))).toHaveLength(1)
    expect(filesWith(REFRESH)).toEqual([])
    expect(readFileSync(join(home, '.claude', '.credentials.json'), 'utf8')).toBe(login)
    expect(await heldLogin(store, machineId, 'claude-code')).toMatchObject({
      copiedAt: expect.any(Number),
      expiresAt: expect.any(Number),
    })
    // The copy came before the run: its job row is older than the agent's first start.
    const copied = (await heldLogin(store, machineId, 'claude-code'))?.copiedAt ?? 0
    const firstRun = await store.machineCommands.newestOfKindInPartition(
      `session:${sessionId}`,
      'session.run',
    )
    expect(firstRun?.createdAt).toBeGreaterThanOrEqual(copied)
    const running = await store.sessions.getSession(sessionId)
    const task = await store.issues.getIssue(issueId)
    expect(running).toMatchObject({ status: 'live', machineId })
    expect(running?.startWaitsOn ?? null).toBeNull()
    expect(task).toMatchObject({ machineId, stage: 'in_progress', cloudPlace: { size: 'small' } })
    expect(task?.worktreePendingSince ?? null).toBeNull()
    const worktree = task?.worktreePath ?? ''
    expect(worktree.startsWith(box)).toBe(true)
    expect(running?.cwd).toBe(worktree)
    expect(git(worktree, 'branch', '--show-current')).toBe(task?.branch)
    expect(readFileSync(join(worktree, 'README.md'), 'utf8')).toBe('shared\n')
    expect(git(worktree, 'remote', 'get-url', 'origin')).toContain('shared.git')
    expect(records(sessionId).find((entry) => entry.t === 'submit')?.prompt).toContain(
      'Make the login page work.',
    )
    expect(records(sessionId).find((entry) => entry.t === 'submit')?.prompt).toContain(
      'Setup failed. See ',
    )
    expect(existsSync(join(box, sessionId + '.started'))).toBe(true)
    expect(existsSync(join(home, 'setup-ran'))).toBe(false)
    expect((await progress(true)).step).toBeUndefined()
    expect((await store.cloudMachines.get(machineId))?.provider).toBe('cloudkin')

    // ---- a second agent on the task: the same sandbox, the same worktree ----
    const second = crypto.randomUUID() as SessionId
    await services.issues.gitWorkflow.addSession(issueId, 'claude-code', { sessionId: second })
    await waitFor(
      async () => (await store.sessions.getSession(second))?.status === 'live',
      60_000,
      'the second agent runs',
      output,
    )
    expect(await store.sessions.getSession(second)).toMatchObject({ machineId, cwd: worktree })
    expect((await store.cloudMachines.all()).map((each) => each.machineId)).toEqual([machineId])

    // A provider shutdown destroys every PTY. Stop only after both agents
    // have a conversation to resume, and wait for their normal park reports.
    const send = async (id: SessionId, text: string) => {
      // The composer's durable input. A mailbox FYI defaults to waiting for
      // the next run and intentionally does not request one.
      const result = await live.sessions.queueText({
        writer: live.sessions.serverWriter,
        sessionId: id,
        text,
        mutationId: asMutationId(`mut_${crypto.randomUUID()}`),
        delivery: 'when-ready',
      })
      expect(result).toMatchObject({ ok: true, queued: true })
    }
    await send(second, 'Check the tests.')
    await waitFor(
      async () =>
        Boolean(
          [sessionId, second].every((id) =>
            records(id).some((e) => e.t === 'hook' && e.event === 'Stop'),
          ) &&
            (await store.sessions.getSession(sessionId))?.resumeValue &&
            (await store.sessions.getSession(second))?.resumeValue &&
            !(await store.machineCommands.hasOpen(machineId)),
        ),
      45_000,
      'both conversations can resume',
      output,
    )

    await waitFor(
      async () => {
        const check = await live.machineQueries.ask(
          MACHINE_QUERY_KINDS.cloudSleepCheck,
          machineId,
          {},
        )
        seen = JSON.stringify(check)
        return (
          !check.working && !check.terminalOpen && !(await store.machineCommands.hasOpen(machineId))
        )
      },
      30_000,
      'the daemon sees an idle guest',
      output,
    )
    expect(
      await store.machineSettingState.get({
        machineId,
        scope: 'machine',
        scopeId: machineId,
        key: CLOUD_SLEEP_SETTING,
      }),
    ).toMatchObject({ observedRevision: 1, outcome: 'done' })
    const sleep = await services.syncWrite.submit(
      {
        mutationId: `mut_${crypto.randomUUID()}` as never,
        command: 'cloud.sleep',
        version: 1,
        input: { machineId },
      },
      userCommandPrincipal(store.workspaceId, admin, 'admin'),
      'trpc',
    )
    expect(sleep.outcome, JSON.stringify(sleep)).toBe('applied')
    const operation = async (kind: 'sleep' | 'wake', state: 'asleep' | 'awake') => {
      const row = await store.cloudMachines.get(machineId)
      cloud.state.value = state
      const response = await fetch(`${serverHttp}/internal/cloud-machines/operation-ended`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${CALLBACK_TOKEN}` },
        body: JSON.stringify({
          workspaceId: store.workspaceId,
          runtimeRef: 'rt-1',
          operationId: row?.operationRef,
          kind,
          status: 'succeeded',
          state,
          failure: null,
        }),
      })
      expect(response.status).toBe(204)
    }
    const requested = async (kind: string) => {
      const row = await store.cloudMachines.get(machineId)
      if (row?.operationKind === kind) return true
      const job = await store.database.jobs.get(
        store.workspaceId,
        `cloud-machine-${kind}`,
        machineId,
      )
      seen = JSON.stringify({
        desired: row?.powerDesired,
        observed: row?.powerObserved,
        failure: row?.failureCode,
        generation: row?.generation,
        operation: row?.operationKind,
        attempt: job?.attempt,
        retry: Boolean(job?.lastError),
        commands: (await store.machineCommands.waitingAbove(machineId, 0, 8)).map((r) => r.kind),
      })
      return false
    }
    await waitFor(() => requested('sleep'), 45_000, 'clean stop before sleep', output)
    for (const id of [sessionId, second]) {
      expect((await store.sessions.getSession(id))?.status).toBe('hibernated')
    }
    // Both sends race the stop while the old daemon is still connected.
    await Promise.all([send(sessionId, 'After sleep one.'), send(second, 'After sleep two.')])
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      generation: 3,
      powerDesired: 'awake',
    })
    expect(cloud.operations).toEqual(['sleep'])
    const daemon = processes.at(-1)!
    expect(readFileSync(join(box, 'setup-ran'), 'utf8')).toBe('ran\n')
    expect(existsSync(join(box, 'resume-ran'))).toBe(false)
    await daemon.stop()
    await operation('sleep', 'asleep')
    await waitFor(() => requested('wake'), 45_000, 'one wake after shutdown', output)
    await operation('wake', 'awake')
    await daemon.restart()
    for (const id of [sessionId, second]) {
      const delivered = () =>
        records(id).filter((e) => e.t === 'submit' && e.prompt?.includes('After sleep'))
      await waitFor(
        async () => {
          const session = await store.sessions.getSession(id)
          seen = JSON.stringify({
            status: session?.status,
            wait: session?.startWaitsOn?.split(':')[0],
            boots: records(id).filter((e) => e.t === 'boot').length,
            delivered: delivered().length,
            commands: (await store.machineCommands.waitingAbove(machineId, 0, 8)).map(
              (r) => r.kind,
            ),
          })
          return delivered().length > 0 && !(await store.machineCommands.hasOpen(machineId))
        },
        90_000,
        'both messages reach the resumed agents',
        output,
      )
      expect(delivered().map((e) => e.nativeId)).toEqual([records(id)[0]?.nativeId])
      expect(existsSync(join(box, id + '.resumed'))).toBe(true)
      expect((await store.sessions.getSession(id))?.status).toBe('live')
    }
    expect(readFileSync(join(box, 'setup-ran'), 'utf8')).toBe('ran\n')
    expect(readFileSync(join(box, 'resume-ran'), 'utf8')).toBe('ran\n')
    expect(cloud.operations).toEqual(['sleep', 'wake'])
  } finally {
    supervisor?.close()
    for (const process of processes) await process.stop()
    await server.close()
    cloud.close()
  }
})
