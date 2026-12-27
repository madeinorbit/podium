/**
 * WHICH WORKSPACE A LOG LINE IS FOR, ACROSS PROCESSES (POD-8104; design POD-8084, task 5b), on
 * each store engine. An api process P, a machine process M and a worker process W share one
 * database in hosted mode; workspaces A and B are provisioned and loaded on demand. Every process
 * keeps the records it writes (`PODIUM_CORE_TEST_LOG_RECORDS`) and has the operator token.
 *
 * - acceptance 1: on M, A's and B's daemon frames and client frames, interleaved, name their own
 *   workspace; on P, a bound request of A names A and one of B names B;
 * - acceptance 2 and 3: on W, the runs of A's and B's jobs name their workspace, and the scan's
 *   line about a job of a kind nobody defines names none (it is the process's);
 * - acceptance 4: A and B each have a machine with the SAME id, whose daemon forwards records:
 *   M files them in `fleet/<A>/<machine>.ndjson` and `fleet/<B>/<machine>.ndjson`, each with its
 *   own workspace's records only, and nothing directly under `fleet/`;
 * - acceptance 5: M's `GET /operator/workspaces` lists A's and B's sockets, holds, loads and
 *   frames; `POST /operator/workspaces/<A>/drain` closes A's sockets with 4503 workspace_moved,
 *   leaves B alone, and A loads again at its next connection;
 * - acceptance 3 and 6 (SQLite): a process holding its one workspace permanently, as a
 *   self-hosted server does (the fixture's ordinary shape), with its background worker child: a
 *   daemon frame names the workspace, the child's run of a job names it and the child's scan
 *   names none, and the process's boot lines name nothing.
 *
 * The other kinds of acceptance 1 and 2 (a composition's timer, a wake-up callback, the hub's
 * poll, a heartbeat, a host timer, a sink's first write) are `workspace-log-context.test.ts`.
 */
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_SYNC_HTTP_V1, CLIENT_WIRE_VERSION, WORKSPACE_MOVED_CLOSE } from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { fleetLogFile } from '@podium/runtime/forwarded-log-files'
import WebSocket from 'ws'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import { TEST_JOB_LOG_MSG } from './test-support/core-test-job-kinds'
import {
  CORE_TEST_LOG_RECORDS_ENV,
  CORE_TEST_WORKER_RECORDS_FILE,
  type CoreLogRecord,
  ON_DEMAND_IDLE_DROP_MS_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import { liveDial } from './test-support/live-dial'
import type { TestStoreEngine } from './test-support/pg-test-database'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES: TestStoreEngine[] = ['sqlite', 'pg']
const A = 'ws_log_ctx_a'
const B = 'ws_log_ctx_b'
const P = 0
const M = 1
const W = 2
const TOKEN = 'core-test-operator-token-with-32-characters'

const ATTACHED = 'daemon attached — the machine is now online'
const MALFORMED = 'dropped a malformed frame'
const PROCEDURE_FAILED = 'tRPC procedure failed'
const UNKNOWN_KIND = 'a due job of a kind this process does not know'
const BOOT_STAGE = 'boot stage completed'
/**
 * The process's own boot stages (server.ts, and the database's open in store.ts). The stages of
 * a workspace's load (its vault, its registry's recovery) are that workspace's, and name it.
 */
const PROCESS_STAGES = new Set([
  'server entered',
  'backfill',
  'change capture',
  'planner statistics',
  'listen',
  'health exposed',
])
const processBootLines = async (cluster: Cluster, index: number) =>
  (await recordsOf(cluster, index, BOOT_STAGE)).filter((record) =>
    PROCESS_STAGES.has(String(record.stage)),
  )

async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await delay(25)
  }
}

const recordsOf = async (cluster: Cluster, index: number, ...msgs: string[]) =>
  (await cluster.workspace(index, { op: 'logRecords', msgs })) as CoreLogRecord[]

interface Member {
  memberId: string
  cookie: string
}

const memberIn = async (cluster: Cluster, workspaceId: string, name: string): Promise<Member> =>
  (await cluster.workspace(P, { op: 'member', workspaceId, name, role: 'admin' })) as Member

