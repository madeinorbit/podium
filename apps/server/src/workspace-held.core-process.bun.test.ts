/**
 * A WORKSPACE HELD BY ONE MACHINE PROCESS (POD-8180; design POD-8084 sections 3.2 check 2, 3.3,
 * 3.6 and 5.3). An api process P and two machine processes M1 and M2 on one database, hosted,
 * with workspace A provisioned and loaded by nobody. Before a live load each machine process
 * asks the processes A's `machine_links` rows name whether they hold A.
 *
 * - acceptance 1: A's daemon on M1; a dial for A to M2 is refused (a socket: 4504; a plain
 *   request: `503 workspace_held_elsewhere` with M1's holder id) and M2 loads nothing live;
 * - acceptance 2: a deploy with overlap: M1 stops while M2 runs; M1 closes A and deletes its
 *   rows before its sockets get 4503; the daemon redials to M2, which loads A; the recovery pass
 *   runs once in all, on M2, after M1's close; the two live intervals do not overlap;
 * - acceptance 3 (POD-8124): A on M1 with a client socket only (no row): M1's live-holder mark
 *   names it, so a client dial to M2 is refused 4504; M1 killed, the dial to M2 finds the mark
 *   of a process that is gone, loads A and runs the recovery pass once;
 * - acceptance 4: a crash: M1 is killed with A live; the daemon dials M2, which finds the rows,
 *   is refused twice, deletes them, loads A and runs the recovery pass once; a late detach write
 *   with M1's epoch changes nothing;
 * - acceptance 5 (Postgres only): a stall: M1 stopped (SIGSTOP) 10 s: every dial for A to M2 is
 *   refused 4504 `holder_not_answering` and nothing of A runs on M2; then 35 s: M2 takes over
 *   after 30 s of timeouts, not before, and runs the recovery pass once.
 */
