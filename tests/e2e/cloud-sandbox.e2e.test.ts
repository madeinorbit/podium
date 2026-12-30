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
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { releaseFolderName, writeInstallReceipt } from '@podium/harness/inventory'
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
import { useOf as sandboxUse } from '../../apps/server/src/modules/cloud/end'
import { commandEndedContext } from '../../apps/server/src/modules/machine-commands'
import { heldLogin } from '../../apps/server/src/modules/machines/sandbox-login'
import { loginWaitOf } from '../../apps/server/src/modules/machines/sandbox-login-refs'
import { handoffThroughEffect } from '../../apps/server/src/modules/sessions/session-handoff-effect'
import { asSystemWrite } from '../../apps/server/src/plain-command-scope'
import { NO_LIFECYCLE } from '../../apps/server/src/store/types'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { type DaemonProcessHandle, startDaemonProcess } from './daemon-restart-harness'
import { FAKE_CLAUDE_SOURCE, FAKE_TERMINAL_SOURCE, PLAIN_SCREEN_SOURCE } from './delivery/fake-claude'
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

// The same terminal as Claude, with Codex's own login, resume argv and dated rollout.
// A hook identifies the thread. The recorded file is the one the process actually opens.
const CODEX_WITH_LOGIN = String.raw`
const fs = require('node:fs'), path = require('node:path')
const argv = process.argv.slice(2)
if (argv[0] === '--version') { console.log('codex-cli 0.180.0'); process.exit(0) }
const dir = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex')
const loggedIn = fs.existsSync(path.join(dir, 'auth.json'))
if (argv[0] === 'login') {
  console.log(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in')
  process.exit(loggedIn ? 0 : 1)
}
const id = process.env.PODIUM_SESSION_ID
if (!id || argv.includes('app-server') || argv.includes('models')) process.exit(1)
const nativeId = argv.includes('resume') ? argv[argv.indexOf('resume') + 3] : crypto.randomUUID()
const cwd = process.cwd()
const file = path.join(process.env.PODIUM_TEST_DELIVERY_DIR, id + '.jsonl')
const folder = path.join(dir, 'sessions', '2026', '12', '28')
fs.mkdirSync(folder, { recursive: true })
const transcriptPath = path.join(folder, 'rollout-2026-12-28T10-00-00-' + nativeId + '.jsonl')
const record = (entry) => fs.appendFileSync(file, JSON.stringify({ ...entry, nativeId, cwd, transcriptPath, loggedIn }) + '\n')
record({ t: 'boot' })
const fd = fs.openSync(transcriptPath, 'a')
function append(type, payload) {
  fs.writeSync(fd, JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n')
}
if (!argv.includes('resume')) append('session_meta', { id: nativeId, cwd, originator: 'codex_cli_rs' })
async function hook(event, prompt) {
  await fetch('http://127.0.0.1:' + process.env.PODIUM_TEST_DELIVERY_HOOK_PORT + '/hooks/' + id, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: nativeId, transcript_path: transcriptPath, cwd, hook_event_name: event, prompt }),
  })
  record({ t: 'hook', event })
}
async function submit(text) {
  const prompt = text.trim()
  if (!prompt) return
  record({ t: 'submit', prompt })
  await hook('UserPromptSubmit', prompt)
  append('event_msg', { type: 'user_message', message: prompt })
  append('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'ok' }] })
  append('event_msg', { type: 'task_complete', last_agent_message: 'ok' })
  await hook('Stop')
}
${PLAIN_SCREEN_SOURCE}
${FAKE_TERMINAL_SOURCE}
`

