import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedDeltaMessage,
  type ServerMessage,
} from '@podium/protocol'
import WebSocket from 'ws'
import { HOUSEKEEPING_NAMES, housekeepingJob } from './modules/housekeeping/schedule'
import { type CoreTestRoute, startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'

async function until(check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('housekeeping did not settle')
    await delay(20)
  }
}

async function openDevice(route: CoreTestRoute, feed: CoreTestRoute) {
  // A hosted device has a request socket on the serving process and a saved-data
  // socket on the Sync pool (POD-7769). Neither process runs worker-lane code.
  const request = new WebSocket(route.clientSocketUrl, { headers: route.clientHeaders })
  await once(request, 'open')
  const hello = {
    type: 'hello',
    clientId: '',
    viewport: { cols: 80, rows: 24, dpr: 1 },
    caps: [CAP_SYNC_HTTP_V1],
    wireVersion: CLIENT_WIRE_VERSION,
  }
  request.send(JSON.stringify(hello))
  const socket = new WebSocket(feed.feedSocketUrl, { headers: feed.clientHeaders })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(JSON.stringify(hello))
  await until(async () => frames.some((frame) => frame.type === 'feedResume'))
  return {
    frames,
    close: async () => {
      await Promise.all(
        [request, socket].map(async (link) => {
          if (link.readyState === WebSocket.CLOSED) return
          const closed = once(link, 'close')
          link.close()
          await closed
        }),
      )
    },
  }
}

