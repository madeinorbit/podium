import { prepareSetupEnrollment } from '@podium/runtime/setup-enrollment'
import { installSecretsAt, readOrCreateUpdateSigningKey } from '@podium/runtime/update-signing-key'
import { completePreauthorizedSetup } from '../apps/server/src/setup-enrollment'
import { legacyAbducoBin } from '../packages/pty/src/legacy-abduco-fixture'
/**
 * Process-level acceptance proof for independent Podium instances.
 * Starts two real all-in-one runtimes and exercises their public CLI and APIs.
 *
 * Run: bun test --conditions=@podium/source ./scripts/multi-instance-runtime.integration.bun.test.ts
 */
import './legacy-cli-update.integration.bun.test'
import './legacy-daemon-rollback.integration.bun.test'
import { afterAll, describe, expect, it } from 'bun:test'
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir, userInfo } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId, asSessionId, asUserId } from '@podium/model'
import {
  abducoSocketPath,
  createDurableProcess,
  hostHasSession,
  hostSocketPath,
  killAbducoSession,
  killHostSession,
  resolveHostBin,
  spawnHostAgent,
} from '@podium/process/durable'
import type { UpdateGrantMessage } from '@podium/protocol'
import {
  Operation,
  ReleaseProposal,
  SERVER_MOVE_CAPABILITY,
  TRPC_REQUEST_HEADERS,
} from '@podium/protocol'
import { readDaemonHealth } from '@podium/runtime/daemon-health'
import { earliestAdminMember } from '@podium/runtime/earliest-admin'
import { fleetLogFile } from '@podium/runtime/forwarded-log-files'
import {
  abducoSocketPathname,
  applyInstanceRuntimeEnv,
  durableSessionLabel,
  ensureInstanceStateIdentity,
  instanceSocketRuntimeDir,
  LINUX_UNIX_SOCKET_PATH_BYTES,
} from '@podium/runtime/instance'
import { encodeJoin } from '@podium/runtime/join'
import { updateFingerprint } from '@podium/runtime/machine-update'
import { readParentResult, writeParentRequest } from '@podium/runtime/parent-control'
import { saveCachedSessionToken } from '@podium/runtime/session-token'
import { openDatabase } from '@podium/runtime/sqlite'
import { longestDurableLabelFor, unixSocketPathFits } from '@podium/runtime/unix-socket'
import { serverControlSocketPath } from '@podium/runtime/user-socket'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import {
  buildBundlesDir,
  mintBuildId,
  prepareBuildRecordDir,
  readBuildRecord,
  writeBuildRecord,
} from '../apps/server/src/modules/updates/build-record'
import {
  devBundleFileName,
  devBundleKeyFingerprint,
  developmentPlatformTarget,
} from '../apps/server/src/modules/updates/dev-bundle'
import type { WaveMachine } from '../apps/server/src/modules/updates/wave'
import type { AppRouter } from '../apps/server/src/router'
import { openTestStore } from '../apps/server/src/test-support/open-test-store'
import {
  cookieOf,
  httpsFacts,
  openTestIdentity,
} from '../apps/server/src/test-support/test-identity'
import { updatesWithTargets } from '../apps/server/src/test-support/updates-service'
import {
  MachineUpdateExecutor,
  readMachineUpdateJournal,
} from '../packages/runtime/src/machine-update'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'scripts', 'cli.ts')
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'podium-multi-instance-'))
const RUNTIME_BIN = join(TEST_ROOT, 'bin')
mkdirSync(RUNTIME_BIN)
const git = Bun.which('git')
if (git) symlinkSync(git, join(RUNTIME_BIN, 'git'))

interface InstanceSpec {
  id: 'default' | 'blue'
  stateDir: string
  agentHome: string
  webDir: string
  port: number
  hookPort: number
  relayPort: number
}
interface RunningInstance extends InstanceSpec {
  child: ChildProcess
  output(): string
}
const running: RunningInstance[] = []
const packagedClis = new Map<string, string>()
const packagedSpecs: Array<{ executable: string; spec: InstanceSpec }> = []
let packagedSource: RunningInstance | undefined
const ownerCookies = new Map<string, string>()
const memberCookies = new Map<string, string>()

/** Setup files are instance-bound, just as the launched child is. */
function prepareInstanceSetup(spec: InstanceSpec, agentExecution = true) {
  const previous = process.env.PODIUM_INSTANCE
  process.env.PODIUM_INSTANCE = spec.id
  try {
    return prepareSetupEnrollment(agentExecution, true, spec.stateDir)
  } finally {
    if (previous === undefined) delete process.env.PODIUM_INSTANCE
    else process.env.PODIUM_INSTANCE = previous
  }
}

const allocatedPorts = new Set<number>()
const freePort = (): number => {
  while (true) {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('reserved'),
    })
    const port = server.port
    server.stop(true)
    // Throw rather than `continue`: a listening socket that reports no port is a
    // broken assumption, and retrying it would spin this loop forever.
    if (port === undefined) throw new Error('Bun.serve reported no port for a bound socket')
    if (!allocatedPorts.has(port)) {
      allocatedPorts.add(port)
      return port
    }
  }
}

function makeSpec(id: InstanceSpec['id'], rootTag: string = id): InstanceSpec {
  const webDir = join(TEST_ROOT, `${rootTag}-web`)
  const agentHome = join(TEST_ROOT, `${rootTag}-agent-home`)
  mkdirSync(webDir, { recursive: true })
  mkdirSync(agentHome, { recursive: true })
  return {
    id,
    stateDir: join(TEST_ROOT, `${rootTag}-state`),
    agentHome,
    webDir,
    port: freePort(),
    hookPort: freePort(),
    relayPort: freePort(),
  }
}

/** Seeding helpers run in the test process instead of a child, so give them the child's state identity. */
async function withInstanceStateEnv<T>(spec: InstanceSpec, fn: () => T | Promise<T>): Promise<T> {
  const keys = ['PODIUM_INSTANCE', 'PODIUM_STATE_DIR', 'PODIUM_VAULT_KEY_FILE'] as const
  const previous = new Map(keys.map((key) => [key, process.env[key]]))
  process.env.PODIUM_INSTANCE = spec.id
  process.env.PODIUM_STATE_DIR = spec.stateDir
  process.env.PODIUM_VAULT_KEY_FILE = vaultKeyFileOf(spec)
  try {
    return await fn()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const vaultKeyFileOf = (spec: InstanceSpec): string => `${spec.stateDir}.vault.key`

async function seedNamedState(spec: InstanceSpec): Promise<void> {
  await withInstanceStateEnv(spec, async () => {
    mkdirSync(spec.stateDir, { recursive: true })
    const path = join(spec.stateDir, 'podium.db')
    // Explicit setup commits before a second member is added. Leave confirmation
    // pending so the real first boot also proves recovery after a lost setup reply.
    const machineId = '00000000-0000-4000-8000-000000000734'
    writeFileSync(join(spec.stateDir, 'machine.id'), machineId)
    const request = prepareInstanceSetup(spec)
    const store = await openTestStore(path, asMachineId(machineId))
    const installation = await store.secrets.installationIdentity()
    readOrCreateUpdateSigningKey(spec.stateDir, {
      allowCreate: true,
      secrets: installSecretsAt(vaultKeyFileOf(spec)),
    })
    try {
      const identity = await openTestIdentity(store)
      await completePreauthorizedSetup(
        store,
        identity.credentials,
        installation.installationId,
        request,
      )
      const owner = (await store.users.list()).find((member) => member.role === 'admin')
      if (!owner) throw new Error('configured instance has no owner')
      await identity.credentials.setEmail(asUserId(owner.id), 'owner@example.test')
      await identity.credentials.setPassword(asUserId(owner.id), 'instance-owner-password')
      // These real servers are reached over loopback HTTP. Mint the loopback
      // cookie variant rather than an HTTPS-only cookie the listener cannot read.
      const facts = { ...httpsFacts(), scheme: 'http' as const, sameMachine: true }
      const ownerSignIn = await identity.signIn(
        { email: 'owner@example.test', password: 'instance-owner-password' },
        facts,
      )
      const ownerCookie = cookieOf(ownerSignIn)
      ownerCookies.set(spec.stateDir, ownerCookie)
      saveCachedSessionToken(
        {
          token: decodeURIComponent(ownerCookie.slice(ownerCookie.indexOf('=') + 1)),
          expiresAt: ownerSignIn.expiresAt.toISOString(),
        },
        spec.stateDir,
      )
      await identity.addMember({
        name: 'Member',
        email: 'member@example.test',
        password: 'instance-member-password',
      })
      memberCookies.set(
        spec.stateDir,
        cookieOf(
          await identity.signIn(
            { email: 'member@example.test', password: 'instance-member-password' },
            facts,
          ),
        ),
      )
    } finally {
      await store.close()
    }
  })
}

function instanceEnv(
  spec: InstanceSpec,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'PODIUM_AGENT_RELAY',
    'PODIUM_ISSUE_RELAY',
    'PODIUM_SESSION_ID',
    'PODIUM_SESSION_INSTANCE',
    'PODIUM_HOME',
    'PODIUM_UNDER_PARENT',
    'PODIUM_SUPERVISOR_MACHINE_ID',
    'PODIUM_SUPERVISOR_MACHINE_TOKEN',
    'PODIUM_SUPERVISOR_UPDATE_PUBKEY',
    'PODIUM_SUPERVISOR_SERVICE_ASSIGNMENT',
    'PODIUM_PARENT_GENERATION',
    // Packaged isolation cases must not inherit the hosting dev publisher opt-in.
    'PODIUM_DEV_SOURCE_ROOT',
    'PODIUM_DEV_ARTIFACT_BASE_URL',
    'NOTIFY_SOCKET',
    'ABDUCO_SOCKET_DIR',
  ])
    delete env[key]
  Object.assign(env, {
    PODIUM_INSTANCE: spec.id,
    PODIUM_UPDATE_FEED_POLLING: 'off',
    PODIUM_STATE_DIR: spec.stateDir,
    // Its own vault key, as a separate machine has: a server move deletes the source's key
    // when it commits, which must not take the target's with it.
    PODIUM_VAULT_KEY_FILE: vaultKeyFileOf(spec),
    PODIUM_AGENT_HOME: spec.agentHome,
    PODIUM_WEB_DIR: spec.webDir,
    PODIUM_PORT: String(spec.port),
    PODIUM_HOOK_PORT: String(spec.hookPort),
    PODIUM_AGENT_RELAY_PORT: String(spec.relayPort),
    PODIUM_HOST: '127.0.0.1',
    PODIUM_NO_RELAY: '1',
    PODIUM_ABDUCO: join(TEST_ROOT, 'missing-abduco'),
    PODIUM_NO_SCOPE: '1',
    PODIUM_PTY_BACKEND: 'bun-terminal',
    PATH: RUNTIME_BIN,
    SHELL: '/bin/bash',
  })
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

/** Compile the real packaged entry into a fresh output, independent of dist-bun artifacts. */
function buildPackagedCli(
  version = '9.9.9',
  options: { entrypoint?: string; sourceSha?: string } = {},
): string {
  const cached = packagedClis.get(version)
  if (cached) return cached
  const buildRoot = join(TEST_ROOT, `compiled-cli-build-${version}`)
  mkdirSync(buildRoot, { recursive: true })
  const entry = relative(ROOT, options.entrypoint ?? join(ROOT, 'scripts', 'cli-compiled.ts'))
  const executable = join(buildRoot, 'podium-cli')
  execFileSync(
    process.execPath,
    [
      'build',
      '--compile',
      '--conditions=@podium/source',
      '--define',
      `process.env.PODIUM_APP_VERSION=${JSON.stringify(version)}`,
      ...(options.entrypoint ? ['--define', 'process.env.NODE_ENV="production"'] : []),
      ...(options.sourceSha
        ? ['--define', `process.env.PODIUM_SOURCE_SHA=${JSON.stringify(options.sourceSha)}`]
        : []),
      entry,
      join('apps', 'daemon', 'src', 'discovery-worker.ts'),
      join('apps', 'server', 'src', 'sync-worker', 'sync-worker.ts'),
      join('apps', 'server', 'src', 'store', 'legacy-plaintext-worker.ts'),
      '--outfile',
      executable,
    ],
    { cwd: ROOT, stdio: 'pipe' },
  )
  packagedClis.set(version, executable)
  return executable
}

function startInstance(
  spec: InstanceSpec,
  overrides: Record<string, string | undefined> = {},
): RunningInstance {
  // This lane proves independent configured deployments, not first-run setup.
  // Say so explicitly now that an unconfigured process intentionally withholds
  // the operator data plane.
  mkdirSync(spec.stateDir, { recursive: true })
  prepareInstanceSetup(spec)
  const configFile = join(spec.stateDir, 'config.json')
  const existingConfig = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
  writeFileSync(configFile, JSON.stringify({ ...existingConfig, mode: 'all-in-one' }))
  const child = spawn(
    process.execPath,
    ['--conditions=@podium/source', CLI, '--instance', spec.id, 'parent', '--takeover'],
    { cwd: ROOT, env: instanceEnv(spec, overrides), stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let output = ''
  child.stdout?.on('data', (chunk) => {
    output += String(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    output += String(chunk)
  })
  child.once('exit', (code, signal) => {
    if (code && code !== 0) console.error(`${spec.id} exited ${code}/${signal}: ${output}`)
  })
  const result = { ...spec, child, output: () => output }
  running.push(result)
  return result
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      const diagnostics = [
        ...running.map((instance) => {
          const childLogs = ['server', 'daemon'].map((role) => {
            const path = join(instance.stateDir, 'logs', `${role}.log`)
            return `${role} stdout/stderr:\n${existsSync(path) ? readFileSync(path, 'utf8').slice(-16_384) : '(missing)'}`
          })
          return `${instance.id} pid=${instance.child.pid}:\n${instance.output()}\n${childLogs.join('\n')}`
        }),
        ...packagedSpecs.map(
          ({ spec }) => `packaged ${spec.id} ${spec.stateDir}:\n${packagedDiagnostics(spec)}`,
        ),
      ].join('\n')
      throw new Error(`timed out waiting for ${label}\n${diagnostics}`)
    }
    await Bun.sleep(50)
  }
}

async function version(spec: InstanceSpec): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${spec.port}/version`)
    return response.ok ? ((await response.json()) as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}
/** The process counters, which only the server's local control socket answers. */
async function localVersion(spec: InstanceSpec): Promise<Record<string, unknown>> {
  const response = await fetch('http://localhost/v1/version', {
    unix: serverControlSocketPath({ root: spec.stateDir, instanceId: spec.id }),
  } as RequestInit)
  if (!response.ok) throw new Error(`control socket /v1/version answered ${response.status}`)
  return (await response.json()) as Record<string, unknown>
}
async function endpointIsListening(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/`)).status === 404
  } catch {
    return false
  }
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}
async function runCli(
  spec: InstanceSpec,
  args: string[],
  overrides: Record<string, string | undefined> = {},
): Promise<CliResult> {
  const child = spawn(
    process.execPath,
    ['--conditions=@podium/source', CLI, '--instance', spec.id, ...args],
    { cwd: ROOT, env: instanceEnv(spec, overrides), stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const code = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`CLI timed out: ${args.join(' ')}`))
    }, 20_000)
    child.once('error', reject)
    child.once('exit', (value) => {
      clearTimeout(timeout)
      resolve(value ?? 1)
    })
  })
  return { code, stdout, stderr }
}

