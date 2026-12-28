import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedDeltaMessageLenient,
  type ServerMessage,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
} from '@podium/protocol/daemon'
import postgres from 'postgres'
import WebSocket from 'ws'
import { HOUSEKEEPING_NAMES, housekeepingJob } from './modules/housekeeping/schedule'
import { apiAloneDaemon } from './test-support/api-alone-daemon'
import {
  type CoreTestRoute,
  fetchCoreDiagnostics,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { liveDial } from './test-support/live-dial'

/** A frame as a client app parses it: a record kind without an arm of its own arrives too. */
type ReceivedFrame = Exclude<ServerMessage, { type: 'feedDelta' }> | FeedDeltaMessageLenient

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
  const request = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
  await once(request, 'open')
  const hello = {
    type: 'hello',
    clientId: '',
    viewport: { cols: 80, rows: 24, dpr: 1 },
    caps: [CAP_SYNC_HTTP_V1],
    wireVersion: CLIENT_WIRE_VERSION,
  }
  request.send(JSON.stringify(hello))
  const socket = new WebSocket(liveDial(feed.feedSocketUrl), { headers: feed.clientHeaders })
  const frames: ReceivedFrame[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ReceivedFrame))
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
    for (const index of [0, 3]) expect(after[index]?.runners).toEqual([])
    for (const index of [1, 2]) expect(after[index]?.runners.map((r) => r.lane)).toEqual(['worker'])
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
        .filter((frame): frame is FeedDeltaMessageLenient => frame.type === 'feedDelta')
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
    expect((await cluster.jobDiagnostics(3)).runners).toEqual([])

    const worker = await cluster.jobDiagnostics(1)
    expect(
      worker.runners.some((r) => (r.kinds['housekeeping.message-expiry']?.runs ?? 0) > 0),
    ).toBe(true)
    const version = (await (await fetchCoreDiagnostics(cluster.route(0))).json()) as {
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

const FIRE = 'housekeeping.automation-fires'
type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const issueArchive = housekeepingJob('issue-auto-archive').kind
const sessionArchive = housekeepingJob('session-auto-archive').kind
const landing = 'issues.finish-landing'

async function createIssue(cluster: Cluster, machineId: string) {
  return (await cluster.apiAlone(0, {
    op: 'issue',
    machineId,
    repoPath: '/core-test',
    title: 'Worker archive',
  })) as string
}

async function runToCompletion(cluster: Cluster, kind: string, key: string) {
  expect((await cluster.jobDiagnostics(0)).runners).toHaveLength(0)
  await until(async () => {
    const lanes = (await cluster.jobDiagnostics(1)).runners.map((runner) => runner.lane)
    return lanes.includes('worker')
  })
  // Only the worker loads the housekeeping definitions. Read back through the API.
  await cluster.scheduleTestJob(1, { kind, key, noPayload: true })
  await until(async () => {
    const row = await cluster.jobRow(0, kind, key)
    if (!row) return true
    if (!row.holder && row.attempt > 0) {
      const stats = (await cluster.jobDiagnostics(1)).runners[0]?.kinds[kind]
      if (stats?.lastError) throw new Error(stats.lastError)
    }
    return false
  })
  const worker = (await cluster.jobDiagnostics(1)).runners.find(
    (runner) => runner.lane === 'worker',
  )
  expect(worker?.kinds[kind]?.failed ?? 0, worker?.kinds[kind]?.lastError).toBe(0)
}

// Interrupt a second run before it can finish. Recover the dead worker's claim
// immediately and check that its replacement honors the first run's commit.
async function replayAfterKill(cluster: Cluster, sql: postgres.Sql, kind: string, key: string) {
  await cluster.housekeeping(1, { action: 'hold-job-finish', kind, key })
  await cluster.scheduleTestJob(1, { kind, key, noPayload: true })
  await until(async () => !!(await cluster.jobRow(0, kind, key))?.holder)
  const held = await cluster.jobRow(0, kind, key)
  if (!held?.holder) throw new Error(`lost ${kind} claim before the kill`)
  await cluster.kill(1)
  await sql`UPDATE jobs SET hold_until = 0, due_at = 0
    WHERE kind = ${kind} AND job_key = ${key} AND holder = ${held.holder}`
  await cluster.start(1)
  await until(async () => (await cluster.jobRow(0, kind, key)) === null)
}

test('the worker archives a read done issue once with no machine process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    roles: { 0: 'api', 1: 'worker' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  try {
    const machine = (await cluster.housekeeping(0, { action: 'seed-automation-machine' })) as string
    const id = await createIssue(cluster, machine)
    await sql`UPDATE issues SET stage = 'done', closed_reason = 'done',
      closed_at = now() - interval '10 days', updated_at = now() - interval '10 days'
      WHERE id = ${id}`
    await sql`INSERT INTO issue_user_state (workspace_id, user_id, issue_id, read_at)
      SELECT workspace_id, owner_user_id, id, now() - interval '9 days' FROM issues WHERE id = ${id}
      ON CONFLICT (workspace_id, user_id, issue_id) DO UPDATE SET read_at = excluded.read_at`
    await runToCompletion(cluster, issueArchive, id)
    const issue = async () => (await sql`SELECT archived, revision FROM issues WHERE id = ${id}`)[0]
    const before = await issue()
    expect(before?.archived).toBe(true)
    await replayAfterKill(cluster, sql, issueArchive, id)
    expect(await issue()).toEqual(before)
    expect(
      await sql`SELECT id FROM podium_events WHERE kind = 'issue.auto_archived' AND subject = ${id}`,
    ).toHaveLength(1)
  } finally {
    await sql.end()
    await cluster.close()
  }
}, 180_000)