test('every housekeeping kind is claimed once across two competing processes on its lane', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    roles: { 0: 'machine', 1: 'worker', 2: 'worker', 3: 'machine' },
    jobPollMs: 200,
  })
  try {
    await delay(2_000)
    const before = await Promise.all([0, 1, 2, 3].map((i) => cluster.jobDiagnostics(i)))
    const runs = (snap: typeof before, kind: string) =>
      snap.reduce((n, d) => n + d.runners.reduce((m, r) => m + (r.kinds[kind]?.runs ?? 0), 0), 0)
    for (const name of HOUSEKEEPING_NAMES)
      await cluster.scheduleTestJob(0, {
        kind: housekeepingJob(name).kind,
        key: 'absent-claim-probe',
      })
    await until(async () => {
      const current = await Promise.all([0, 1, 2, 3].map((i) => cluster.jobDiagnostics(i)))
      return HOUSEKEEPING_NAMES.every(
        (name) =>
          runs(current, housekeepingJob(name).kind) >= runs(before, housekeepingJob(name).kind) + 1,
      )
    })
    await delay(300)
    const after = await Promise.all([0, 1, 2, 3].map((i) => cluster.jobDiagnostics(i)))
    for (const name of HOUSEKEEPING_NAMES)
      expect(
        runs(after, housekeepingJob(name).kind) - runs(before, housekeepingJob(name).kind),
      ).toBe(1)
    for (const process of after)
      for (const runner of process.runners)
        for (const name of HOUSEKEEPING_NAMES) {
          const stats = runner.kinds[housekeepingJob(name).kind]
          expect(stats?.failed ?? 0, stats?.lastError).toBe(0)
        }
    expect(after[0]!.runners.every((r) => r.lane === 'machine-link')).toBe(true)
    expect(after[1]!.runners.every((r) => r.lane === 'worker')).toBe(true)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('hosted worker expires a message with no worker call to the serving process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    roles: { 0: 'api', 1: 'worker', 2: 'sync', 3: 'machine' },
    jobPollMs: 200,
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 3)
    await until(async () =>
      (await cluster.jobDiagnostics(3)).runners.some(
        (r) => (r.kinds['housekeeping.connect-scans']?.runs ?? 0) > 0,
      ),
    )
    await cluster.scheduleTestJob(0, {
      key: 'chat-session',
      payload: { session: { sessionId: 'expiry-session', machineId: daemon.machineId } },
    })
    await until(async () => (await cluster.jobRuns(0)).some((run) => run.key === 'chat-session'))
    const device = await openDevice(cluster.route(3), cluster.route(2))
    await cluster.housekeeping(0, {
      action: 'seed-message',
      key: 'hosted-expiry',
      sessionId: 'expiry-session',
    })
    await until(
      async () =>
        (await cluster.housekeeping(0, { action: 'message', key: 'hosted-expiry' })) === 'expired',
    )
    await until(async () =>
      device.frames
        .filter((frame): frame is FeedDeltaMessage => frame.type === 'feedDelta')
        .some((frame) =>
          frame.changes.some(
            (change) =>
              change.entity === 'message' &&
              (change.value as { id?: string; status?: string } | undefined)?.id ===
                'hosted-expiry' &&
              (change.value as { status?: string }).status === 'expired',
          ),
        ),
    )
    await device.close()
    expect((await cluster.jobDiagnostics(3)).runners.every((r) => r.lane === 'machine-link')).toBe(
      true,
    )

    const worker = await cluster.jobDiagnostics(1)
    expect(
      worker.runners.some((r) => (r.kinds['housekeeping.message-expiry']?.runs ?? 0) > 0),
    ).toBe(true)
    const version = (await (await fetch(`${cluster.route(0).httpUrl}/version`)).json()) as {
      components: Record<string, unknown>
    }
    expect(version.components).not.toHaveProperty('janitor')
    expect(
      (
        await fetch(`${cluster.route(0).httpUrl}/maintenance/handshake`, {
          method: 'POST',
          headers: cluster.route(0).clientHeaders,
        })
      ).status,
    ).toBe(404)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a due automation records its occurrence with no client connected to its workspace', async () => {
  const pollMs = 200
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'machine', 1: 'worker' },
    jobPollMs: pollMs,
  })
  let socket: WebSocket | undefined
  try {
    const daemon = await enrollCoreTestMachine(cluster, 0)
    socket = await cluster.connectDaemon(0, daemon)
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId: 'automation-target', machineId: daemon.machineId, status: 'live' },
    })
    const due = Date.now() + 500
    await cluster.housekeeping(0, {
      action: 'seed-automation',
      key: 'no-client',
      due,
      sessionId: 'automation-target',
    })
    await until(
      async () =>
        (
          (await cluster.housekeeping(0, {
            action: 'automation-runs',
            key: 'no-client',
          })) as unknown[]
        ).length > 0,
    )
    // Poll jitter is at most 20%; allow one local round trip to read the outcome.
    expect(Date.now() - due).toBeLessThan(pollMs * 1.2 + 100)
    await until(async () =>
      (
        (await cluster.housekeeping(0, { action: 'automation-runs', key: 'no-client' })) as {
          outcome: string
        }[]
      ).some((run) => run.outcome === 'spawned'),
    )
    const runs = (await cluster.housekeeping(0, {
      action: 'automation-runs',
      key: 'no-client',
    })) as { firedAt: string; outcome: string }[]
    expect(runs).toHaveLength(1)
    expect(runs[0]?.firedAt).toBe(new Date(due).toISOString())
    expect(runs[0]?.outcome).toBe('spawned')
  } finally {
    socket?.terminate()
    await cluster.close()
  }
}, 180_000)

test('an API process with a worker child drains 100,000 prune rows immediately in batches while requests stay below 100 ms', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    roles: { 0: 'api,worker' },
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
  })
  try {
    await until(async () => (await cluster.jobDiagnostics(0)).backgroundWorker?.state === 'running')
    await cluster.housekeeping(0, { action: 'seed-events', rows: 100_000 })
    let remaining = 100_000
    let samples = 0
    let max = 0
    const end = Date.now() + 60_000
    do {
      const at = performance.now()
      expect((await fetch(`${cluster.route(0).httpUrl}/health`)).status).toBe(200)
      max = Math.max(max, performance.now() - at)
      samples++
      remaining = (await cluster.housekeeping(0, { action: 'remaining' })) as number
      if (Date.now() > end) throw new Error(`backlog stalled at ${remaining}`)
      if (remaining) await delay(10)
    } while (remaining)
    expect(samples).toBeGreaterThan(1)
    console.info(
      `HOUSEKEEPING-BACKLOG ${JSON.stringify({ rows: 100_000, samples, maxRequestMs: max })}`,
    )
    expect(max).toBeLessThan(100)
    expect((await cluster.jobDiagnostics(0)).runners.every((r) => r.lane === 'machine-link')).toBe(
      true,
    )
  } finally {
    await cluster.close()
  }
}, 180_000)
