/**
 * A SUSPENSION DRAINS A LOADED WORKSPACE IN EVERY ROLE (POD-8491). Postgres only: hosted is
 * Postgres, and a suspension is the operator's, for a hosted workspace.
 *
 * THE DEPLOYMENT is the many-workspace harness of POD-8183 (`test-support/many-workspaces/`):
 * one migrated Postgres database, a `machine` process M, an `api` process, the Sync process and
 * a worker-only process, each the production composition root with only its role, behind the
 * test router. Workspaces A and B are both live on M: their daemons linked, their clients signed
 * in, attached and following `/feed` on the Sync process. Each process is started with
 * `MANY_WORKSPACES_FAULTS=1`, so the harness can make it drop a kind of wake-up signal, as a
 * lost notification would (process-hooks.ts).
 *
 * The operator suspends A through the api process (`PUT /operator/workspaces/:id/suspensions`).
 * The cases run in order on the one deployment:
 *
 * - (a) every socket of A (`/client` on M, the daemon link on M, `/feed` on Sync) closes with
 *   4451 `workspace_suspended` within 2 s; B's stay open and B is still served;
 * - (b) A's id, named with A's own credential or B's, is answered as an unknown id is (the
 *   harness has no account-level sign-in: the member's 403 is `workspace-edge.test.ts`'s); A's
 *   daemon dialling again proves its key and is closed with 4451;
 * - (c) a due job of A is not claimed while A is suspended, and runs after the lift;
 * - (h) a job of a kind flagged `runsWhileSuspended` (`usage.measure`) runs and writes;
 * - (d) after the lift, A's client and daemon come back and are served;
 * - (e) a lost signal: every process drops `workspace-state`, the operator suspends A, its
 *   sockets stay open; the LISTEN connections are cut, and on the reconnect A drains;
 * - (f) a workspace at level `deleting` drains with 4410 `workspace_deleted` on its signal.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WORKSPACE_DELETED_CLOSE, WORKSPACE_SUSPENDED_CLOSE } from '@podium/protocol'
import { pairingCodeHash } from './store/machine-pairing-codes'
import { JOB_CHANNEL, WORKSPACE_STATE_CHANNEL } from './store/workspace-wake-up-pg'
import {
  Cluster,
  type HarnessDatabase,
  type HarnessProcess,
  startDatabase,
} from './test-support/many-workspaces/cluster'
import type { CloseRecord } from './test-support/many-workspaces/driver'
import { WorkspaceDriver } from './test-support/many-workspaces/driver'
import { versionOf } from './test-support/many-workspaces/figures'
import { operatorFetch } from './test-support/many-workspaces/operator-fetch'
import type { WakeUpsDroppedAnswer } from './test-support/many-workspaces/process-hooks'
import { provisionWorkspaces } from './test-support/many-workspaces/provision'
import { TestRouter } from './test-support/many-workspaces/router'
import { connectPgTest } from './test-support/pg-test-database'

/** server-root.ts's `FAULTS_ENV` (not imported: that module starts a server when run). */
const FAULTS = { MANY_WORKSPACES_FAULTS: '1' } as const
/** A workspace id nobody provisioned: what A's id must be answered as. */
const UNKNOWN_WORKSPACE = 'ws_nobody_suspension'
const PAIRING_EXPIRY_KIND = 'machines.pairing-code-expiry'
/** Arbitrary test key: these expired fixture rows are never redeemed. */
const EXPIRY_FIXTURE_KEY = Buffer.alloc(32)
const USAGE_MEASURE_KIND = 'usage.measure'

type Sql = ReturnType<typeof connectPgTest>

interface Rig {
  readonly root: string
  readonly database: HarnessDatabase
  readonly sql: Sql
  readonly cluster: Cluster
  readonly router: TestRouter
  readonly token: string
  readonly a: WorkspaceDriver
  readonly b: WorkspaceDriver
  readonly processes: Readonly<Record<'machine' | 'api' | 'sync' | 'worker', HarnessProcess>>
}

let rig: Rig | undefined
const live = (): Rig => {
  if (!rig) throw new Error('the deployment did not start')
  return rig
}

async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await delay(25)
  }
}

/** The operator's suspension routes, on the api process. */
async function operator(method: 'PUT' | 'DELETE', id: string, kind: 'abuse' | 'billing') {
  const { processes, token } = live()
  const response = await operatorFetch(
    `${processes.api.url}/operator/workspaces/${id}/suspensions/${kind}`,
    {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(method === 'PUT'
        ? { body: JSON.stringify({ level: 'suspended', reason: `${kind} test` }) }
        : {}),
    },
  )
  const text = await response.text()
  if (response.status !== 200)
    throw new Error(`operator ${method} ${kind}: ${response.status} ${text}`)
  return JSON.parse(text) as { changed: boolean; level: string }
}

