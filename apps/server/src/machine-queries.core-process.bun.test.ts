/**
 * A MACHINE QUERY ACROSS SERVER PROCESSES (POD-8022, POD-8024, POD-8030; design POD-8009 sections 5
 * and 6).
 * The daemon is linked to one process; a query asked in any other process, the background worker
 * included, is passed to it over the pipe between server processes and the answer is passed
 * back. Nothing of a query is saved. The daemon is played by the test on a raw socket.
 *
 * SQLite runs the local adapter (Unix sockets in the shared state folder); Postgres runs the
 * network adapter (an internal listener per `machine` process and a shared secret).
 */

import { expect, test } from 'bun:test'
import { type AddressInfo, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { askMachine, MachineQueryError } from '@podium/client-core/machine-queries'
import type { GitRepositoryWire, MachineId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, connectScanRunKey, MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import postgres from 'postgres'
import type WebSocket from 'ws'
import { RelayResult } from './modules/machine-queries/pipe'
import { deriveRepoId } from './repo-id'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import type { LinkWrites } from './test-support/core-test-machine-queries'
import { fixtureInventory } from './test-support/daemon-inventory'
import {
  daemonReportHistory,
  inventoryValueItems,
  reportInventoryOverSocket,
  socketReportLink,
} from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'

const listing = { path: '/home/ada', homePath: '/home/ada', parentPath: '/home', entries: [] }
const githubStatus = { status: { state: 'ready' as const, login: 'fixture-account' } }
const SECRET = 'core-test-internal-secret-0123456789abcdef'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

/**
 * The test's daemon: `dir.browse` answers `listing`, `test.echo` echoes its text, unless the
 * request has `wait`, which it never answers; `file.read` and `file.list` answer a fixed file
 * (POD-8024). Once paused it answers nothing. It records what it was asked and cancelled.
 */
function answering(socket: WebSocket, repositories: GitRepositoryWire[] = []) {
  const asked: { id: string; kind: string; request: unknown; seq?: number }[] = []
  const cancelled: string[] = []
  let paused = false
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type === 'machineQueryCancel') cancelled.push(frame.id)
    if (frame.type !== 'machineQuery') return
    asked.push({
      id: frame.id,
      kind: frame.kind,
      request: frame.request,
      ...(frame.seq === undefined ? {} : { seq: frame.seq }),
    })
    const request = frame.request as { text?: string; wait?: number; roots?: string[] }
    if (request.wait !== undefined || paused) return
    const answer: DaemonMessage = {
      type: 'machineQueryAnswer',
      id: frame.id,
      ok: true,
      answer:
        frame.kind === 'host.memory-breakdown'
          ? {
              hostname: 'query-machine',
              sampledAt: '2026-12-10T00:00:00.000Z',
              supported: true,
              memory: {
                totalBytes: 1024,
                availableBytes: 512,
                swapTotalBytes: 0,
                swapFreeBytes: 0,
              },
              agents: [],
              projects: (request.roots ?? []).map((root) => ({
                root,
                bytes: 1,
                processCount: 1,
                topProcesses: [],
              })),
              otherBytes: 0,
            }
          : frame.kind === 'checkout.scan'
            ? { repositories, diagnostics: [] }
            : frame.kind === 'git.read'
              ? { ok: true, output: '## main' }
              : frame.kind === 'desktop.act'
                ? { ok: true, desktop: { state: 'live', display: ':90' } }
                : frame.kind === 'file.read'
                  ? { ok: true, path: '/core-test/a.txt', content: 'hello' }
                  : frame.kind === 'file.list'
                    ? { ok: true, path: '/core-test', entries: [{ name: 'a.txt', isDir: false }] }
                    : frame.kind === 'dir.browse'
                      ? listing
                      : frame.kind === 'github.status'
                        ? githubStatus
                        : { text: request.text ?? '' },
    }
    socket.send(JSON.stringify(answer))
  })
  return {
    asked,
    cancelled,
    resume: () => {
      paused = false
    },
    pause: () => {
      paused = true
    },
  }
}

/** Ask until `ready` accepts the answer: the attach writes the row after the link opens. */
async function eventually<T>(
  ask: () => Promise<T>,
  ready: (answer: T) => boolean,
  ms = 15_000,
): Promise<T> {
  const until = Date.now() + ms
  let last: T | undefined
  while (Date.now() < until) {
    last = await ask()
    if (ready(last)) return last
    await delay(100)
  }
  throw new Error(`never ready; last ${JSON.stringify(last)}`)
}

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`never: ${what}`)
}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/**
 * The environment of each process: none on SQLite (the local adapter, as a self-hosted server),
 * the network adapter on Postgres: a listener for each `machine` process, the secret for all.
 */
