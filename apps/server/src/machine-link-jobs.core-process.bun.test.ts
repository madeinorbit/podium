/**
 * MACHINE-LINK JOBS PER WORKSPACE, ACROSS PROCESSES (POD-8092; design POD-8084, section 6.2).
 *
 * An api process P and machine processes on one database, in hosted mode, naming no workspace;
 * the test provisions A and B. A job of a kind flagged `needsMachineLink` runs in the machine
 * process that holds its workspace live with a daemon link, with that workspace's modules; it
 * waits while no machine of its workspace is connected, and runs at the first link.
 *
 * - acceptance 1: A and B live in one machine process, each with a daemon of the SAME machine id:
 *   each workspace's job runs with its own modules and reaches its own workspace's link;
 * - acceptance 2: the split shape: A's job written through P runs once, in the machine process
 *   that holds A's link, while a worker-only process and a machine process that holds only B run;
 * - acceptance 3: a workspace live with only a client socket, and one not loaded at all: neither
 *   job is claimed and nothing loads; each runs at its workspace's first daemon link, with the job
 *   poll set far beyond the test;
 * - acceptance 5: a workspace drained while its job runs: the drain waits for the run; a job of
 *   the drained workspace waits and runs at its next first link;
 * - acceptance 9: a process that holds its workspace permanently (the self-hosted path) runs an
 *   auto-archive job and the steward poll with no daemon connected.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  MACHINE_QUERY_KINDS,
  TEST_ECHO_QUERY,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import WebSocket from 'ws'
import { housekeepingJob } from './modules/housekeeping/schedule'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import { TEST_FLAGGED_JOB } from './test-support/core-test-job-kinds'
import {
  type CoreWorkspaceHosts,
  ON_DEMAND_IDLE_DROP_MS_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES = ['sqlite', 'pg'] as const
const A = 'ws_link_jobs_a'
const B = 'ws_link_jobs_b'
/** The api process and the machine process. */
const P = 0
const M = 1

const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
]

async function until<T>(
  what: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

/** Hosted processes with `roles` over one database; A and B provisioned, neither loaded. */
async function cluster(
  engine: (typeof ENGINES)[number],
  roles: Readonly<Record<number, string>>,
  jobPollMs = 200,
): Promise<Cluster> {
  const indices = Object.keys(roles).map(Number)
  const env = {
    [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    [ON_DEMAND_IDLE_DROP_MS_ENV]: '60000',
  }
  return await startCoreTestCluster(engine, {
    postgresProcesses: indices.length,
    sqliteProcesses: indices.length,
    roles,
    jobPollMs,
    env: Object.fromEntries(indices.map((index) => [index, env])),
  })
}

const hostsOf = async (c: Cluster, index: number) =>
  (await c.workspace(index, { op: 'hosts' })) as CoreWorkspaceHosts

const memberIn = async (c: Cluster, workspaceId: string, name: string) =>
  (await c.workspace(P, { op: 'member', workspaceId, name, role: 'admin' })) as {
    memberId: string
    cookie: string
  }

/** A flagged job of `workspaceId`, written through process `index` as a web request writes it. */
const scheduleFlagged = async (
  c: Cluster,
  index: number,
  workspaceId: string,
  key: string,
  payload: Record<string, unknown> = {},
) =>
  await c.workspace(index, {
    op: 'scheduleJob',
    workspaceId,
    kind: TEST_FLAGGED_JOB,
    key,
    payload,
  })

const rowOf = async (c: Cluster, workspaceId: string, key: string, kind = TEST_FLAGGED_JOB) =>
  (await c.workspace(P, { op: 'jobRow', workspaceId, kind, key })) as {
    holder: string | null
    attempt: number
  } | null

const runsOf = async (c: Cluster, key: string) =>
  (await c.jobRuns(P)).filter((run) => run.key === key || run.key.startsWith(`${key}=`))

/**
 * The test's daemon on a socket: it echoes `test.echo` as `<workspace>:<text>`, and finds no
 * repository when the server scans it (each link starts a connect scan, a machine-link job of
 * its own: unanswered, it would hold its workspace's lane until the scan's wait ran out).
 */
function daemonOn(socket: WebSocket, workspaceId: string) {
  const frames: ControlMessage[] = []
  const send = (message: DaemonMessage) => socket.send(JSON.stringify(message))
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    frames.push(frame)
    if (frame.type !== 'machineQuery') return
    if (frame.kind === TEST_ECHO_QUERY.kind) {
      const { text } = frame.request as { text: string }
      send({
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { text: `${workspaceId}:${text}` },
      })
    } else if (frame.kind === MACHINE_QUERY_KINDS.checkoutScan.kind) {
      send({
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { repositories: [], diagnostics: [] },
      })
    }
  })
  return {
    send,
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      return await until(
        `a matching frame: ${JSON.stringify(frames)}`,
        () => frames.find(matches),
        timeoutMs,
      )
    },
  }
}

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