async function runPackagedCli(
  executable: string,
  spec: InstanceSpec,
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<CliResult> {
  const child = spawn(executable, args, {
    // A packaged executable must not depend on being launched from the checkout.
    cwd: TEST_ROOT,
    env: instanceEnv(spec, { PODIUM_APP_VERSION: undefined, ...envOverrides }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk) => {
    stdout += String(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const code = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`packaged CLI timed out: ${args.join(' ')}`))
    }, 90_000)
    child.once('error', reject)
    child.once('exit', (value) => {
      clearTimeout(timeout)
      resolve(value ?? 1)
    })
  })
  return { code, stdout, stderr }
}

function packagedDiagnostics(spec: InstanceSpec): string {
  const files = [
    'config.json',
    'machine.json',
    'logs/parent.log',
    'logs/server.log',
    'logs/daemon.log',
    'logs/machine.log',
    'logs/parent.ndjson',
    'logs/server.ndjson',
    'logs/daemon.ndjson',
    'logs/machine.ndjson',
    'run/parent.pid',
    'run/daemon.pid',
  ]
  return files
    .map((relative) => {
      const path = join(spec.stateDir, relative)
      return existsSync(path)
        ? `--- ${relative} ---\n${readFileSync(path, 'utf8')}`
        : `--- ${relative}: missing ---`
    })
    .join('\n')
}

/** Failure evidence belongs to the three transfer runtimes, before fixture cleanup. */
async function transferDiagnostics(specs: InstanceSpec[], marker: string): Promise<string> {
  const redact = (key: string, value: unknown): unknown =>
    /token|secret|password|cookie|authorization|privatekey/i.test(key) ? '[redacted]' : value
  const bounded = (value: unknown): string => JSON.stringify(value, redact, 2).slice(-16_384)
  const sections = [
    `fault marker ${marker}: ${existsSync(marker) ? readFileSync(marker, 'utf8').trim() : 'missing'}`,
  ]
  for (const spec of specs) {
    sections.push(`TRANSFER INSTANCE ${spec.stateDir} port=${spec.port}`)
    const files = [
      'config.json',
      'machine.json',
      'supervisor-transfer-pending.json',
      '.server-transfer/journal.json',
      'run/parent.pid',
      'run/server.pid',
      'run/daemon.pid',
      'run/daemon-health.json',
      'logs/parent.log',
      'logs/server.log',
      'logs/daemon.log',
      'logs/parent.ndjson',
      'logs/server.ndjson',
      'logs/daemon.ndjson',
    ]
    try {
      for (const entry of readdirSync(join(spec.stateDir, '.server-transfer'))
        .filter((name) => /^[0-9a-f-]{36}$/i.test(name))
        .slice(0, 4)) {
        files.push(`.server-transfer/${entry}/state.json`)
      }
    } catch {}
    for (const relative of files) {
      const file = Bun.file(join(spec.stateDir, relative))
      if (!(await file.exists())) continue
      const tail = await file.slice(Math.max(0, file.size - 16_384)).text()
      let text: string
      try {
        text = bounded(JSON.parse(tail))
      } catch {
        text = tail
          .split('\n')
          .map((line) => {
            try {
              return JSON.stringify(JSON.parse(line), redact)
            } catch {
              return line
            }
          })
          .join('\n')
      }
      sections.push(`${relative}:\n${text}`)
    }
    const api = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `http://127.0.0.1:${spec.port}/trpc`,
          headers: TRPC_REQUEST_HEADERS,
          fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(1_500) }),
        }),
      ],
    })
    const results = await Promise.allSettled([
      api.operations.active.query({ group: 'lifecycle' }),
      api.operations.history.query({ kind: 'server-move', limit: 3 }),
      api.machines.list.query(),
    ])
    // Each answer is bounded on its own: the machine list alone fills the bound, and a
    // combined tail would cut the move's operation, the one answer that says what failed.
    const [active, history, machines] = results
    sections.push(`operation active:\n${bounded(active)}`)
    sections.push(`operation history:\n${bounded(history)}`)
    sections.push(`machines:\n${bounded(machines)}`)
  }
  return sections.join('\n')
}

function jsonOutput(result: CliResult): { data?: unknown; error?: string } {
  const line = result.stdout
    .trim()
    .split('\n')
    .findLast((candidate) => candidate.startsWith('{'))
  if (!line) throw new Error(`missing JSON output: ${result.stdout} ${result.stderr}`)
  return JSON.parse(line) as { data?: unknown }
}
function trpc(
  spec: InstanceSpec,
  cookie = ownerCookies.get(spec.stateDir),
): ReturnType<typeof createTRPCClient<AppRouter>> {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `http://127.0.0.1:${spec.port}/trpc`,
        headers: { ...TRPC_REQUEST_HEADERS, ...(cookie ? { cookie } : {}) },
      }),
    ],
  })
}

async function packagedCoordinator(): Promise<RunningInstance> {
  if (!packagedSource) {
    packagedSource = startInstance(makeSpec('default', 'packaged-join-source'))
    await waitUntil(
      async () => (await version(packagedSource!))?.instanceId === 'default',
      'packaged join source',
    )
  }
  return packagedSource
}

// Several isolated parents drain their roles sequentially through the CLI.
// Bun's default five-second hook budget can interrupt this cleanup halfway.
afterAll(async () => {
  for (const { executable, spec } of packagedSpecs) {
    await runPackagedCli(executable, spec, ['stop']).catch(() => {})
  }
  for (const instance of running) {
    if (instance.child.exitCode === null && instance.child.signalCode === null) {
      // Stop through the isolated instance CLI so its parent drains both roles.
      // Killing only the parent strands the server and daemon after this file.
      await runCli(instance, ['stop']).catch((error) => console.error(error))
      await waitUntil(
        () => instance.child.exitCode !== null || instance.child.signalCode !== null,
        `${instance.id} parent cleanup`,
        10_000,
      ).catch((error) => console.error(error))
    }
    if (instance.child.exitCode === null && instance.child.signalCode === null) {
      instance.child.kill('SIGKILL')
      await new Promise<void>((resolve) => instance.child.once('exit', () => resolve()))
    }
  }
  rmSync(TEST_ROOT, { recursive: true, force: true })
}, 120_000)