/** A machine's home with the fake agents on its PATH. */
function installAgent(home: string, managed = false): void {
  for (const folder of ['records', 'bin']) mkdirSync(join(home, folder), { recursive: true })
  for (const [command, contents] of [
    ['claude', CLAUDE_WITH_LOGIN + FAKE_CLAUDE_SOURCE],
    ['codex', CODEX_WITH_LOGIN],
  ] as const) {
    const harness = command === 'claude' ? 'claude-code' : 'codex'
    const version = command === 'claude' ? '2.1.999' : '0.180.0'
    // The sandbox image has only Podium's release. The daemon reads its receipt
    // and installs the copied login under homes/podium/<harness>.
    const root = managed
      ? join(home, 'state', 'harnesses', harness, releaseFolderName(1, version))
      : home
    mkdirSync(join(root, 'bin'), { recursive: true })
    const script = join(root, `fake-${command}.cjs`)
    writeFileSync(script, contents)
    writeFileSync(
      join(root, 'bin', command),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
      { mode: 0o755 },
    )
    if (managed)
      writeInstallReceipt(root, {
        format: 1,
        harness,
        version,
        executable: `bin/${command}`,
        integrity: { kind: 'none', reason: 'test fixture' },
        source: 'https://downloads.example.com/fixture',
        installedAt: new Date().toISOString(),
      })
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

const bodyOf = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** The control plane's surface Podium uses, with one runtime per sandbox. */
async function fakeControlPlane() {
  const operations: string[] = []
  const creates: Record<string, unknown>[] = []
  const at = new Date().toISOString()
  const guests = new Map<
    string,
    {
      state: { value: string }
      operation: { id: string; runtimeId: string; kind: string; error: null; createdAt: string }
      body: Record<string, unknown>
    }
  >()
  const state = { value: 'provisioning' }
  const runtime = (id: string) => {
    const guest = guests.get(id)
    if (!guest) throw new Error('unknown guest')
    const { state, operation, body } = guest
    return {
      id,
      tenantId: body.tenantId,
      ownerId: body.ownerId,
      podiumMachineId: body.podiumMachineId,
      size: body.size,
      provider: 'cloudkin',
      imageVersion: '1',
      state: state.value,
      failure: null,
      operation: { ...operation, status: 'running', finishedAt: null },
      createdAt: at,
    }
  }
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
      const id = 'rt-' + creates.length
      guests.set(id, {
        body,
        state: creates.length === 1 ? state : { value: 'provisioning' },
        operation: { id: 'op-1', runtimeId: id, kind: 'create', error: null, createdAt: at },
      })
      return answer(202, { runtime: runtime(id), operation: runtime(id).operation })
    }
    const id = request.url?.split('/')[3] ?? ''
    const guest = guests.get(id)
    if (guest && request.method === 'POST' && request.url?.endsWith('/operations')) {
      const { operation, state } = guest
      operation.kind = String(body.kind)
      operations.push(operation.kind)
      operation.id = `op-${operations.length + 1}`
      state.value = operation.kind === 'sleep' ? 'sleeping' : 'waking'
      return answer(202, { runtime: runtime(id), operation: runtime(id).operation })
    }
    if (request.method === 'GET' && request.url?.startsWith('/v1/runtimes?'))
      return answer(200, { runtimes: Array.from(guests.keys(), runtime) })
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
    awake: (id: string) => {
      const guest = guests.get(id)
      if (guest) guest.state.value = 'awake'
    },
    close: () => server.close(),
  }
}

