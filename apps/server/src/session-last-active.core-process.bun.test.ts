/**
 * A SESSION'S LAST-ACTIVE TIME ACROSS CORE PROCESSES (POD-7678). The daemon reports it as a
 * machine report; the server keeps nothing about it in memory but the session it loads. So the
 * time a process saved is in the row whichever process reads it, after that process restarts
 * too, and a value the daemon still held while no process ran arrives once it reconnects. On
 * Postgres a client app on another process than the daemon's gets the change through the feed
 * tail. Numbers in parentheses are the points of the POD-7678 acceptance list. The daemon is
 * played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedDeltaMessage,
  type ServerMessage,
} from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import WebSocket from 'ws'
import { type CoreTestRoute, startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory } from './test-support/machine-reports'

async function until(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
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
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

/** A client app: one `/feed` socket and the session changes it received. */
async function openClientApp(route: CoreTestRoute) {
  const socket = new WebSocket(route.feedSocketUrl, { headers: route.clientHeaders })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await until('feedResume', () => frames.some((frame) => frame.type === 'feedResume'))
  return {
    /** The last-active times of `sessionId` that reached this app, in order. */
    lastActiveTimes: (sessionId: string) =>
      frames
        .filter((frame): frame is FeedDeltaMessage => frame.type === 'feedDelta')
        .flatMap((frame) => frame.changes)
        .filter((change) => change.entity === 'session' && change.entityId === sessionId)
        .map((change) => (change.value as { lastActiveAt?: string } | undefined)?.lastActiveAt),
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

const T1 = '2999-01-01T00:01:00.000Z'
const T2 = '2999-01-01T00:02:00.000Z'

test.each([
  'sqlite',
  'pg',
] as const)('%s: the last-active time reaches the row and a client app on another process, and survives a restart', async (engine) => {
  // Process 0 relays `/feed` to its Sync child, as a self-hosted server does (POD-7769).
  const cluster = await startCoreTestCluster(
    engine,
    engine === 'pg' ? { syncChild: { 0: true } } : {},
  )
  let app: Awaited<ReturnType<typeof openClientApp>> | undefined
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const sessionId = `core-last-active-${engine}`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'live' },
    })
    const row = async (index: number) =>
      (await cluster.sessionRow(index, { op: 'read', sessionId })) as { lastActiveAt: string }
    const lastActive = (at: string) => ({ kind: 'sessionLastActive', body: { sessionId, at } })
    // The client app follows the feed on process 0's Sync child; the daemon is connected to the
    // other process.
    // Delivery across processes is the Postgres feed tail (POD-7288).
    if (engine === 'pg') app = await openClientApp(cluster.route(0))
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))

    // (16) The report moves the row, and the client app on the other process gets the change.
    await reports.send([lastActive(T1)])
    expect((await row(0)).lastActiveAt).toBe(T1)
    if (app)
      await until('the client app has T1', () => app!.lastActiveTimes(sessionId).includes(T1))

    // (17a) The process that saved it restarts: the confirmed value is in the row.
    await cluster.kill(holder)
    socket.terminate()
    await cluster.start(holder)
    expect((await row(holder)).lastActiveAt).toBe(T1)

    // (17b, c) A value the daemon set while no process held its link waits on the daemon and
    // arrives once it reconnects; nothing confirmed before is lost.
    socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))
    await reports.send([lastActive(T2)])
    expect((await row(0)).lastActiveAt).toBe(T2)
    if (app)
      await until('the client app has T2', () => app!.lastActiveTimes(sessionId).includes(T2))

    // (12) An older value writes nothing, and the client app gets no change.
    const seen = app?.lastActiveTimes(sessionId).length
    await reports.send([lastActive(T1)])
    expect((await row(0)).lastActiveAt).toBe(T2)
    if (app) {
      await delay(500)
      expect(app.lastActiveTimes(sessionId)).toHaveLength(seen!)
    }
    socket.terminate()
  } finally {
    await app?.close()
    await cluster.close()
  }
}, 150_000)
