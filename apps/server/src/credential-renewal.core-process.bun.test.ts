/**
 * A CHATGPT RENEWAL IN AN API PROCESS RESTARTS THE MACHINE'S SESSIONS (POD-8361), on both engines.
 *
 * Process A has only the `api` role, process M the `machine` role (with the worker's jobs). A
 * ChatGPT sign-in through A makes the credential; two running Codex sessions on the machine run on
 * it, a third runs on no credential. With M stopped, the same person signs in with ChatGPT again
 * through A: the renewal writes one `session.run` restart per session on the credential, in A,
 * from rows. M starts, hands each restart to its daemon (the test, on a raw socket) once, and
 * each restart's result settles its session live. The third session is not touched.
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { asSessionId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import postgres from 'postgres'
import type WebSocket from 'ws'
import { FAKE_CLIENT_ID, fakeOpenAi } from './modules/credentials/chatgpt-plan/fake-openai'
import { OPENAI_AUTH_ISSUER } from './modules/credentials/chatgpt-plan/openai'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
type Engine = 'sqlite' | 'pg'

const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]
const CWD = '/core-test'
const API = 0
const MACHINE = 1

/** The fake OpenAI on a loopback port, for every Core of the cluster. */
function servedOpenAi() {
  const openai = fakeOpenAi()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const url = new URL(request.url)
      return await openai.fetch(`${OPENAI_AUTH_ISSUER}${url.pathname}`, {
        method: request.method,
        body: request.method === 'GET' ? undefined : await request.text(),
      })
    },
  })
  return { openai, origin: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) }
}

/** Run one query beside the Cores. */
async function query(
  cluster: Cluster,
  engine: Engine,
  text: string,
  params: (string | number)[] = [],
): Promise<Record<string, unknown>[]> {
  if (engine === 'sqlite') {
    const db = new Database(cluster.databaseLocation)
    try {
      db.run('PRAGMA busy_timeout = 5000')
      return db.query(text).all(...params) as Record<string, unknown>[]
    } finally {
      db.close()
    }
  }
  const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
  try {
    const numbered = text.replace(
      /\?/g,
      (() => {
        let at = 0
        return () => `$${++at}`
      })(),
    )
    return [...(await sql.unsafe(numbered, params))]
  } finally {
    await sql.end()
  }
}

/** The test's daemon: what the server sent it, and a way to answer. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 20_000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await Bun.sleep(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'
const isRun =
  (sessionId: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' &&
    frame.kind === 'session.run' &&
    (frame.body as { sessionId?: string }).sessionId === sessionId

/** Wait for `check`, with a bounded failure. */
async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(50)
  }
}

/** A sign-in with ChatGPT through `index`, completed by the pasted address. */
async function signIn(cluster: Cluster, openai: ReturnType<typeof fakeOpenAi>, index: number) {
  const started = await cluster.client(index).credentials.chatgptSignInStart.mutate({
    label: 'Renewed plan',
  })
  expect(started.via).toBe('paste')
  const url = new URL(started.authorizeUrl)
  openai.state.nonce = url.searchParams.get('nonce') ?? ''
  const pasted = new URL('http://127.0.0.1:1455/auth/callback')
  pasted.searchParams.set('code', `FAKE-code-${randomUUID()}`)
  pasted.searchParams.set('state', url.searchParams.get('state') ?? '')
  pasted.searchParams.set('client_id', FAKE_CLIENT_ID)
  return await cluster.client(index).credentials.chatgptSignInComplete.mutate({
    attemptId: started.attemptId,
    pastedUrl: pasted.toString(),
  })
}