// The server reads its control plane once per process: a second try would find the first one's.
it('starts, sleeps and wakes a sandbox, then moves Claude and Codex to Cloud and back', {
  retry: 0,
  timeout: 720_000,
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
  saveConfig({ mode: 'all-in-one', features: { 'session-handoff': true } })
  const server = await startServer({ port, syncChild: 'off', backgroundWorker: 'inline' })
  const { sessionStore: store, live, services } = server.registry
  const processes: DaemonProcessHandle[] = []
  const supervisors: ReturnType<typeof createMachineSupervisorConnection>[] = []
  const runRoot = mkdtempSync(join(harness.base, 'cloud-'))
  const box = join(runRoot, 'box')
  const records = (
    sessionId: string,
    machineHome = box,
  ): Array<{
    transcriptPath?: string
    loggedIn?: boolean
    t: string
    nativeId: string
    event?: string
    prompt?: string
    cwd?: string
  }> => {
    const path = join(machineHome, 'records', `${sessionId}.jsonl`)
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
    writeFileSync(join(seed, 'history.txt'), 'old blob\n')
    git(seed, 'add', '.')
    git(seed, 'commit', '-q', '-m', 'old')
    git(seed, 'rm', '-q', 'history.txt')
    git(seed, 'commit', '-q', '-m', 'current')
    execFileSync('git', ['clone', '-q', '--bare', seed, bare])
    git(bare, 'config', 'uploadpack.allowFilter', 'true')
    const laptop = store.hostMachine?.id as MachineId
    const admin = (await store.users.activeAdminIds()).values().next().value
    if (admin === undefined) throw new Error('no admin')
    await live.machines.changeAssignment(laptop, { server: true, agentExecution: true }, 'e2e')
    await store.machines.setMachineOwner(laptop, admin)
    const home = join(runRoot, 'laptop')
    const checkout = join(home, 'shared')
    mkdirSync(home)
    execFileSync('git', ['clone', '-q', bare, checkout])
    git(checkout, 'config', 'user.name', 'Test')
    git(checkout, 'config', 'user.email', 'person@example.com')
    git(checkout, 'remote', 'set-url', 'origin', ORIGIN)
    await store.repos.addRepo(checkout, laptop, ORIGIN)
    const repoId = await store.repos.resolveRepoIdForPath(checkout, laptop)
    const allow = async () => {}
    await store.secrets.setProjectValue(repoId, null, 'BUILD_CHANNEL', 'shared', allow)
    await store.secrets.setProjectValue(repoId, admin, 'BUILD_CHANNEL', 'internal', allow)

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
    const fakeToken =
      'test.' +
      Buffer.from(
        JSON.stringify({ email: 'person@example.com', exp: Math.floor(Date.now() / 1000) + 36000 }),
      ).toString('base64url') +
      '.fake'
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'test',
          access_token: fakeToken,
          id_token: fakeToken,
          refresh_token: REFRESH,
        },
        last_refresh: new Date().toISOString(),
      }),
    )
    const laptopHooks = await freePort()
    processes.push(
      await startDaemonProcess({
        dir: join(home, 'process'),
        inheritEnv: false,
        env: {
          ...harness.env,
          HOME: home,
          PODIUM_TEST_DELIVERY_DIR: join(home, 'records'),
          PODIUM_TEST_DELIVERY_HOOK_PORT: String(laptopHooks),
          PODIUM_TEST_DELIVERY_HOME: home,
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
        laptopLogin = reported?.state ?? 'waiting'
        return reported?.state === 'in' && reported.identity !== undefined
      },
      60_000,
      'the laptop reports its login',
      () => laptopLogin,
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
    const enroll = async (machineId: MachineId, box: string, runtimeRef: string) => {
      const state = join(box, 'state')
      installAgent(box, true)
      // The origin's address leads to the local bare repository.
      writeFileSync(
        join(box, '.gitconfig'),
        `[url "file://${bare}"]\n\tinsteadOf = ${ORIGIN}\n[user]\n\tname = Test\n\temail = person@example.com\n`,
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
          runtimeRef,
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
      const supervisor = createMachineSupervisorConnection({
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
      supervisors.push(supervisor)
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
            PODIUM_HOST_SOCKET_DIR: join(runRoot, runtimeRef),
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
      cloud.awake(runtimeRef)
      const ended = await fetch(`${serverHttp}/internal/cloud-machines/operation-ended`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${CALLBACK_TOKEN}` },
        body: JSON.stringify({
          workspaceId: store.workspaceId,
          runtimeRef,
          operationId: 'op-1',
          kind: 'create',
          status: 'succeeded',
          state: 'awake',
          failure: null,
        }),
      })
      expect(ended.status).toBe(204)
    }
    await enroll(machineId, box, 'rt-1')

    // ---- the code, the login, the worktree, the agent with its prompt ----
    const output = () => seen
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
    const daemon = processes.at(-1)
    if (!daemon) throw new Error('missing sandbox daemon')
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

    // A person's running session, first to a brand new sandbox, then home.
    // These are the same effect and the same two independent daemons as a menu move.
    const departed: MachineId[] = []
    for (const agentKind of ['claude-code', 'codex'] as const) {
      const branch = 'issue/move-' + agentKind
      const path = join(checkout, '.worktrees', 'move-' + agentKind)
      git(checkout, 'worktree', 'add', '-q', '-b', branch, path)
      const writer = server.registry.issues.reports.store.serverWriter
      const issue = await server.registry.issues.crud.create(writer, {
        repoPath: checkout,
        machineId: laptop,
        title: 'Move ' + agentKind,
        startNow: false,
      })
      await server.registry.issues.crud.update(writer, issue.id, {
        worktreePath: path,
        branch,
        stage: 'in_progress',
      })
      const { sessionId: id } = await live.sessions.createSession({
        ownerUserId: admin,
        agentKind,
        requestTerminalDriver: true,
        cwd: path,
        machineId: laptop,
        issueId: issue.id,
      })
      const runtimeRef = `rt-${cloud.creates.length + 1}`
      const guest = join(runRoot, `${runtimeRef}-home`)
      const describeMove = async () => {
        const row = await store.sessions.getSession(id)
        const move = await store.machineMoves.openOf(id)
        seen = JSON.stringify({
          agentKind,
          status: row?.status,
          wait: row?.startWaitsOn,
          resume: !!row?.resumeValue,
          move: move?.step,
          failure: row?.spawnFailure,
          laptop: records(id, home).map((r) => r.event ?? r.t),
          sandbox: records(id, guest).map((r) => r.event ?? r.t),
        })
        return row
      }
      const boots = (dir: string) => records(id, dir).filter((r) => r.t === 'boot')
      const expectedChat: string[] = []
      const turn = async (dir: string, marker: string) => {
        const stops = () => records(id, dir).filter((r) => r.event === 'Stop').length
        const before = stops()
        await send(id, marker)
        await waitFor(
          async () => !!(await describeMove())?.resumeValue && stops() > before,
          30_000,
          agentKind + ' saved its turn',
          () => seen,
        )
        expectedChat.push(marker, 'ok')
        const chat = async () =>
          (await store.chatItems.newest(id, 50)).items
            .filter(({ item }) => item.role === 'user' || item.role === 'assistant')
            .map(({ item }) => item.text)
        await waitFor(
          async () => {
            const lines = await chat()
            seen = JSON.stringify({ lines, expectedChat })
            return lines.length >= expectedChat.length
          },
          20_000,
          agentKind + ' stored the whole conversation',
          () => seen,
        )
        expect(await chat()).toEqual(expectedChat)
      }
      const changes = (cwd: string, marker: string) => {
        writeFileSync(join(cwd, marker), 'committed here\n')
        git(cwd, 'add', marker)
        git(
          cwd,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=person@example.com',
          'commit',
          '-q',
          '-m',
          marker,
        )
        writeFileSync(join(cwd, 'README.md'), marker)
        writeFileSync(join(cwd, 'draft'), marker)
        return git(cwd, 'rev-parse', 'HEAD')
      }
      const landed = async (
        dir: string,
        machineId: MachineId,
        count: number,
        tip: string,
        marker: string,
      ) => {
        await waitFor(
          async () => {
            const row = await describeMove()
            return (
              row?.machineId === machineId && row.status === 'live' && boots(dir).length >= count
            )
          },
          60_000,
          agentKind + ' resumed after the move',
          () => seen,
        )
        const boot = boots(dir).at(-1)
        if (!boot?.transcriptPath || !boot.cwd) throw new Error('missing agent boot')
        expect(boot.nativeId).toBe(nativeId)
        if (agentKind === 'codex') expect(boot.loggedIn).toBe(true)
        expect((await store.sessions.getSession(id))?.resumeValue).toBe(nativeId)
        expect(await store.issues.getIssue(issue.id)).toMatchObject({
          machineId,
          branch,
          worktreePath: boot.cwd,
        })
        expect(git(boot.cwd, 'branch', '--show-current')).toBe(branch)
        expect(git(boot.cwd, 'rev-parse', 'HEAD')).toBe(tip)
        expect(readFileSync(join(boot.cwd, 'README.md'), 'utf8')).toBe(marker)
        expect(readFileSync(join(boot.cwd, 'draft'), 'utf8')).toBe(marker)
        expect(git(boot.cwd, 'status', '--porcelain')).toContain('?? draft')
        expect(readFileSync(boot.transcriptPath, 'utf8')).toContain(marker)
        return { cwd: boot.cwd, transcript: boot.transcriptPath }
      }
      await waitFor(
        async () => (await describeMove())?.status === 'live' && boots(home).length > 0,
        40_000,
        agentKind + ' running on laptop',
        () => seen,
      )
      await turn(home, 'laptop-marker')
      const before = await describeMove()
      const nativeId = before?.resumeValue
      // An earlier failed start may predate any explicit lifecycle request.
      const revision = (before?.lifecycle ?? NO_LIFECYCLE).revision
      await asSystemWrite(async () =>
        commandEndedContext(store)
          .ledger.writes.system('sessions.lifecycle')
          .commit({
            write: async (scope) =>
              await store.sessions.updateColumns(
                scope,
                id,
                { lifecycleFailure: JSON.stringify({ revision, reason: 'earlier start failed' }) },
                { revision },
              ),
          }),
      )
      expect((await store.sessions.getSession(id))?.lifecycle?.failure).toBeTruthy()
      const firstTip = changes(path, 'laptop-marker')
      const principal = userCommandPrincipal(store.workspaceId, admin, 'admin')
      let failure: unknown
      const moving = handoffThroughEffect(services, principal, {
        sessionId: id,
        machineId: CLOUD_PLACE,
      }).catch((error: unknown) => {
        failure = error
      })
      let target: MachineId | undefined
      await waitFor(
        async () => {
          if (failure) return true
          const row = await describeMove()
          target = row?.handoffTargetMachineId ?? undefined
          return !!target && (await store.cloudMachines.get(target))?.runtimeRef === runtimeRef
        },
        45_000,
        'a sandbox was made for the move',
        () => seen,
      )
      if (failure) throw failure
      if (!target) throw new Error('no target sandbox')
      expect(await store.cloudMachines.get(target)).toMatchObject({
        madeForIssueId: issue.id,
        purpose: 'sandbox',
      })
      await enroll(target, guest, runtimeRef)
      const result = await moving
      if (failure) throw failure
      expect(result?.ok).toBe(true)
      const away = await landed(guest, target, 1, firstTip, 'laptop-marker')
      expect(away.transcript).toContain('/homes/podium/' + agentKind + '/')
      expect(await heldLogin(store, target, agentKind)).toMatchObject({
        copiedAt: expect.any(Number),
      })
      const config = away.transcript.split(agentKind === 'codex' ? '/sessions/' : '/projects/')[0]
      if (!config) throw new Error('missing config folder')
      const auth = readFileSync(
        join(config, agentKind === 'codex' ? 'auth.json' : '.credentials.json'),
        'utf8',
      )
      expect(auth.includes(REFRESH)).toBe(false)
      expect(auth.includes(agentKind === 'codex' ? fakeToken : ACCESS)).toBe(true)
      expect(git(away.cwd, 'config', 'remote.origin.partialclonefilter')).toBe('blob:none')
      expect(git(away.cwd, 'rev-list', '--objects', '--all', '--missing=print')).toMatch(/^\?/m)
      await turn(guest, 'sandbox-marker')
      expect((await store.sessions.getSession(id))?.lifecycle?.failure ?? null).toBeNull()
      const nextTip = changes(away.cwd, 'sandbox-marker')
      await handoffThroughEffect(services, principal, { sessionId: id, machineId: laptop })
      const back = await landed(home, laptop, 2, nextTip, 'sandbox-marker')
      await turn(home, 'back-marker')
      expect(back.cwd).toBe(path)
      expect(readFileSync(back.transcript, 'utf8')).toContain('laptop-marker')
      expect(await sandboxUse(store, target)).toEqual({ empty: true, tasks: [], sessions: [] })
      departed.push(target)
    }

    // ---- drafts: no worktree and no branch, in the project folder itself (POD-9482) ----
    {
      const principal = userCommandPrincipal(store.workspaceId, admin, 'admin')
      /** A person's project folder: what a move must never change. */
      const folder = () =>
        ['symbolic-ref HEAD', 'rev-parse HEAD', 'diff', 'diff --cached']
          .map((args) => git(checkout, ...args.split(' ')))
          .join('\n')
      const draft = async () => {
        const { sessionId: id } = await live.sessions.createSession({
          ownerUserId: admin,
          agentKind: 'claude-code',
          requestTerminalDriver: true,
          cwd: checkout,
          machineId: laptop,
        })
        const see = async () => {
          const row = await store.sessions.getSession(id)
          const { status, cwd, startWaitsOn, spawnFailure } = row ?? {}
          seen = JSON.stringify({ status, cwd, startWaitsOn, spawnFailure })
          return row
        }
        const say = async (dir: string, text: string) => {
          const stops = () => records(id, dir).filter((r) => r.event === 'Stop').length
          const before = stops()
          await send(id, text)
          await waitFor(async () => !!(await see()) && stops() > before, 40_000, text, output)
        }
        /** The agent goes on in `dir`, with the same conversation; its boot there. */
        const landed = async (dir: string, machineId: MachineId, marker: string) => {
          await waitFor(
            async () => {
              const row = await see()
              const boot = records(id, dir).findLast((r) => r.t === 'boot')
              return (
                row?.machineId === machineId && row.status === 'live' && boot?.cwd === row.cwd
              )
            },
            60_000,
            'the draft resumed after ' + marker,
            output,
          )
          const boot = records(id, dir).findLast((r) => r.t === 'boot')
          if (!boot?.cwd || !boot.transcriptPath) throw new Error('missing agent boot')
          expect(boot.nativeId).toBe((await store.sessions.getSession(id))?.resumeValue)
          expect(readFileSync(boot.transcriptPath, 'utf8')).toContain(marker)
          const row = await store.sessions.getSession(id)
          const task = await store.issues.getIssue(row?.issueId ?? '')
          expect(task).toMatchObject({ draft: true, machineId })
          return { cwd: boot.cwd, task }
        }
        const toCloud = async (marker: string) => {
          const runtimeRef = `rt-${cloud.creates.length + 1}`
          const guest = join(runRoot, `${runtimeRef}-home`)
          let failure: unknown
          const moving = handoffThroughEffect(services, principal, {
            sessionId: id,
            machineId: CLOUD_PLACE,
          }).catch((error: unknown) => {
            failure = error
          })
          let target: MachineId | undefined
          await waitFor(
            async () => {
              if (failure) throw failure
              target = (await see())?.handoffTargetMachineId ?? undefined
              return !!target && (await store.cloudMachines.get(target))?.runtimeRef === runtimeRef
            },
            45_000,
            'a sandbox was made for the draft',
            output,
          )
          await enroll(target as MachineId, guest, runtimeRef)
          const result = await moving
          if (failure) throw failure
          return { guest, result, ...(await landed(guest, target as MachineId, marker)) }
        }
        const toLaptop = async (marker: string) => {
          const left = (await see())?.machineId
          if (left) departed.push(left)
          const result = await handoffThroughEffect(services, principal, {
            sessionId: id,
            machineId: laptop,
          })
          return { result, ...(await landed(home, laptop, marker)) }
        }
        await waitFor(
          async () => (await see())?.status === 'live' && records(id, home).length > 0,
          40_000,
          'the draft runs on the laptop',
          output,
        )
        return { id, say, toCloud, toLaptop }
      }
      const asItWas = folder()

      // Nothing of its own: from project folder to project folder, both ways.
      const clean = await draft()
      await clean.say(home, 'draft-laptop')
      const out = await clean.toCloud('draft-laptop')
      expect(out.result?.notice).toBeUndefined()
      expect(out.task).toMatchObject({ worktreePath: null, repoPath: out.cwd })
      expect(git(out.cwd, 'branch', '--show-current')).toBe('main')
      await clean.say(out.guest, 'draft-cloud')
      const home1 = await clean.toLaptop('draft-cloud')
      expect(home1).toMatchObject({ cwd: checkout, task: { worktreePath: null } })
      expect(folder()).toBe(asItWas)

      // Work made in the sandbox comes home in a worktree with a branch of its own.
      const away = await clean.toCloud('draft-cloud')
      writeFileSync(join(away.cwd, 'made.txt'), 'made in the cloud\n')
      git(away.cwd, 'add', 'made.txt')
      git(away.cwd, 'config', 'user.name', 'Test')
      git(away.cwd, 'config', 'user.email', 'person@example.com')
      git(away.cwd, 'commit', '-q', '-m', 'made in the cloud')
      writeFileSync(join(away.cwd, 'README.md'), 'not committed\n')
      const tip = git(away.cwd, 'rev-parse', 'HEAD')
      await clean.say(away.guest, 'draft-work')
      const back = await clean.toLaptop('draft-work')
      expect(back.cwd.startsWith(join(checkout, '.worktrees'))).toBe(true)
      expect(back.task).toMatchObject({ worktreePath: back.cwd, repoPath: checkout })
      expect(back.task?.branch).toMatch(/^issue\//)
      expect(git(back.cwd, 'branch', '--show-current')).toBe(back.task?.branch)
      expect(git(back.cwd, 'rev-parse', 'HEAD')).toBe(tip)
      expect(readFileSync(join(back.cwd, 'README.md'), 'utf8')).toBe('not committed\n')
      expect(back.result.notice).toContain(back.task?.branch as string)
      expect(folder()).toBe(asItWas)

      // From the laptop only what this agent wrote goes along; the person is told of the rest.
      const mine = await draft()
      await mine.say(home, 'draft-mine')
      writeFileSync(join(checkout, 'by-agent.txt'), 'by the agent\n')
      writeFileSync(join(checkout, 'private.txt'), 'by the person\n')
      const chat = records(mine.id, home).find((r) => r.t === 'boot')?.transcriptPath
      appendFileSync(
        chat as string,
        `${JSON.stringify({
          type: 'assistant',
          uuid: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'Write',
                input: { file_path: join(checkout, 'by-agent.txt'), content: 'by the agent\n' },
              },
            ],
          },
        })}\n`,
      )
      const sent = await mine.toCloud('draft-mine')
      expect(readFileSync(join(sent.cwd, 'by-agent.txt'), 'utf8')).toBe('by the agent\n')
      expect(existsSync(join(sent.cwd, 'private.txt'))).toBe(false)
      expect(sent.task).toMatchObject({ worktreePath: sent.cwd })
      expect(sent.result?.notice).toMatch(/1 uncommitted file stayed on .*: private\.txt\./)
      expect(readFileSync(join(checkout, 'by-agent.txt'), 'utf8')).toBe('by the agent\n')
      expect(folder()).toBe(asItWas)
    }
    for (const id of departed) {
      await waitFor(
        async () => {
          const row = await store.cloudMachines.get(id)
          seen = JSON.stringify({
            desired: row?.powerDesired,
            observed: row?.powerObserved,
            scheduled: !!row?.deleteAt,
            failure: row?.failureCode,
            operation: row?.operationKind,
            busy: await store.machineCommands.hasOpen(id),
          })
          return row?.powerDesired === 'deleted'
        },
        30_000,
        'the empty sandbox is retiring',
        () => seen,
      )
    }
  } finally {
    for (const supervisor of supervisors) supervisor.close()
    for (const process of processes) await process.stop()
    await server.close()
    cloud.close()
  }
})