async function pipeEnv(
  engine: TestStoreEngine,
  roles: Readonly<Record<number, string>>,
): Promise<Record<number, Record<string, string>>> {
  if (engine === 'sqlite') return {}
  const env: Record<number, Record<string, string>> = {}
  for (const [index, role] of Object.entries(roles)) {
    const own: Record<string, string> = { PODIUM_INTERNAL_SECRET: SECRET }
    if (role.split(',').includes('machine')) {
      const port = await freePort()
      own.PODIUM_INTERNAL_LISTEN = `127.0.0.1:${port}`
      own.PODIUM_INTERNAL_URL = `http://127.0.0.1:${port}`
    }
    env[Number(index)] = own
  }
  return env
}

/** A daemon paired through process `index` (a process with the machine role). */
async function pairedThrough(cluster: Cluster, index: number): Promise<CoreTestDaemon> {
  const { code } = (await cluster.session(index, { op: 'pairingCode' })) as { code: string }
  return await cluster.pairDaemon(index, code)
}

async function linkTo(cluster: Cluster, index: number, daemon: CoreTestDaemon) {
  const socket = await cluster.connectDaemon(index, daemon, [
    CAP_MACHINE_QUERIES_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const machine = answering(socket)
  // The machine's inventory arrives as its report (POD-8005), numbered on across its links.
  await reportInventoryOverSocket(socket, `database-${daemon.machineId}`, fixtureInventory())
  return { socket, ...machine }
}

type Asked = { ok: boolean; answer?: unknown; reason?: string; ms: number; statements?: number }
type LinkRow = { holder: string; address: string } | null

const askVia = (cluster: Cluster, index: number, machineId: string, request: unknown) =>
  cluster.client(index).machineQueries.ask.query({ machineId, kind: 'test.echo', request })

const serverAsk = async (
  cluster: Cluster,
  index: number,
  op: {
    machineId: string
    kind: 'dir.browse' | 'github.status' | 'test.echo' | 'checkout.scan'
    request: unknown
    count?: boolean
  },
): Promise<Asked> =>
  (await cluster.machineQueries(index, {
    op: 'ask',
    machineId: op.machineId,
    kind: op.kind,
    request: op.request,
    ...(op.count ? { countStatements: true } : {}),
  })) as Asked

test('pg: an offline connect scan ends until attachment, then only the worker scans through the holder', async () => {
  const roles = { 0: 'machine', 1: 'worker' }
  const cluster = await startCoreTestCluster('pg', {
    roles,
    env: await pipeEnv('pg', roles),
    jobPollMs: 200,
  })
  const sql = postgres(cluster.databaseLocation, { max: 1 })
  let socket: WebSocket | undefined
  try {
    const daemon = await pairedThrough(cluster, 0)
    const { machineId } = daemon
    const kind = 'housekeeping.connect-scans'
    const job = () => cluster.jobRow(0, kind, machineId)
    const runs = async (index: number) =>
      (await cluster.jobDiagnostics(index)).runners.reduce(
        (n, r) => n + (r.kinds[kind]?.runs ?? 0),
        0,
      )
    const receipts = () =>
      sql`SELECT run_key FROM maintenance_commands WHERE job_kind = 'connect-scan'`
    const results = () =>
      sql`SELECT status, actor, result_json FROM effects WHERE kind = 'machine.scan'`
    await until(async () => {
      const settled = (await cluster.machineQueries(0, { op: 'linkSettled', machineId })) as {
        linked: boolean
        pending: number
      }
      return !settled.linked && !settled.pending && (await job()) === null
    }, 'the pairing link and its job are gone')
    // A migrated row or a link lost before claim must leave no retry behind.
    const before = await runs(1)
    await cluster.scheduleTestJob(0, { kind, key: machineId })
    await until(
      async () => (await runs(1)) > before && (await job()) === null,
      'offline scan finished',
    )
    expect(await results()).toHaveLength(0)
    expect(await receipts()).toHaveLength(0)

    socket = await cluster.connectDaemon(0, daemon, [CAP_MACHINE_QUERIES_V1])
    const { asked } = answering(socket)
    await until(
      async () => (await receipts()).length === 1 && (await job()) === null,
      'worker saved the scan',
    )
    const [machine] = await sql`SELECT last_seen_at FROM machines WHERE id = ${machineId}`
    const runKey = connectScanRunKey({
      machineId,
      lastSeenAt: new Date(machine!.last_seen_at).toISOString(),
      deep: false,
    })
    expect([...(await receipts())]).toEqual([{ run_key: runKey }])
    const scans = await results()
    expect(scans).toHaveLength(1)
    expect(scans[0]).toMatchObject({
      status: 'succeeded',
      actor: 'system:repo-discovery.connect-scan',
      result_json: { machineId, deep: false },
    })
    expect(await runs(1)).toBe(before + 2)
    expect(await runs(0)).toBe(0)
    // Replaying the same reason cannot send another query or save a second result.
    await cluster.scheduleTestJob(0, { kind, key: machineId })
    await until(
      async () => (await runs(1)) > before + 2 && (await job()) === null,
      'scan replay finished',
    )
    expect(asked.filter((q) => q.kind === 'checkout.scan')).toHaveLength(1)
    expect(await receipts()).toHaveLength(1)
    expect(await results()).toHaveLength(1)
  } finally {
    socket?.terminate()
    await sql.end()
    await cluster.close()
  }
}, 180_000)

const linkRow = async (cluster: Cluster, index: number, machineId: string) =>
  (await cluster.machineQueries(index, { op: 'link', machineId })) as LinkRow

test.each([
  'sqlite',
  'pg',
] as const)('%s: an api process and the background worker ask through the link holder; nothing is saved', async (engine) => {
  // 0: api (B), 1: machine (A, the link holder), 2: worker only.
  const roles = { 0: 'api', 1: 'machine', 2: 'worker' }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles,
    env: await pipeEnv(engine, roles),
  })
  try {
    const daemon = await pairedThrough(cluster, 1)
    const machineId = daemon.machineId
    // Pairing opened a link of its own and closed it: wait until A saw it end and wrote it off.
    await until(async () => {
      const settled = (await cluster.machineQueries(1, { op: 'linkSettled', machineId })) as {
        linked: boolean
        pending: number
      }
      return !settled.linked && settled.pending === 0
    }, 'the pairing link is gone')
    expect(await linkRow(cluster, 0, machineId)).toBeNull()

    // (7) Attach writes one row, naming the link holder: one write, one statement text.
    await cluster.machineQueries(1, { op: 'watchLinkStatements' })
    let machine = await linkTo(cluster, 1, daemon)
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'the row is written')
    const attach = (await cluster.machineQueries(1, { op: 'linkStatements' })) as LinkWrites
    expect(attach.writes).toEqual(['hold'])
    expect([...new Set(attach.statements)].filter((key) => /insert/i.test(key))).toHaveLength(1)

    // (1) Server code in the api process asks `dir.browse`: the listing, through the relay.
    const browsed = await eventually(
      () => serverAsk(cluster, 0, { machineId, kind: 'dir.browse', request: {} }),
      (answer) => answer.ok,
    )
    expect(browsed.answer).toEqual(listing)
    // The tRPC query of a client app on the api process works the same.
    expect(
      await cluster
        .client(0)
        .machineQueries.ask.query({ machineId, kind: 'dir.browse', request: {} }),
    ).toEqual({ ok: true, answer: listing })

    // A small query works in the link holder and through the api process's relay.
    for (const index of [0, 1]) {
      expect(
        await serverAsk(cluster, index, { machineId, kind: 'github.status', request: {} }),
      ).toMatchObject({ ok: true, answer: githubStatus })
    }
    expect(
      await askMachine(cluster.client(0), MACHINE_QUERY_KINDS.githubStatus, machineId, {}),
    ).toEqual(githubStatus)

    // (3) A machine with no row: machine-offline at once, one read, no call.
    const offline = await serverAsk(cluster, 0, {
      machineId: '00000000-0000-4000-8000-000000000999',
      kind: 'test.echo',
      request: { text: '' },
      count: true,
    })
    expect(offline).toMatchObject({ ok: false, reason: 'machine-offline', statements: 1 })
    expect(offline.ms).toBeLessThan(200)

    // (8) A marker in the request and the answer: nothing saved, nothing logged.
    const marker = `relay-marker-${engine}-${Date.now()}`
    expect(await askVia(cluster, 0, machineId, { text: marker })).toEqual({
      ok: true,
      answer: { text: marker },
    })
    expect(
      machine.asked.some((query) => (query.request as { text?: string }).text === marker),
    ).toBe(true)
    expect(await cluster.machineQueries(0, { op: 'search', marker })).toEqual([])
    for (let index = 0; index < cluster.size; index++) {
      expect(cluster.output(index)).not.toContain(marker)
    }

    // (2) The background worker: a job in the worker-only process asks `test.echo` of the
    // machine linked to A and gets the answer; its code ran only in the worker.
    await cluster.scheduleTestJob(0, {
      key: 'relay-ask',
      payload: { ask: { machineId, text: 'from the worker' } },
    })
    await until(
      async () => (await cluster.jobRuns(0)).some((run) => run.key === 'relay-ask=from the worker'),
      'the worker job ran',
      30_000,
    )
    const runs = (await cluster.jobRuns(0)).filter((run) => run.key.startsWith('relay-ask'))
    expect(runs.map((run) => run.pid)).toEqual([cluster.route(2).pid])

    await cluster.scheduleTestJob(0, {
      key: 'worker-checkout',
      payload: { checkoutScan: { machineId, roots: ['/core-test'] } },
    })
    await until(
      async () => (await cluster.jobRuns(0)).some((run) => run.key === 'worker-checkout=0'),
      'the worker asked checkout.scan',
      30_000,
    )
    expect((await cluster.jobRuns(0)).find((run) => run.key === 'worker-checkout=0')?.pid).toBe(
      cluster.route(2).pid,
    )

    // (10) The pipe is not reachable through the link holder's public listener.
    const publicCall = await fetch(`${cluster.route(1).httpUrl}/machine-query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-podium-internal-secret': SECRET },
      body: JSON.stringify({
        workspaceId: cluster.route(1).workspaceId,
        machineId,
        kind: 'test.echo',
        request: { text: 'public' },
        timeoutMs: 1_000,
      }),
    })
    const publicText = await publicCall.text()
    let publicJson: unknown
    try {
      publicJson = JSON.parse(publicText)
    } catch {
      publicJson = undefined
    }
    expect(RelayResult.safeParse(publicJson).success).toBe(false)
    expect(
      machine.asked.some((query) => (query.request as { text?: string }).text === 'public'),
    ).toBe(false)

    // (7) A steady link writes nothing: 10 s with the daemon connected and idle.
    await cluster.machineQueries(1, { op: 'watchLinkStatements' })
    await delay(10_000)
    expect(await cluster.machineQueries(1, { op: 'linkStatements' })).toEqual({
      writes: [],
      statements: [],
    })

    // FILE QUERIES (POD-8024) through the relay. The asking process (the api one) removes forged
    // server fields and fills them from stored facts (`forMachine`); the link holder keeps them
    // and prepares nothing again, so the daemon gets exactly the prepared request.
    // The repository row, written on the machine process: an api process answers `repos.add`
    // with 503 until POD-8105.
    await cluster.session(1, { op: 'addRepo', machineId, path: '/core-test' })
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId: 'file-query-session', machineId, status: 'hibernated' },
    })
    for (const [kind, request, prepared] of [
      [
        'file.read',
        { root: '/core-test', path: '/core-test/a.txt', cwd: '/', knownPath: true },
        {
          root: '/core-test',
          cwd: '/core-test',
          path: '/core-test/a.txt',
          knownPath: false,
          repoRoot: '/core-test',
        },
      ],
      [
        'file.list',
        { root: '/core-test', repoRoot: '/' },
        { root: '/core-test', path: '/core-test', repoRoot: '/core-test' },
      ],
      [
        'file.read',
        { sessionId: 'file-query-session', path: '/core-test/a.txt', cwd: '/', knownPath: true },
        {
          sessionId: 'file-query-session',
          cwd: '/core-test',
          path: '/core-test/a.txt',
          knownPath: false,
        },
      ],
    ] as const) {
      const answered = await eventually(
        () => cluster.client(0).machineQueries.ask.query({ machineId, kind, request }),
        (answer) => answer.ok,
      )
      expect(answered).toMatchObject({ ok: true })
      expect(machine.asked.at(-1)).toMatchObject({ kind })
      expect(machine.asked.at(-1)?.request).toEqual(prepared)
    }
    // A link holder dies during file and GitHub reads: both end, no query is replayed, and
    // explicit retries work after the daemon reconnects.
    machine.pause()
    const beforeRestart = machine.asked.length
    const interrupted = askMachine(cluster.client(0), MACHINE_QUERY_KINDS.fileRead, machineId, {
      root: '/core-test',
      path: '/core-test/a.txt',
    }).catch((error: unknown) => error)
    const interruptedGitHub = askMachine(
      cluster.client(0),
      MACHINE_QUERY_KINDS.githubStatus,
      machineId,
      {},
    ).catch((error: unknown) => error)
    await until(() => {
      const asked = machine.asked.slice(beforeRestart)
      return (
        asked.some((query) => query.kind === 'file.read') &&
        asked.some((query) => query.kind === 'github.status')
      )
    }, 'both reads reached the daemon')
    await cluster.kill(1)
    const error = await interrupted
    expect(error).toBeInstanceOf(MachineQueryError)
    expect((error as MachineQueryError).reason).toBe('link-lost')
    const githubError = await interruptedGitHub
    expect(githubError).toBeInstanceOf(MachineQueryError)
    expect((githubError as MachineQueryError).reason).toBe('link-lost')
    await cluster.start(1)
    machine = await linkTo(cluster, 1, daemon)
    await delay(100)
    expect(machine.asked.filter((query) => query.kind !== 'checkout.scan')).toHaveLength(0)
    expect(
      await eventually(
        () =>
          cluster.client(0).machineQueries.ask.query({
            machineId,
            kind: 'file.read',
            request: { root: '/core-test', path: '/core-test/a.txt' },
          }),
        (answer) => answer.ok,
      ),
    ).toMatchObject({ ok: true, answer: { content: 'hello' } })
    expect(
      await askMachine(cluster.client(0), MACHINE_QUERY_KINDS.githubStatus, machineId, {}),
    ).toEqual(githubStatus)

    // (7) Detach deletes the row; every process says the machine is offline.
    machine.socket.terminate()
    await until(async () => (await linkRow(cluster, 0, machineId)) === null, 'the row is deleted')
    expect(await askVia(cluster, 0, machineId, { text: '' })).toMatchObject({
      ok: false,
      reason: 'machine-offline',
    })
  } finally {
    await cluster.close()
  }
}, 240_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: a link holder that dies, a stale row, an asker that dies', async (engine) => {
  // 0: api (B, the asker), 1: machine (A, the link holder), 2: machine (C).
  const roles = { 0: 'api', 1: 'machine', 2: 'machine' }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles,
    env: await pipeEnv(engine, roles),
  })
  try {
    const daemon = await pairedThrough(cluster, 1)
    const machineId = daemon.machineId
    let machine = await linkTo(cluster, 1, daemon)
    await eventually(
      () => askVia(cluster, 0, machineId, { text: 'up' }),
      (answer) => answer.ok,
    )
    const heldBy = await linkRow(cluster, 0, machineId)
    expect(heldBy).not.toBeNull()

    // (6) The asker dies in the middle: the link holder sees the call close, cancels the
    // daemon's handler, and keeps nothing.
    const asking = serverAsk(cluster, 2, {
      machineId,
      kind: 'test.echo',
      request: { text: 'held', wait: 60_000 },
    }).catch((error: unknown) => error)
    await until(
      () =>
        machine.asked.some(
          (query) => query.request !== null && (query.request as { text?: string }).text === 'held',
        ),
      'the daemon is asked',
    )
    const heldId = machine.asked.find(
      (query) => (query.request as { text?: string }).text === 'held',
    )?.id
    await cluster.kill(2)
    // The op's reply never comes: the process is gone.
    void asking
    await until(
      () => heldId !== undefined && machine.cancelled.includes(heldId),
      'the daemon is told to cancel',
    )
    await until(
      async () => (await cluster.machineQueries(1, { op: 'inFlight' })) === 0,
      'A keeps nothing',
    )
    await cluster.start(2)

    // (4) The link holder dies while a query from B waits: link-lost at once.
    const waiting = askVia(cluster, 0, machineId, { text: 'waiting', wait: 60_000 })
    await until(
      () => machine.asked.some((query) => (query.request as { text?: string }).text === 'waiting'),
      'the daemon is asked',
    )
    const killedAt = performance.now()
    await cluster.kill(1)
    expect(await waiting).toMatchObject({ ok: false, reason: 'link-lost' })
    expect(performance.now() - killedAt).toBeLessThan(3_000)

    // (5) A stale row: A was killed without a clean stop and its row remains. The pipe is
    // closed: link-lost, and the row stays.
    expect(await linkRow(cluster, 0, machineId)).toEqual(heldBy)
    const stale = await askVia(cluster, 0, machineId, { text: 'stale' })
    expect(stale).toMatchObject({ ok: false, reason: 'link-lost' })
    expect(await linkRow(cluster, 0, machineId)).toEqual(heldBy)

    // A new process answers at that address and holds no link: machine-offline, row deleted.
    await cluster.start(1)
    expect(await askVia(cluster, 0, machineId, { text: 'restarted' })).toMatchObject({
      ok: false,
      reason: 'machine-offline',
    })
    expect(await linkRow(cluster, 0, machineId)).toBeNull()

    // (12) A row another holder wrote at that address: the restarted process holds no link and
    // never passes the query on; the row goes, only because its holder is the one read.
    await cluster.machineQueries(0, {
      op: 'hold',
      machineId,
      holder: 'a-holder-that-is-gone',
      address: (heldBy as { address: string }).address,
    })
    expect(await askVia(cluster, 0, machineId, { text: 'again' })).toMatchObject({
      ok: false,
      reason: 'machine-offline',
    })
    expect(await linkRow(cluster, 0, machineId)).toBeNull()

    // (4) The daemon reconnects to another process: asking again works.
    machine = await linkTo(cluster, 2, daemon)
    expect(
      await eventually(
        () => askVia(cluster, 0, machineId, { text: 'over C' }),
        (answer) => answer.ok,
      ),
    ).toEqual({ ok: true, answer: { text: 'over C' } })
  } finally {
    await cluster.close()
  }
}, 240_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: self-hosted, the background worker child asks through the local pipe; nothing to configure', async (engine) => {
  // One process with every role, its background jobs in a child, as a self-hosted server.
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 1,
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    await linkTo(cluster, 0, daemon)
    await until(
      async () =>
        (await linkRow(cluster, 0, daemon.machineId))?.address.startsWith('unix:') === true,
      'the row names the Unix socket',
    )
    await cluster.scheduleTestJob(0, {
      key: 'child-ask',
      payload: { ask: { machineId: daemon.machineId, text: 'from the child' } },
    })
    await until(
      async () => (await cluster.jobRuns(0)).some((run) => run.key === 'child-ask=from the child'),
      'the child job ran',
      30_000,
    )
    const child = (await cluster.jobDiagnostics(0)).backgroundWorker
    expect(child?.pid).toBeDefined()
    const runs = (await cluster.jobRuns(0)).filter((run) => run.key.startsWith('child-ask'))
    expect(runs.map((run) => run.pid)).toEqual([child?.pid as number])
    expect(child?.pid).not.toBe(cluster.route(0).pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: git reads cross the API boundary and survive an asker restart', async (engine) => {
  const roles = { 0: 'api', 1: 'machine' }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles,
    env: await pipeEnv(engine, roles),
  })
  try {
    const daemon = await pairedThrough(cluster, 1)
    const machineId = daemon.machineId
    const machine = await linkTo(cluster, 1, daemon)
    await until(
      async () => (await linkRow(cluster, 0, machineId)) !== null,
      'the git machine is linked',
    )
    const root = '/core-test/git-read'
    await cluster.session(1, { op: 'addRepo', machineId, path: root })
    const marker = `git-read-marker-${engine}-${Date.now()}`
    const request = { op: 'statusProbe' as const, cwd: root, args: { ref: marker } }
    const local = (await cluster.machineQueries(1, {
      op: 'ask',
      machineId,
      kind: 'git.read',
      request,
    })) as Asked
    expect(local).toMatchObject({ ok: true, answer: { ok: true, output: '## main' } })
    expect(
      await askMachine(cluster.client(0), MACHINE_QUERY_KINDS.gitRead, machineId, request),
    ).toEqual({ ok: true, output: '## main' })
    expect(machine.asked.filter((query) => query.kind === 'git.read')).toHaveLength(2)
    expect(machine.asked.at(-1)?.request).toMatchObject({ cwd: root, repoRoot: root })
    expect(await cluster.machineQueries(0, { op: 'search', marker })).toEqual([])

    machine.pause()
    const before = machine.asked.length
    const pending = askMachine(
      cluster.client(0),
      MACHINE_QUERY_KINDS.gitRead,
      machineId,
      request,
    ).catch((error) => error)
    await until(() => machine.asked.length > before, 'the git read is in flight')
    const id = machine.asked.at(-1)?.id
    await cluster.kill(0)
    const error = await pending
    expect(error).toBeInstanceOf(MachineQueryError)
    expect(['not-connected', 'link-lost']).toContain(error.reason)
    await until(
      () => id !== undefined && machine.cancelled.includes(id),
      'the abandoned git read is cancelled',
    )
    await until(
      async () => (await cluster.machineQueries(1, { op: 'inFlight' })) === 0,
      'the holder retains no read',
    )
    await cluster.start(0)
    machine.resume()
    expect(
      await askMachine(cluster.client(0), MACHINE_QUERY_KINDS.gitRead, machineId, request),
    ).toEqual({ ok: true, output: '## main' })
    expect(await cluster.machineQueries(0, { op: 'search', marker })).toEqual([])
  } finally {
    await cluster.close()
  }
}, 120_000)

// waits on POD-8105: repos.add and discovery scans answer 503 on an api-only process until
// converted. POD-8105 un-skips this test; the test after it asserts the 503 meanwhile.
test.skip.each([
  'sqlite',
  'pg',
] as const)('%s: checkout scans from the api reach the machine and worker process', async (engine) => {
  const roles = { 0: 'api', 1: 'machine,worker' }
  const cluster = await startCoreTestCluster(engine, { roles, env: await pipeEnv(engine, roles) })
  let socket: WebSocket | undefined
  try {
    const daemon = await pairedThrough(cluster, 1)
    const machineId = daemon.machineId as MachineId
    socket = await cluster.connectDaemon(1, daemon, [
      CAP_MACHINE_QUERIES_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    const repository: GitRepositoryWire = {
      path: '/checkout-test/project',
      kind: 'repository',
      originUrl: 'https://example.test/team/project.git',
      branch: 'main',
      worktrees: [{ path: '/checkout-test/feature', branch: 'feature' }],
    }
    const machine = answering(socket, [repository])
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    await reports.attach(socketReportLink(socket))
    await reports.send(inventoryValueItems(fixtureInventory()))
    await until(
      async () => (await linkRow(cluster, 0, machineId)) !== null,
      'checkout link is visible to the api',
    )
    await cluster.client(0).repos.add.mutate({ machineId, path: repository.path })
    await reports.send([{ kind: 'repositoryCheckouts', body: repository }])
    type Facts = {
      roots: string[]
      repos: { path: string; repoId: string; originUrl: string | null }[]
      checkouts: { path: string }[]
    }
    const facts = async () =>
      (await cluster.machineQueries(0, { op: 'checkoutFacts', machineId })) as Facts
    const added = await facts()
    expect(added.repos.find((r) => r.path === repository.path)).toMatchObject({
      originUrl: repository.originUrl,
      repoId: deriveRepoId({ machineId, path: repository.path, originUrl: repository.originUrl }),
    })
    const folder = await cluster
      .client(0)
      .discovery.scanFolder.mutate({ machineId, path: '/checkout-test' })
    expect(folder.repositories.map((r) => r.path)).toContain(repository.path)
    const discovered = await cluster
      .client(0)
      .discovery.scanMachine.mutate({ machineId, deep: false, atPath: '/checkout-test' })
    expect(discovered.repos.map((r) => r.path)).toContain(repository.path)
    await until(
      async () =>
        (await facts()).checkouts.some((checkout) => checkout.path === '/checkout-test/feature'),
      'checkout report published the worktree',
    )
    const memory = await cluster.client(0).machineQueries.ask.query({
      machineId,
      kind: 'host.memory-breakdown',
      request: { roots: ['/forged'] },
    })
    expect(memory.ok).toBe(true)
    if (!memory.ok) throw new Error('memory query refused')
    const breakdown = MACHINE_QUERY_KINDS.hostMemoryBreakdown.answer.parse(memory.answer)
    expect(breakdown.projects.map((project) => project.root).sort()).toEqual(
      [repository.path, '/checkout-test/feature'].sort(),
    )
    expect(
      (
        machine.asked.findLast((query) => query.kind === 'host.memory-breakdown')?.request as {
          roots: string[]
        }
      ).roots.sort(),
    ).toEqual([repository.path, '/checkout-test/feature'].sort())
    expect(machine.asked.filter((q) => q.kind === 'checkout.scan').length).toBeGreaterThanOrEqual(3)
    // The kind is server-only; clients enter through repository commands and effects.
    expect(
      await cluster
        .client(0)
        .machineQueries.ask.query({ machineId, kind: 'checkout.scan', request: { roots: [] } }),
    ).toMatchObject({ ok: false, reason: 'forbidden' })
    socket.close()
    await until(
      async () => (await linkRow(cluster, 0, machineId)) === null,
      'checkout machine is offline',
    )
    const offline = await serverAsk(cluster, 0, {
      machineId,
      kind: 'checkout.scan',
      request: { roots: [repository.path] },
    })
    expect(offline).toMatchObject({ ok: false, reason: 'machine-offline' })
    await cluster.client(0).repos.add.mutate({ machineId, path: '/checkout-test/offline' })
    const absent = await facts()
    expect(absent.roots.sort()).toEqual(
      [repository.path, '/checkout-test/offline', '/checkout-test/feature'].sort(),
    )
    expect(absent.repos.find((r) => r.path === '/checkout-test/offline')).toMatchObject({
      originUrl: null,
      repoId: deriveRepoId({ machineId, path: '/checkout-test/offline' }),
    })
  } finally {
    socket?.close()
    await cluster.close()
  }
}, 90_000)

type Acted = {
  ok: boolean
  outcome?: { status: 'answered' | 'unknown'; answer?: unknown; message?: string }
  reason?: string
  ms: number
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: a desktop action from an api process reaches the machine once (POD-8123)', async (engine) => {
  // 0: api (A, no link, no desktop topic), 1: machine (M, the link holder).
  const roles = { 0: 'api', 1: 'machine' }
  const cluster = await startCoreTestCluster(engine, { roles, env: await pipeEnv(engine, roles) })
  try {
    const daemon = await pairedThrough(cluster, 1)
    const machineId = daemon.machineId
    let machine = await linkTo(cluster, 1, daemon)
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'the row is written')
    const sessionId = 'desktop-session'
    const click = { kind: 'click', x: 10, y: 20 }
    const act = async (index: number, action: unknown = click, timeoutMs?: number) =>
      (await cluster.machineQueries(index, {
        op: 'act',
        machineId,
        sessionId,
        action,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })) as Acted
    const acts = () => machine.asked.filter((q) => q.kind === 'desktop.act')

    // (1) A click asked in the api process reaches the machine once; its result comes back.
    const fromApi = await eventually(
      () => act(0),
      (answer) => answer.ok,
    )
    expect(fromApi.outcome).toEqual({
      status: 'answered',
      answer: { ok: true, desktop: { state: 'live', display: ':90' } },
    })
    expect(acts()).toHaveLength(1)
    expect(acts()[0]?.request).toEqual({ sessionId, action: click })
    // The same through the machine process: the next number on the link.
    expect((await act(1)).outcome?.status).toBe('answered')
    expect(acts().map((q) => q.seq)).toEqual([1, 2])

    // (5) Actions of the api process and the machine process, at once: numbered in one line by
    // the machine process, none dropped; one asker's own in the order asked.
    await Promise.all([
      act(0, { kind: 'type', text: 'a1' }).then(() => act(0, { kind: 'type', text: 'a2' })),
      act(1, { kind: 'type', text: 'm1' }),
    ])
    const typed = acts().slice(2)
    expect(typed.map((q) => q.seq)).toEqual([3, 4, 5])
    const texts = typed.map((q) => (q.request as { action: { text: string } }).action.text)
    expect(texts.indexOf('a1')).toBeLessThan(texts.indexOf('a2'))
    expect(texts).toContain('m1')

    // (1a) The picture: the machine process's latest frame, asked from the api process; none
    // held is the "no frame" answer. The machine is not asked.
    const before = machine.asked.length
    expect(await cluster.machineQueries(0, { op: 'desktopFrame', machineId, sessionId })).toEqual({
      ok: true,
      answer: { frame: null },
    })
    const frame = { seq: 4, width: 2, height: 2, png: 'iVBORw0KGgo=' }
    await cluster.machineQueries(1, { op: 'holdDesktopFrame', machineId, sessionId, frame })
    expect(await cluster.machineQueries(0, { op: 'desktopFrame', machineId, sessionId })).toEqual({
      ok: true,
      answer: { frame },
    })
    expect(machine.asked.length).toBe(before)

    // (3) A machine no process holds: refused at once, nothing sent anywhere.
    const offline = (await cluster.machineQueries(0, {
      op: 'act',
      machineId: '00000000-0000-4000-8000-000000000999',
      sessionId,
      action: click,
    })) as Acted
    expect(offline).toMatchObject({ ok: false, reason: 'machine-offline' })
    expect(offline.ms).toBeLessThan(200)

    // (2) The link drops after the send: unknown; the daemon received one action; nothing is
    // sent after the reconnect.
    machine.pause()
    const dropped = act(0, { kind: 'key', keys: 'Return' })
    await until(() => acts().length === 6, 'the key reached the machine')
    machine.socket.terminate()
    const outcome = await dropped
    expect(outcome).toMatchObject({ ok: true, outcome: { status: 'unknown' } })
    expect(acts()).toHaveLength(6)
    await until(async () => (await linkRow(cluster, 0, machineId)) === null, 'the row is deleted')
    machine = await linkTo(cluster, 1, daemon)
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'linked again')
    await delay(500)
    expect(machine.asked.filter((q) => q.kind === 'desktop.act')).toEqual([])
    // The new link numbers its actions from 1.
    expect((await act(0)).outcome?.status).toBe('answered')
    expect(machine.asked.filter((q) => q.kind === 'desktop.act').map((q) => q.seq)).toEqual([1])
  } finally {
    await cluster.close()
  }
}, 120_000)