/** Every close each socket of `driver` saw since the counts in `from`. */
function closesSince(driver: WorkspaceDriver, from: { client: number; daemon: number }) {
  return {
    client: driver.client.closes.slice(from.client),
    daemon: driver.daemon.closes.slice(from.daemon),
  }
}
const closeCounts = (driver: WorkspaceDriver) => ({
  client: driver.client.closes.length,
  daemon: driver.daemon.closes.length,
})

/**
 * Wait until A's `/client`, `/feed` and daemon link have each closed with `close` since `from`,
 * and answer how long the last of them took from `at`.
 */
async function drained(
  driver: WorkspaceDriver,
  from: { client: number; daemon: number },
  close: { code: number; reason: string },
  at: number,
  timeoutMs: number,
): Promise<{ ms: number; closes: ReturnType<typeof closesSince> }> {
  const matches = (record: CloseRecord) =>
    record.code === close.code && record.reason === close.reason
  await until(
    () => {
      const seen = closesSince(driver, from)
      return (
        !driver.client.socketOpen &&
        !driver.client.feedOpen &&
        seen.client.filter(matches).length >= 2 &&
        seen.daemon.some(matches)
      )
    },
    `${driver.workspace.id}'s client socket, feed and daemon link close with ${close.code}`,
    timeoutMs,
  ).catch((error: unknown) => {
    throw new Error(
      `${(error as Error).message}; closes seen: ${JSON.stringify(closesSince(driver, from))}`,
    )
  })
  const closes = closesSince(driver, from)
  const last = Math.max(...[...closes.client, ...closes.daemon].filter(matches).map((r) => r.at))
  return { ms: last - at, closes }
}

/** B is still connected and served: its sockets open, a rename reaches its feed. */
async function expectBServed(closesBefore: { client: number; daemon: number }) {
  const { b } = live()
  expect(b.client.socketOpen).toBe(true)
  expect(b.client.feedOpen).toBe(true)
  expect(b.daemon.linked).toBe(true)
  expect(closesSince(b, closesBefore)).toEqual({ client: [], daemon: [] })
  const renamed = await b.client.rename()
  await b.client.feedHas(renamed)
}

/** Make every process drop (or stop dropping) the `workspace-state` signal. */
async function dropWorkspaceState(drop: boolean): Promise<void> {
  await Promise.all(
    Object.values(live().processes).map((process) =>
      process.ask<WakeUpsDroppedAnswer>(
        { type: 'drop-wake-ups', signals: drop ? ['workspace-state'] : [] } as never,
        'wake-ups-dropped',
      ),
    ),
  )
}

async function startRig(): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'workspace-suspension-'))
  const database = await startDatabase()
  const token = randomBytes(24).toString('hex')
  const cluster = new Cluster({ root, operatorToken: token }, database.url)
  const router = new TestRouter({ callerHeader: 'x-harness-caller' })
  const run = Date.now().toString(36)
  // Provisioned with the processes' own vault key, which the workspaces' secrets are sealed with.
  const workspaces = await provisionWorkspaces(database.url, [`ws_${run}_a`, `ws_${run}_b`], {
    vaultKeyFile: cluster.vaultKeyFile,
  })
  const machine = await cluster.start('machine', { env: FAULTS })
  const api = await cluster.start('api', { env: FAULTS })
  const sync = await cluster.start('sync', { env: FAULTS })
  const worker = await cluster.start('worker', { env: FAULTS })
  router.setPools({
    machines: [
      {
        name: machine.name,
        url: machine.url,
        holderId: (await versionOf(machine)).process.holderId,
      },
    ],
    apis: [{ name: api.name, url: api.url }],
    syncs: [{ name: sync.name, url: sync.url }],
  })
  router.listen()
  const [a, b] = workspaces.map(
    (workspace) => new WorkspaceDriver(workspace, () => router.url),
  ) as [WorkspaceDriver, WorkspaceDriver]
  const started: Rig = {
    root,
    database,
    sql: connectPgTest(database.url),
    cluster,
    router,
    token,
    a,
    b,
    processes: { machine, api, sync, worker },
  }
  rig = started
  try {
    await a.firstVisit()
    await b.firstVisit()
  } catch (error) {
    // What the processes said while the visits failed: their warnings and errors.
    for (const process of Object.values(started.processes))
      for (const line of readFileSync(join(root, 'logs', `${process.name}.ndjson`), 'utf8')
        .split('\n')
        .filter((entry) => entry.trim() !== '' && !entry.includes('"level":"info"'))
        .slice(-40))
        console.error(`[${process.name}] ${line.slice(0, 1500)}`)
    throw error
  }
  return started
}