test('the worker archives a read stopped session once with no machine process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    roles: { 0: 'api', 1: 'worker' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  try {
    const machineId = (await cluster.housekeeping(0, {
      action: 'seed-automation-machine',
    })) as string
    const sessionId = 'quiet-session'
    await cluster.sessionRow(0, { op: 'seed', row: { sessionId, machineId, status: 'exited' } })
    await sql`UPDATE sessions SET stopped_at = now() - interval '10 days' WHERE id = ${sessionId}`
    await sql`INSERT INTO session_user_state (workspace_id, user_id, session_id, read_at)
      SELECT workspace_id, owner_user_id, id, now() - interval '9 days' FROM sessions WHERE id = ${sessionId}`
    await runToCompletion(cluster, sessionArchive, sessionId)
    // The row version detects even a second write of the same archive flag.
    const session = async () =>
      (await sql`SELECT archived, xmin::text AS version FROM sessions WHERE id = ${sessionId}`)[0]
    const before = await session()
    expect(before?.archived).toBe(true)
    await replayAfterKill(cluster, sql, sessionArchive, sessionId)
    expect(await session()).toEqual(before)
    expect(await sql`SELECT id FROM machine_commands WHERE kind = 'session.park'`).toHaveLength(0)
  } finally {
    await sql.end()
    await cluster.close()
  }
}, 180_000)

test('the worker closes a landing without a machine process and the offline machine receives one park after a worker kill', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  let socket: WebSocket | undefined
  try {
    const daemon = await enrollCoreTestMachine(cluster, 2)
    await cluster.stop(2)
    const issueId = await createIssue(cluster, daemon.machineId)
    const sessionId = 'landing-session'
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, issueId, status: 'live' },
    })
    await sql`UPDATE issues SET landed_at = now(), landed_sha = 'abc123def' WHERE id = ${issueId}`
    await runToCompletion(cluster, landing, issueId)
    const [closed] =
      await sql`SELECT stage, closed_reason, closed_at FROM issues WHERE id = ${issueId}`
    expect(closed).toMatchObject({ stage: 'done', closed_reason: 'done' })
    expect(closed?.closed_at).toBeTruthy()
    expect(await cluster.sessionRow(0, { op: 'read', sessionId })).toMatchObject({
      status: 'exited',
    })
    const parks = () =>
      sql`SELECT id, state, machine_id, body_json FROM machine_commands WHERE kind = 'session.park'`
    const saved = await parks()
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      state: 'waiting',
      machine_id: daemon.machineId,
      body_json: { sessionId },
    })
    await replayAfterKill(cluster, sql, landing, issueId)
    expect([...(await parks())]).toEqual([...saved])
    expect(
      await sql`SELECT id FROM podium_events WHERE kind = 'issue.closed' AND subject = ${issueId}`,
    ).toHaveLength(1)

    await cluster.start(2)
    socket = await cluster.connectDaemon(2, daemon, [
      CAP_MACHINE_COMMANDS_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    const received: string[] = []
    socket.on('message', (raw, binary) => {
      if (binary) return
      const frame = JSON.parse(raw.toString()) as ControlMessage
      if (frame.type === 'machineCommand' && frame.kind === 'session.park') received.push(frame.id)
    })
    await apiAloneDaemon().attach(socket)
    await until(async () => (await parks())[0]?.state === 'received')
    expect(received).toEqual([saved[0]?.id])
  } finally {
    socket?.terminate()
    await sql.end()
    await cluster.close()
  }
}, 180_000)