import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import WebSocket from 'ws'
import {
  type CoreTestDaemon,
  fetchCoreDiagnostics,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import {
  type CoreWorkspaceHosts,
  ON_DEMAND_DRAIN_WAIT_MS_ENV,
  ON_DEMAND_LOOP_STALL_ENV,
  ON_DEMAND_SEQUENCE_FILE_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import { fixtureInventory } from './test-support/daemon-inventory'
import { liveDial } from './test-support/live-dial'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES: TestStoreEngine[] = ['sqlite', 'pg']
const A = 'ws_held_a'
/** The api process and the two machine processes. */
const P = 0
const M1 = 1
const M2 = 2

const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
]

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

interface Shape {
  readonly cluster: Cluster
  /** The load and close steps of each machine process, from its sequence file. */
  steps(index: number): Promise<Step[]>
  close(): Promise<void>
}

interface Step {
  readonly at: number
  readonly step: string
  readonly id: string
  readonly passes: number | undefined
}

/** P (api), M1 and M2 (machine), hosted, A provisioned and loaded by nobody. */
async function shape(engine: TestStoreEngine): Promise<Shape> {
  const dir = await mkdtemp(join(tmpdir(), 'pod8180-'))
  const sequence = (index: number) => join(dir, `sequence-${index}`)
  const env = (index: number) => ({
    [ON_DEMAND_WORKSPACES_ENV]: A,
    [ON_DEMAND_LOOP_STALL_ENV]: '1',
    [ON_DEMAND_DRAIN_WAIT_MS_ENV]: '1000',
    [ON_DEMAND_SEQUENCE_FILE_ENV]: sequence(index),
  })
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { [P]: 'api', [M1]: 'machine', [M2]: 'machine' },
    env: { [P]: env(P), [M1]: env(M1), [M2]: env(M2) },
  })
  return {
    cluster,
    async steps(index) {
      const text = await readFile(sequence(index), 'utf8').catch(() => '')
      return text
        .trim()
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const [at, step, id, passes] = line.split(' ')
          return {
            at: Number(at),
            step: step ?? '',
            id: id ?? '',
            passes: passes === undefined ? undefined : Number(passes),
          }
        })
        .filter((step) => step.id === A)
    },
    async close() {
      try {
        await cluster.close()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

interface Member {
  memberId: string
  cookie: string
}

const memberIn = async (cluster: Cluster, name: string): Promise<Member> =>
  (await cluster.workspace(P, { op: 'member', workspaceId: A, name, role: 'admin' })) as Member

const hostsOf = async (cluster: Cluster, index: number) =>
  (await cluster.workspace(index, { op: 'hosts' })) as CoreWorkspaceHosts

interface ProcessVersion {
  holderId: string
  liveHost: { loaded: number; loads: number } | null
}

async function processOf(cluster: Cluster, index: number): Promise<ProcessVersion> {
  const response = await fetchCoreDiagnostics(cluster.route(index))
  return ((await response.json()) as { process: ProcessVersion }).process
}

interface Availability {
  epoch: string
  daemon: boolean
}

const availabilityOf = async (cluster: Cluster, machineId: string) =>
  (await cluster.workspace(P, {
    op: 'availability',
    workspaceId: A,
    machineId,
  })) as Availability | null

const linkRowOf = async (cluster: Cluster, machineId: string) =>
  (await cluster.workspace(P, { op: 'linkRow', workspaceId: A, machineId })) as {
    holder: string
  } | null

/** The test's daemon on a socket: what the server sent it, and a way to answer. */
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
    ): Promise<T> {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame: ${JSON.stringify(frames)}`)
    },
  }
}

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

/** A daemon paired in A through process `index`. */
async function pairOn(cluster: Cluster, index: number): Promise<CoreTestDaemon> {
  const { code } = (await cluster.workspace(index, { op: 'pairingCode', workspaceId: A })) as {
    code: string
  }
  return await cluster.pairDaemon(index, code, A)
}

/** The daemon's link to A on process `index`, made ready as a daemon makes it. */
async function linkOn(cluster: Cluster, index: number, daemon: CoreTestDaemon) {
  const socket = await cluster.connectDaemon(index, daemon, CAPS, { [WORKSPACE_ID_HEADER]: A })
  const link = daemonOn(socket)
  const reports = daemonReportHistory(`database-${daemon.machineId}-${A}-${index}`)
  await reports.attach(link)
  await reports.send(inventoryValueItems(fixtureInventory()))
  link.send({
    type: 'machineSessionsHeld',
    requestId: (await link.waitFor(isHeldRequest)).requestId,
    sessions: [],
    otherDurableLabels: [],
  })
  link.send({
    type: 'machineCommandsReceived',
    databaseId: `database-${daemon.machineId}-${A}-${index}`,
    epoch: 0,
    mark: 0,
  })
  return { socket, link }
}

/** How a daemon dial for A to process `index` ended: `linked`, or its refusal's text. */
async function daemonDial(
  cluster: Cluster,
  index: number,
  daemon: CoreTestDaemon,
): Promise<{ linked: WebSocket } | { refused: string }> {
  try {
    return {
      linked: await cluster.connectDaemon(index, daemon, CAPS, { [WORKSPACE_ID_HEADER]: A }),
    }
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * A client app's request socket for A on process `index`: `open` once welcomed, or how the
 * server closed it.
 */
async function clientDial(
  cluster: Cluster,
  index: number,
  cookie: string,
): Promise<{ open: WebSocket } | { closed: { code: number; reason: string } }> {
  const route = cluster.routeIn(index, A, cookie)
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
  return await new Promise((resolve, reject) => {
    socket.once('close', (code, reason) => resolve({ closed: { code, reason: reason.toString() } }))
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) =>
      reject(new Error(`client upgrade answered ${response.statusCode}`)),
    )
    socket.once('open', () =>
      socket.send(
        JSON.stringify({
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_SYNC_HTTP_V1],
          wireVersion: CLIENT_WIRE_VERSION,
        }),
      ),
    )
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return
      const frame = JSON.parse(raw.toString()) as { type: string }
      if (frame.type === 'welcome') resolve({ open: socket })
    })
  })
}

/** A running effect of A on the daemon's machine: a scan the daemon never answers. */
async function runningEffect(
  cluster: Cluster,
  machineId: string,
): Promise<() => Promise<EffectRow | null>> {
  const effectId = `eff_held_${crypto.randomUUID()}`
  await cluster.workspace(P, { op: 'createScanEffect', workspaceId: A, machineId, effectId })
  const read = async () =>
    (await cluster.workspace(P, { op: 'getEffect', workspaceId: A, effectId })) as EffectRow | null
  await until(async () => (await read())?.status === 'running', 'the effect runs')
  return read
}

interface EffectRow {
  status: string
  attempts?: number
}

/** The recovery passes A's composition on `index` has run, once it settled on a value. */
async function passesOf(cluster: Cluster, index: number): Promise<number> {
  return (await hostsOf(cluster, index)).recoveryPasses[A] ?? 0
}

test.each(
  ENGINES,
)('%s: A held on M1: a dial for A to M2 is refused 4504 / 503 with M1 as holder, and M2 loads nothing live (acceptance 1)', async (engine) => {
  const run = await shape(engine)
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    const owner = await memberIn(cluster, 'held-owner')
    const daemon = await pairOn(cluster, M1)
    const linked = await linkOn(cluster, M1, daemon)
    sockets.push(linked.socket)
    const m1 = (await processOf(cluster, M1)).holderId
    expect((await linkRowOf(cluster, daemon.machineId))?.holder).toBe(m1)
    const before = (await processOf(cluster, M2)).liveHost

    // A client app's socket: accepted and closed with 4504.
    const client = await clientDial(cluster, M2, owner.cookie)
    const heldReason = JSON.stringify({ reason: 'workspace_held_elsewhere', holder: m1 })
    expect(client).toEqual({ closed: { code: 4504, reason: heldReason } })
    // The same dial as a plain request: the 503 and its body.
    const route = cluster.routeIn(M2, A, owner.cookie)
    const plain = await fetch(route.clientSocketUrl.replace(/^ws/, 'http'), {
      headers: route.clientHeaders,
    })
    expect(plain.status).toBe(503)
    expect(await plain.json()).toEqual({ error: 'workspace_held_elsewhere', holder: m1 })
    // A daemon's dial: 4504 after its first frame was admitted.
    const dial = await daemonDial(cluster, M2, daemon)
    expect('refused' in dial && dial.refused).toContain(`(4504 ${heldReason})`)

    const after = await processOf(cluster, M2)
    expect(after.liveHost?.loads).toBe(before?.loads)
    expect(after.liveHost?.loaded).toBe(0)
    expect((await hostsOf(cluster, M2)).live?.ids).toEqual([])
    // M1 still holds A and its link.
    expect((await hostsOf(cluster, M1)).live?.ids).toEqual([A])
    expect((await linkRowOf(cluster, daemon.machineId))?.holder).toBe(m1)
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: a deploy with overlap: M1 closes A and deletes its rows before 4503; M2 loads A after; one recovery pass, on M2 (acceptance 2)', async (engine) => {
  const run = await shape(engine)
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    const owner = await memberIn(cluster, 'deploy-owner')
    const daemon = await pairOn(cluster, M1)
    const linked = await linkOn(cluster, M1, daemon)
    sockets.push(linked.socket)
    const client = await clientDial(cluster, M1, owner.cookie)
    if (!('open' in client)) throw new Error(`the client on M1 closed: ${JSON.stringify(client)}`)
    sockets.push(client.open)
    const effect = await runningEffect(cluster, daemon.machineId)
    expect(await passesOf(cluster, M1)).toBe(0)

    const daemonEnded = new Promise<{ code: number; at: number; row: unknown }>((resolve) =>
      linked.socket.once('close', (code) => {
        const at = Date.now()
        // What the rows say the moment the daemon hears 4503, before it dials anywhere.
        void linkRowOf(cluster, daemon.machineId).then((row) => resolve({ code, at, row }))
      }),
    )
    const clientEnded = new Promise<{ code: number; at: number }>((resolve) =>
      client.open.once('close', (code) => resolve({ code, at: Date.now() })),
    )
    const stopping = cluster.stop(M1)
    const ended = await daemonEnded
    expect(ended.code).toBe(4503)
    expect(ended.row).toBeNull()
    expect((await clientEnded).code).toBe(4503)
    // The daemon redials, to M2.
    const redialled = await linkOn(cluster, M2, daemon)
    sockets.push(redialled.socket)
    await stopping

    await until(async () => (await passesOf(cluster, M2)) >= 1, 'M2 runs the recovery pass')
    // Settled: nothing asks for another pass.
    await delay(2_000)
    expect(await passesOf(cluster, M2)).toBe(1)
    const m1Steps = await run.steps(M1)
    const m2Steps = await run.steps(M2)
    console.log(
      `[POD-8180] deploy: M1 ${JSON.stringify(m1Steps)}; M2 ${JSON.stringify(m2Steps)}; daemon ${JSON.stringify(ended)}; effect ${JSON.stringify(await effect())}`,
    )
    expect(m1Steps.map((step) => step.step)).toEqual([
      'load',
      'close-start',
      'close-end',
      'end-sockets',
    ])
    // M1 ran no pass: the recovery pass ran once in all, on M2.
    expect(m1Steps.find((step) => step.step === 'close-end')?.passes).toBe(0)
    const m1ClosedAt = m1Steps.find((step) => step.step === 'close-end')?.at ?? Infinity
    expect(ended.at).toBeGreaterThanOrEqual(m1ClosedAt)
    // The two live intervals do not overlap.
    expect(m2Steps.map((step) => step.step)).toEqual(['load'])
    expect(m2Steps[0]?.at).toBeGreaterThanOrEqual(m1ClosedAt)
    // The pass recovered the run M1 left.
    await until(async () => (await effect())?.status !== 'running', 'the effect is recovered')
    expect((await linkRowOf(cluster, daemon.machineId))?.holder).toBe(
      (await processOf(cluster, M2)).holderId,
    )
    console.log(
      `[POD-8180] longest event-loop stall on M2: ${(await hostsOf(cluster, M2)).loopStallMs} ms`,
    )
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('%s: A on M1 with a client socket only: its mark refuses a dial to M2; M1 killed, M2 loads A and recovers once (acceptance 3, POD-8124)', async (engine) => {
  const run = await shape(engine)
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    const owner = await memberIn(cluster, 'mark-owner')
    const first = await clientDial(cluster, M1, owner.cookie)
    if (!('open' in first)) throw new Error(`the client on M1 closed: ${JSON.stringify(first)}`)
    sockets.push(first.open)
    expect((await hostsOf(cluster, M1)).live?.ids).toEqual([A])
    const m1 = (await processOf(cluster, M1)).holderId
    // No `machine_links` row: the live-holder mark alone names M1 (design 5.3's second gap).
    const refused = await clientDial(cluster, M2, owner.cookie)
    expect(refused).toEqual({
      closed: {
        code: 4504,
        reason: JSON.stringify({ reason: 'workspace_held_elsewhere', holder: m1 }),
      },
    })
    const route = cluster.routeIn(M2, A, owner.cookie)
    const plain = await fetch(route.clientSocketUrl.replace(/^ws/, 'http'), {
      headers: route.clientHeaders,
    })
    expect(plain.status).toBe(503)
    expect(await plain.json()).toEqual({ error: 'workspace_held_elsewhere', holder: m1 })
    expect((await hostsOf(cluster, M2)).live?.ids).toEqual([])

    // M1 dies with A live: its mark stays, and is the only evidence of the unclean end.
    await cluster.kill(M1)
    const second = await clientDial(cluster, M2, owner.cookie)
    if (!('open' in second)) throw new Error(`the client on M2 closed: ${JSON.stringify(second)}`)
    sockets.push(second.open)
    expect((await hostsOf(cluster, M2)).live?.ids).toEqual([A])
    await until(async () => (await passesOf(cluster, M2)) >= 1, 'M2 runs the recovery pass')
    await delay(2_000)
    expect(await passesOf(cluster, M2)).toBe(1)
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: a crash: M1 killed with A live; M2 finds its rows gone, loads A, recovers once; a late detach with M1’s epoch changes nothing (acceptance 4)', async (engine) => {
  const run = await shape(engine)
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    await memberIn(cluster, 'crash-owner')
    const daemon = await pairOn(cluster, M1)
    const linked = await linkOn(cluster, M1, daemon)
    sockets.push(linked.socket)
    const effect = await runningEffect(cluster, daemon.machineId)
    const m1 = (await processOf(cluster, M1)).holderId
    await until(
      async () => (await availabilityOf(cluster, daemon.machineId))?.daemon === true,
      'M1 records the daemon available',
    )
    const m1Epoch = (await availabilityOf(cluster, daemon.machineId))?.epoch as string

    await cluster.kill(M1)
    // The rows of the dead process are still there.
    expect((await linkRowOf(cluster, daemon.machineId))?.holder).toBe(m1)
    const at = Date.now()
    const redialled = await linkOn(cluster, M2, daemon)
    sockets.push(redialled.socket)
    console.log(`[POD-8180] crash: the dial to M2 took ${Date.now() - at} ms`)
    const m2 = (await processOf(cluster, M2)).holderId
    expect((await linkRowOf(cluster, daemon.machineId))?.holder).toBe(m2)
    await until(async () => (await passesOf(cluster, M2)) >= 1, 'M2 runs the recovery pass')
    await delay(2_000)
    expect(await passesOf(cluster, M2)).toBe(1)
    await until(async () => (await effect())?.status !== 'running', 'the effect is recovered')
    console.log(`[POD-8180] crash: the effect after M2's pass: ${JSON.stringify(await effect())}`)

    // M2's registry recorded the daemon with its own epoch; M1's late detach changes nothing.
    await until(
      async () => (await availabilityOf(cluster, daemon.machineId))?.epoch !== m1Epoch,
      "M2 records the daemon's availability",
    )
    const attached = await availabilityOf(cluster, daemon.machineId)
    expect(attached?.daemon).toBe(true)
    const replayed = await cluster.workspace(P, {
      op: 'replayDetach',
      workspaceId: A,
      machineId: daemon.machineId,
      epoch: m1Epoch,
    })
    expect(replayed).toEqual(attached)
    console.log(
      `[POD-8180] longest event-loop stall on M2: ${(await hostsOf(cluster, M2)).loopStallMs} ms`,
    )
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 180_000)

test('pg: a stall: 10 s of SIGSTOP on M1 is refused 4504 holder_not_answering; 35 s is taken over after 30 s, with one recovery pass (acceptance 5)', async () => {
  const run = await shape('pg')
  const { cluster } = run
  const sockets: WebSocket[] = []
  const pid = cluster.route(M1).pid
  let stopped = false
  try {
    const owner = await memberIn(cluster, 'stall-owner')
    const daemon = await pairOn(cluster, M1)
    const linked = await linkOn(cluster, M1, daemon)
    sockets.push(linked.socket)
    const effect = await runningEffect(cluster, daemon.machineId)
    const m1 = (await processOf(cluster, M1)).holderId
    const m2Loads = (await processOf(cluster, M2)).liveHost?.loads ?? 0
    const timeoutReason = JSON.stringify({ reason: 'holder_not_answering', holder: m1 })
    const heldReason = JSON.stringify({ reason: 'workspace_held_elsewhere', holder: m1 })

    // A STALL OF 10 SECONDS: refused, nothing loaded on M2. M1 is stopped once its writes of the
    // run settled: a process stopped inside a transaction holds the workspace's write lock, and
    // every load of A elsewhere waits for it (the data load, before the check).
    await delay(1_500)
    process.kill(pid, 'SIGSTOP')
    stopped = true
    const short = Date.now()
    const refusals: string[] = []
    while (Date.now() - short < 9_000) {
      const dial = await daemonDial(cluster, M2, daemon)
      if (!('refused' in dial)) throw new Error('M2 took A over during a 10 s stall')
      refusals.push(dial.refused)
      const client = await clientDial(cluster, M2, owner.cookie)
      expect(client).toEqual({ closed: { code: 4504, reason: timeoutReason } })
    }
    await delay(Math.max(0, 10_000 - (Date.now() - short)))
    process.kill(pid, 'SIGCONT')
    stopped = false
    console.log(`[POD-8180] stall 10 s: ${refusals.length} daemon dials: ${refusals.join(' | ')}`)
    expect(refusals.length).toBeGreaterThan(0)
    for (const refusal of refusals) expect(refusal).toContain(`(4504 ${timeoutReason})`)
    // M1 answers again and still holds A: the next dial is refused as held, which also clears
    // M2's memory of the timeouts.
    const after = await daemonDial(cluster, M2, daemon)
    expect('refused' in after && after.refused).toContain(`(4504 ${heldReason})`)
    expect((await hostsOf(cluster, M1)).live?.ids).toEqual([A])
    expect((await processOf(cluster, M2)).liveHost?.loads).toBe(m2Loads)
    // The run stayed M1's: one attempt (its scan may have timed out on M1 meanwhile).
    console.log(`[POD-8180] stall 10 s: the effect after: ${JSON.stringify(await effect())}`)
    expect((await effect())?.attempts).toBe(1)

    // A run of A that M1 has going while it stalls for 35 s.
    const second = await runningEffect(cluster, daemon.machineId)

    // A STALL OF 35 SECONDS: M2 takes over after 30 s of timeouts, not before. Stopped once the
    // second run's writes settled, as above.
    await delay(1_500)
    process.kill(pid, 'SIGSTOP')
    stopped = true
    const long = Date.now()
    const dials: { start: number; end: number; outcome: string }[] = []
    let takenOver: WebSocket | undefined
    while (takenOver === undefined && Date.now() - long < 34_000) {
      const start = Date.now()
      const dial = await daemonDial(cluster, M2, daemon)
      const end = Date.now()
      if ('linked' in dial) {
        takenOver = dial.linked
        dials.push({ start, end, outcome: 'linked' })
      } else {
        dials.push({ start, end, outcome: dial.refused })
        if (!dial.refused.includes(`(4504 ${timeoutReason})`))
          console.log(
            `[POD-8180] stall 35 s: a dial ended otherwise; M2's log:\n${cluster.output(M2)}`,
          )
      }
    }
    console.log(
      `[POD-8180] stall 35 s: ${JSON.stringify(dials.map((d) => ({ ...d, start: d.start - long, end: d.end - long })))}`,
    )
    if (takenOver === undefined) throw new Error('M2 did not take A over within the 35 s stall')
    sockets.push(takenOver)
    // M2's first timeout came after the first dial started, and its take-over before the last
    // dial ended: 30 s or more apart. Every dial before was refused as not answering.
    const firstDialStart = dials[0]?.start ?? 0
    const takeOverEnd = dials.at(-1)?.end ?? 0
    expect(takeOverEnd - firstDialStart).toBeGreaterThanOrEqual(30_000)
    expect(dials.length).toBeGreaterThan(2)
    expect(dials.slice(0, -1).every((d) => d.outcome.includes('holder_not_answering'))).toBe(true)
    await until(async () => (await passesOf(cluster, M2)) >= 1, 'M2 runs the recovery pass')
    await delay(Math.max(0, 35_000 - (Date.now() - long)))
    process.kill(pid, 'SIGCONT')
    stopped = false
    expect(await passesOf(cluster, M2)).toBe(1)

    // GAP 1 OF DESIGN 5.3: what M1 does when it resumes. Recorded, not required. Past one
    // daemon-plane heartbeat of M1 (10 s), so its sweep has looked at the link.
    await delay(12_000)
    const m1Hosts = await hostsOf(cluster, M1)
    const m2Hosts = await hostsOf(cluster, M2)
    console.log(
      `[POD-8180] after M1 resumes: M1 live ${JSON.stringify(m1Hosts.live?.ids)} (holder ${m1}), M1 daemon socket ${linked.socket.readyState === WebSocket.OPEN ? 'open' : 'closed'}; M2 live ${JSON.stringify(m2Hosts.live?.ids)}; link row ${JSON.stringify(await linkRowOf(cluster, daemon.machineId))}; availability ${JSON.stringify(await availabilityOf(cluster, daemon.machineId))}; the run M1 had going ${JSON.stringify(await second())}; longest event-loop stall on M2 ${m2Hosts.loopStallMs} ms`,
    )
  } finally {
    if (stopped) process.kill(pid, 'SIGCONT')
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 240_000)
