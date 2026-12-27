/**
 * THE WORKSPACE OWNER FENCE (POD-8469; the three gaps POD-8180's check could not see, design
 * POD-8084 section 5.3). An api process P and two machine processes M1 and M2 on one database,
 * hosted, with workspace A provisioned and loaded by nobody, on both engines (SQLite: one file,
 * three processes).
 *
 * - two first dials at once, one to M1 and one to M2: exactly one loads A, the other is refused
 *   `4504 workspace_held_elsewhere`, by the check or by the compare-and-set, as timing falls;
 * - a clean close clears the live holder, keeping the owner number;
 * - another process takes A over while M1 holds it (what a take-over after a stall does): M1's
 *   next write is refused and nothing of it is committed; M1 drains A (reason `lost`) and its
 *   client socket closes with `4503 workspace_moved`; its close leaves the new holder named;
 * - the re-check after a stall: with the limit at 0 ms every frame counts as one, so M1 re-reads
 *   the holders before the next frame, finds A lost, drains it and does not answer that frame.
 */
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
} from '@podium/protocol'
import WebSocket from 'ws'
import { fetchCoreDiagnostics, startCoreTestCluster } from './test-support/core-test-cluster'
import {
  CORE_TEST_LOG_RECORDS_ENV,
  type CoreLogRecord,
  type CoreWorkspaceHosts,
  ON_DEMAND_DRAIN_WAIT_MS_ENV,
  ON_DEMAND_RECHECK_LIMIT_MS_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import { liveDial } from './test-support/live-dial'
import type { TestStoreEngine } from './test-support/pg-test-database'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES: TestStoreEngine[] = ['sqlite', 'pg']
const A = 'ws_fence_a'
const P = 0
const M1 = 1
const M2 = 2

interface LiveHolder {
  holder: string | null
  address: string | null
  epoch: number
}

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

/** P (api), M1 and M2 (machine), hosted, A provisioned and loaded by nobody. */
async function shape(
  engine: TestStoreEngine,
  machineEnv: Record<string, string> = {},
): Promise<{ cluster: Cluster; close(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'pod8469-'))
  const env = (machine: boolean) => ({
    [ON_DEMAND_WORKSPACES_ENV]: A,
    [ON_DEMAND_DRAIN_WAIT_MS_ENV]: '1000',
    [CORE_TEST_LOG_RECORDS_ENV]: '1',
    ...(machine ? machineEnv : {}),
  })
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { [P]: 'api', [M1]: 'machine', [M2]: 'machine' },
    env: { [P]: env(false), [M1]: env(true), [M2]: env(true) },
  })
  return {
    cluster,
    async close() {
      try {
        await cluster.close()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

const cookieIn = async (cluster: Cluster, name: string): Promise<string> =>
  (
    (await cluster.workspace(P, { op: 'member', workspaceId: A, name, role: 'admin' })) as {
      cookie: string
    }
  ).cookie

const hostsOf = async (cluster: Cluster, index: number) =>
  (await cluster.workspace(index, { op: 'hosts' })) as CoreWorkspaceHosts

const liveHolderOf = async (cluster: Cluster) =>
  (await cluster.workspace(P, { op: 'liveHolder', workspaceId: A })) as LiveHolder

async function holderIdOf(cluster: Cluster, index: number): Promise<string> {
  const response = await fetchCoreDiagnostics(cluster.route(index))
  return ((await response.json()) as { process: { holderId: string } }).process.holderId
}

/** A client socket for A on process `index`, with every frame it received after its welcome. */
interface Client {
  readonly socket: WebSocket
  readonly frames: { type: string }[]
  readonly closed: Promise<{ code: number; reason: string }>
}

async function clientDial(
  cluster: Cluster,
  index: number,
  cookie: string,
): Promise<{ open: Client } | { closed: { code: number; reason: string } }> {
  const route = cluster.routeIn(index, A, cookie)
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
  const frames: { type: string }[] = []
  let welcomed = false
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  )
  return await new Promise((resolve, reject) => {
    void closed.then((how) => resolve({ closed: how }))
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
      if (welcomed) frames.push(frame)
      else if (frame.type === 'welcome') {
        welcomed = true
        resolve({ open: { socket, frames, closed } })
      }
    })
  })
}

async function openOn(cluster: Cluster, index: number, cookie: string): Promise<Client> {
  const dial = await clientDial(cluster, index, cookie)
  if (!('open' in dial)) throw new Error(`the client on ${index} closed: ${JSON.stringify(dial)}`)
  return dial.open
}

/** A ping on `client`, and whether its pong came within `ms`. */
async function pinged(client: Client, ms = 2_000): Promise<boolean> {
  const before = client.frames.length
  client.socket.send(JSON.stringify({ type: 'ping' }))
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (client.frames.slice(before).some((frame) => frame.type === 'pong')) return true
    if (client.socket.readyState !== WebSocket.OPEN) return false
    await delay(20)
  }
  return false
}