/** Connect the daemon to M, report its inventory, and say which sessions it runs. */
async function connect(cluster: Cluster, daemon: CoreTestDaemon, running: readonly string[]) {
  const databaseId = `database-${daemon.machineId}`
  const reports = daemonReportHistory(databaseId)
  const socket = await cluster.connectDaemon(MACHINE, daemon, CAPS)
  const link = daemonOn(socket)
  await reports.attach(link)
  await reports.send(inventoryValueItems(fixtureInventory()))
  link.send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 })
  link.send({
    type: 'machineSessionsHeld',
    requestId: (await link.waitFor(isHeldRequest)).requestId,
    sessions: running.map((sessionId) => ({
      sessionId: asSessionId(sessionId),
      durableLabel: `podium-${sessionId}`,
      state: 'running' as const,
      bind: { cmd: 'codex', cwd: CWD, agentKind: 'codex' as const },
    })),
    otherDurableLabels: [],
  })
  return { socket, link, reports, databaseId }
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a ChatGPT renewal in an api process restarts each session on it once, on the machine process', async (engine) => {
  const api = servedOpenAi()
  const env = { PODIUM_DEVELOPMENT: '1', PODIUM_CORE_TEST_OPENAI_API: api.origin }
  const cluster = await startCoreTestCluster(engine, {
    env: { 0: env, 1: env },
    roles: { 0: 'api', 1: 'machine,worker' },
    backgroundWorker: { 1: 'inline' },
  })
  let socket: WebSocket | undefined
  try {
    const { code } = (await cluster.session(MACHINE, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(MACHINE, code)

    // The first sign-in makes the credential.
    expect(await signIn(cluster, api.openai, API)).toMatchObject({ state: 'signed-in' })
    const [credential] = await query(
      cluster,
      engine,
      "SELECT id FROM credentials WHERE type = 'openai.chatgpt-plan'",
    )
    const credentialId = String(credential?.id)

    // Two running Codex sessions on it, and one on no credential.
    const onPlan = [randomUUID(), randomUUID()]
    const untouched = randomUUID()
    for (const sessionId of [...onPlan, untouched]) {
      await cluster.sessionRow(MACHINE, {
        op: 'seed',
        row: {
          sessionId,
          machineId: daemon.machineId,
          status: 'live',
          resume: { kind: 'codex-thread', value: `thread-${sessionId}` },
          agentKind: 'codex',
          requestedDriverId: 'codex-app-server',
          ...(sessionId === untouched ? {} : { credentialId }),
        },
      })
    }

    // M is stopped: the renewal through A writes the restarts on its own.
    await cluster.kill(MACHINE)
    expect(await signIn(cluster, api.openai, API)).toMatchObject({ state: 'signed-in' })
    // The same account: the credential renewed, not a second one.
    expect(
      await query(cluster, engine, "SELECT id FROM credentials WHERE type = 'openai.chatgpt-plan'"),
    ).toEqual([{ id: credentialId }])
    const runs = async () =>
      await query(
        cluster,
        engine,
        "SELECT partition_key AS partition, state, body_json FROM machine_commands WHERE kind = 'session.run'",
      )
    const written = await runs()
    expect(written.map((row) => row.partition).sort()).toEqual(
      onPlan.map((sessionId) => `session:${sessionId}`).sort(),
    )
    for (const row of written) {
      expect(row.state).toBe('waiting')
      // Text on SQLite, parsed by the driver on Postgres.
      const body = typeof row.body_json === 'string' ? JSON.parse(row.body_json) : row.body_json
      expect(body).toMatchObject({ wish: { replace: true } })
    }
    expect(cluster.output(API)).not.toContain('keep the old tokens')

    // M is back with its daemon: each restart is handed over once and its result settles it.
    await cluster.start(MACHINE)
    const linked = await connect(cluster, daemon, [...onPlan, untouched])
    socket = linked.socket
    const { link, reports, databaseId } = linked
    let mark = 0
    for (const sessionId of onPlan) {
      const command = await link.waitFor(isRun(sessionId))
      expect(command.body).toMatchObject({
        sessionId,
        wish: { replace: true },
        setup: { priorStatus: 'live' },
      })
      mark = Math.max(mark, command.seq)
      link.send({ type: 'machineCommandsReceived', databaseId, epoch: command.epoch, mark })
      link.send({
        type: 'bind',
        sessionId,
        cmd: 'codex',
        cwd: CWD,
        agentKind: 'codex',
        geometry: { cols: 80, rows: 24 },
      } as DaemonMessage)
      const saved = await reports.send([
        {
          kind: 'machineCommandResult',
          body: {
            epoch: command.epoch,
            id: command.id,
            state: 'succeeded',
            result: { cwd: CWD, oldStopped: true },
          },
        },
      ])
      expect(saved.refused).toEqual([])
    }
    await until('both restarts to end succeeded with their sessions live', async () => {
      const ended = await runs()
      if (!ended.every((row) => row.state === 'succeeded')) return false
      for (const sessionId of onPlan) {
        const row = (await cluster.sessionRow(MACHINE, { op: 'read', sessionId })) as {
          status?: string
        } | null
        if (row?.status !== 'live') return false
      }
      return true
    })
    // Once each, and nothing for the session on no credential.
    await Bun.sleep(1_000)
    for (const sessionId of onPlan) expect(link.frames.filter(isRun(sessionId))).toHaveLength(1)
    expect(link.frames.filter(isRun(untouched))).toEqual([])
    expect(await runs()).toHaveLength(2)
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- api ---\n${cluster.output(API)}\n--- machine ---\n${cluster.output(MACHINE)}`,
      { cause: error },
    )
  } finally {
    socket?.terminate()
    await cluster.close()
    api.close()
  }
}, 240_000)
