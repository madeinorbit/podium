/**
 * A SESSION'S LAST ACTIVITY AT ITS STOP, ACROSS CORE PROCESSES (POD-8055). The record is not
 * rewritten while the session works; the stop moves it forward to the saved activity time, and a
 * final activity value that arrives after the stop moves it the same way. Both read and write the
 * database only: the stop rule reads the value another process saved, a restart loses nothing,
 * and a value the daemon still held while no process ran arrives once it reconnects. On Postgres
 * a client app on another process gets the change through the feed tail. The daemon is played by
 * the test on a raw socket.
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
import { liveDial } from './test-support/live-dial'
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
  const socket = new WebSocket(liveDial(route.feedSocketUrl), { headers: route.clientHeaders })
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
    /** The last activity times of `sessionId` that reached this app, in order. */
    lastActiveTimes: (sessionId: string) =>
      frames
        .filter((frame): frame is FeedDeltaMessage => frame.type === 'feedDelta')
        .flatMap((frame) => frame.changes)
        .filter((change) => change.entity === 'session' && change.entityId === sessionId)
        .map(
          (change) => (change.value as { finalActivityAt?: string } | undefined)?.finalActivityAt,
        ),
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
const SEEDED = '2026-12-01T00:00:00.000Z'

test.each([
  'sqlite',
  'pg',
] as const)('%s: the stop takes the activity another process saved, and a later final value moves the row after a restart', async (engine) => {
  // Process 0 relays `/feed` to its Sync child, as a self-hosted server does (POD-7769).
  const cluster = await startCoreTestCluster(engine, {
    selfHosted: true,
    ...(engine === 'pg' ? { syncChild: { 0: true } } : {}),
  })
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
      (await cluster.sessionRow(index, { op: 'read', sessionId })) as {
        finalActivityAt: string
        status: string
      }
    let observed = Date.parse('2999-01-01T00:00:00.000Z')
    const activity = (activityAt: string, observedAt = new Date(++observed).toISOString()) => ({
      kind: 'sessionActivity',
      body: {
        sessionId,
        active: true,
        busy: false,
        lastInputAt: null,
        lastHumanInputAt: null,
        lastOutputAt: null,
        activityAt,
        submittedAt: null,
        personSubmittedAt: null,
        observedAt,
      },
    })
    if (engine === 'pg') app = await openClientApp(cluster.route(0))
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    let socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))

    // A working session's activity is saved by the holder; the record does not move (2).
    await reports.send([activity(T1)])
    expect((await row(0)).finalActivityAt).toBe(SEEDED)

    // (10) The holder stops; the daemon links to process 0, which writes the stop. It reads the
    // value the other process saved, from the database: the record ends at T1.
    await cluster.kill(holder)
    socket.terminate()
    socket = await cluster.connectDaemon(0, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))
    await reports.send([
      { kind: 'sessionEnded', body: { sessionId, end: { kind: 'parked', because: 'memory' } } },
    ])
    expect(await row(0)).toMatchObject({ status: 'hibernated', finalActivityAt: T1 })
    if (app)
      await until('the client app has T1', () => app!.lastActiveTimes(sessionId).includes(T1))

    // (9, 10) The process restarts; the daemon reconnects with the final value it still held:
    // it arrives once and moves the stopped session's record.
    await cluster.start(holder)
    socket.terminate()
    socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))
    const final = activity(T2)
    await reports.send([final])
    expect(await row(0)).toMatchObject({ status: 'hibernated', finalActivityAt: T2 })
    if (app)
      await until('the client app has T2', () => app!.lastActiveTimes(sessionId).includes(T2))

    // (9) The same value again, and an older one of the same machine, write nothing.
    const seen = app?.lastActiveTimes(sessionId).length
    await reports.send([final, activity('2999-01-01T00:03:00.000Z', '2998-12-31T00:00:00.000Z')])
    expect((await row(0)).finalActivityAt).toBe(T2)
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