describe('long instance durable sockets', () => {
  it('starts a real bounded host session for the longest instance id and refuses an impossible override', async () => {
    const bin = resolveHostBin({ fresh: true })
    if (!bin) throw new Error('multi-instance acceptance requires podium-host')

    // The longest id INSTANCE_ID_PATTERN admits: 32 characters.
    const instanceId = `update-e2e-${'x'.repeat(21)}`
    const sessionId = asSessionId(randomUUID())
    const socketTestRoot = mkdtempSync('/tmp/podium-mi-socket-')
    const stateDir = join(socketTestRoot, instanceId, 'state')
    // podium-host binds under `<user runtime dir>/hosts/<instance>/`. Stand in
    // for `/run/user/<uid>` with a private root of exactly its length, so the
    // byte budget below is the production one without touching the live
    // runtime directory (mkdtemp appends six characters to the prefix).
    const liveRuntimeDir = `/run/user/${typeof process.getuid === 'function' ? process.getuid() : 0}`
    const runtimeRoot = mkdtempSync(`/tmp/${'p'.repeat(liveRuntimeDir.length - 11)}`)
    expect(runtimeRoot.length).toBe(liveRuntimeDir.length)
    const impossibleDir = join('/tmp', `podium-refusal-${process.pid}-${'x'.repeat(28)}`)

    const previous = {
      PODIUM_INSTANCE: process.env.PODIUM_INSTANCE,
      PODIUM_STATE_DIR: process.env.PODIUM_STATE_DIR,
      PODIUM_HOST_SOCKET_DIR: process.env.PODIUM_HOST_SOCKET_DIR,
      ABDUCO_SOCKET_DIR: process.env.ABDUCO_SOCKET_DIR,
      PODIUM_NO_SCOPE: process.env.PODIUM_NO_SCOPE,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    }
    const restore = () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    let session: Awaited<ReturnType<typeof spawnHostAgent>> | undefined
    let label: string | undefined
    let pinnedAbducoRoot: string | undefined
    try {
      process.env.PODIUM_INSTANCE = instanceId
      process.env.PODIUM_STATE_DIR = stateDir
      delete process.env.PODIUM_HOST_SOCKET_DIR
      delete process.env.ABDUCO_SOCKET_DIR
      process.env.PODIUM_NO_SCOPE = '1'
      process.env.XDG_RUNTIME_DIR = runtimeRoot
      applyInstanceRuntimeEnv(instanceId, process.env, stateDir)
      // The abduco root the pin creates for adoption; this leg binds no abduco socket.
      pinnedAbducoRoot = process.env.ABDUCO_SOCKET_DIR
      label = durableSessionLabel(sessionId, instanceId)

      // THE BOUND: the socket the product derives for the longest label this
      // instance can mint fits sun_path, so a real session can bind it.
      const socketPath = hostSocketPath(label, process.env)
      expect(Buffer.byteLength(socketPath), socketPath).toBeLessThanOrEqual(
        LINUX_UNIX_SOCKET_PATH_BYTES,
      )
      session = await spawnHostAgent({
        label,
        cmd: '/bin/sh',
        args: ['-c', 'sleep 30'],
        cols: 80,
        rows: 24,
      })
      expect(await hostHasSession(label)).toBe(true)
      session.dispose()
      session = undefined
      await killHostSession(label)

      // An override that cannot fit is refused with the path and the budget
      // before podium-host is asked to bind it, rather than surfacing as a
      // native `File name too long`.
      mkdirSync(impossibleDir, { recursive: true })
      const override = { PODIUM_HOST_SOCKET_DIR: impossibleDir, PODIUM_INSTANCE: instanceId }
      expect(Buffer.byteLength(hostSocketPath(label, override))).toBeGreaterThan(
        LINUX_UNIX_SOCKET_PATH_BYTES,
      )
      await expect(
        spawnHostAgent({ label, cmd: '/bin/true', cols: 80, rows: 24, env: override }),
      ).rejects.toThrow(
        new RegExp(
          `instance '${instanceId}'.*Linux sun_path \\(108 bytes.*107 pathname bytes usable\\)`,
        ),
      )
      expect(existsSync(join(impossibleDir, instanceId))).toBe(false)
    } finally {
      session?.dispose()
      if (label) await killHostSession(label)
      restore()
      rmSync(impossibleDir, { recursive: true, force: true })
      rmSync(runtimeRoot, { recursive: true, force: true })
      rmSync(socketTestRoot, { recursive: true, force: true })
      if (pinnedAbducoRoot) rmSync(pinnedAbducoRoot, { recursive: true, force: true })
    }
  }, 30_000)

  it('arms the old overflow, pins a short abduco root, and adopts the session an older Podium started there', async () => {
    // Nothing creates an abduco session any more (POD-4986), but every release
    // before it did, and a customer who upgrades keeps each running one. The
    // daemon must find a named instance's abduco master where the older daemon
    // put it: under the ABDUCO_SOCKET_DIR `applyInstanceRuntimeEnv` pins.
    // The skew preparation has already pinned this release tree. Build its
    // genuine session-creating binary; today's product only adopts old sessions.
    const legacySource = join(
      process.env.PODIUM_SKEW_DIR ?? join(dirname(ROOT), 'podium-skew-checkouts'),
      'v0.1.0',
      'packages/pty/src/abduco-bin.ts',
    )
    // The native tool uses argv[0]'s basename for its socket directory. Keep
    // the released name: renaming it to legacy-abduco changes the protocol path.
    const bin =
      legacyAbducoBin ??
      (await import(legacySource)).buildVendoredAbduco(join(TEST_ROOT, 'legacy-abduco', 'abduco'))
    if (!bin) throw new Error('set PODIUM_TEST_ABDUCO_BIN for legacy adoption acceptance')

    // The pinned path still includes the local account and host. Leave them
    // space on hosted runners while proving below that the old path overflows.
    // The longest instance ID is covered independently by the host test above.
    const instanceId = 'update-e2e'
    const sessionId = asSessionId(randomUUID())
    const oldLabel = `podium-${instanceId}-${sessionId}`
    const socketTestRoot = mkdtempSync('/tmp/podium-mi-socket-')
    const stateDir = join(socketTestRoot, instanceId, 'state')
    const oldSocketDir = join(stateDir, 'runtime', 'abduco')
    mkdirSync(oldSocketDir, { recursive: true })
    const oldPath = abducoSocketPathname(oldSocketDir, oldLabel, userInfo().username, hostname())
    expect(Buffer.byteLength(oldPath)).toBeGreaterThan(LINUX_UNIX_SOCKET_PATH_BYTES)

    const previous = {
      PODIUM_INSTANCE: process.env.PODIUM_INSTANCE,
      PODIUM_STATE_DIR: process.env.PODIUM_STATE_DIR,
      PODIUM_ABDUCO: process.env.PODIUM_ABDUCO,
      ABDUCO_SOCKET_DIR: process.env.ABDUCO_SOCKET_DIR,
      PODIUM_HOST_SOCKET_DIR: process.env.PODIUM_HOST_SOCKET_DIR,
      PODIUM_NO_SCOPE: process.env.PODIUM_NO_SCOPE,
    }
    const restore = () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    let label: string | undefined
    let pinnedAbducoRoot: string | undefined
    try {
      // ABDUCO_SOCKET_DIR is only abduco's first candidate. If it cannot bind there,
      // the native tool silently falls through HOME, TMPDIR, and /tmp, so a relative
      // label cannot force this negative control. An absolute name has no fallback and
      // proves the legacy pathname itself exceeds sun_path — the reason the pin
      // below is a short root, not the state directory.
      const old = spawnSync(bin, ['-n', oldPath, '/bin/true'], {
        env: { ...process.env, PODIUM_NO_SCOPE: '1' },
        encoding: 'utf8',
      })
      expect(old.status).not.toBe(0)
      expect(old.stderr).toMatch(/File name too long|Filename too long/)

      process.env.PODIUM_INSTANCE = instanceId
      process.env.PODIUM_STATE_DIR = stateDir
      process.env.PODIUM_ABDUCO = bin
      delete process.env.ABDUCO_SOCKET_DIR
      // No live host under the label: only the abduco socket can answer.
      process.env.PODIUM_HOST_SOCKET_DIR = join(socketTestRoot, 'hosts')
      process.env.PODIUM_NO_SCOPE = '1'
      applyInstanceRuntimeEnv(instanceId, process.env, stateDir)
      // Read back through a widened type: TS narrowed it to undefined at the delete.
      const pinned = process.env.ABDUCO_SOCKET_DIR as string | undefined
      if (!pinned) throw new Error('named instance did not pin its legacy socket root')
      expect(pinned).toMatch(/^\/tmp\/pd-[A-Za-z0-9_-]{10}$/)
      expect(pinned).toBe(instanceSocketRuntimeDir(instanceId, stateDir))
      pinnedAbducoRoot = pinned
      label = durableSessionLabel(sessionId, instanceId)
      const expectedSocket = abducoSocketPathname(pinned, label, userInfo().username, hostname())
      expect(Buffer.byteLength(expectedSocket), expectedSocket).toBeLessThanOrEqual(
        LINUX_UNIX_SOCKET_PATH_BYTES,
      )

      // What an older Podium's spawn left running, created the way it did: the
      // abduco binary, under the pinned root.
      const created = spawnSync(bin, ['-n', label, '/bin/sh', '-c', 'sleep 30'], {
        env: process.env,
        encoding: 'utf8',
      })
      expect(created.status, created.stderr).toBe(0)

      const durable = createDurableProcess()
      const located = await durable.locate(label, process.env, { waitMs: 5000 })
      expect(located?.adapter.kind).toBe('abduco')
      expect(located?.socketPath).toBe(expectedSocket)
      expect(located?.socketPath).toBe(abducoSocketPath(label, process.env))
      expect(located?.socketPath.startsWith(`${process.env.ABDUCO_SOCKET_DIR}/`)).toBe(true)
      expect(await durable.list()).toContain(label)
      await durable.kill(label)
    } finally {
      if (label) await killAbducoSession(label)
      restore()
      rmSync(socketTestRoot, { recursive: true, force: true })
      if (pinnedAbducoRoot) rmSync(pinnedAbducoRoot, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('multi-instance runtime isolation', () => {
  it('reports a rejected source CLI boot with a nonzero exit and its reason', async () => {
    const spec = makeSpec('blue', 'rejected-source-boot')
    await seedNamedState(spec)
    writeFileSync(join(spec.stateDir, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))
    const db = openDatabase(join(spec.stateDir, 'podium.db'))
    try {
      db.prepare("UPDATE machines SET id = 'local'").run()
    } finally {
      db.close()
    }
    const result = await runCli(spec, ['server', '--takeover'], { PODIUM_ADOPT_STATE: '1' })
    expect(result.stderr).toContain('retired machine sentinels')
    expect(result.stderr).toContain('machines.id')
    expect(result.code, result.stderr).toBeGreaterThan(0)
    expect(result.stdout).not.toContain('podium server up')
    expect(await endpointIsListening(spec.port)).toBe(false)
    // A refused legacy database remains available for the operator's recovery;
    // the CLI must not repair the sentinel silently or leave a serving process.
    const rejected = openDatabase(join(spec.stateDir, 'podium.db'), { readOnly: true })
    try {
      expect(rejected.prepare('SELECT id FROM machines').all()).toEqual([{ id: 'local' }])
      expect(rejected.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    } finally {
      rejected.close()
    }
    // A source CLI boot alone takes about 4.8 s on an agent VM, at Bun's 5 s default; runCli
    // itself allows 20 s.
  }, 30_000)

  it('boots a healthy source CLI server and exits zero on graceful shutdown', async () => {
    const spec = makeSpec('blue', 'healthy-source-boot')
    await seedNamedState(spec)
    writeFileSync(join(spec.stateDir, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))
    const child = spawn(
      process.execPath,
      ['--conditions=@podium/source', CLI, '--instance', spec.id, 'server', '--takeover'],
      {
        cwd: ROOT,
        env: instanceEnv(spec, { PODIUM_ADOPT_STATE: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let output = ''
    child.stdout?.on('data', (chunk) => {
      output += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      output += String(chunk)
    })
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 70_000)
    try {
      await waitUntil(async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`healthy source boot exited before readiness: ${output}`)
        }
        return (await version(spec))?.instanceId === 'blue' && output.includes('podium server up')
      }, 'healthy source CLI server')
      // The source launcher installs its shutdown handlers after announcing boot.
      // Allow that startup continuation to run before delivering the signal.
      await Bun.sleep(100)
      child.kill('SIGTERM')
      expect(await exited, output).toBe(0)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
      clearTimeout(timeout)
    }
  }, 90_000)

  it('dispatches supervisor lifecycle and progress through the production gateway', async () => {
    const spec = makeSpec('blue', 'machine-events')
    const child = Bun.spawn(
      [
        process.execPath,
        '--conditions=@podium/source',
        join(ROOT, 'scripts/fixtures/machine-events-runtime.ts'),
      ],
      {
        cwd: ROOT,
        env: instanceEnv(spec),
        stdout: 'pipe',
        stderr: 'inherit',
      },
    )
    try {
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      expect(code, stdout).toBe(0)
      expect(stdout).toContain('"machineEvents":"passed"')
      console.log(stdout.split('\n').find((line) => line.includes('"machineEvents"')))
    } finally {
      child.kill()
      await child.exited
    }
  }, 60_000)

  it('keeps packaged diagnostics state-free while foreign roots still refuse mutation', () => {
    const foreign = makeSpec('blue', 'foreign-blue')
    mkdirSync(foreign.stateDir, { recursive: true })
    writeFileSync(join(foreign.stateDir, 'belongs-to-something-else'), 'foreign state\n')
    const executable = buildPackagedCli()
    const run = (argv: string[]) =>
      spawnSync(executable, argv, {
        cwd: ROOT,
        env: instanceEnv(foreign, {
          PODIUM_ABDUCO: undefined,
          PODIUM_ADOPT_STATE: undefined,
          PODIUM_APP_VERSION: '9.9.9',
          PODIUM_RUN_MODE: 'detached',
        }),
        encoding: 'utf8',
      })

    const versionResult = run(['--version'])
    expect(versionResult.status, versionResult.stderr).toBe(0)
    expect(versionResult.stdout.trim()).toBe('podium 9.9.9')

    const helpResult = run(['--help'])
    expect(helpResult.status, helpResult.stderr).toBe(0)
    expect(helpResult.stdout).toContain('Usage: podium [command] [--flags]')

    // Neither diagnostic may claim or otherwise populate the foreign root, including
    // the packaged entry's instance initialization.
    expect(existsSync(join(foreign.stateDir, 'instance.json'))).toBe(false)
    expect(existsSync(join(foreign.stateDir, 'bin', 'abduco'))).toBe(false)

    const mutation = run(['channel', 'edge'])
    expect(mutation.status).toBe(2)
    expect(mutation.stderr).toContain('refusing to adopt non-empty state directory')
    expect(mutation.stderr).toContain("for instance 'blue'")
    expect(existsSync(join(foreign.stateDir, 'instance.json'))).toBe(false)
    expect(existsSync(join(foreign.stateDir, 'config.json'))).toBe(false)
  }, 30_000)
  it('keeps a packaged canary fenced across real hello, slow startup, and child failure', async () => {
    // Keep another independent production runtime alive throughout the proof.
    const unrelated = await packagedCoordinator()
    const executable = buildPackagedCli()
    for (const outcome of ['healthy', 'failed'] as const) {
      const spec = makeSpec('blue', `canary-startup-${outcome}`)
      ensureInstanceStateIdentity({ instanceId: spec.id, dir: spec.stateDir })
      const installDir = join(TEST_ROOT, `canary-install-${outcome}`)
      mkdirSync(installDir)
      const gate = join(installDir, 'hold-daemon')
      const waiting = join(installDir, 'daemon-waiting')
      const failed = join(installDir, 'daemon-failed')
      const digest = 'sha256-canary-startup-fixture'
      const machineId = asMachineId(randomUUID())
      writeFileSync(join(spec.stateDir, 'machine.id'), machineId)
      prepareInstanceSetup(spec)
      writeFileSync(join(spec.stateDir, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))
      writeFileSync(join(installDir, 'VERSION'), '9.9.9')
      writeFileSync(join(installDir, 'ARTIFACT.sha256'), digest)
      writeFileSync(gate, '')
      // Only delay/fail the child launch. The compiled CLI, supervisor socket,
      // real server/daemon, default health probes and confirmBoot are production.
      const wrapper = join(installDir, 'podium')
      writeFileSync(
        wrapper,
        `#!/bin/bash
if [ "$1" = daemon ]; then
  : > "$CANARY_WAITING"
  while [ -e "$CANARY_GATE" ]; do /bin/sleep 0.05; done
  if [ "$CANARY_OUTCOME" = failed ]; then
    : > "$CANARY_FAILED"
    exit 23
  fi
fi
exec "$CANARY_REAL_CLI" "$@"
`,
      )
      chmodSync(wrapper, 0o755)
      const machines: WaveMachine[] = [
        {
          id: machineId,
          version: '9.9.8',
          state: 'current',
          online: true,
          busy: false,
          presenceSource: 'supervisor',
          deliveryCaps: ['update.delivery.feed'],
        },
        { id: 'next-machine', version: '9.9.8', state: 'current', online: true, busy: false },
      ]
      const grants: UpdateGrantMessage[] = []
      const updates = updatesWithTargets({
        machines: async () => machines,
        send: (_id, message) => {
          if (message.type === 'updateGrant') grants.push(message)
        },
        now: () => Date.now(),
        nextGrantId: () => `startup-${grants.length + 1}`,
        concurrency: 3,
        fleetChannel: () => 'dev',
      })
      await updates.targets.setTarget({
        version: '9.9.9',
        critical: false,
        artifacts: { headless: { delivery: 'feed', platforms: {} } },
      })
      expect(await updates.authorize()).toEqual([machineId])
      const runtimeDir = join(spec.stateDir, 'runtime')
      // Seed the already-activated predecessor journal through the executor.
      // Artifact preparation/activation are fixtures; this test owns BOOT, not delivery.
      const adapter = {
        runningVersion: () => '9.9.8',
        runningDigest: () => digest,
        prepare: async () => ({ digest }),
        activate: async () => {},
        discard: async () => {},
        restart: async () => 'handover-pending' as const,
      }
      const statusReports: Promise<void>[] = []
      const reportStatus = (message: Parameters<typeof updates.onStatus>[1]) => {
        statusReports.push(updates.onStatus(machineId, message))
      }
      await new MachineUpdateExecutor({
        runtimeDir,
        adapter,
        report: reportStatus,
      }).accept(grants[0]!)
      await Promise.all(statusReports.splice(0))
      expect(readMachineUpdateJournal(runtimeDir)?.phase).toBe('restarting')
      const env = instanceEnv(spec, {
        PODIUM_HOME: installDir,
        PODIUM_LOGGING_MODE: 'foreground',
        CANARY_GATE: gate,
        CANARY_WAITING: waiting,
        CANARY_FAILED: failed,
        CANARY_OUTCOME: outcome,
        CANARY_REAL_CLI: executable,
      })
      const child = spawn(executable, ['parent', '--takeover'], {
        cwd: TEST_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout?.on('data', (chunk) => {
        output += String(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        output += String(chunk)
      })
      running.push({ ...spec, child, output: () => output })
      packagedSpecs.push({ executable, spec })
      try {
        const api = trpc(spec)
        await waitUntil(async () => {
          if (!existsSync(waiting)) return false
          try {
            const row = (await api.machines.list.query()).find((m) => m.id === machineId)
            if (row?.presenceSource !== 'supervisor' || row.appVersion !== '9.9.9') return false
            machines[0]!.version = row.appVersion
            return true
          } catch {
            return false
          }
        }, 'real supervisor target hello while daemon launch is held')
        expect(readMachineUpdateJournal(runtimeDir)?.phase).toBe('restarting')
        for (let i = 0; i < 5; i++) {
          expect((await updates.fleet())[0]?.state).toBe('restarting')
          await updates.tick()
          expect(grants).toHaveLength(1)
          await Bun.sleep(50)
        }
        rmSync(gate)
        if (outcome === 'healthy') {
          await waitUntil(
            () => readMachineUpdateJournal(runtimeDir)?.phase === 'current',
            'compiled parent default health gate and exact boot confirmation',
          )
          expect((await version(spec))?.daemonConnected).toBe(true)
          // Read the actual durable production boot verdict through its normal
          // status serializer. Fleet transport is covered separately by socket tests.
          new MachineUpdateExecutor({
            runtimeDir,
            adapter: { ...adapter, runningVersion: () => '9.9.9' },
            report: reportStatus,
          }).replay()
          // replay is synchronous; its status consumer persists asynchronously.
          await Promise.all(statusReports.splice(0))
          expect((await updates.fleet())[0]?.state).toBe('current')
          expect(grants).toHaveLength(2)
        } else {
          await waitUntil(
            () => existsSync(failed) && output.includes('supervised child exited'),
            'failed production child launch',
          )
          expect(readMachineUpdateJournal(runtimeDir)?.phase).toBe('restarting')
          expect((await updates.fleet())[0]?.state).toBe('restarting')
          await updates.tick()
          expect(grants).toHaveLength(1)
        }
        expect((await version(unrelated))?.instanceId).toBe('default')
      } finally {
        rmSync(gate, { force: true })
        await runPackagedCli(executable, spec, ['stop'], { PODIUM_HOME: installDir })
      }
    }
  }, 180_000)

  it('enrolls a packaged machine through its supervisor without a duplicate row', async () => {
    const source = await packagedCoordinator()
    const sourceApi = trpc(source)
    const pairing = await sourceApi.machines.pairingCode.mutate()
    const fleet = makeSpec('blue', 'packaged-accepted-member')
    const executable = buildPackagedCli()
    packagedSpecs.push({ executable, spec: fleet })
    const token = encodeJoin({
      v: 1,
      serverUrl: `ws://127.0.0.1:${source.port}`,
      pairCode: pairing.code,
    })

    const joined = await runPackagedCli(executable, fleet, [
      'setup',
      '--join',
      token,
      '--persist',
      'detached',
    ])

    expect(joined.code, `${joined.stdout}\n${joined.stderr}\n${packagedDiagnostics(fleet)}`).toBe(0)
    expect(joined.stdout).toContain('podium joined as')
    const identity = JSON.parse(readFileSync(join(fleet.stateDir, 'machine.json'), 'utf8'))
      .supervisor as {
      machineId: string
      enrolledPublicKey?: string
      updatePubkey?: string
    }
    expect(identity.enrolledPublicKey).toBeTruthy()
    expect(identity.updatePubkey).toBeTruthy()
    await waitUntil(
      async () =>
        (await sourceApi.machines.list.query()).some(
          (machine) =>
            machine.id === identity.machineId &&
            machine.online &&
            machine.presenceSource === 'supervisor' &&
            machine.services?.agentExecution.state === 'available',
        ),
      'compiled packaged supervisor enrollment',
    )
    const matchingRows = (await sourceApi.machines.list.query()).filter(
      (machine) => machine.id === identity.machineId,
    )
    expect(matchingRows).toHaveLength(1)
    expect(matchingRows[0]).toMatchObject({
      serviceAssignment: { server: false, agentExecution: true },
      deliveryCaps: expect.arrayContaining([SERVER_MOVE_CAPABILITY, 'update.delivery.feed']),
      services: {
        server: { policy: 'disabled', state: 'stopped' },
        agentExecution: { policy: 'enabled', state: 'available' },
      },
    })
    expect(
      JSON.parse(readFileSync(join(fleet.stateDir, 'machine.json'), 'utf8')).connectivity,
    ).toMatchObject({
      state: 'connected',
    })

    const record = (name: string): { pid: number; version?: string } =>
      JSON.parse(readFileSync(join(fleet.stateDir, 'run', name), 'utf8'))
    await waitUntil(
      () => existsSync(join(fleet.stateDir, 'run', 'supervisor-ready.json')),
      'daemon-only production boot health gate',
    )
    expect(record('supervisor-ready.json')).toMatchObject({
      pid: record('parent.pid').pid,
      version: '9.9.9',
    })
    expect(readDaemonHealth(fleet.stateDir)).toMatchObject({
      state: 'connected',
      processId: record('daemon.pid').pid,
      appVersion: '9.9.9',
    })
    expect(
      JSON.parse(readFileSync(join(fleet.stateDir, 'machine.json'), 'utf8')).connectivity.processId,
    ).toBe(record('parent.pid').pid)

    const daemonRecord = record('daemon.pid')
    process.kill(daemonRecord.pid, 'SIGKILL')
    await waitUntil(async () => {
      const row = (await sourceApi.machines.list.query()).find(
        (machine) => machine.id === identity.machineId,
      )
      return (
        row?.online === true &&
        row.deliveryCaps?.includes('update.delivery.feed') === true &&
        row.services?.agentExecution.state !== 'available'
      )
    }, 'daemon failure under live supervisor')
    await waitUntil(
      async () =>
        (await sourceApi.machines.list.query()).find((machine) => machine.id === identity.machineId)
          ?.services?.agentExecution.state === 'available',
      'daemon recovery under live supervisor',
    )

    // Exercise the same production daemon restart + health gate used by source
    // demotion. Topology persistence/endpoint transfer belongs to its own lane.
    const topologyId = randomUUID()
    writeParentRequest(
      {
        requestId: topologyId,
        kind: 'topology',
        expectedVersion: 'topology',
        requestedAt: new Date().toISOString(),
        children: ['daemon'],
        restartDaemon: true,
        topologyHealth: 'daemon',
      },
      fleet.stateDir,
    )
    const beforeDemotion = record('daemon.pid').pid
    process.kill(record('parent.pid').pid, 'SIGUSR1')
    await waitUntil(
      () => readParentResult(topologyId, fleet.stateDir) !== undefined,
      'production demotion daemon health boundary',
    )
    expect(readParentResult(topologyId, fleet.stateDir)?.ok).toBe(true)
    expect(record('daemon.pid').pid).not.toBe(beforeDemotion)
    expect(readDaemonHealth(fleet.stateDir)?.processId).toBe(record('daemon.pid').pid)

    // Seed only the durable, already-installed update authority. Both parents,
    // the daemon handshake/convergence callback and all health probes are real.
    // Same-version handover deliberately does not test download or binary swap.
    const grant = {
      type: 'updateGrant' as const,
      grantId: randomUUID(),
      issuedAt: Date.now(),
      target: { version: '9.9.9', critical: false, artifacts: {} },
    }
    mkdirSync(join(fleet.stateDir, 'runtime'), { recursive: true })
    writeFileSync(
      join(fleet.stateDir, 'runtime', 'machine-update.json'),
      JSON.stringify({
        format: 1,
        grant,
        fingerprint: updateFingerprint(grant),
        previousVersion: '9.9.8',
        phase: 'current',
        updatedAt: Date.now(),
        completed: {},
        authority: grant.issuedAt,
      }),
    )
    const outgoingPid = record('parent.pid').pid
    writeParentRequest(
      {
        requestId: randomUUID(),
        kind: 'handover',
        expectedVersion: '9.9.9',
        requestedAt: new Date().toISOString(),
        releaseHadMigrations: false,
      },
      fleet.stateDir,
    )
    process.kill(outgoingPid, 'SIGUSR1')
    await waitUntil(
      () => record('supervisor-ready.json').pid !== outgoingPid,
      'daemon-only successor production health gate',
    )
    await waitUntil(() => {
      try {
        process.kill(outgoingPid, 0)
        return false
      } catch {
        return true
      }
    }, 'outgoing parent commits production handover')
    expect(record('supervisor-ready.json').pid).toBe(record('parent.pid').pid)
    expect(readDaemonHealth(fleet.stateDir)).toMatchObject({
      state: 'connected',
      processId: record('daemon.pid').pid,
      appVersion: '9.9.9',
      convergedVersion: '9.9.9',
    })

    const stopped = await runPackagedCli(executable, fleet, ['stop'])
    expect(stopped.code, `${stopped.stdout}\n${stopped.stderr}`).toBe(0)
    const persistedIdentity = {
      machineId: identity.machineId,
      enrolledPublicKey: identity.enrolledPublicKey,
      updatePubkey: identity.updatePubkey,
    }
    expect(
      JSON.parse(readFileSync(join(fleet.stateDir, 'config.json'), 'utf8')),
    ).not.toHaveProperty('pairCode')

    const previousParentPid = record('supervisor-ready.json').pid
    const restarted = await runPackagedCli(executable, fleet, [])
    expect(restarted.code, `${restarted.stdout}\n${restarted.stderr}`).toBe(0)
    // Fleet presence has a disconnect grace period. It can still describe the
    // stopped parent while the detached replacement has not registered yet.
    // Prove this incarnation is ready before issuing the next stop.
    await waitUntil(() => {
      const ready = record('supervisor-ready.json')
      return ready.pid !== previousParentPid && ready.pid === record('parent.pid').pid
    }, 'restarted keypair parent production health gate')
    await waitUntil(
      () => existsSync(join(fleet.stateDir, 'machine.json')),
      'persisted machine credential',
    )
    expect(
      JSON.parse(readFileSync(join(fleet.stateDir, 'machine.json'), 'utf8')).supervisor,
    ).toMatchObject(persistedIdentity)
    await waitUntil(
      async () =>
        (await sourceApi.machines.list.query()).some(
          (machine) =>
            machine.id === identity.machineId &&
            machine.online &&
            machine.presenceSource === 'supervisor',
        ),
      'keypair machine supervisor restart',
    )
    expect(
      (await sourceApi.machines.list.query()).filter(
        (machine) => machine.id === identity.machineId,
      ),
    ).toHaveLength(1)

    const stopBeforeLockout = await runPackagedCli(executable, fleet, ['stop'])
    expect(stopBeforeLockout.code, `${stopBeforeLockout.stdout}\n${stopBeforeLockout.stderr}`).toBe(
      0,
    )
    const configPath = join(fleet.stateDir, 'config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
    writeFileSync(
      configPath,
      JSON.stringify({
        ...config,
        mode: 'supervisor',
        agentExecutionLockout: true,
      }),
    )
    const supervisorOnly = await runPackagedCli(executable, fleet, [])
    expect(supervisorOnly.code, `${supervisorOnly.stdout}\n${supervisorOnly.stderr}`).toBe(0)
    await waitUntil(async () => {
      const row = (await sourceApi.machines.list.query()).find(
        (machine) => machine.id === identity.machineId,
      )
      return (
        row?.online === true &&
        row.presenceSource === 'supervisor' &&
        row.deliveryCaps?.includes('update.delivery.feed') === true &&
        row.services?.agentExecutionLockout === true &&
        row.services.agentExecution.reason === 'refused by local policy'
      )
    }, 'supervisor-only lockout report')

    const stopBeforeUnlock = await runPackagedCli(executable, fleet, ['stop'])
    expect(stopBeforeUnlock.code, `${stopBeforeUnlock.stdout}\n${stopBeforeUnlock.stderr}`).toBe(0)
    writeFileSync(
      configPath,
      JSON.stringify({
        ...config,
        mode: 'supervisor',
        agentExecutionLockout: false,
      }),
    )
    const unlocked = await runPackagedCli(executable, fleet, [])
    expect(unlocked.code, `${unlocked.stdout}\n${unlocked.stderr}`).toBe(0)
    await waitUntil(async () => {
      const row = (await sourceApi.machines.list.query()).find(
        (machine) => machine.id === identity.machineId,
      )
      return (
        row?.online === true &&
        row.services?.agentExecutionLockout !== true &&
        row.services?.agentExecution.state === 'available'
      )
    }, 'cleared lockout agent availability')
  }, 180_000)

  /**
   * FLEET DAEMON LOG CAPTURE, ACROSS THE SOCKET (POD-3156).
   *
   * The hermetic roundtrip in `apps/server/src/modules/logs/` drives every
   * schema, table and filename rule in this path, and deliberately stops at the
   * socket. This is the half it cannot hold: TWO INDEPENDENT RUNTIMES — a
   * coordinator and a separately-installed, separately-stated daemon that
   * enrolled with a real pair code over a real WebSocket — where the machine the
   * records are filed under is one the SERVER AUTHENTICATED rather than one a
   * test injected.
   *
   * It is the multi-instance lane rather than a unit test for the reason
   * docs/agents/multi-instance.md gives: an acceptance about separate deployments has
   * to start separate deployments, and multiple clients routed to one runtime
   * would prove the opposite of what is claimed.
   */
  it('raises a joined remote daemon from the coordinator and keeps its records centrally', async () => {
    const source = await packagedCoordinator()
    const sourceApi = trpc(source)
    const pairing = await sourceApi.machines.pairingCode.mutate()
    const fleet = makeSpec('blue', 'packaged-log-capture-member')
    const executable = buildPackagedCli()
    packagedSpecs.push({ executable, spec: fleet })
    const token = encodeJoin({
      v: 1,
      serverUrl: `ws://127.0.0.1:${source.port}`,
      pairCode: pairing.code,
    })

    const joined = await runPackagedCli(executable, fleet, [
      'setup',
      '--join',
      token,
      '--persist',
      'detached',
    ])
    expect(joined.code, `${joined.stdout}\n${joined.stderr}\n${packagedDiagnostics(fleet)}`).toBe(0)
    const identity = JSON.parse(readFileSync(join(fleet.stateDir, 'machine.json'), 'utf8'))
      .supervisor as {
      machineId: string
    }
    await waitUntil(
      async () =>
        (await sourceApi.machines.list.query()).some(
          (machine) =>
            machine.id === identity.machineId &&
            machine.online &&
            machine.services?.agentExecution.state === 'available',
        ),
      'remote daemon enrollment for log capture',
    )

    // The file is named by the same rule the server files under, imported rather
    // than restated — a test that derived the name its own way could pass while
    // the operator's `podium logs fleet-<machine>` looked in the wrong place.
    const fleetFile = join(source.stateDir, 'logs', fleetLogFile('local', identity.machineId))
    const central = (): string => (existsSync(fleetFile) ? readFileSync(fleetFile, 'utf8') : '')

    // DEFAULT CLOSED. An enrolled, connected, actively-logging daemon has sent
    // nothing, because nobody asked it to.
    expect(existsSync(fleetFile)).toBe(false)

    const raised = await sourceApi.logs.setDaemonLevel.mutate({
      level: 'debug',
      ttlMs: 600_000,
      target: { machineId: identity.machineId },
    })
    expect(raised.daemons.map((d) => String(d.machineId))).toEqual([identity.machineId])

    await waitUntil(
      () => central().includes('daemon log level raised'),
      'the raised daemon’s records reaching the coordinator',
    )

    const records = central()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    // FILED UNDER THE AUTHENTICATED MACHINE, every one of them. The frame carries
    // no machine field at all; this is the server's own answer on disk.
    expect(records.length).toBeGreaterThan(0)
    expect(records.every((r) => r.machineId === identity.machineId)).toBe(true)
    // The raise ships what the daemon had already recorded, so the central file
    // starts before the operator's command rather than at it.
    expect(records.some((r) => String(r.ns).startsWith('daemon'))).toBe(true)

    // AND THE WAY BACK, in the same file, which is what tells a later reader
    // that the stream stopping was an expiry rather than a dead machine.
    await sourceApi.logs.setDaemonLevel.mutate({
      level: null,
      target: { machineId: identity.machineId },
    })
    await waitUntil(
      () => central().includes('daemon log level restored'),
      'the reset reaching the remote daemon',
    )
  }, 180_000)

  it('returns nonzero with the auth reason when packaged join is rejected', async () => {
    const source = await packagedCoordinator()
    const fleet = makeSpec('blue', 'packaged-rejected-member')
    const executable = buildPackagedCli()
    packagedSpecs.push({ executable, spec: fleet })
    const token = encodeJoin({
      v: 1,
      serverUrl: `ws://127.0.0.1:${source.port}`,
      pairCode: 'not-a-valid-pair-code-00000000',
    })

    const rejected = await runPackagedCli(executable, fleet, [
      'setup',
      '--join',
      token,
      '--persist',
      'detached',
    ])

    expect(
      rejected.code,
      `${rejected.stdout}\n${rejected.stderr}\n${packagedDiagnostics(fleet)}`,
    ).not.toBe(0)
    expect(rejected.stderr, packagedDiagnostics(fleet)).toContain(
      'peerHelloRejected: invalid or expired code',
    )
    expect(rejected.stderr).toContain('daemon was rejected by the server')
    expect(rejected.stdout).not.toContain('podium joined as')
    expect(
      JSON.parse(readFileSync(join(fleet.stateDir, 'machine.json'), 'utf8')).connectivity,
    ).toMatchObject({
      state: 'unauthorized',
    })
  }, 120_000)

  it('updates its own server through updates.start with the real split process shape', async () => {
    const spec = makeSpec('blue', 'compiled-self-update')
    const source = join(TEST_ROOT, 'self-update-source')
    const installDir = join(TEST_ROOT, 'self-update-install')
    mkdirSync(source)
    mkdirSync(installDir)
    const put = (path: string, body: string | Buffer) => {
      const file = join(source, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, body)
    }
    put('package.json', JSON.stringify({ name: 'self-update-fixture', version: '9.0.0' }))
    execFileSync(process.execPath, ['install', '--ignore-scripts'], { cwd: source })
    put('.gitignore', 'dist-bun/\nnode_modules/\n')
    put(
      'packages/protocol/src/version.ts',
      readFileSync(join(ROOT, 'packages/protocol/src/version.ts')),
    )
    for (const chain of ['apps/server/src/migrations/drizzle', 'apps/daemon/src/db/drizzle']) {
      for (const migration of readdirSync(join(ROOT, chain), { withFileTypes: true })) {
        if (migration.isDirectory()) put(`${chain}/${migration.name}/migration.sql`, '')
      }
    }
    const gitAtSource = (...args: string[]) =>
      execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim()
    gitAtSource('init', '--quiet')
    const commit = (message: string) => {
      gitAtSource('add', '.')
      gitAtSource(
        '-c',
        'user.name=Update Fixture',
        '-c',
        'user.email=person@example.com',
        'commit',
        '--quiet',
        '-m',
        message,
      )
    }
    commit('Initial fixture release')
    const baselineSha = gitAtSource('rev-parse', '--short=7', 'HEAD')
    put('CHANGELOG.md', '# Fixture\n\n## [Unreleased]\n\nServer self-update.\n')
    commit('Next fixture release')

    const entrypoint = join(ROOT, 'scripts/fixtures/coordinator-self-update-entry.ts')
    const oldVersion = `9.0.0-dev.1+${baselineSha}`
    const initialBinary = buildPackagedCli(oldVersion, { entrypoint, sourceSha: baselineSha })
    const executable = join(installDir, 'podium')
    cpSync(initialBinary, executable)
    writeFileSync(join(installDir, 'VERSION'), `${oldVersion}\n`)
    ensureInstanceStateIdentity({ instanceId: spec.id, dir: spec.stateDir })
    await seedNamedState(spec)
    const { privateKey } = await withInstanceStateEnv(spec, () =>
      readOrCreateUpdateSigningKey(spec.stateDir, {
        allowCreate: false,
        secrets: installSecretsAt(vaultKeyFileOf(spec)),
      }),
    )
    writeFileSync(
      join(spec.stateDir, 'config.json'),
      JSON.stringify({
        mode: 'all-in-one',
        persistence: 'detached',
        port: spec.port,
        updateChannel: 'dev',
      }),
    )
    const env = {
      PODIUM_HOME: installDir,
      PODIUM_DEV_SOURCE_ROOT: source,
      PODIUM_APP_VERSION: undefined,
      PODIUM_SOURCE_SHA: undefined,
      PODIUM_DEVELOPMENT: '1',
      NODE_ENV: 'production',
      VITEST: undefined,
      PATH: `${dirname(process.execPath)}:${RUNTIME_BIN}:/usr/bin:/bin`,
    }
    try {
      const started = await runPackagedCli(executable, spec, [], env)
      expect(
        started.code,
        `${started.stdout}\n${started.stderr}\n${packagedDiagnostics(spec)}`,
      ).toBe(0)
      await waitUntil(
        async () => (await version(spec))?.appVersion === oldVersion,
        'old compiled server',
      )
      await waitUntil(async () => {
        const components = (await version(spec))?.components as
          | {
              machine?: { ready: boolean }
              sync?: { ready: boolean }
              backgroundWorker?: { pid?: number }
            }
          | undefined
        return (
          components?.machine?.ready === true &&
          components.sync?.ready === true &&
          components.backgroundWorker?.pid !== undefined
        )
      }, 'the production machine, sync and worker children to boot')
      const initial = await version(spec)
      console.log(
        JSON.stringify({ compiledSelfUpdate: 'booted', installKind: initial?.installKind }),
      )
      expect(initial).not.toHaveProperty('process')
      expect(await localVersion(spec)).toMatchObject({
        process: { liveHost: null, registriesConstructed: 0 },
      })
      expect(initial).toMatchObject({
        components: {
          machine: { ready: true, pid: expect.any(Number) },
          sync: { ready: true, pid: expect.any(Number) },
          backgroundWorker: { pid: expect.any(Number) },
        },
      })
      const api = trpc(spec)
      const hostId = JSON.parse(readFileSync(join(spec.stateDir, 'machine.json'), 'utf8'))
        .supervisor.machineId as string
      await waitUntil(
        async () =>
          (await api.updates.fleet.query()).allMachines.some(
            (machine) => machine.id === hostId && machine.version === oldVersion && machine.online,
          ),
        'old supervisor-owned server in the machine child fleet',
      )
      const proposed = await api.updates.proposal.query()
      const proposal = proposed ? ReleaseProposal.parse(proposed) : undefined
      if (!proposal || proposal.state !== 'pending')
        throw new Error(`expected a pending release: ${JSON.stringify(proposal)}`)
      const nextBinary = buildPackagedCli(proposal.version, {
        entrypoint,
        sourceSha: proposal.headSha,
      })
      const pack = join(TEST_ROOT, 'self-update-package')
      mkdirSync(join(pack, 'headless'), { recursive: true })
      cpSync(nextBinary, join(pack, 'headless/podium'))
      writeFileSync(join(pack, 'headless/VERSION'), `${proposal.version}\n`)
      const stamp = '20261214T000000Z'
      const platform = developmentPlatformTarget()
      const buildId = mintBuildId(stamp, proposal.headSha)
      const file = devBundleFileName(proposal.version, stamp, platform)
      prepareBuildRecordDir(spec.stateDir, buildId)
      const archive = join(buildBundlesDir(spec.stateDir, buildId), file)
      execFileSync('tar', ['-czf', archive, '-C', pack, 'headless'])
      const bytes = readFileSync(archive)
      const digest = `sha256-${createHash('sha256').update(bytes).digest('base64')}`
      const signature = sign(
        null,
        bytes,
        createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' }),
      ).toString('base64')
      writeFileSync(`${archive}.sig`, signature)
      writeBuildRecord(spec.stateDir, {
        recordVersion: 1,
        buildId,
        approvedSha: proposal.headSha,
        version: proposal.version,
        platforms: [platform],
        client: null,
        artifacts: [{ platform, file, size: bytes.length, digest, signature }],
        signingKeyFingerprint: devBundleKeyFingerprint(privateKey),
        startedAt: '2026-12-14T00:00:00.000Z',
        outcome: 'signed',
        outcomeAt: '2026-12-14T00:00:00.000Z',
      })
      await api.updates.approveProposal.mutate({
        headSha: proposal.headSha,
        version: proposal.version,
      })
      let publicationRefusal: string | undefined
      await waitUntil(async () => {
        const proposed = await api.updates.proposal.query()
        const current = proposed ? ReleaseProposal.parse(proposed) : undefined
        if (current?.state === 'failed') {
          publicationRefusal = current.failure?.logs ?? 'Release publication failed without logs'
          return true
        }
        return readBuildRecord(spec.stateDir, buildId)?.outcome === 'published'
      }, 'signed replacement published by the machine child')
      if (publicationRefusal) throw new Error(publicationRefusal)
      console.log(JSON.stringify({ compiledSelfUpdate: 'published', version: proposal.version }))
      const initialFleet = await api.updates.fleet.query()
      expect(initialFleet.allMachines.find((machine) => machine.id === hostId)).toMatchObject({
        version: oldVersion,
        state: 'current',
        coordinator: true,
        presenceSource: 'supervisor',
      })
      const update = await api.updates.start.mutate({})
      let refusal: Error | undefined
      await waitUntil(
        async () => {
          // The API and its machine child are both replaced. A request can meet
          // the gateway's temporary unavailable response during that handover.
          const history = await api.operations.history
            .query({ kind: 'update', limit: 1 })
            .catch(() => undefined)
          if (!history) return false
          const operation = history
            .map((candidate) => Operation.parse(candidate))
            .find((candidate) => candidate.id === update.operationId)
          if (operation?.state === 'failed') {
            refusal = new Error(
              `self-update failed; initial installKind=${initial?.installKind}: ` +
                `${JSON.stringify(operation)}\n${packagedDiagnostics(spec)}`,
            )
            return true
          }
          return (await version(spec))?.appVersion === proposal.version
        },
        'server replacement through updates.start',
        120_000,
      )
      if (refusal) throw refusal
      await waitUntil(
        async () => {
          const fleet = await api.updates.fleet.query().catch(() => undefined)
          const row = fleet?.allMachines.find((machine) => machine.id === hostId)
          return row?.version === proposal.version && row.state === 'current' && row.online
        },
        'supervisor confirmation of the new server machine',
        120_000,
      )
      await waitUntil(
        () => readMachineUpdateJournal(join(spec.stateDir, 'runtime'))?.phase === 'current',
        'production executor confirmation',
      )
      const journal = readMachineUpdateJournal(join(spec.stateDir, 'runtime'))
      expect(journal?.grant.target.version).toBe(proposal.version)
      expect(journal?.prepared?.digest).toBe(digest)
      expect(initial?.installKind).toBe('installed')
      expect(await version(spec)).toMatchObject({
        appVersion: proposal.version,
        installKind: 'installed',
      })
      await waitUntil(async () => {
        const history = await api.operations.history
          .query({ kind: 'update', limit: 1 })
          .catch(() => [])
        return history
          .map((candidate) => Operation.parse(candidate))
          .some((operation) => operation.id === update.operationId && operation.state === 'done')
      }, 'the successor to adopt and finish the durable update')
      const events = readFileSync(join(spec.stateDir, 'logs/machine.ndjson'), 'utf8')
      expect(events).toContain('update grant issued')
      expect(events).not.toContain('coordinator-handler-missing')
      expect(events).not.toContain('coordinator-handler-inactive')
      console.log(
        JSON.stringify({
          selfUpdate: 'confirmed',
          from: oldVersion,
          to: proposal.version,
          grantId: journal?.grant.grantId,
          phase: journal?.phase,
        }),
      )
    } catch (error) {
      throw new Error(
        `${String(error)}\nLast server version: ${JSON.stringify(await version(spec))}\n` +
          packagedDiagnostics(spec),
        { cause: error },
      )
    } finally {
      await runPackagedCli(executable, spec, ['stop'], env)
    }
  }, 300_000)

  it('keeps a compiled server-only machine online and updateable without a daemon', async () => {
    const spec = makeSpec('blue', 'packaged-server-only')
    mkdirSync(spec.stateDir, { recursive: true })
    prepareInstanceSetup(spec, false)
    writeFileSync(
      join(spec.stateDir, 'config.json'),
      JSON.stringify({ mode: 'server', persistence: 'detached', port: spec.port }),
    )
    const executable = buildPackagedCli()
    packagedSpecs.push({ executable, spec })

    const started = await runPackagedCli(executable, spec, [], { PODIUM_ADOPT_STATE: '1' })
    expect(started.code, `${started.stdout}\n${started.stderr}\n${packagedDiagnostics(spec)}`).toBe(
      0,
    )
    await waitUntil(async () => (await version(spec))?.instanceId === 'blue', 'server-only host')
    await waitUntil(async () => {
      const row = (await trpc(spec).machines.list.query())[0]
      return (
        row?.online === true &&
        row.presenceSource === 'supervisor' &&
        row.services?.server.state === 'available'
      )
    }, 'server-only supervisor report')
    const rows = await trpc(spec).machines.list.query()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      online: true,
      presenceSource: 'supervisor',
      serviceAssignment: { server: true, agentExecution: false },
      deliveryCaps: expect.arrayContaining([SERVER_MOVE_CAPABILITY, 'update.delivery.feed']),
      services: {
        server: { policy: 'enabled', state: 'available' },
        agentExecution: { policy: 'disabled', state: 'stopped' },
      },
    })
  }, 120_000)

  for (const interrupted of [false, true]) {
    it(`transfers compiled supervised machines and restarts both roles${interrupted ? ' after in-flight recovery' : ''}`, async () => {
      const label = interrupted ? 'transfer-recovery' : 'transfer-live'
      const source = makeSpec('blue', `${label}-source`)
      const target = makeSpec('blue', `${label}-target`)
      const observer = makeSpec('blue', `${label}-observer`)
      const executable = buildPackagedCli()
      const specs = [source, target, observer]
      for (const spec of specs) packagedSpecs.push({ executable, spec })
      const read = (spec: InstanceSpec, path: string): any =>
        JSON.parse(readFileSync(join(spec.stateDir, path), 'utf8'))
      const daemonReady = (spec: InstanceSpec, endpoint: string): boolean => {
        try {
          const health = readDaemonHealth(spec.stateDir)
          return (
            health?.state === 'connected' &&
            health.serverUrl === endpoint &&
            health.processId === read(spec, 'run/daemon.pid').pid
          )
        } catch {
          return false
        }
      }
      const run = async (spec: InstanceSpec, args: string[], env: Record<string, string> = {}) => {
        const result = await runPackagedCli(executable, spec, args, env)
        expect(
          result.code,
          `${result.stdout}\n${result.stderr}\n${packagedDiagnostics(spec)}`,
        ).toBe(0)
      }
      const sourceApi = trpc(source)
      // The target serves the source's moved sign-ins (the package's installation section): the
      // owner's browser cookie from the source signs in there unchanged.
      const targetApi = trpc(target, ownerCookies.get(source.stateDir))
      const publicUrl = `http://127.0.0.1:${target.port}`
      const sourceUrl = `ws://127.0.0.1:${source.port}`
      const marker = join(TEST_ROOT, `${label}-fault`)
      const waitForTransfer = async (
        predicate: () => boolean | Promise<boolean>,
        description: string,
        timeoutMs = 60_000,
      ) => {
        const deadline = Date.now() + timeoutMs
        while (!(await predicate())) {
          const journalPath = join(source.stateDir, '.server-transfer/journal.json')
          if (existsSync(journalPath)) {
            const journal = read(source, '.server-transfer/journal.json')
            if (
              journal.state === 'aborted' ||
              (journal.state === 'commit-uncertain' && !existsSync(marker))
            ) {
              throw new Error(`${description}: transfer terminated in ${journal.state}`)
            }
          }
          if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
          await Bun.sleep(100)
        }
      }
      mkdirSync(source.stateDir, { recursive: true })
      prepareInstanceSetup(source)
      writeFileSync(
        join(source.stateDir, 'config.json'),
        JSON.stringify({
          mode: 'all-in-one',
          persistence: 'detached',
          port: source.port,
        }),
      )
      try {
        await run(source, [], {
          PODIUM_ADOPT_STATE: '1',
          ...(interrupted
            ? {
                PODIUM_SERVER_MOVE_CRASH_POINT: 'after-promote',
                PODIUM_SERVER_MOVE_FAULT_ONCE_FILE: marker,
              }
            : {}),
        })
        await waitForTransfer(
          async () => (await version(source))?.instanceId === 'blue',
          `${label} source`,
        )
        const sourceId = JSON.parse(
          readFileSync(join(source.stateDir, 'machine.json'), 'utf8'),
        ).machineId
        for (const spec of [target, observer]) {
          const pairing = await sourceApi.machines.pairingCode.mutate()
          await run(spec, [
            'setup',
            '--join',
            encodeJoin({ v: 1, serverUrl: sourceUrl, pairCode: pairing.code }),
            '--persist',
            'detached',
          ])
        }
        const targetId = read(target, 'machine.json').supervisor.machineId
        const observerId = read(observer, 'machine.json').supervisor.machineId
        await waitForTransfer(async () => {
          const rows = await sourceApi.machines.list.query()
          return (
            [sourceId, targetId, observerId].every((id) =>
              rows.some(
                (row) =>
                  row.id === id &&
                  row.online &&
                  row.presenceSource === 'supervisor' &&
                  row.deliveryCaps?.includes(SERVER_MOVE_CAPABILITY),
              ),
            ) && rows.find((row) => row.id === targetId)?.serverMoveEligibility?.eligible === true
          )
        }, `${label} real transfer eligibility`)
        // Supervisor presence precedes agent transport. Endpoint handoff correctly
        // leaves offline machines behind, so every intended participant must have
        // a real current daemon connection before the transfer snapshots the fleet.
        await waitForTransfer(
          () => specs.every((spec) => daemonReady(spec, sourceUrl)),
          `${label} source target and observer daemon readiness`,
        )
        // What the source's row says about the target's services when the move starts: the
        // package carries it, and the new server tells the target's supervisor from it.
        const preMoveTargetRow = (await sourceApi.machines.list.query()).find(
          (row) => row.id === targetId,
        )?.serviceAssignment
        const started = await sourceApi.machines.moveServer.mutate({
          targetMachineId: targetId,
          publicUrl,
          bindHost: '127.0.0.1',
          confirmation: 'TRANSFER SERVER',
        })
        expect(started.started).toBe(true)
        if (!started.started) throw new Error('server transfer did not start')
        if (interrupted) {
          await waitForTransfer(() => existsSync(marker), `${label} source crashed after promotion`)
          await waitForTransfer(
            async () => {
              try {
                const operation = await sourceApi.operations.active.query({ group: 'lifecycle' })
                const awaiting = operation?.awaiting
                return (
                  Array.isArray(awaiting) &&
                  awaiting.some(
                    (ask: unknown) =>
                      typeof ask === 'object' &&
                      ask !== null &&
                      'id' in ask &&
                      ask.id === 'server-move-recovery',
                  )
                )
              } catch {
                return false
              }
            },
            `${label} fenced recovery surface`,
            120_000,
          )
          // Check the fence while the target is down. Its reconnect now
          // reconciles the promotion proof automatically (POD-9224).
          await run(target, ['stop'])
          await expect(
            sourceApi.issues.create.mutate({
              repoPath: TEST_ROOT,
              title: 'Must remain fenced',
              startNow: false,
            }),
          ).rejects.toThrow()
          await run(target, [])
          await waitForTransfer(
            async () => (await version(target)) !== undefined,
            `${label} restarted target`,
          )
        }
        await waitForTransfer(
          () => {
            try {
              return (
                read(source, 'config.json').mode === 'daemon' &&
                read(source, '.server-transfer/journal.json').state === 'committed' &&
                read(target, 'config.json').mode === 'server' &&
                read(target, 'config.json').serverUrl === undefined
              )
            } catch {
              return false
            }
          },
          `${label} durable finalization`,
          120_000,
        )
        const assertTopology = async (targetAgentState: 'available') => {
          // What the wait saw last, for its timeout's message.
          let seen: unknown
          await waitForTransfer(
            async () => {
              try {
                const rows = await targetApi.machines.list.query()
                seen = {
                  connectivity: specs.map((spec) => read(spec, 'machine.json').connectivity),
                  rows: rows.map((row) => ({
                    id: row.id,
                    online: row.online,
                    presenceSource: row.presenceSource,
                    agentExecution: row.services?.agentExecution.state,
                  })),
                }
                return (
                  // Presence can still describe the pre-restart process during
                  // its grace period. Wait for the actual durable endpoint
                  // publications before judging all three finalized runtimes.
                  specs.every((spec) => {
                    const connectivity = read(spec, 'machine.json').connectivity
                    return (
                      connectivity.state === 'connected' &&
                      connectivity.serverUrl === `ws://127.0.0.1:${target.port}`
                    )
                  }) &&
                  [sourceId, targetId, observerId].every((id) =>
                    rows.some(
                      (row) => row.id === id && row.online && row.presenceSource === 'supervisor',
                    ),
                  ) &&
                  rows.find((row) => row.id === targetId)?.services?.agentExecution.state ===
                    targetAgentState &&
                  rows.find((row) => row.id === sourceId)?.services?.agentExecution.state ===
                    'available'
                )
              } catch (error) {
                seen = { error: String(error) }
                return false
              }
            },
            `${label} rebound supervisor planes`,
            120_000,
          ).catch((error: unknown) => {
            throw new Error(
              `${String(error)}; expected target agents ${targetAgentState}; ids source=${sourceId} target=${targetId} observer=${observerId}; last seen ${JSON.stringify(seen)}`,
            )
          })
          expect(read(source, 'machine.json').supervisor.assignment).toEqual({
            server: false,
            agentExecution: true,
          })
          // Moving the server preserves the target's existing agent assignment.
          expect(
            read(target, 'machine.json').supervisor.assignment,
            `target assignment; source row before the move ${JSON.stringify(preMoveTargetRow)}, target row now ${JSON.stringify((await targetApi.machines.list.query()).find((row) => row.id === targetId)?.serviceAssignment)}`,
          ).toEqual({
            server: true,
            agentExecution: true,
          })
          for (const spec of specs) {
            expect(read(spec, 'machine.json').connectivity).toMatchObject({
              state: 'connected',
              serverUrl: `ws://127.0.0.1:${target.port}`,
            })
          }
          expect(await version(source)).toBeUndefined()
          const rows = await targetApi.machines.list.query()
          expect(rows.find((row) => row.id === sourceId)?.serviceAssignment).toEqual({
            server: false,
            agentExecution: true,
          })
          expect(rows.find((row) => row.id === targetId)?.serviceAssignment).toEqual({
            server: true,
            agentExecution: true,
          })
        }
        // The real end state, with no restart: the target's move daemon is replaced by a fresh
        // daemon on its own new server, so the target is online and runs agents.
        await assertTopology('available')
        for (const spec of [source, target]) await run(spec, ['stop'])
        // Restart the actual finalized durable state. The focused runtime tests
        // separately inject the config/assignment atomic-write crash window.
        await run(target, [])
        await run(source, [])
        await assertTopology('available')
        // A completed move must not hide failed presence callbacks behind the
        // SQLite fence. Check both the live seal and recovery-only reconnects.
        for (const spec of specs) {
          const file = Bun.file(join(spec.stateDir, 'logs/server.log'))
          if (!(await file.exists())) continue
          const tail = await file.slice(Math.max(0, file.size - 262_144)).text()
          expect(
            tail.includes('attempt to write a readonly database'),
            `${label}: readonly write in ${spec.stateDir}; see bounded failure diagnostics`,
          ).toBe(false)
        }
        console.log(
          `PASS ${label}: compiled transfer, three endpoint rebinds, durable assignments, finalized restarts${interrupted ? ', sealed-source refusal and target restart during recovery' : ''}`,
        )
      } catch (error) {
        console.error(await transferDiagnostics(specs, marker))
        throw error
      } finally {
        for (const spec of specs) await runPackagedCli(executable, spec, ['stop']).catch(() => {})
      }
    }, 480_000)
  }

  it('claims an absent named root before the compiled launcher writes instance configuration', async () => {
    const namedSpec = makeSpec('blue', 'cold-blue')
    expect(existsSync(namedSpec.stateDir)).toBe(false)
    const executable = buildPackagedCli()
    const child = spawn(executable, ['channel', 'edge'], {
      cwd: ROOT,
      env: instanceEnv(namedSpec, {
        PODIUM_ABDUCO: undefined,
        PODIUM_ADOPT_STATE: undefined,
        PODIUM_APP_VERSION: '9.9.9',
        PODIUM_RUN_MODE: 'detached',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const code = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('compiled CLI timed out'))
      }, 20_000)
      child.once('error', reject)
      child.once('exit', (value) => {
        clearTimeout(timeout)
        resolve(value ?? 1)
      })
    })

    expect(code, `${stdout}\n${stderr}`).toBe(0)
    expect(
      JSON.parse(readFileSync(join(namedSpec.stateDir, 'instance.json'), 'utf8')),
    ).toMatchObject({ instanceId: 'blue' })
    expect(JSON.parse(readFileSync(join(namedSpec.stateDir, 'config.json'), 'utf8'))).toMatchObject(
      {
        updateChannel: 'edge',
      },
    )

    const named = startInstance(namedSpec, {
      PODIUM_ADOPT_STATE: undefined,
      PODIUM_ABDUCO: join(namedSpec.stateDir, 'bin', 'abduco'),
    })
    await waitUntil(async () => (await version(named))?.instanceId === 'blue', 'clean named server')
    expect(JSON.parse(readFileSync(join(namedSpec.stateDir, 'config.json'), 'utf8'))).toMatchObject(
      { mode: 'all-in-one' },
    )
    // S8 imports the channel into deployment settings on the first server boot.
    const namedDatabase = openDatabase(join(namedSpec.stateDir, 'podium.db'), { readOnly: true })
    try {
      const workspaces = namedDatabase
        .prepare("SELECT DISTINCT workspace_id AS id FROM workspace_meta WHERE key = 'settings'")
        .all() as {
        id: string
      }[]
      expect(workspaces).toHaveLength(1)
      const workspace = workspaces[0]
      if (!workspace) throw new Error('configured instance has no workspace')
      const settings = namedDatabase
        .prepare("SELECT value FROM workspace_meta WHERE workspace_id = ? AND key = 'settings'")
        .get(workspace.id) as { value: string }
      expect(JSON.parse(settings.value).deployment.updateChannel).toBe('edge')
    } finally {
      namedDatabase.close()
    }
    const stopped = await runCli(named, ['stop'])
    expect(stopped.code, stopped.stderr).toBe(0)
    await waitUntil(
      () => named.child.exitCode !== null || named.child.signalCode !== null,
      'cold named parent cleanup',
      15_000,
    )
    expect(await version(named)).toBeUndefined()
    expect(await endpointIsListening(named.hookPort)).toBe(false)
    expect(await endpointIsListening(named.relayPort)).toBe(false)
    console.log('cold-launch cleanup', {
      exitCode: named.child.exitCode,
      signalCode: named.child.signalCode,
    })
  }, 60_000)

  it('keeps live runtimes, agents, commands, data, and lifecycle disjoint', async () => {
    const compatSpec = makeSpec('default')
    await seedNamedState(compatSpec)
    const compat = startInstance(compatSpec)
    const namedSpec = makeSpec('blue')
    await seedNamedState(namedSpec)
    const named = startInstance(namedSpec, { PODIUM_ADOPT_STATE: '1' })
    await waitUntil(async () => (await version(compat))?.instanceId === 'default', 'compat server')
    await waitUntil(async () => (await version(named))?.instanceId === 'blue', 'named server')
    // Each deployment has its own enrolled owner and signed-in cookie. A
    // cookie from the other live instance cannot authorize its data plane.
    for (const [target, foreign] of [
      [compat, named],
      [named, compat],
    ] as const) {
      const cookie = ownerCookies.get(foreign.stateDir)
      if (!cookie) throw new Error('instance owner never signed in')
      const denied = await fetch(`http://127.0.0.1:${target.port}/trpc/machines.list`, {
        headers: { ...TRPC_REQUEST_HEADERS, cookie },
      })
      expect(denied.status).toBe(401)
    }
    for (const instance of [compat, named]) {
      await waitUntil(async () => {
        const rows = await trpc(instance).machines.list.query()
        return (
          rows.length === 1 &&
          rows[0]?.online === true &&
          rows[0]?.presenceSource === 'supervisor' &&
          rows[0]?.services?.server.state === 'available' &&
          rows[0]?.services?.agentExecution.state === 'available'
        )
      }, `${instance.id} all-in-one supervisor`)
    }
    for (const [port, label] of [
      [compat.hookPort, 'compat hook'],
      [named.hookPort, 'named hook'],
      [compat.relayPort, 'compat relay'],
      [named.relayPort, 'named relay'],
    ] as const)
      await waitUntil(() => endpointIsListening(port), label)

    expect(
      new Set([
        compat.port,
        named.port,
        compat.hookPort,
        named.hookPort,
        compat.relayPort,
        named.relayPort,
      ]).size,
    ).toBe(6)
    expect(JSON.parse(readFileSync(join(compat.stateDir, 'instance.json'), 'utf8'))).toMatchObject({
      instanceId: 'default',
    })
    expect(JSON.parse(readFileSync(join(named.stateDir, 'instance.json'), 'utf8'))).toMatchObject({
      instanceId: 'blue',
    })
    // A NAMED INSTANCE GETS A PRIVATE abduco SOCKET ROOT, and since POD-2853
    // that root is NOT under its state directory. It used to be
    // `<state>/runtime/abduco`, and the composed socket path
    // (`<root>/abduco/<user>/podium-<instance>-<uuid>@<host>`) then ran past the
    // 108-byte `sun_path` ceiling on the documented state layout — measured at
    // 121 bytes — so every terminal spawn on a named instance died with
    // "create-session: File name too long". The daemon still pins this root:
    // nothing spawns on abduco any more (POD-4986), but it is where the abduco
    // sessions an older Podium started live, and adoption looks there.
    expect(existsSync(join(compat.stateDir, 'runtime', 'abduco'))).toBe(false)
    expect(existsSync(join(named.stateDir, 'runtime', 'abduco'))).toBe(false)
    const namedSocketRoot = instanceSocketRuntimeDir('blue', named.stateDir)
    expect(existsSync(namedSocketRoot)).toBe(true)
    // AND IT FITS, which is the property the old pin failed. Asserted with the
    // real user and host, because those bytes are in the same budget.
    const namedAbducoSocket = abducoSocketPathname(
      namedSocketRoot,
      longestDurableLabelFor('blue'),
      userInfo().username,
      hostname(),
    )
    expect(unixSocketPathFits(namedAbducoSocket), namedAbducoSocket).toBe(true)
    // podium-host, which every new session starts on, binds under
    // `<runtime dir>/hosts/<instance>/` — outside the state tree when a user
    // runtime dir exists; the daemon inherits this process's runtime dir, so
    // the path derived here is the one it binds. Asserted with the longest
    // label the instance can mint, because that is the one that must fit.
    const namedHostSocket = hostSocketPath(longestDurableLabelFor('blue'), {
      ...process.env,
      PODIUM_INSTANCE: 'blue',
    })
    expect(unixSocketPathFits(namedHostSocket), namedHostSocket).toBe(true)

    const instanceOwners = new Set<string>()
    const inspectBoot = (spec: InstanceSpec) => {
      const db = openDatabase(join(spec.stateDir, 'podium.db'))
      const rows = db
        .prepare(`SELECT m.id, g.grantee AS ownerUserId FROM machines m LEFT JOIN grants g
          ON g.resource_kind = 'machine' AND g.resource_id = m.id AND g.custody = 1 ORDER BY m.id`)
        .all() as { id: string; ownerUserId: string | null }[]
      const columns = db.prepare('PRAGMA table_info(machines)').all() as { name: string }[]
      const owner = earliestAdminMember(db)
      db.close()
      expect(rows).toHaveLength(1)
      expect(owner).toBeDefined()
      expect(rows[0]?.ownerUserId).toBe(owner)
      if (owner) instanceOwners.add(owner)
      expect(rows.some((row) => row.ownerUserId === null)).toBe(false)
      expect(rows.some((row) => row.id === 'local' || row.id === '__local__')).toBe(false)
      expect(columns.some((column) => column.name === 'instance_id')).toBe(false)
      return rows[0]!.id
    }
    const compatMachineId = inspectBoot(compat)
    const namedMachineId = inspectBoot(named)
    expect(instanceOwners.size).toBe(2)
    expect(JSON.parse(readFileSync(join(compat.stateDir, 'machine.json'), 'utf8')).machineId).toBe(
      compatMachineId,
    )
    expect(JSON.parse(readFileSync(join(named.stateDir, 'machine.json'), 'utf8')).machineId).toBe(
      namedMachineId,
    )

    // A second authenticated member is still inside the SAME named deployment,
    // but the instance label grants no execute authority over its host machine.
    const memberCookie = memberCookies.get(named.stateDir)
    if (!memberCookie) throw new Error('named member never signed in')
    const memberApi = trpc(named, memberCookie)
    await expect(
      memberApi.sessions.create.mutate({
        agentKind: 'shell',
        cwd: ROOT,
        machineId: namedMachineId,
      }),
    ).rejects.toThrow(/unknown machine/)
    expect(await trpc(named).sessions.list.query()).toEqual([])

    const namedOwnerApi = trpc(named)
    const namedOwnerSession = await namedOwnerApi.sessions.create.mutate({
      agentKind: 'shell',
      cwd: ROOT,
      machineId: namedMachineId,
    })
    // The launch record is answered before the machine-bound launch inserts the row.
    let namedOwnerRow: { durableLabel: string } | undefined
    await waitUntil(() => {
      const db = openDatabase(join(named.stateDir, 'podium.db'))
      try {
        namedOwnerRow = db
          .prepare('SELECT durable_label AS durableLabel FROM sessions WHERE id = ?')
          .get(namedOwnerSession.sessionId) as { durableLabel: string } | undefined
        return namedOwnerRow !== undefined
      } finally {
        db.close()
      }
    }, 'named owner session row')
    if (!namedOwnerRow) throw new Error('named owner session row was not readable')
    expect(namedOwnerRow.durableLabel).toBe(`podium-blue-${namedOwnerSession.sessionId}`)
    expect(namedOwnerRow.durableLabel).not.toContain('user:')
    await namedOwnerApi.sessions.kill.mutate({ sessionId: namedOwnerSession.sessionId })

    // Fresh self-hosted CLI: a listening supervisor/daemon does not establish a
    // repo placement. Exhaust the bounded wait and preserve the S9 refusal.
    const refusedAt = Date.now()
    const beforeDiscovery = await runCli(compat, [
      'issue',
      'create',
      '--repoPath',
      ROOT,
      '--title',
      'Before discovery',
      '--json',
    ])
    expect(beforeDiscovery.code).toBe(1)
    expect(jsonOutput(beforeDiscovery).error).toBe(
      `no reporting machine for repo path ${ROOT}; choose a machine or wait for discovery`,
    )
    expect(Date.now() - refusedAt).toBeGreaterThanOrEqual(5_000)
    expect(await trpc(compat).issues.list.query({})).toEqual([])

    // This row proves instance routing. Explicitly register the fixture checkout
    // on each daemon's machine, rather than relying on home discovery to find a
    // worktree outside the fixture's private agent home. The first registration
    // arrives while the real operator CLI is waiting for its first repo report.
    const title = 'Default runtime acceptance'
    const creating = runCli(compat, [
      'issue',
      'create',
      '--repoPath',
      ROOT,
      '--title',
      title,
      '--json',
    ])
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    await trpc(compat).repos.add.mutate({ path: ROOT, machineId: compatMachineId })
    await trpc(named).repos.add.mutate({ path: ROOT, machineId: namedMachineId })
    const created = await creating
    expect(created.code, created.stderr).toBe(0)
    const compatList = await runCli(compat, ['issue', 'list', '--repoPath', ROOT, '--json'])
    const namedList = await runCli(named, ['issue', 'list', '--repoPath', ROOT, '--json'])
    expect(compatList.code, compatList.stderr).toBe(0)
    expect(namedList.code, namedList.stderr).toBe(0)
    const compatIssues = jsonOutput(compatList).data as Array<{ id: string; title: string }>
    const namedIssues = jsonOutput(namedList).data as Array<{ id: string; title: string }>
    const compatIssue = compatIssues.find((issue) => issue.title === title)
    expect(compatIssue).toBeDefined()
    expect(namedIssues.some((issue) => issue.title === title)).toBe(false)
    if (!compatIssue) throw new Error('compat issue was not persisted')
    expect((await runCli(named, ['issue', 'show', compatIssue.id, '--json'])).code).toBe(1)
    const foreignMutation = await runCli(named, [
      'issue',
      'update',
      compatIssue.id,
      '--title',
      'Crossed instance boundary',
      '--json',
    ])
    expect(foreignMutation.code).toBe(1)
    const compatAfterMutation = await runCli(compat, ['issue', 'show', compatIssue.id, '--json'])
    expect(compatAfterMutation.code, compatAfterMutation.stderr).toBe(0)
    expect((jsonOutput(compatAfterMutation).data as { title: string }).title).toBe(title)

    const relay = `http://127.0.0.1:${compat.relayPort}/agent/fake`
    const mismatch = await runCli(named, ['issue', 'list', '--repoPath', ROOT], {
      PODIUM_NO_RELAY: undefined,
      PODIUM_AGENT_RELAY: relay,
      PODIUM_SESSION_INSTANCE: 'default',
    })
    expect(mismatch.code).toBe(2)
    expect(mismatch.stderr).toContain("belongs to instance 'default', not 'blue'")
    const explicit = await runCli(named, ['issue', 'list', '--repoPath', ROOT, '--json'], {
      PODIUM_NO_RELAY: '1',
      PODIUM_AGENT_RELAY: relay,
      PODIUM_SESSION_INSTANCE: 'default',
    })
    expect(explicit.code, explicit.stderr).toBe(0)
    expect(jsonOutput(explicit).data).toEqual([])

    const compatApi = trpc(compat)
    const namedApi = trpc(named)
    const { sessionId } = await compatApi.sessions.create.mutate({ agentKind: 'shell', cwd: ROOT })
    await waitUntil(
      async () => (await compatApi.sessions.list.query()).some((s) => s.sessionId === sessionId),
      'compat session row',
    )
    expect((await namedApi.sessions.list.query()).some((s) => s.sessionId === sessionId)).toBe(
      false,
    )
    await namedApi.sessions.kill.mutate({ sessionId })
    expect((await compatApi.sessions.list.query()).some((s) => s.sessionId === sessionId)).toBe(
      true,
    )
    await compatApi.sessions.kill.mutate({ sessionId })
    await waitUntil(
      async () => !(await compatApi.sessions.list.query()).some((s) => s.sessionId === sessionId),
      'compat session teardown',
    )

    const stopCompat = await runCli(compat, ['stop'])
    expect(stopCompat.code, stopCompat.stderr).toBe(0)
    await waitUntil(() => compat.child.exitCode !== null, 'compat exit')
    expect(await version(compat)).toBeUndefined()
    expect(await endpointIsListening(compat.hookPort)).toBe(false)
    expect((await version(named))?.instanceId).toBe('blue')
    expect(await endpointIsListening(named.hookPort)).toBe(true)
    expect(await endpointIsListening(named.relayPort)).toBe(true)

    const stopNamed = await runCli(named, ['stop'])
    expect(stopNamed.code, stopNamed.stderr).toBe(0)
    await waitUntil(() => named.child.exitCode !== null, 'named exit')
  }, 180_000)
})
