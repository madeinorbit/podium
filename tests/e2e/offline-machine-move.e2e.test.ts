/**
 * A MACHINE THAT WAS OFFLINE WHILE ITS SERVER MOVED FINDS THE NEW SERVER BY ITSELF (POD-9199).
 *
 * Real processes: the old server, the new server, the machine's daemon and its agent; the machine's
 * supervisor link runs here, on the machine's own state directory. The old server dies in the middle
 * of a turn, so the daemon keeps the end of that turn; then the daemon stops too. The workspace
 * moves, the old address answers with the moved notice, and the daemon starts again with nothing
 * changed on its machine.
 *
 * The move itself is not run here (`hosted-move.test.ts` runs it, with the package and the import):
 * the new server starts on a copy of the old one's state, and the old one retires with the real
 * `applySourceDemotion` and a statement signed with the update key from its own database.
 */

import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId, SELF_HOSTED_WORKSPACE_ID } from '@podium/model'
import { TRPC_REQUEST_HEADERS, wireSchemaDigest } from '@podium/protocol'
import { forgetConfig, loadConfig, saveConfig } from '@podium/runtime/config'
import { readDaemonHealth } from '@podium/runtime/daemon-health'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  saveSupervisorState,
} from '@podium/runtime/machine-supervisor'
import { type MovedNoticeServer, serveMovedNotice } from '@podium/runtime/moved-notice'
import { applySourceDemotion } from '@podium/runtime/transfer-lifecycle'
import {
  installSecretsAt,
  readOrCreateUpdateSigningKey,
  signMoveStatement,
} from '@podium/runtime/update-signing-key'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { afterAll, expect, it } from 'vitest'
import type { AppRouter } from '../../apps/server/src/router'
import {
  type DaemonProcessHandle,
  startDaemonProcess,
  startEntryProcess,
} from './daemon-restart-harness'
import { FAKE_CLAUDE_SOURCE } from './delivery/fake-claude'
import type { ServerProcessConfig } from './delivery/server-process'
import { freePort, waitFor } from './delivery/world'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

const ISOLATION_PORT = 9944
process.env.PODIUM_DEVELOPMENT = '1'
const harness = applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))

const SERVER_ENTRY = fileURLToPath(new URL('./delivery/server-process.ts', import.meta.url))
const PASSWORD = 'offline-machine-move-password'

const client = (port: number, cookie?: string) =>
  createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `http://127.0.0.1:${port}/trpc`,
        headers: { ...TRPC_REQUEST_HEADERS, ...(cookie ? { cookie } : {}) },
      }),
    ],
  })

async function login(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  })
  const cookie = res.headers.get('set-cookie')?.split(';')[0]
  if (!cookie) throw new Error(`login answered ${res.status}: ${await res.text()}`)
  return cookie
}

/** Run `work` with this process on another computer's state directory. */
function on<T>(dir: string, work: () => T): T {
  const before = process.env.PODIUM_STATE_DIR
  process.env.PODIUM_STATE_DIR = dir
  forgetConfig()
  try {
    return work()
  } finally {
    process.env.PODIUM_STATE_DIR = before
    forgetConfig()
  }
}