/** A daemon paired in `workspaceId` on process `index` and linked there by its machine key. */
async function linkIn(c: Cluster, index: number, workspaceId: string, reuse?: CoreTestDaemon) {
  const { code } = (await c.workspace(index, { op: 'pairingCode', workspaceId })) as {
    code: string
  }
  const daemon = await c.pairDaemon(index, code, workspaceId, reuse)
  return { daemon, ...(await relink(c, index, workspaceId, daemon)) }
}

/** The daemon of `daemon` dials process `index` in `workspaceId` again. */
async function relink(c: Cluster, index: number, workspaceId: string, daemon: CoreTestDaemon) {
  const socket = await c.connectDaemon(index, daemon, CAPS, { [WORKSPACE_ID_HEADER]: workspaceId })
  const link = daemonOn(socket, workspaceId)
  const reports = daemonReportHistory(`database-${daemon.machineId}-${workspaceId}`)
  await reports.attach(link)
  await reports.send(inventoryValueItems(fixtureInventory()))
  link.send({
    type: 'machineSessionsHeld',
    requestId: (await link.waitFor(isHeldRequest)).requestId,
    sessions: [],
    otherDurableLabels: [],
  })
  return { socket, link }
}

/** A client app's request socket to `workspaceId` on process `index`, welcomed. */
async function clientIn(c: Cluster, index: number, workspaceId: string, cookie: string) {
  const route = c.routeIn(index, workspaceId, cookie)
  const socket = new WebSocket(route.clientSocketUrl, { headers: route.clientHeaders })
  const frames: { type: string }[] = []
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
  await until('the client is welcomed', () => frames.some((frame) => frame.type === 'welcome'))
  return socket
}

const machineLinkRunner = async (c: Cluster, index: number) =>
  (await c.jobDiagnostics(index)).runners.find((runner) => runner.lane === 'machine-link')

test.each(
  ENGINES,
)("%s: A and B live in one machine process with the same machine id: each job runs with its own workspace's modules and link (acceptance 1)", async (engine) => {
  const c = await cluster(engine, { [P]: 'api', [M]: 'machine' })
  const sockets: WebSocket[] = []
  try {
    await memberIn(c, A, 'link-owner-a')
    await memberIn(c, B, 'link-owner-b')
    const inA = await linkIn(c, M, A)
    sockets.push(inA.socket)
    // The same machine, paired in B too: one machine id, two workspaces' links.
    const inB = await linkIn(c, M, B, inA.daemon)
    sockets.push(inB.socket)
    expect(inB.daemon.machineId).toBe(inA.daemon.machineId)
    const machineId = inA.daemon.machineId
    await scheduleFlagged(c, P, A, 'job-a', { linkAsk: { machineId, text: 'hello' } })
    await scheduleFlagged(c, P, B, 'job-b', { linkAsk: { machineId, text: 'hello' } })
    const [a] = await until('A ran', async () => {
      const runs = await runsOf(c, 'job-a')
      return runs.length > 0 && runs
    })
    const [b] = await until('B ran', async () => {
      const runs = await runsOf(c, 'job-b')
      return runs.length > 0 && runs
    })
    // Each run's modules were its own workspace's, and its question reached its own link.
    expect(a?.key).toBe(`job-a=${A}:hello@${A}`)
    expect(b?.key).toBe(`job-b=${B}:hello@${B}`)
    expect(a?.pid).toBe(c.route(M).pid)
    expect(b?.pid).toBe(c.route(M).pid)
    // P runs no job; M's one machine-link runner ran both.
    expect((await c.jobDiagnostics(P)).runners).toEqual([])
    expect((await machineLinkRunner(c, M))?.kinds[TEST_FLAGGED_JOB]).toMatchObject({
      runs: 2,
      done: 2,
    })
  } finally {
    for (const socket of sockets) socket.terminate()
    await c.close()
  }
}, 180_000)