/** A daemon paired in `workspaceId` on M and linked there by its machine key. */
async function linkIn(cluster: Cluster, workspaceId: string, reuse?: CoreTestDaemon) {
  const { code } = (await cluster.workspace(M, { op: 'pairingCode', workspaceId })) as {
    code: string
  }
  const daemon = await cluster.pairDaemon(M, code, workspaceId, reuse)
  const socket = await cluster.connectDaemon(M, daemon, [], { [WORKSPACE_ID_HEADER]: workspaceId })
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (!isBinary) frames.push(JSON.parse(raw.toString()) as ControlMessage)
  })
  return {
    daemon,
    socket,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
  }
}

/** A client app's request socket to `workspaceId` on M, said hello and welcomed. */
async function clientIn(cluster: Cluster, workspaceId: string, cookie: string) {
  const route = cluster.routeIn(M, workspaceId, cookie)
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
  const frames: { type: string }[] = []
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
  socket.on('message', (raw, isBinary) => {
    if (!isBinary) frames.push(JSON.parse(raw.toString()) as { type: string })
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await until(() => frames.some((frame) => frame.type === 'welcome'), 'the client is welcomed')
  return { socket, closed }
}

/** The operator's view of process `index`. */
async function operatorView(cluster: Cluster, index: number) {
  const response = await fetch(`${cluster.route(index).httpUrl}/operator/workspaces`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  expect(response.status).toBe(200)
  return (await response.json()) as {
    workspaces: {
      workspaceId: string
      data: { holds: Record<string, number> } | null
      live: { clientSockets?: number; daemonLinks?: number; loadMs: number | null } | null
      entries: Record<'request' | 'frame' | 'job', { count: number; wallMs: number }>
    }[]
  }
}

test.each(
  ENGINES,
)('%s: every record of A names A and none of B, on P, M and W (acceptance 1 to 5)', async (engine) => {
  const env = {
    [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    [ON_DEMAND_IDLE_DROP_MS_ENV]: '60000',
    [CORE_TEST_LOG_RECORDS_ENV]: '1',
    PODIUM_OPERATOR_TOKENS: JSON.stringify({ test_operator: TOKEN }),
  }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { [P]: 'api', [M]: 'machine', [W]: 'worker' },
    jobPollMs: 100,
    env: { [P]: env, [M]: env, [W]: env },
  })
  const sockets: WebSocket[] = []
  try {
    const owners = {
      [A]: await memberIn(cluster, A, 'owner-a'),
      [B]: await memberIn(cluster, B, 'owner-b'),
    }

    // ACCEPTANCE 1 ON M: daemon frames. B's machine has the id of A's (acceptance 4).
    const linkedA = await linkIn(cluster, A)
    const linkedB = await linkIn(cluster, B, linkedA.daemon)
    sockets.push(linkedA.socket, linkedB.socket)
    const machineId = linkedA.daemon.machineId
    expect(linkedB.daemon.machineId).toBe(machineId)
    // Two records per workspace, each written after the handshake reply its socket waited for:
    // the pairing socket's and the key link's. A's two alone say nothing about B's.
    await until(
      async () => (await recordsOf(cluster, M, ATTACHED)).length >= 4,
      'both daemons are attached',
    )
    const attached = await recordsOf(cluster, M, ATTACHED)
    for (const record of attached) expect(record.machineId).toBe(machineId)
    expect(attached.map((record) => record.workspaceId)).toEqual([A, A, B, B])

    // Client frames, one malformed frame each (the warning is throttled to one a second).
    const clients = {
      [A]: await clientIn(cluster, A, owners[A].cookie),
      [B]: await clientIn(cluster, B, owners[B].cookie),
    }
    sockets.push(clients[A].socket, clients[B].socket)
    const clientWarnings = async () =>
      (await recordsOf(cluster, M, MALFORMED)).filter((record) => record.kind === 'client')
    clients[A].socket.send(JSON.stringify({ type: 'core-test-not-a-frame' }))
    await until(async () => (await clientWarnings()).length >= 1, 'A is warned')
    await delay(1_100)
    clients[B].socket.send(JSON.stringify({ type: 'core-test-not-a-frame' }))
    await until(async () => (await clientWarnings()).length >= 2, 'B is warned')
    expect((await clientWarnings()).map((record) => record.workspaceId)).toEqual([A, B])

    // ACCEPTANCE 1 ON P: replacing a machine that is still active fails in each workspace.
    // The log line names the request's workspace even though the machine id is the same.
    for (const workspace of [A, B, A] as const) {
      await expect(
        cluster
          .clientIn(P, workspace, owners[workspace].cookie)
          .machines.pairingCode.mutate({ replaceMachineId: machineId }),
      ).rejects.toThrow('replacement requires a revoked machine')
    }
    const failed = (await recordsOf(cluster, P, PROCEDURE_FAILED)).filter(
      (record) => record.path === 'machines.pairingCode',
    )
    expect(failed.map((record) => record.workspaceId)).toEqual([A, B, A])

    // ACCEPTANCE 2 AND 3 ON W: the runs name their workspace, the scan names none.
    for (const workspace of [A, B]) {
      await cluster.workspace(P, {
        op: 'scheduleJob',
        workspaceId: workspace,
        kind: 'test.job',
        key: `log-${workspace}`,
        payload: { log: workspace },
      })
    }
    await cluster.workspace(P, {
      op: 'scheduleJob',
      workspaceId: A,
      kind: 'core-test.unknown-kind',
      key: '',
      unknown: true,
    })
    await until(
      async () =>
        (await recordsOf(cluster, W, TEST_JOB_LOG_MSG)).length >= 2 &&
        (await recordsOf(cluster, W, UNKNOWN_KIND)).some(
          (r) => r.kind === 'core-test.unknown-kind',
        ),
      'W ran both jobs and scanned the unknown one',
    )
    const jobRecords = await recordsOf(cluster, W, TEST_JOB_LOG_MSG)
    expect(new Set(jobRecords.map((record) => record.probe))).toEqual(new Set([A, B]))
    for (const record of jobRecords) expect(record.workspaceId).toBe(record.probe as string)
    for (const record of await recordsOf(cluster, W, UNKNOWN_KIND))
      expect(record.workspaceId).toBeUndefined()
    for (const index of [P, M, W]) {
      const boot = await processBootLines(cluster, index)
      expect(boot.length).toBeGreaterThan(0)
      for (const record of boot) expect(record.workspaceId).toBeUndefined()
    }

    // ACCEPTANCE 4: the same machine id in A and B, each forwarding its own records.
    const batch = (text: string): DaemonMessage =>
      ({
        type: 'daemonLogBatch',
        records: [
          { ts: new Date().toISOString(), level: 'warn', ns: 'daemon:core-test', msg: text },
        ],
      }) as DaemonMessage
    linkedA.send(batch(`forwarded in ${A}`))
    linkedB.send(batch(`forwarded in ${B}`))
    const logDir = (await cluster.workspace(M, { op: 'logDir' })) as string
    const fileOf = (workspace: string) => join(logDir, fleetLogFile(workspace, machineId))
    const messagesIn = (workspace: string) =>
      existsSync(fileOf(workspace))
        ? readFileSync(fileOf(workspace), 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => (JSON.parse(line) as { msg: string }).msg)
        : []
    await until(
      () => messagesIn(A).length > 0 && messagesIn(B).length > 0,
      'both workspaces have their file',
    )
    expect(messagesIn(A)).toEqual([`forwarded in ${A}`])
    expect(messagesIn(B)).toEqual([`forwarded in ${B}`])
    // Nothing of either outside a folder named by a workspace.
    const fleet = join(logDir, 'fleet')
    for (const entry of readdirSync(fleet, { withFileTypes: true }))
      expect(entry.isDirectory()).toBe(true)

    // ACCEPTANCE 5 ON M: the operator's view, then a drain of A.
    const view = await operatorView(cluster, M)
    const byId = new Map(view.workspaces.map((workspace) => [workspace.workspaceId, workspace]))
    for (const workspace of [A, B]) {
      const figures = byId.get(workspace)
      expect(figures?.live?.clientSockets).toBe(1)
      expect(figures?.live?.daemonLinks).toBe(1)
      expect(typeof figures?.live?.loadMs).toBe('number')
      expect(figures?.data?.holds.live).toBe(1)
      expect(figures?.entries.frame.count).toBeGreaterThan(0)
    }
    console.log(`[POD-8104] ${engine}: M's operator view: ${JSON.stringify(view)}`)
    const onP = await operatorView(cluster, P)
    expect(onP.workspaces.find((w) => w.workspaceId === A)?.entries.request.count).toBeGreaterThan(
      0,
    )
    expect(onP.workspaces.every((w) => w.live === null)).toBe(true)

    const drained = await fetch(`${cluster.route(M).httpUrl}/operator/workspaces/${A}/drain`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(drained.status).toBe(200)
    expect(await clients[A].closed).toBe(WORKSPACE_MOVED_CLOSE.code)
    expect(clients[B].socket.readyState).toBe(WebSocket.OPEN)
    const afterDrain = await operatorView(cluster, M)
    expect(afterDrain.workspaces.some((w) => w.workspaceId === A && w.live !== null)).toBe(false)
    // A loads again at its next connection.
    const again = await clientIn(cluster, A, owners[A].cookie)
    sockets.push(again.socket)
    const reloaded = await operatorView(cluster, M)
    expect(reloaded.workspaces.find((w) => w.workspaceId === A)?.live?.clientSockets).toBe(1)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 240_000)

test('sqlite: a process that holds its one workspace names it on a daemon frame and its background worker on a job run, and nothing on its boot lines (acceptance 3, 6)', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    jobPollMs: 100,
    backgroundWorker: { 0: 'child' },
    env: { 0: { [CORE_TEST_LOG_RECORDS_ENV]: '1' } },
  })
  const workspace = cluster.route(0).workspaceId
  const sockets: WebSocket[] = []
  try {
    const daemon = await cluster.enrollDaemon(0)
    sockets.push(await cluster.connectDaemon(0, daemon))
    await until(
      async () =>
        (await recordsOf(cluster, 0, ATTACHED)).some((r) => r.machineId === daemon.machineId),
      'the daemon is attached',
    )
    for (const record of await recordsOf(cluster, 0, ATTACHED))
      expect(record.workspaceId).toBe(workspace)
    const boot = await processBootLines(cluster, 0)
    expect(boot.length).toBeGreaterThan(0)
    for (const record of boot) expect(record.workspaceId).toBeUndefined()

    // THE BACKGROUND WORKER CHILD (acceptance 3): its records are in the file the test's child
    // keeps (`core-test-worker-child.ts`). A run names its workspace; its scan names none.
    await cluster.scheduleTestJob(0, { key: 'self-hosted', payload: { log: workspace } })
    await cluster.workspace(0, {
      op: 'scheduleJob',
      workspaceId: workspace,
      kind: 'core-test.unknown-kind',
      key: '',
      unknown: true,
    })
    const logDir = (await cluster.workspace(0, { op: 'logDir' })) as string
    const workerRecords = (): CoreLogRecord[] => {
      const file = join(logDir, CORE_TEST_WORKER_RECORDS_FILE)
      return existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as CoreLogRecord)
        : []
    }
    await until(
      () =>
        workerRecords().some((record) => record.msg === TEST_JOB_LOG_MSG) &&
        workerRecords().some(
          (record) => record.msg === UNKNOWN_KIND && record.kind === 'core-test.unknown-kind',
        ),
      'the background worker ran the job and scanned the unknown one',
      30_000,
    )
    for (const record of workerRecords()) {
      if (record.msg === TEST_JOB_LOG_MSG) expect(record.workspaceId).toBe(workspace)
      if (record.msg === UNKNOWN_KIND) expect(record.workspaceId).toBeUndefined()
    }
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 120_000)