async function stopRig(): Promise<void> {
  const current = rig
  if (!current) return
  for (const driver of [current.a, current.b]) {
    driver.daemon.keepLinked = false
    driver.client.keepOpen = false
  }
  await Promise.all([current.a, current.b].map((driver) => driver.disconnect().catch(() => {})))
  await current.sql.close({ timeout: 5 })
  await current.router.close()
  await current.cluster.stopAll()
  await current.database.drop()
  rmSync(current.root, { recursive: true, force: true })
}

beforeAll(async () => {
  await startRig()
}, 300_000)

afterAll(async () => {
  await stopRig()
}, 240_000)

describe('a suspension drains a loaded workspace in every role (Postgres)', () => {
  test('(a) every socket of A closes with 4451 within 2 s; B stays open and served', async () => {
    const { a, b } = live()
    const fromA = closeCounts(a)
    const fromB = closeCounts(b)
    const at = Date.now()
    expect((await operator('PUT', a.workspace.id, 'abuse')).level).toBe('suspended')
    const { ms, closes } = await drained(a, fromA, WORKSPACE_SUSPENDED_CLOSE, at, 5_000)
    console.log(`[POD-8491] A drained in ${ms} ms: ${JSON.stringify(closes)}`)
    expect(ms).toBeLessThan(2_000)
    await expectBServed(fromB)
  }, 60_000)

  test('(b) A is answered as an unknown workspace, for its own credential and for B’s', async () => {
    const { a, b } = live()
    const shape = (answer: { ok: boolean; status: number; full?: string }, id: string) => ({
      ok: answer.ok,
      status: answer.status,
      body: (answer.full ?? '').split(id).join('<workspace>'),
    })
    const path = `/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({}))}`
    const unknown = shape(
      await b.client.http(path, { selector: UNKNOWN_WORKSPACE }),
      UNKNOWN_WORKSPACE,
    )
    expect(unknown.status).toBe(404)
    for (const [who, client] of [
      ['B', b.client],
      ['A', a.client],
    ] as const) {
      const answer = await client.http(path, { selector: a.workspace.id })
      expect(shape(answer, a.workspace.id), `${who}'s credential naming A`).toEqual(unknown)
    }
    // A's daemon dials again: upgraded as to any workspace, and once its key is proven it is
    // told why, with 4451 (POD-8491, gateway/suspended-machine-proof.ts).
    await expect(a.daemon.connect()).rejects.toThrow(
      `${WORKSPACE_SUSPENDED_CLOSE.code} ${WORKSPACE_SUSPENDED_CLOSE.reason}`,
    )
    expect(a.daemon.linked).toBe(false)
  }, 60_000)

  test('(c, h) a due job of A waits while A is suspended; a flagged kind runs and writes', async () => {
    const { a, sql } = live()
    const id = a.workspace.id
    // An expired pairing code and its expiry job, due now, written as the operator's tooling
    // would: straight to the database, past the workspace's lock.
    const now = Date.now()
    await sql.unsafe(
      'INSERT INTO machine_pairing_codes (workspace_id, code_hash, grant_json, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [id, pairingCodeHash('SUSPENDEDCODE', EXPIRY_FIXTURE_KEY), '{}', now - 120_000, now - 60_000],
    )
    // Its last pass started long enough ago for another (POD-9213).
    const usageBefore = await sql.unsafe<{ measured_at: string }>(
      `UPDATE workspace_usage SET measured_at = '2026-01-01T00:00:00.000Z'
       WHERE workspace_id = $1 RETURNING measured_at`,
      [id],
    )
    for (const [kind, key] of [
      [PAIRING_EXPIRY_KIND, ''],
      [USAGE_MEASURE_KIND, id],
    ] as const) {
      await sql.unsafe(
        `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, attempt, created_at, updated_at)
         VALUES ($1, $2, $3, 'worker', $4, 0, $4, $4)
         ON CONFLICT (workspace_id, kind, job_key) DO UPDATE
           SET due_at = EXCLUDED.due_at, holder = NULL, hold_until = NULL, attempt = 0,
               parked_at = NULL, last_error = NULL`,
        [id, kind, key, now],
      )
    }
    // The job signal a scheduling commit sends: the worker reads the queue.
    await sql.unsafe('SELECT pg_notify($1, $2)', [JOB_CHANNEL, id])
    const codeLeft = async () =>
      (
        await sql.unsafe<{ n: string }>(
          'SELECT count(*) AS n FROM machine_pairing_codes WHERE workspace_id = $1 AND code_hash = $2',
          [id, pairingCodeHash('SUSPENDEDCODE', EXPIRY_FIXTURE_KEY)],
        )
      )[0]?.n !== '0'
    const jobOf = async (kind: string) =>
      (
        await sql.unsafe<{ due_at: string | null; attempt: string; holder: string | null }>(
          'SELECT due_at, attempt, holder FROM jobs WHERE workspace_id = $1 AND kind = $2',
          [id, kind],
        )
      )[0]
    // (h) The flagged kind runs while A is suspended and writes its reading.
    await until(
      async () => {
        const rows = await sql.unsafe<{ measured_at: string }>(
          'SELECT measured_at FROM workspace_usage WHERE workspace_id = $1',
          [id],
        )
        return rows[0] !== undefined && rows[0].measured_at !== usageBefore[0]?.measured_at
      },
      "usage.measure wrote A's reading while A is suspended",
      30_000,
    )
    // (c) Over the same time and five seconds more, the expiry job of A was never claimed.
    await delay(5_000)
    expect(await codeLeft()).toBe(true)
    const waiting = await jobOf(PAIRING_EXPIRY_KIND)
    expect({ attempt: Number(waiting?.attempt), holder: waiting?.holder ?? null }).toEqual({
      attempt: 0,
      holder: null,
    })
    expect(Number(waiting?.due_at)).toBe(now)
    // The lift wakes the runner: the job runs and removes the code.
    const lifted = Date.now()
    await operator('DELETE', id, 'abuse')
    await until(async () => !(await codeLeft()), "A's expiry job ran after the lift", 10_000)
    console.log(`[POD-8491] A's due job ran ${Date.now() - lifted} ms after the lift`)
  }, 90_000)

  test('(d) after the lift, A’s client and daemon come back and are served', async () => {
    const { a } = live()
    await a.visitAgain()
    const renamed = await a.client.rename()
    await a.client.feedHas(renamed)
    expect(a.daemon.linked).toBe(true)
  }, 60_000)

  test('(e) a lost signal: A drains when the listener reconnects', async () => {
    const { a, b, sql } = live()
    const fromA = closeCounts(a)
    const fromB = closeCounts(b)
    await dropWorkspaceState(true)
    await operator('PUT', a.workspace.id, 'billing')
    // The signal was lost everywhere: A is still connected.
    await delay(1_500)
    expect(closesSince(a, fromA)).toEqual({ client: [], daemon: [] })
    expect(a.client.socketOpen && a.client.feedOpen && a.daemon.linked).toBe(true)
    await dropWorkspaceState(false)
    // Every LISTEN connection ends; each process reconnects and re-reads what it holds.
    const listeners = await sql.unsafe<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query ILIKE 'listen%'",
    )
    expect(listeners.length).toBeGreaterThan(0)
    const at = Date.now()
    for (const listener of listeners)
      await sql.unsafe('SELECT pg_terminate_backend($1)', [listener.pid])
    const { ms } = await drained(a, fromA, WORKSPACE_SUSPENDED_CLOSE, at, 20_000)
    console.log(`[POD-8491] A drained ${ms} ms after the listeners were cut`)
    await expectBServed(fromB)
    await operator('DELETE', a.workspace.id, 'billing')
    await a.visitAgain()
  }, 90_000)

  test('(f) a workspace at level deleting drains with 4410', async () => {
    const { a, b, sql } = live()
    const fromA = closeCounts(a)
    const fromB = closeCounts(b)
    const at = Date.now()
    // The deletion's own suspension (POD-8495 writes it): straight to the database, then the
    // signal its writer publishes after the commit.
    await sql.unsafe(
      "INSERT INTO workspace_suspensions (workspace_id, kind, level, reason, set_by, set_at) VALUES ($1, 'deletion', 'deleting', 'purge test', 'purge', $2)",
      [a.workspace.id, at],
    )
    await sql.unsafe('SELECT pg_notify($1, $2)', [WORKSPACE_STATE_CHANNEL, a.workspace.id])
    const { ms } = await drained(a, fromA, WORKSPACE_DELETED_CLOSE, at, 5_000)
    expect(ms).toBeLessThan(2_000)
    // Its daemon dials again: proven, then told with 4410.
    await expect(a.daemon.connect()).rejects.toThrow(
      `${WORKSPACE_DELETED_CLOSE.code} ${WORKSPACE_DELETED_CLOSE.reason}`,
    )
    await expectBServed(fromB)
  }, 60_000)
})