it('links to the new server with its session, and the turn that ended while no server answered arrives there', async () => {
  const root = mkdtempSync(join(harness.base, 'm-'))
  const keyFile = join(root, 'vault.key')
  const dirs = { old: join(root, 'old'), next: join(root, 'next'), machine: join(root, 'machine') }
  const records = join(root, 'records')
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  for (const dir of [dirs.old, dirs.machine, records, home, bin, join(home, 'work')])
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(root, 'fake-claude.cjs'), FAKE_CLAUDE_SOURCE)
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, 'fake-claude.cjs'))} "$@"\n`,
    { mode: 0o755 },
  )
  const processes: DaemonProcessHandle[] = []
  let supervisor: ReturnType<typeof createMachineSupervisorConnection> | undefined
  let notice: MovedNoticeServer | undefined
  const agentPids = new Set<number>()
  const machineToken = randomUUID()

  const startServer = async (stateDir: string, port: number): Promise<DaemonProcessHandle> => {
    const config: ServerProcessConfig = {
      port,
      machineToken,
      readyFile: join(root, `${port}.ready`),
    }
    const configPath = join(root, `${port}.json`)
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 })
    const server = await startEntryProcess({
      what: 'server',
      entry: SERVER_ENTRY,
      configPath,
      readyFile: config.readyFile,
      env: { PODIUM_STATE_DIR: stateDir, PODIUM_VAULT_KEY_FILE: keyFile },
      readyTimeoutMs: 120_000,
    })
    processes.push(server)
    return server
  }
  const agent = (
    sessionId: string,
  ): { t: string; pid: number; event?: string; status?: number; prompt?: string }[] => {
    const path = join(records, `${sessionId}.jsonl`)
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  }

  try {
    // The old server, set up as a person does it.
    const oldPort = await freePort()
    writeFileSync(join(dirs.old, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))
    const old = await startServer(dirs.old, oldPort)
    await client(oldPort).setup.complete.mutate({
      publicUrl: `http://127.0.0.1:${oldPort}`,
      password: PASSWORD,
    })
    await old.stop()
    const written = JSON.parse(readFileSync(join(dirs.old, 'config.json'), 'utf8'))
    delete written.publicUrl
    writeFileSync(join(dirs.old, 'config.json'), JSON.stringify({ ...written, port: oldPort }))
    await old.restart()
    const cookie = await login(oldPort)
    const before = client(oldPort, cookie)

    // The machine: it pairs through its supervisor, and its daemon runs beside it.
    on(dirs.machine, () => saveConfig({ mode: 'daemon', serverUrl: `ws://127.0.0.1:${oldPort}` }))
    const { code } = await before.machines.pairingCode.mutate({ podiumManaged: false })
    const state = loadSupervisorState(dirs.machine)
    state.assignment = { server: false, agentExecution: true }
    state.generation = 1
    saveSupervisorState(dirs.machine, state)
    const machineId = asMachineId(state.machineId)
    // The supervisor reads the machine's config as its own process does.
    process.env.PODIUM_STATE_DIR = dirs.machine
    const startSupervisor = (pairCode?: string) => {
      const connection = createMachineSupervisorConnection({
        liveDirectory: true,
        serverUrl: () => loadConfig().serverUrl ?? '',
        workspaceId: () => loadConfig().workspaceId,
        stateDir: dirs.machine,
        state: loadSupervisorState(dirs.machine),
        ...(pairCode ? { pairCode } : {}),
        name: 'laptop',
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
            state: 'available',
            observedAt: new Date().toISOString(),
          },
        }),
        onGrant: () => {},
      })
      connection.start()
      return connection
    }
    supervisor = startSupervisor(code)
    expect(await supervisor.waitUntilConnected(15_000)).toBe(true)
    const hookPort = await freePort()
    const daemon = await startDaemonProcess({
      dir: join(root, 'process'),
      env: {
        HOME: home,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        PODIUM_STATE_DIR: dirs.machine,
        PODIUM_NO_SCOPE: '1',
        PODIUM_LOG: 'info',
        PODIUM_TEST_DELIVERY_DIR: records,
        PODIUM_TEST_DELIVERY_HOOK_PORT: String(hookPort),
        PODIUM_TEST_DELIVERY_HOME: home,
      },
      options: {
        serverUrl: `ws://127.0.0.1:${oldPort}`,
        machineId,
        identityDir: dirs.machine,
        backend: 'host',
        discovery: {
          background: false,
          homeDir: home,
          cachePath: join(dirs.machine, 'discovery.db'),
        },
        metrics: { background: false },
        harnessUpdates: false,
        hooks: { port: hookPort, settingsDir: join(home, 'hooks') },
        agentRelay: { port: 0 },
      },
      readyTimeoutMs: 120_000,
    })
    processes.push(daemon)
    const said = () => daemon.output(6_000)
    const online = async (api: ReturnType<typeof client>) =>
      ((await api.machines.list.query()) as { id: string; online?: boolean }[]).some(
        (machine) => machine.id === machineId && machine.online === true,
      )
    await waitFor(() => online(before), 30_000, 'the machine online at the old server', said)

    const created = (await before.sessions.create.mutate({
      agentKind: 'claude-code',
      cwd: join(home, 'work'),
      machineId,
    })) as { sessionId?: string }
    const sessionId = created.sessionId as never as Parameters<
      typeof before.sessions.sendText.mutate
    >[0]['sessionId']
    if (!sessionId) throw new Error(`sessions.create answered ${JSON.stringify(created)}`)
    const session = async (api: ReturnType<typeof client>) =>
      (
        (await api.sessions.list.query()) as {
          sessionId: string
          status?: string
          agentState?: { phase?: string }
        }[]
      ).find((entry) => entry.sessionId === sessionId)
    const chat = async (api: ReturnType<typeof client>) =>
      JSON.stringify(
        await api.sessions.transcriptRead.query({ sessionId, direction: 'before', limit: 100 }),
      )
    await waitFor(
      async () => (await session(before))?.status === 'live' && agent(sessionId).length > 0,
      60_000,
      'the agent live',
      said,
    )
    for (const entry of agent(sessionId)) agentPids.add(entry.pid)

    // The old server goes away in the middle of a turn; the daemon keeps how the turn ended.
    writeFileSync(join(records, `${sessionId}.turn-ms`), '4000')
    await before.sessions.sendText.mutate({ sessionId, text: 'the turn nobody served' })
    await waitFor(
      async () =>
        agent(sessionId).some((entry) => entry.event === 'UserPromptSubmit') &&
        (await session(before))?.agentState?.phase === 'working',
      30_000,
      'the turn running',
      said,
    )
    await old.crash()
    await waitFor(
      () => agent(sessionId).some((entry) => entry.event === 'Stop' && entry.status === 200),
      30_000,
      'the turn ended while no server answered',
      said,
    )
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    await daemon.stop()
    supervisor.close()

    // The workspace moves while the machine is off.
    // Its files, not what its stopped processes left behind: run records and sockets.
    const processFiles = join(dirs.old, 'run')
    cpSync(dirs.old, dirs.next, {
      recursive: true,
      filter: (from) => from !== processFiles && !lstatSync(from).isSocket(),
    })
    const nextPort = await freePort()
    const nextConfig = JSON.parse(readFileSync(join(dirs.next, 'config.json'), 'utf8'))
    writeFileSync(join(dirs.next, 'config.json'), JSON.stringify({ ...nextConfig, port: nextPort }))
    await startServer(dirs.next, nextPort)
    const after = client(nextPort, await login(nextPort))
    expect((await session(after))?.agentState?.phase).toBe('working')
    expect(await chat(after)).not.toContain('"ok"')
    const movedTo = `http://127.0.0.1:${nextPort}`
    const signingKey = readOrCreateUpdateSigningKey(dirs.old, {
      allowCreate: false,
      secrets: installSecretsAt(keyFile),
    })
    notice = on(dirs.old, () => {
      applySourceDemotion({
        transferId: randomUUID(),
        serverUrl: movedTo,
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        appUrl: movedTo,
        statement: signMoveStatement(signingKey, {
          kind: 'hosted',
          movedTo,
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          at: new Date().toISOString(),
        }),
      })
      // As the old computer's parent serves it: from the config alone.
      const config = loadConfig()
      if (!config.movedTo) throw new Error('the old server retired without a notice')
      return serveMovedNotice({
        movedTo: config.movedTo.url,
        appUrl: config.movedTo.appUrl,
        ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
        ...(config.movedTo.statement ? { statement: config.movedTo.statement } : {}),
        hostname: '127.0.0.1',
        port: config.movedTo.port,
      })
    })
    expect(await notice.ready).toBe(true)

    // The machine comes back, unchanged.
    forgetConfig()
    expect(loadConfig()).toMatchObject({ serverUrl: `ws://127.0.0.1:${oldPort}` })
    supervisor = startSupervisor()
    await daemon.restart()
    // The daemon's own record: the copy still shows the machine online from before the crash.
    await waitFor(
      () => {
        const health = readDaemonHealth(dirs.machine)
        return health?.state === 'connected' && health.serverUrl === `ws://127.0.0.1:${nextPort}`
      },
      40_000,
      'the new server accepting the daemon',
      said,
    )
    expect(await supervisor.waitUntilConnected(20_000)).toBe(true)
    forgetConfig()
    expect(loadConfig()).toMatchObject({
      mode: 'daemon',
      serverUrl: `ws://127.0.0.1:${nextPort}`,
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
    })

    // Its session is the same process, and what the daemon kept is in the workspace.
    await waitFor(
      async () => {
        const now = await session(after)
        return now?.status === 'live' && now.agentState?.phase === 'idle'
      },
      30_000,
      'the kept end of the turn at the new server',
      said,
    )
    await waitFor(
      async () => (await chat(after)).includes('"ok"'),
      30_000,
      'the kept reply in the chat',
      said,
    )
    writeFileSync(join(records, `${sessionId}.turn-ms`), '100')
    await after.sessions.sendText.mutate({ sessionId, text: 'a prompt from the new server' })
    await waitFor(
      () =>
        agent(sessionId).some((entry) => entry.prompt?.includes('a prompt from the new server')),
      30_000,
      'the agent taking a prompt from the new server',
      said,
    )
    expect(new Set(agent(sessionId).map((entry) => entry.pid))).toEqual(agentPids)
  } finally {
    supervisor?.close()
    notice?.stop()
    for (const child of processes) if (child.alive()) await child.crash().catch(() => undefined)
    for (const pid of agentPids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // It ended by itself.
      }
    }
    process.env.PODIUM_STATE_DIR = harness.stateDir
    forgetConfig()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}, 300_000)