test.each(
  ENGINES,
)('%s: two first dials at once: one process loads A, the other is refused 4504 (gap 1)', async (engine) => {
  const run = await shape(engine)
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    const cookie = await cookieIn(cluster, 'race-owner')
    expect(await liveHolderOf(cluster)).toEqual({ holder: null, address: null, epoch: 0 })
    const dials = await Promise.all([
      clientDial(cluster, M1, cookie),
      clientDial(cluster, M2, cookie),
    ])
    for (const dial of dials) if ('open' in dial) sockets.push(dial.open.socket)
    const opened = dials.flatMap((dial, at) => ('open' in dial ? [at === 0 ? M1 : M2] : []))
    expect(opened).toHaveLength(1)
    const winner = opened[0] as number
    const loser = winner === M1 ? M2 : M1
    expect(dials.flatMap((dial) => ('closed' in dial ? [dial.closed] : []))).toEqual([
      {
        code: 4504,
        reason: JSON.stringify({
          reason: 'workspace_held_elsewhere',
          holder: await holderIdOf(cluster, winner),
        }),
      },
    ])
    expect((await hostsOf(cluster, winner)).live?.ids).toEqual([A])
    expect((await hostsOf(cluster, loser)).live?.ids).toEqual([])
    // One take in all: the owner number is 1, and the row names the winner.
    expect(await liveHolderOf(cluster)).toMatchObject({
      holder: await holderIdOf(cluster, winner),
      epoch: 1,
    })
    const records = (await cluster.workspace(loser, {
      op: 'logRecords',
      msgs: ['another process took the workspace live first: this load is refused'],
    })) as CoreLogRecord[]
    console.log(
      `[POD-8469] ${engine} race: winner ${winner}; the loser's compare-and-set refusals: ${records.length}`,
    )
    // Which guard refuses the second load depends on timing: the check, when the first take
    // landed before the second check read the holder; else the compare-and-set (its race is
    // proven alone in `store/live-holder.test.ts`). Never more than one refusal.
    expect(records.length).toBeLessThanOrEqual(1)
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: a clean close clears the holder; taken over, M1 writes nothing more, drains A and closes 4503 (gaps 2 and 3)', async (engine) => {
  const run = await shape(engine)
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    const cookie = await cookieIn(cluster, 'fence-owner')
    const m1 = await holderIdOf(cluster, M1)

    // A CLEAN CLOSE clears the holder and keeps the owner number.
    const first = await openOn(cluster, M1, cookie)
    sockets.push(first.socket)
    const taken = await liveHolderOf(cluster)
    expect(taken).toMatchObject({ holder: m1, epoch: 1 })
    expect(taken.address).toEqual(expect.any(String))
    await cluster.workspace(M1, { op: 'drain', workspaceId: A })
    expect(await first.closed).toEqual({ code: 4503, reason: 'workspace_moved' })
    expect(await liveHolderOf(cluster)).toEqual({ holder: null, address: null, epoch: 1 })

    // M1 loads A again, at the next owner number.
    const second = await openOn(cluster, M1, cookie)
    sockets.push(second.socket)
    expect(await liveHolderOf(cluster)).toMatchObject({ holder: m1, epoch: 2 })
    expect(await pinged(second)).toBe(true)

    // ANOTHER PROCESS TAKES A OVER, as M2 does after M1 answered nothing for the take-over time.
    const epoch = await cluster.workspace(P, {
      op: 'takeLive',
      workspaceId: A,
      holder: 'a-new-holder',
      address: 'unix:/nowhere.sock',
    })
    expect(epoch).toBe(3)

    // M1's next write is refused, and nothing of it is committed.
    const effectId = `eff_fence_${crypto.randomUUID()}`
    const write = await cluster
      .workspace(M1, {
        op: 'createScanEffect',
        workspaceId: A,
        machineId: 'mac_fence',
        effectId,
      })
      .then(
        () => 'written',
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
    expect(write).toContain('is held live by another process now')
    expect(await cluster.workspace(P, { op: 'getEffect', workspaceId: A, effectId })).toBeNull()

    // M1 drains A at once: its socket closes with 4503, and the new holder stays named.
    expect(await second.closed).toEqual({ code: 4503, reason: 'workspace_moved' })
    await until(async () => (await hostsOf(cluster, M1)).live?.ids.length === 0, 'M1 drains A')
    expect((await hostsOf(cluster, M1)).dropped).toContainEqual({
      host: 'live',
      id: A,
      reason: 'lost',
    })
    expect(await liveHolderOf(cluster)).toEqual({
      holder: 'a-new-holder',
      address: 'unix:/nowhere.sock',
      epoch: 3,
    })
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: after a stall M1 re-reads the holders before the next frame, drains A it lost and does not answer the frame (gap 3, reads only)', async (engine) => {
  // A limit of 0 ms: every frame counts as a stall, so every next frame waits for the re-read.
  const run = await shape(engine, { [ON_DEMAND_RECHECK_LIMIT_MS_ENV]: '0' })
  const { cluster } = run
  const sockets: WebSocket[] = []
  try {
    const cookie = await cookieIn(cluster, 'stall-owner')
    const client = await openOn(cluster, M1, cookie)
    sockets.push(client.socket)
    // While M1 still holds A, the re-read before each frame changes nothing.
    expect(await pinged(client)).toBe(true)
    expect(await pinged(client)).toBe(true)

    await cluster.workspace(P, {
      op: 'takeLive',
      workspaceId: A,
      holder: 'a-new-holder',
      address: 'unix:/nowhere.sock',
    })
    // The next frame: M1 re-reads first, finds A lost and drops it unanswered.
    expect(await pinged(client)).toBe(false)
    expect(await client.closed).toEqual({ code: 4503, reason: 'workspace_moved' })
    expect(client.frames.filter((frame) => frame.type === 'pong')).toHaveLength(2)
    await until(async () => (await hostsOf(cluster, M1)).live?.ids.length === 0, 'M1 drains A')
    expect((await hostsOf(cluster, M1)).dropped).toContainEqual({
      host: 'live',
      id: A,
      reason: 'lost',
    })
    expect((await liveHolderOf(cluster)).holder).toBe('a-new-holder')
  } finally {
    for (const socket of sockets) socket.terminate()
    await run.close()
  }
}, 120_000)