async function fire(cluster: Cluster, key: string) {
  const due = Date.now() - 1000
  await cluster.housekeeping(0, { action: 'seed-automation', key, due })
  const runs = async () =>
    (await cluster.housekeeping(0, { action: 'automation-runs', key })) as {
      sessionId: string
      firedAt: string
      outcome: string
      detail: string | null
    }[]
  await until(async () => (await runs()).length > 0)
  const saved = await runs()
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({
    firedAt: new Date(due).toISOString(),
    outcome: 'spawned',
    detail: null,
  })
  return saved[0]!.sessionId
}

async function savedStart(sql: postgres.Sql, key: string, sessionId: string) {
  const sessions = await sql`SELECT id, machine_id, status, cwd, issue_id FROM sessions
    WHERE spawned_by = ${'automation:' + key}`
  expect(sessions).toHaveLength(1)
  expect(sessions[0]?.id).toBe(sessionId)
  expect(sessions[0]?.issue_id).toBeTruthy()
  const runs =
    await sql`SELECT id, state, machine_id FROM machine_commands WHERE kind = 'session.run'`
  expect(runs).toHaveLength(1)
  expect(runs[0]?.id).toBe(`session-run:${sessionId}:first-start`)
  expect(runs[0]?.machine_id).toBe(sessions[0]?.machine_id)
  const [schedule] = await sql`SELECT next_run_at, last_run_at FROM automations WHERE id = ${key}`
  expect(Date.parse(schedule!.next_run_at)).toBeGreaterThan(Date.parse(schedule!.last_run_at))
  return { session: sessions[0]!, command: runs[0]!, next: Date.parse(schedule!.next_run_at) }
}

test('the worker sends one system:steward message to a running session without a machine process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    roles: { 0: 'api', 1: 'worker' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  try {
    // A fresh start saves a real issue and starting session, with no resident session.
    await cluster.housekeeping(0, { action: 'seed-automation-machine' })
    const sessionId = await fire(cluster, 'watcher')
    const kind = housekeepingJob('steward-poll').kind
    const idle = async () => (await cluster.jobRow(0, kind, '')) === null
    await until(idle)
    const eventId = Number(await cluster.housekeeping(0, { action: 'steward-event', sessionId }))
    const caughtUp = async () => {
      const [row] = await sql`SELECT value FROM steward_state WHERE key = 'cursor'`
      return Number(row?.value) >= eventId && (await idle())
    }
    const notices = () => sql`SELECT id, to_kind, to_id, kind FROM messages
      WHERE from_kind = 'system' AND from_name = 'steward'`
    await until(caughtUp)
    const messages = await notices()
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      to_kind: 'session',
      to_id: sessionId,
      kind: 'notification',
    })
    // Replay the same event window as after a crash before the cursor write.
    await sql`UPDATE steward_state SET value = ${String(eventId - 1)} WHERE key = 'cursor'`
    await cluster.scheduleTestJob(1, { kind, key: '' })
    await until(caughtUp)
    expect(await notices()).toEqual(messages)
    const worker = await cluster.jobDiagnostics(1)
    expect(worker.runners.some((r) => r.lane === 'worker' && (r.kinds[kind]?.runs ?? 0) >= 2)).toBe(
      true,
    )
  } finally {
    await sql.end()
    await cluster.close()
  }
}, 180_000)