test("pg: split shape: A's job written through P runs once, in the machine process that holds A's link (acceptance 2)", async () => {
  const M2 = 2
  const W = 3
  const c = await cluster('pg', { [P]: 'api', [M]: 'machine', [M2]: 'machine', [W]: 'worker' })
  const sockets: WebSocket[] = []
  try {
    await memberIn(c, A, 'split-owner-a')
    await memberIn(c, B, 'split-owner-b')
    sockets.push((await linkIn(c, M, A)).socket)
    // M2 holds B live with a link, and nothing of A.
    sockets.push((await linkIn(c, M2, B)).socket)
    await scheduleFlagged(c, P, A, 'split', { sleepMs: 1_500 })
    // While it runs, the row names its holder: M's runner, on the first claim.
    const held = await until('the row is held', async () => {
      const row = await rowOf(c, A, 'split')
      return row?.holder ? row : undefined
    })
    expect(held.holder).toContain(`machine-link:${c.route(M).pid}:`)
    expect(held.attempt).toBe(1)
    const runs = await until('the job ran', async () => {
      const found = await runsOf(c, 'split')
      return found.length > 0 && found
    })
    await delay(1_000)
    expect(await runsOf(c, 'split')).toEqual(runs)
    expect(runs).toEqual([{ key: 'split', pid: c.route(M).pid, attempt: 1 }])
    expect(await rowOf(c, A, 'split')).toBeNull()
    // Neither the worker-only process nor the machine process without A took it.
    const worker = await c.jobDiagnostics(W)
    expect(worker.runners.map((runner) => runner.lane)).toEqual(['worker'])
    expect((await machineLinkRunner(c, M2))?.kinds[TEST_FLAGGED_JOB]).toBeUndefined()
    expect((await hostsOf(c, M2)).live?.ids).toEqual([B])
    expect((await hostsOf(c, W)).live).toBeNull()
  } finally {
    for (const socket of sockets) socket.terminate()
    await c.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('%s: a job of a workspace live with only a client socket, or not loaded, waits and runs at its first daemon link (acceptance 3)', async (engine) => {
  // The job poll is far beyond the test: a run can only follow a wake-up.
  const c = await cluster(engine, { [P]: 'api', [M]: 'machine' }, 600_000)
  const sockets: WebSocket[] = []
  try {
    const owner = await memberIn(c, A, 'wait-owner-a')
    await memberIn(c, B, 'wait-owner-b')
    // A is live on M with a client socket only.
    sockets.push(await clientIn(c, M, A, owner.cookie))
    expect((await hostsOf(c, M)).live?.ids).toEqual([A])
    const before = await hostsOf(c, M)
    await scheduleFlagged(c, P, A, 'client-only')
    await scheduleFlagged(c, P, B, 'not-loaded')
    await delay(1_500)
    expect(await rowOf(c, A, 'client-only')).toMatchObject({ holder: null, attempt: 0 })
    expect(await rowOf(c, B, 'not-loaded')).toMatchObject({ holder: null, attempt: 0 })
    expect(await runsOf(c, 'client-only')).toEqual([])
    expect(await runsOf(c, 'not-loaded')).toEqual([])
    // Nothing of B was loaded on M for it.
    const after = await hostsOf(c, M)
    expect(after.live?.ids).toEqual([A])
    expect(after.data.loads).toBe(before.data.loads)
    expect(after.live?.loads).toBe(before.live?.loads)
    expect((await machineLinkRunner(c, M))?.kinds[TEST_FLAGGED_JOB]).toBeUndefined()
    // A's first daemon link: its job runs at once.
    let linkedAt = Date.now()
    sockets.push((await linkIn(c, M, A)).socket)
    await until('the client-only job ran', async () => (await runsOf(c, 'client-only')).length > 0)
    console.log(`[POD-8092] A's waiting job ran ${Date.now() - linkedAt} ms after its link`)
    expect(await runsOf(c, 'not-loaded')).toEqual([])
    // B's first daemon link loads B (the link does, not the job) and its job runs.
    linkedAt = Date.now()
    sockets.push((await linkIn(c, M, B)).socket)
    await until('the not-loaded job ran', async () => (await runsOf(c, 'not-loaded')).length > 0)
    console.log(`[POD-8092] B's waiting job ran ${Date.now() - linkedAt} ms after its link`)
    for (const key of ['client-only', 'not-loaded'])
      expect((await runsOf(c, key)).map((run) => run.pid)).toEqual([c.route(M).pid])
  } finally {
    for (const socket of sockets) socket.terminate()
    await c.close()
  }
}, 180_000)

test('pg: a workspace drained while its job runs: the drain waits for the run; a later job waits for the next first link (acceptance 5)', async () => {
  const c = await cluster('pg', { [P]: 'api', [M]: 'machine' })
  const sockets: WebSocket[] = []
  try {
    await memberIn(c, A, 'drain-owner')
    const linked = await linkIn(c, M, A)
    sockets.push(linked.socket)
    await scheduleFlagged(c, P, A, 'drained', { sleepMs: 2_000 })
    const claimed = await until('the run holds the row', async () => {
      const row = await rowOf(c, A, 'drained')
      return row?.holder ? row : undefined
    })
    const drainAt = Date.now()
    const draining = c.workspace(M, { op: 'drain', workspaceId: A })
    // The drain waits for the run: A is draining, not gone, and the run has not ended.
    await delay(500)
    const mid = await hostsOf(c, M)
    console.log(
      `[POD-8092] drain: row ${JSON.stringify(claimed)}, hosts ${JSON.stringify({ live: mid.live, dropped: mid.dropped })}, ` +
        `runs ${JSON.stringify(await runsOf(c, 'drained'))}, runner ${JSON.stringify((await machineLinkRunner(c, M))?.kinds)}`,
    )
    expect(mid.live?.draining).toBe(1)
    expect(mid.dropped.filter((drop) => drop.id === A)).toEqual([])
    expect(await runsOf(c, 'drained')).toEqual([])
    await draining
    console.log(`[POD-8092] the drain took ${Date.now() - drainAt} ms`)
    // The run finished on its open composition, before the drop.
    expect(
      (await runsOf(c, 'drained')).map((run) => run.pid),
      JSON.stringify((await machineLinkRunner(c, M))?.kinds),
    ).toEqual([c.route(M).pid])
    expect((await hostsOf(c, M)).dropped.filter((drop) => drop.id === A)).toEqual([
      { host: 'live', id: A, reason: 'moved' },
      { host: 'data', id: A, reason: 'moved' },
    ])
    // A is gone from M: its next job waits for a machine of A to connect again.
    await scheduleFlagged(c, P, A, 'after-drain')
    await delay(1_000)
    expect(await rowOf(c, A, 'after-drain')).toMatchObject({ holder: null, attempt: 0 })
    sockets.push((await relink(c, M, A, linked.daemon)).socket)
    await until('the later job ran', async () => (await runsOf(c, 'after-drain')).length > 0)
  } finally {
    for (const socket of sockets) socket.terminate()
    await c.close()
  }
}, 180_000)

test('sqlite: a permanently held workspace runs an auto-archive job and the steward poll with no daemon connected (acceptance 9)', async () => {
  const c = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 2,
    roles: { [P]: 'api', [M]: 'machine' },
    jobPollMs: 200,
  })
  try {
    const kinds = [
      housekeepingJob('session-auto-archive').kind,
      housekeepingJob('steward-poll').kind,
    ]
    const before = await until('the machine-link job runner is ready', () =>
      machineLinkRunner(c, M),
    )
    for (const kind of kinds) await c.scheduleTestJob(M, { kind, key: 'no-daemon' })
    await until('both ran', async () => {
      const runner = await machineLinkRunner(c, M)
      return kinds.every(
        (kind) => (runner?.kinds[kind]?.runs ?? 0) > (before?.kinds[kind]?.runs ?? 0),
      )
    })
    const runner = await machineLinkRunner(c, M)
    for (const kind of kinds) expect(runner?.kinds[kind]?.failed ?? 0, kind).toBe(0)
  } finally {
    await c.close()
  }
}, 180_000)