test('fires with no machine process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    roles: { 0: 'api', 1: 'worker' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  try {
    const machine = await cluster.housekeeping(0, { action: 'seed-automation-machine' })
    const key = 'offline'
    const sessionId = await fire(cluster, key)
    const { session, command, next } = await savedStart(sql, key, sessionId)
    expect(session).toMatchObject({ machine_id: machine, cwd: '/home/owner', status: 'starting' })
    expect(command.state).toBe('waiting')
    expect(await sql`SELECT id FROM queued_messages WHERE session_id = ${sessionId}`).toHaveLength(
      1,
    )
    await until(async () => (await cluster.jobRow(0, FIRE, key))?.dueAt === next)
    // The previous run is still starting. No resident session exists in either process.
    await sql`UPDATE automations SET next_run_at = ${new Date().toISOString()} WHERE id = ${key}`
    await sql`UPDATE jobs SET due_at = 0 WHERE kind = ${FIRE} AND job_key = ${key}`
    await until(
      async () =>
        (await sql`SELECT id FROM automation_runs WHERE outcome = 'skipped_overlap'`).length === 1,
    )
    await savedStart(sql, key, sessionId)
  } finally {
    await sql.end()
    await cluster.close()
  }
}, 180_000)

test('a connected machine receives one start for the occurrence fired by the worker', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  let socket: WebSocket | undefined
  try {
    const daemon = await enrollCoreTestMachine(cluster, 2)
    socket = await cluster.connectDaemon(2, daemon, [
      CAP_MACHINE_COMMANDS_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    const starts: string[] = []
    socket.on('message', (raw, binary) => {
      if (binary) return
      const frame = JSON.parse(raw.toString()) as ControlMessage
      if (frame.type === 'machineCommand' && frame.kind === 'session.run') starts.push(frame.id)
    })
    const runtime = apiAloneDaemon()
    await runtime.attach(socket)
    const key = 'connected'
    const sessionId = await fire(cluster, key)
    const { command, next } = await savedStart(sql, key, sessionId)
    await until(async () => starts.length > 0)
    await runtime.completed([command.id])
    await until(async () => (await cluster.jobRow(0, FIRE, key))?.dueAt === next)
    expect(starts).toEqual([command.id])
    expect(await cluster.housekeeping(0, { action: 'automation-runs', key })).toHaveLength(1)
    expect((await savedStart(sql, key, sessionId)).session.status).toBe('live')
  } finally {
    socket?.terminate()
    await sql.end()
    await cluster.close()
  }
}, 180_000)

test('no double occurrence after a worker kill', async () => {
  const cluster = await startCoreTestCluster('pg', {
    roles: { 0: 'api', 1: 'worker' },
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  try {
    const key = 'interrupted'
    await cluster.housekeeping(0, { action: 'seed-automation-machine' })
    await cluster.housekeeping(1, { action: 'hold-job-finish', kind: FIRE, key })
    const sessionId = await fire(cluster, key)
    const before = await savedStart(sql, key, sessionId)
    const held = await cluster.jobRow(0, FIRE, key)
    expect(held?.holder).toBeTruthy()
    await cluster.kill(1)
    // Advance just the dead process's hold instead of waiting out the production minute.
    await sql`UPDATE jobs SET hold_until = 0, due_at = 0
      WHERE kind = ${FIRE} AND job_key = ${key} AND holder = ${held!.holder!}`
    await cluster.start(1)
    await until(async () => (await cluster.jobRow(0, FIRE, key))?.dueAt === before.next)
    expect((await cluster.jobRow(0, FIRE, key))?.holder).toBeNull()
    expect(await cluster.housekeeping(0, { action: 'automation-runs', key })).toHaveLength(1)
    expect(await savedStart(sql, key, sessionId)).toEqual(before)
    expect(await sql`SELECT id FROM queued_messages WHERE session_id = ${sessionId}`).toHaveLength(
      1,
    )
    expect(await sql`SELECT id FROM issues WHERE title = 'No-client occurrence'`).toHaveLength(1)
  } finally {
    await sql.end()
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
    // Measure the worker's poll deadline at claim. The reservation, prompt and final
    // outcome now become visible together, after the workspace's first service load.
    await until(async () => {
      if (Date.now() < due) return false
      const row = await cluster.jobRow(0, FIRE, 'no-client')
      return row === null || row.holder !== null
    })
    // Poll jitter is at most 20%. Allow one local round trip to read the claim.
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
    expect((await cluster.jobDiagnostics(0)).runners).toEqual([])
  } finally {
    await cluster.close()
  }
}, 180_000)
