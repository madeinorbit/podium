/**
 * THE WHOLE LIFE OF A WORKSPACE BESIDE ANOTHER ON SHARED PROCESSES (POD-8501).
 *
 *   PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
 *     apps/server/src/test-support/many-workspaces/lifecycle.ts [--out=<folder>]
 *
 * Each lifecycle task tests its own part. This scenario runs them in order on the hosted shape of
 * the many-workspace harness (POD-8183, proof.ts `startRig`): one `machine`, one `api`, one Sync
 * and one worker-only process on one Postgres database, the test router in front, and object
 * storage (the S3 fake of `@podium/blob-store`, one bucket, a prefix per workspace). Workspaces A
 * and B are provisioned through `WorkspaceLifecycle.provision` (`provisionWorkspaces` →
 * `StoreDatabase.provisionWorkspace`), and each has a client app's `/client` socket, a daemon
 * link (the harness's fake daemon), a Sync feed, stored files (pending uploads) and a due job.
 *
 * 1. SUSPEND A (`billing`, level `suspended`, the operator route on the api process): A's
 *    `/client`, `/feed` and daemon link close with 4451 within 2 s; A's requests are answered as
 *    for an unknown workspace (POD-8453) to a non-member (a member's 403 is not reachable here,
 *    see below); A's due job is not run while B's is; A's daemon saves reports it cannot send;
 *    B keeps working (its sockets stay open, a rename reaches its feed, its daemon reports).
 * 2. LIFT: A's client and daemon come back and are served; A's job runs; the reports A's daemon
 *    saved while suspended are applied; a machine command of A created before the suspension,
 *    whose `start_by` passed during it, is expired and never sent.
 * 3. DELETE A (the operator's deletion request, grace 0; `PODIUM_BLOB_DELETE_DELAY_DAYS=0` and
 *    `PODIUM_SIGNED_URL_MAX_SECONDS=0`): A's sockets close; the purge (`workspace.purge`) and the
 *    file job (`workspace.purge-blobs`) run on the worker. A has no row in any table that carries
 *    a workspace id (the query is generated from the table manifest, `store/workspace-manifest.ts`)
 *    but the tombstone's (`PURGE_KEEP`), no object under its prefix; the platform's purge hook (a
 *    fake plugin, server-root.ts) was called once; A is answered as an unknown workspace. B's rows
 *    per table and its objects equal those before step 1, but for what B's own work in step 1
 *    changed (measured around each piece of it), and B is still served.
 * 4. `provision(A)` again is refused (`workspace_deleted`).
 *
 * It prints `PASS`/`FAIL` and `NUMBER` lines and writes `<out>/result.json` (figures.ts): the
 * report of the issue reads its timings and counts from there. Run it on an agent VM only.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { S3Fake } from '@podium/blob-store/s3-fake'
import { asSessionId, asWorkspaceId } from '@podium/model'
import { WORKSPACE_DELETED_CLOSE, WORKSPACE_SUSPENDED_CLOSE } from '@podium/protocol'
import { getTableName, type Table } from 'drizzle-orm'
import * as pgOnlyTables from '../../migrations/pg/pg-only-tables'
import { PG_ONLY_TABLES } from '../../migrations/pg/schema-overrides'
import { StoreDatabase, storeWakeUpOptions } from '../../store'
import { pairingCodeHash } from '../../store/machine-pairing-codes'
import { TABLE_MANIFEST } from '../../store/workspace-manifest'
import { PURGE_KEEP } from '../../store/workspace-purge'
import { JOB_CHANNEL } from '../../store/workspace-wake-up-pg'
import { LifecycleRefusal } from '../../workspace-lifecycle'
import { agentStateBody } from '../agent-state-body'
import type { CloseRecord, WorkspaceDriver } from './driver'
import { check, number, round, waitUntil, writeResult } from './figures'
import { operatorFetch } from './operator-fetch'
import { type Rig, startRig, stopRig } from './proof'
import { PURGE_HOOK_ENV } from './server-root'

// ---- the answers this scenario expects ------------------------------------------------------

/** A suspended workspace's sockets close with this (POD-8491). */
const SUSPENDED_CLOSE = WORKSPACE_SUSPENDED_CLOSE
/** The suspension this scenario sets on A. */
const SUSPENSION = { kind: 'billing', level: 'suspended', reason: 'billing proof' } as const
/** A workspace nobody provisioned: what A must be answered as, to anyone not its member. */
const UNKNOWN_WORKSPACE = 'ws_nobody_lifecycle'
/** The due job each workspace has: an expired pairing code's removal. */
const PAIRING_EXPIRY_KIND = 'machines.pairing-code-expiry'
/** Arbitrary test key: these expired fixture rows are never redeemed. */
const EXPIRY_FIXTURE_KEY = Buffer.alloc(32)
const COMMAND_EXPIRY_KIND = 'machine-commands.expire'
/** How long after it is created A's stale command must be handed over (`start_by`). */
const STALE_COMMAND_START_BY_MS = 1_500
/** Files each workspace stores before step 1. */
const FILES_PER_WORKSPACE = 2

// ---- the deployment -------------------------------------------------------------------------

interface LifeRig {
  readonly rig: Rig
  readonly bucket: S3Fake
  readonly a: WorkspaceDriver
  readonly b: WorkspaceDriver
}

/** What every process of the run is told: object storage, and files deleted at once. */
function storageEnv(bucket: S3Fake, endpoint: string): Record<string, string> {
  return {
    PODIUM_FILE_STORAGE_BACKEND: 's3',
    PODIUM_FILE_STORAGE_ENDPOINT: endpoint,
    PODIUM_FILE_STORAGE_BUCKET: bucket.bucket,
    PODIUM_FILE_STORAGE_REGION: 'test-region',
    PODIUM_FILE_STORAGE_ACCESS_KEY_ID: 'test-key',
    PODIUM_FILE_STORAGE_SECRET_ACCESS_KEY: 'test-secret',
    PODIUM_BLOB_DELETE_DELAY_DAYS: '0',
    PODIUM_SIGNED_URL_MAX_SECONDS: '0',
    // The fake platform's purge hook (server-root.ts): each call is told to the harness.
    [PURGE_HOOK_ENV]: '1',
  }
}

async function startLifeRig(root: string): Promise<LifeRig> {
  const bucket = new S3Fake()
  const env = storageEnv(bucket, bucket.start())
  const rig = await startRig({
    workspaces: 2,
    machines: 1,
    apis: 1,
    syncs: 1,
    workers: 1,
    root,
    machineEnv: env,
    envOf: () => ({ ...env }),
  })
  const [a, b] = rig.drivers as [WorkspaceDriver, WorkspaceDriver]
  return { rig, bucket, a, b }
}

// ---- reading the database and the bucket ----------------------------------------------------

type Query = <T>(text: string, params?: unknown[]) => Promise<T[]>

/**
 * THE TABLES THAT CARRY A WORKSPACE'S ROWS, from the table manifest: every manifest table (and
 * every Postgres-only table, `PG_ONLY_TABLES`) of the migrated database with a `workspace_id`
 * column, whatever its class. A table with that column neither list names is a failure of its
 * own (`unclassified`).
 */
async function workspaceTables(
  query: Query,
): Promise<{ tables: string[]; unclassified: string[] }> {
  const rows = await query<{ table_name: string }>(
    `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.column_name = 'workspace_id' AND c.table_schema = current_schema()
        AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name`,
  )
  // The manifest's tables, and the tables only the Postgres schema has (in place of SQLite's
  // search tables): both by name, generated from their lists.
  const manifest = new Set([
    ...Object.keys(TABLE_MANIFEST),
    ...Object.keys(PG_ONLY_TABLES).map((name) =>
      getTableName((pgOnlyTables as unknown as Record<string, Table>)[name] as Table),
    ),
  ])
  return {
    tables: rows.map((row) => row.table_name).filter((name) => manifest.has(name)),
    unclassified: rows.map((row) => row.table_name).filter((name) => !manifest.has(name)),
  }
}

/** One statement, generated: the rows of `id` in each table. */
async function countsOf(
  query: Query,
  tables: readonly string[],
  id: string,
): Promise<Record<string, number>> {
  const text = tables
    .map(
      (table) =>
        `SELECT '${table}' AS t, count(*) AS n FROM "${table.replaceAll('"', '""')}" WHERE workspace_id = $1`,
    )
    .join(' UNION ALL ')
  const rows = await query<{ t: string; n: string | number }>(text, [id])
  return Object.fromEntries(rows.map((row) => [row.t, Number(row.n)]))
}

const nonZero = (counts: Record<string, number>) =>
  Object.fromEntries(Object.entries(counts).filter(([, n]) => n !== 0))

/** `after - before`, per table, the tables that changed only. */
function diff(before: Record<string, number>, after: Record<string, number>) {
  const out: Record<string, number> = {}
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const change = (after[table] ?? 0) - (before[table] ?? 0)
    if (change !== 0) out[table] = change
  }
  return out
}

function add(into: Record<string, number>, change: Record<string, number>): void {
  for (const [table, n] of Object.entries(change)) into[table] = (into[table] ?? 0) + n
}

/** The objects under `id`'s prefix in the bucket. */
const objectsOf = (bucket: S3Fake, id: string) =>
  bucket
    .names()
    .filter((name) => name.startsWith(`${id}/`))
    .sort()

/**
 * Wait until no job of `id` is due: what a workspace's own work scheduled has run. A recurring
 * kind is due again only later.
 */
async function jobsSettled(query: Query, id: string, timeoutMs = 30_000): Promise<void> {
  await waitUntil(
    async () => {
      const rows = await query<{ n: string | number }>(
        'SELECT count(*) AS n FROM jobs WHERE workspace_id = $1 AND due_at IS NOT NULL AND due_at <= $2 AND parked_at IS NULL',
        [id, Date.now()],
      )
      return Number(rows[0]?.n ?? 0) === 0
    },
    `no job of ${id} is due`,
    timeoutMs,
    250,
  )
}

// ---- the operator and the sockets -----------------------------------------------------------

async function operator(life: LifeRig, method: 'PUT' | 'DELETE', id: string): Promise<unknown> {
  const api = life.rig.cluster.of('api')[0]
  if (!api) throw new Error('no api process')
  const response = await operatorFetch(
    `${api.url}/operator/workspaces/${id}/suspensions/${SUSPENSION.kind}`,
    {
      method,
      headers: { authorization: `Bearer ${life.rig.token}`, 'content-type': 'application/json' },
      ...(method === 'PUT'
        ? { body: JSON.stringify({ level: SUSPENSION.level, reason: SUSPENSION.reason }) }
        : {}),
    },
  )
  const text = await response.text()
  if (response.status !== 200) throw new Error(`operator ${method}: ${response.status} ${text}`)
  return JSON.parse(text)
}

const closeCounts = (driver: WorkspaceDriver) => ({
  client: driver.client.closes.length,
  daemon: driver.daemon.closes.length,
})

function closesSince(driver: WorkspaceDriver, from: { client: number; daemon: number }) {
  return {
    client: driver.client.closes.slice(from.client),
    daemon: driver.daemon.closes.slice(from.daemon),
  }
}

/**
 * Wait until `driver`'s `/client`, `/feed` and daemon link each closed with `close` since `from`;
 * answers the time from `at` to the last of those closes.
 */
async function drained(
  driver: WorkspaceDriver,
  from: { client: number; daemon: number },
  close: { code: number; reason: string },
  at: number,
  timeoutMs: number,
): Promise<{ ms: number; closes: ReturnType<typeof closesSince> } | { error: string }> {
  const matches = (record: CloseRecord) =>
    record.code === close.code && record.reason === close.reason
  try {
    await waitUntil(
      () => {
        const seen = closesSince(driver, from)
        return (
          !driver.client.socketOpen &&
          !driver.client.feedOpen &&
          seen.client.filter(matches).length >= 2 &&
          seen.daemon.some(matches)
        )
      },
      `${driver.workspace.id}'s /client, /feed and daemon link close with ${close.code}`,
      timeoutMs,
      10,
    )
  } catch (error) {
    return {
      error: `${(error as Error).message}; closes seen: ${JSON.stringify(closesSince(driver, from))}`,
    }
  }
  const closes = closesSince(driver, from)
  const last = Math.max(...[...closes.client, ...closes.daemon].filter(matches).map((r) => r.at))
  return { ms: last - at, closes }
}

// ---- the due job and the stale command ------------------------------------------------------

/**
 * An expired pairing code of `id` and its removal job, due now, written straight to the
 * database as the operator's tooling would (POD-8491's test does the same), then the job signal.
 */
async function dueJob(query: Query, id: string, code: string): Promise<void> {
  const now = Date.now()
  await query(
    'INSERT INTO machine_pairing_codes (workspace_id, code_hash, grant_json, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [id, pairingCodeHash(code, EXPIRY_FIXTURE_KEY), '{}', now - 120_000, now - 60_000],
  )
  await query(
    `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, attempt, created_at, updated_at)
     VALUES ($1, $2, '', 'worker', $3, 0, $3, $3)
     ON CONFLICT (workspace_id, kind, job_key) DO UPDATE
       SET due_at = EXCLUDED.due_at, holder = NULL, hold_until = NULL, attempt = 0,
           parked_at = NULL, last_error = NULL`,
    [id, PAIRING_EXPIRY_KIND, now],
  )
  await query('SELECT pg_notify($1, $2)', [JOB_CHANNEL, id])
}

async function codeLeft(query: Query, id: string, code: string): Promise<boolean> {
  const rows = await query<{ n: string | number }>(
    'SELECT count(*) AS n FROM machine_pairing_codes WHERE workspace_id = $1 AND code_hash = $2',
    [id, pairingCodeHash(code, EXPIRY_FIXTURE_KEY)],
  )
  return Number(rows[0]?.n ?? 0) !== 0
}

async function jobOf(query: Query, id: string, kind: string) {
  return (
    await query<{ due_at: string | null; attempt: string | number; holder: string | null }>(
      'SELECT due_at, attempt, holder FROM jobs WHERE workspace_id = $1 AND kind = $2',
      [id, kind],
    )
  )[0]
}

/**
 * A MACHINE COMMAND OF A CREATED BEFORE THE SUSPENSION, never handed over: what
 * `createMachineCommand` writes (the machine's next number, the waiting row with its `start_by`,
 * the expiry job due then), with no nudge, so the machine process hands it over only at the
 * daemon's next mark, which comes after the lift. Its `start_by` passes during the suspension.
 */
async function staleCommand(
  query: Query,
  driver: WorkspaceDriver,
): Promise<{ id: string; startBy: number }> {
  const { id: workspaceId, machineId, sessionId, marker } = driver.workspace
  const now = Date.now()
  const startBy = now + STALE_COMMAND_START_BY_MS
  const [head] = await query<{ last_seq: string | number }>(
    `INSERT INTO machine_command_heads (workspace_id, machine_id, last_seq, updated_at)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (workspace_id, machine_id) DO UPDATE
       SET last_seq = machine_command_heads.last_seq + 1, updated_at = EXCLUDED.updated_at
     RETURNING last_seq`,
    [workspaceId, machineId, now],
  )
  const id = `${marker}stale-command`
  await query(
    `INSERT INTO machine_commands (workspace_id, id, machine_id, seq, kind, partition_key, body_json,
       on_behalf_of, start_by, run_if_json, state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'session.park', $5, $6, NULL, $7, NULL, 'waiting', $8, $8)`,
    [
      workspaceId,
      id,
      machineId,
      Number(head?.last_seq),
      `session:${sessionId}`,
      JSON.stringify({ sessionId }),
      startBy,
      now,
    ],
  )
  await query(
    `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, attempt, created_at, updated_at)
     VALUES ($1, $2, '', 'worker', $3, 0, $4, $4)
     ON CONFLICT (workspace_id, kind, job_key) DO UPDATE
       SET due_at = LEAST(jobs.due_at, EXCLUDED.due_at), updated_at = EXCLUDED.updated_at`,
    [workspaceId, COMMAND_EXPIRY_KIND, startBy, now],
  )
  await query('SELECT pg_notify($1, $2)', [JOB_CHANNEL, workspaceId])
  return { id, startBy }
}

async function commandState(query: Query, workspaceId: string, id: string) {
  return (
    await query<{ state: string }>(
      'SELECT state FROM machine_commands WHERE workspace_id = $1 AND id = $2',
      [workspaceId, id],
    )
  )[0]?.state
}

// ---- the reports A's daemon saves while suspended -------------------------------------------

/** A session agent state whose working time names it: the report is applied when it is stored. */
function agentStateReport(driver: WorkspaceDriver, workingMsTotal: number) {
  return {
    kind: 'sessionAgentState',
    body: agentStateBody({
      sessionId: asSessionId(driver.workspace.sessionId),
      state: {
        phase: 'idle',
        since: new Date().toISOString(),
        workingMsTotal,
        nativeSubagentCount: 0,
      },
    }),
  }
}

async function workingMsOf(query: Query, driver: WorkspaceDriver): Promise<number | undefined> {
  const row = (
    await query<Record<string, unknown>>(
      'SELECT * FROM sessions WHERE workspace_id = $1 AND id = $2',
      [driver.workspace.id, driver.workspace.sessionId],
    )
  )[0]
  if (!row) return undefined
  const raw = row.agent_state_json
  const state = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
    workingMsTotal?: number
  } | null
  const total = row.working_ms_total ?? state?.workingMsTotal
  return total === undefined || total === null ? undefined : Number(total)
}

async function savedThrough(query: Query, driver: WorkspaceDriver): Promise<number> {
  const rows = await query<{ saved_through: string | number }>(
    'SELECT saved_through FROM machine_report_heads WHERE workspace_id = $1 AND machine_id = $2',
    [driver.workspace.id, driver.workspace.machineId],
  )
  return Number(rows[0]?.saved_through ?? 0)
}

// ---- the scenario ---------------------------------------------------------------------------

/** Store `n` files of `driver`'s workspace: pending uploads, held in its prefix of the bucket. */
async function storeFiles(driver: WorkspaceDriver, n: number): Promise<string[]> {
  const failed: string[] = []
  for (let index = 0; index < n; index++) {
    const answer = await driver.client.call(
      'sessions.uploadImage',
      {
        sessionId: `${driver.workspace.marker}pending-${index}`,
        filename: `${driver.workspace.marker}file-${index}.png`,
        mimeType: 'image/png',
        dataBase64: Buffer.from(`${driver.workspace.marker}bytes-${index}`).toString('base64'),
        pending: true,
      },
      'mutation',
    )
    if (!answer.ok) failed.push(`${answer.status} ${answer.text}`)
  }
  return failed
}

// ---- step 3: deletion, purge, files ----------------------------------------------------------

/** The operator's deletion request on the api process (POD-8496): grace 0, purge due now. */
async function scheduleDeletion(
  life: LifeRig,
  id: string,
): Promise<{ status: number; text: string }> {
  const api = life.rig.cluster.of('api')[0]
  if (!api) throw new Error('no api process')
  const response = await operatorFetch(`${api.url}/operator/workspaces/${id}/deletion`, {
    method: 'POST',
    headers: { authorization: `Bearer ${life.rig.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ graceMs: 0 }),
  })
  return { status: response.status, text: await response.text() }
}

interface LifecycleEventRow {
  event: string
  at: string | number
  detail: string | null
}

async function eventsOf(query: Query, id: string): Promise<LifecycleEventRow[]> {
  return await query<LifecycleEventRow>(
    'SELECT event, at, detail FROM workspace_lifecycle_events WHERE workspace_id = $1 ORDER BY at, id',
    [id],
  )
}

async function stateRow(query: Query, id: string) {
  return (
    await query<{ deleted_at: string | null; blobs_removed_at: string | null }>(
      'SELECT deleted_at, blobs_removed_at FROM workspace_state WHERE workspace_id = $1',
      [id],
    )
  )[0]
}

/**
 * STEP 3. The deletion request with grace 0; A drains; the purge runs on the worker and the file
 * job after it (`PODIUM_BLOB_DELETE_DELAY_DAYS=0`). Then: no row of A but the tombstone's
 * (`PURGE_KEEP`), no object under A's prefix, the platform hook called once, and A answered as
 * an unknown workspace.
 */
async function step3(
  life: LifeRig,
  query: Query,
  tables: readonly string[],
  timings: Record<string, number>,
): Promise<{ purged: boolean }> {
  const { rig, bucket, a, b } = life
  const A = a.workspace.id
  const worker = rig.cluster.of('worker')[0]
  const hookCallsBefore = (worker?.events ?? []).filter(
    (event) => event.type === 'workspace-purged',
  ).length
  const fromA = closeCounts(a)
  const requestedAt = Date.now()
  const request = await scheduleDeletion(life, A)
  check(
    '3 request',
    request.status === 200,
    `POST deletion (grace 0): ${request.status} ${request.text}`,
  )
  // A's sockets: closed for the deletion, as suspended (its grace) or deleted (its purge).
  const deletionClose = (record: CloseRecord) =>
    (record.code === WORKSPACE_SUSPENDED_CLOSE.code &&
      record.reason === WORKSPACE_SUSPENDED_CLOSE.reason) ||
    (record.code === WORKSPACE_DELETED_CLOSE.code &&
      record.reason === WORKSPACE_DELETED_CLOSE.reason)
  const closed = await waitUntil(
    () => {
      const seen = closesSince(a, fromA)
      return (
        !a.client.socketOpen &&
        !a.client.feedOpen &&
        !a.daemon.linked &&
        seen.client.filter(deletionClose).length >= 2 &&
        seen.daemon.some(deletionClose)
      )
    },
    "A's sockets close for its deletion",
    10_000,
    10,
  ).then(
    () => undefined,
    (error: Error) => error.message,
  )
  const seen = closesSince(a, fromA)
  const lastClose = Math.max(0, ...[...seen.client, ...seen.daemon].map((record) => record.at))
  if (closed === undefined) timings.deletion_to_last_close_ms = lastClose - requestedAt
  check(
    '3 drain',
    closed === undefined,
    `${closed ?? `A's sockets closed in ${lastClose - requestedAt} ms`}: ${JSON.stringify(seen)}`,
  )

  // The purge: the tombstone's deleted_at, then the file job's blobs_removed_at.
  const purged = await waitUntil(
    async () => (await stateRow(query, A))?.deleted_at != null,
    "A's purge finished",
    120_000,
    200,
  ).then(
    () => true,
    () => false,
  )
  const removed =
    purged &&
    (await waitUntil(
      async () => (await stateRow(query, A))?.blobs_removed_at != null,
      "A's files removed",
      60_000,
      200,
    ).then(
      () => true,
      () => false,
    ))
  timings.deletion_to_files_removed_ms = Date.now() - requestedAt
  const events = await eventsOf(query, A)
  const at = (name: string) => {
    const row = events.find((event) => event.event === name)
    return row === undefined ? Number.NaN : Number(row.at)
  }
  const finished = events.find((event) => event.event === 'purge finished')
  const detail = finished?.detail
    ? (JSON.parse(finished.detail) as { deleted?: Record<string, number> })
    : {}
  timings.purge_run_ms = at('purge finished') - at('purge started')
  timings.request_to_purge_started_ms = at('purge started') - requestedAt
  timings.purge_finished_to_files_removed_ms = at('blobs removed') - at('purge finished')
  number('purge_deleted_per_table', detail.deleted ?? null)
  number(
    'a_events',
    events.map((event) => event.event),
  )
  if (!purged || !removed) {
    const workerLog = (worker?.records() ?? [])
      .filter((record) => {
        const text = JSON.stringify(record)
        return text.includes('workspace.purge') || (record.level !== 'info' && text.includes(A))
      })
      .slice(-10)
      .map((record) => JSON.stringify(record).slice(0, 800))
    const jobs = await query<Record<string, unknown>>(
      "SELECT workspace_id, kind, job_key, due_at, holder, attempt, parked_at, last_error FROM jobs WHERE kind LIKE 'workspace.%'",
    )
    console.log(`the purge's job rows: ${JSON.stringify(jobs)}`)
    check(
      '3 purge',
      false,
      `purge finished: ${purged}, files removed: ${removed}; A's events ${JSON.stringify(events.map((e) => e.event))}; the worker's purge records: ${workerLog.join(' | ')}`,
    )
    return { purged }
  }
  check(
    '3 purge',
    true,
    `purge ran ${timings.purge_run_ms} ms, files removed ${timings.purge_finished_to_files_removed_ms} ms after it; deleted ${JSON.stringify(detail.deleted)}`,
  )

  // No row of A but the tombstone's.
  const left = nonZero(await countsOf(query, tables, A))
  const outsideTombstone = Object.fromEntries(
    Object.entries(left).filter(([table]) => !PURGE_KEEP.has(table)),
  )
  check(
    '3 rows',
    Object.keys(outsideTombstone).length === 0 && left.workspace_state === 1,
    `A's rows outside the tombstone: ${JSON.stringify(outsideTombstone)}; the tombstone: ${JSON.stringify(
      Object.fromEntries(Object.entries(left).filter(([table]) => PURGE_KEEP.has(table))),
    )}`,
  )
  const objects = objectsOf(bucket, A)
  check(
    '3 objects',
    objects.length === 0,
    `A's objects after the file job: ${JSON.stringify(objects)}`,
  )
  const hookCalls = (worker?.events ?? [])
    .filter((event) => event.type === 'workspace-purged')
    .slice(hookCallsBefore)
  check(
    '3 hook',
    hookCalls.length === 1 && hookCalls[0]?.workspaceId === A,
    `the platform's purge hook was called ${hookCalls.length} times: ${JSON.stringify(hookCalls)}`,
  )
  // A is answered as an unknown workspace, to anybody.
  const path = `/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({}))}`
  const shape = (answer: { status: number; full?: string }, id: string) => ({
    status: answer.status,
    body: (answer.full ?? '').split(id).join('<workspace>'),
  })
  const unknown = shape(
    await b.client.http(path, { selector: UNKNOWN_WORKSPACE }),
    UNKNOWN_WORKSPACE,
  )
  const asNonMember = shape(await b.client.http(path, { selector: A }), A)
  check(
    '3 not found',
    JSON.stringify(asNonMember) === JSON.stringify(unknown),
    `after the purge, B's member naming A: ${JSON.stringify(asNonMember)}; an unknown workspace: ${JSON.stringify(unknown)}`,
  )
  const redial = await a.daemon.connect().then(
    () => 'linked',
    (error: Error) => error.message,
  )
  check(
    '3 daemon redial',
    !a.daemon.linked && redial !== 'linked',
    `A's daemon dialling after the purge: ${redial}`,
  )
  return { purged }
}

/**
 * STEP 4. `provision(A)` once more, as the platform would (`StoreDatabase.provisionWorkspace` →
 * `WorkspaceLifecycle.provision`): the refusal's code, or `provisioned` when it was not refused.
 */
async function provisionAgain(rig: Rig, id: string): Promise<string> {
  const database = await StoreDatabase.open(rig.database.url, null, {
    vaultKeyFile: rig.cluster.vaultKeyFile,
    wakeUp: storeWakeUpOptions(),
  })
  try {
    await database.provisionWorkspace(asWorkspaceId(id))
    return 'provisioned'
  } catch (error) {
    return error instanceof LifecycleRefusal ? error.code : `error: ${(error as Error).message}`
  } finally {
    await database.close()
  }
}

async function run(life: LifeRig): Promise<void> {
  const { rig, bucket, a, b } = life
  const query: Query = (text, params) => rig.audit.query(text, params)
  const A = a.workspace.id
  const B = b.workspace.id
  const timings: Record<string, number> = {}

  // ---- setup: files, settled jobs, the tables -----------------------------------------------
  for (const driver of [a, b]) {
    const failed = await storeFiles(driver, FILES_PER_WORKSPACE)
    if (failed.length > 0) throw new Error(`${driver.workspace.id}: uploads failed: ${failed}`)
  }
  for (const id of [A, B]) await jobsSettled(query, id)
  const { tables, unclassified } = await workspaceTables(query)
  check(
    'tables',
    unclassified.length === 0 && tables.length > 0,
    `${tables.length} manifest tables carry workspace_id; not in the manifest: ${JSON.stringify(unclassified)}`,
  )
  const objectsA0 = objectsOf(bucket, A)
  const objectsB0 = objectsOf(bucket, B)
  check(
    'files',
    objectsA0.length >= FILES_PER_WORKSPACE && objectsB0.length >= FILES_PER_WORKSPACE,
    `objects stored: A ${objectsA0.length}, B ${objectsB0.length}`,
  )

  // B's rows before step 1, and what B's own work changes from here (measured around it).
  const countsB0 = await countsOf(query, tables, B)
  const countsA0 = await countsOf(query, tables, A)
  number('rows_before', { A: nonZero(countsA0), B: nonZero(countsB0) })
  const ownWorkOfB: Record<string, number> = {}
  const asB = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const before = await countsOf(query, tables, B)
    const result = await work()
    await jobsSettled(query, B)
    const change = diff(before, await countsOf(query, tables, B))
    add(ownWorkOfB, change)
    console.log(`B's own work "${what}" changed: ${JSON.stringify(change)}`)
    return result
  }

  // ---- step 1: suspend A --------------------------------------------------------------------
  // A's client and daemon do not redial by themselves: the scenario dials when it means to.
  for (const driver of [a, b]) {
    driver.client.keepOpen = false
    driver.daemon.keepLinked = false
  }
  const stale = await staleCommand(query, a)
  const fromA = closeCounts(a)
  const fromB = closeCounts(b)
  const suspendedAt = Date.now()
  await operator(life, 'PUT', A)
  timings.suspend_call_ms = Date.now() - suspendedAt
  const drain = await drained(a, fromA, SUSPENDED_CLOSE, suspendedAt, 10_000)
  if ('error' in drain) check('1 drain', false, drain.error)
  else {
    timings.suspension_to_last_close_ms = drain.ms
    check(
      '1 drain',
      drain.ms < 2_000,
      `A's /client, /feed and daemon link closed with ${SUSPENDED_CLOSE.code} in ${drain.ms} ms (bar 2000): ${JSON.stringify(drain.closes)}`,
    )
  }

  // A's requests: a non-member is answered as for an unknown workspace.
  const path = `/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({}))}`
  const shape = (answer: { status: number; full?: string }, id: string) => ({
    status: answer.status,
    body: (answer.full ?? '').split(id).join('<workspace>'),
  })
  const unknown = shape(
    await b.client.http(path, { selector: UNKNOWN_WORKSPACE }),
    UNKNOWN_WORKSPACE,
  )
  const nonMember = shape(await b.client.http(path, { selector: A }), A)
  check(
    '1 non-member',
    unknown.status === 404 && JSON.stringify(nonMember) === JSON.stringify(unknown),
    `B's member naming A: ${JSON.stringify(nonMember)}; an unknown workspace: ${JSON.stringify(unknown)}`,
  )
  // A MEMBER'S ANSWER (403 `workspace_suspended`, `reason: billing`) is not checked here: the
  // edge tells a member why only where the process has a hosted identity core with the
  // account-level sign-in (POD-8491, `sharedIdentityEdge`), and this harness's processes have
  // none (`identityWithoutSeamForTests`). The 403 is `workspace-edge.test.ts`'s; the hosted
  // launch rehearsal (POD-8559) checks it on real hosted processes.
  // A's daemon dials again: its key is proven, then it is told why.
  const redial = await a.daemon.connect().then(
    () => 'linked',
    (error: Error) => error.message,
  )
  check(
    '1 daemon redial',
    redial.includes(`${SUSPENDED_CLOSE.code} ${SUSPENDED_CLOSE.reason}`) && !a.daemon.linked,
    `A's daemon dialling while A is suspended: ${redial}`,
  )

  // A's daemon goes on working: its reports wait on the machine.
  const savedA = await a.daemon.saveReports([
    agentStateReport(a, 4_242_000),
    agentStateReport(a, 4_243_000),
  ])
  check(
    '1 reports saved',
    !savedA.sent && a.daemon.reportsWaiting === 1,
    `A's daemon retained the newest of 2 same-key values through ${savedA.through} while unlinked`,
  )

  // Each workspace's due job: B's runs, A's does not.
  await asB('its due job', async () => {
    await dueJob(query, A, 'LIFECYCLE-A')
    await dueJob(query, B, 'LIFECYCLE-B')
    const ms = await waitUntil(
      async () => !(await codeLeft(query, B, 'LIFECYCLE-B')),
      "B's due job ran",
      30_000,
      100,
    ).catch(() => Number.NaN)
    timings.b_job_ms = ms
    check('1 B job', !Number.isNaN(ms), `B's due job ran ${ms} ms after it was due`)
  })
  // A's stale command's start_by passes while A is suspended; its expiry job is not run either.
  const untilStartBy = stale.startBy - Date.now()
  await delay(Math.max(untilStartBy, 0) + 3_000)
  const waitingJob = await jobOf(query, A, PAIRING_EXPIRY_KIND)
  const expiryJob = await jobOf(query, A, COMMAND_EXPIRY_KIND)
  check(
    '1 A job',
    (await codeLeft(query, A, 'LIFECYCLE-A')) &&
      Number(waitingJob?.attempt) === 0 &&
      (waitingJob?.holder ?? null) === null &&
      (await commandState(query, A, stale.id)) === 'waiting' &&
      Number(expiryJob?.attempt) === 0,
    `A's code still there, its job ${JSON.stringify(waitingJob)}; the stale command ` +
      `${await commandState(query, A, stale.id)} ${Date.now() - stale.startBy} ms past its start_by, ` +
      `its expiry job ${JSON.stringify(expiryJob)}`,
  )

  // B keeps working: its sockets stayed open; a rename reaches its feed; its daemon reports.
  const bCloses = closesSince(b, fromB)
  check(
    '1 B open',
    b.client.socketOpen &&
      b.client.feedOpen &&
      b.daemon.linked &&
      bCloses.client.length === 0 &&
      bCloses.daemon.length === 0,
    `B's /client ${b.client.socketOpen}, /feed ${b.client.feedOpen}, daemon ${b.daemon.linked}; closes ${JSON.stringify(bCloses)}`,
  )
  const bWorks = await asB('a rename and a report', async () => {
    const renamed = await b.client.rename()
    await b.client.feedHas(renamed)
    const report = await b.daemon.report()
    const body = await b.client.bootstrap()
    return { renamed: body.includes(renamed), report: report.through }
  }).catch((error: Error) => ({ error: error.message }))
  check(
    '1 B works',
    !('error' in bWorks) && bWorks.renamed,
    `B during A's suspension: ${JSON.stringify(bWorks)}`,
  )

  // ---- step 2: lift -------------------------------------------------------------------------
  const liftedAt = Date.now()
  await operator(life, 'DELETE', A)
  const back = await a
    .visitAgain()
    .then(async () => {
      const renamed = await a.client.rename()
      await a.client.feedHas(renamed)
      return 'served'
    })
    .catch((error: Error) => error.message)
  timings.lift_to_served_ms = Date.now() - liftedAt
  check(
    '2 served',
    back === 'served' && a.daemon.linked,
    `A after the lift: ${back} in ${timings.lift_to_served_ms} ms`,
  )
  const jobRan = await waitUntil(
    async () => !(await codeLeft(query, A, 'LIFECYCLE-A')),
    "A's due job ran after the lift",
    30_000,
    100,
  ).catch(() => Number.NaN)
  timings.lift_to_job_ms = Number.isNaN(jobRan) ? Number.NaN : Date.now() - liftedAt
  check(
    '2 job',
    !Number.isNaN(jobRan),
    `A's due job ran ${timings.lift_to_job_ms} ms after the lift`,
  )
  const applied = await waitUntil(
    async () => (await workingMsOf(query, a)) === 4_243_000,
    "A's saved reports applied",
    10_000,
    100,
  ).catch(() => Number.NaN)
  check(
    '2 saved reports',
    !Number.isNaN(applied) &&
      a.daemon.reportsWaiting === 0 &&
      (await savedThrough(query, a)) >= savedA.through,
    `A's session working time ${await workingMsOf(query, a)} (the last saved report: 4243000); ` +
      `saved through ${await savedThrough(query, a)} (the daemon saved through ${savedA.through})`,
  )
  const expired = await waitUntil(
    async () => (await commandState(query, A, stale.id)) === 'expired',
    "A's stale command expired",
    15_000,
    100,
  ).catch(() => Number.NaN)
  // A moment for a hand-over that should not happen.
  await delay(1_000)
  check(
    '2 stale command',
    !Number.isNaN(expired) && !a.daemon.commands.has(stale.id),
    `the command of A created before the suspension: ${await commandState(query, A, stale.id)}; ` +
      `sent to A's daemon: ${a.daemon.commands.get(stale.id)?.count ?? 0} times`,
  )

  // ---- B before deletion: only its own work changed it --------------------------------------
  for (const id of [A, B]) await jobsSettled(query, id)
  const countsB1 = await countsOf(query, tables, B)
  const expectedB = { ...countsB0 }
  add(expectedB, ownWorkOfB)
  const driftB = diff(expectedB, countsB1)
  number('b_own_work', ownWorkOfB)
  check(
    'B rows',
    Object.keys(driftB).length === 0,
    `B's rows per table against before step 1 plus its own work: ${JSON.stringify(driftB)}`,
  )
  const objectsB1 = objectsOf(bucket, B)
  check(
    'B objects',
    JSON.stringify(objectsB1) === JSON.stringify(objectsB0),
    `B's objects: ${objectsB1.length} now, ${objectsB0.length} before step 1`,
  )

  // ---- step 3: delete A, the purge and the file job -----------------------------------------
  const deletion = await step3(life, query, tables, timings)
  // B is untouched by A's deletion: its rows and objects as they were before it.
  const countsB2 = await countsOf(query, tables, B)
  check(
    '3 B rows',
    Object.keys(diff(countsB1, countsB2)).length === 0,
    `B's rows per table after A's purge against before it: ${JSON.stringify(diff(countsB1, countsB2))}`,
  )
  const objectsB2 = objectsOf(bucket, B)
  check(
    '3 B objects',
    JSON.stringify(objectsB2) === JSON.stringify(objectsB0),
    `B's objects: ${objectsB2.length} after A's purge, ${objectsB0.length} before step 1`,
  )
  const bAfter = await b.client
    .rename()
    .then(async (renamed) => {
      await b.client.feedHas(renamed)
      return 'served'
    })
    .catch((error: Error) => error.message)
  check('3 B works', bAfter === 'served', `B after A's purge: ${bAfter}`)

  // ---- step 4: provision A again ------------------------------------------------------------
  if (deletion.purged) {
    const again = await provisionAgain(rig, A)
    check(
      '4 provision again',
      again === 'workspace_deleted',
      `provision(A) after its purge: ${again}`,
    )
  } else check('4 provision again', false, 'not run: A was not purged')

  number('timings', Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, round(v)])))
}

// ---- entry ----------------------------------------------------------------------------------

function flag(name: string): string | undefined {
  const prefix = `--${name}=`
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length)
}

if (import.meta.main) {
  const out = flag('out') ?? mkdtempSync(join(tmpdir(), 'lifecycle-proof-'))
  mkdirSync(out, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'mwl-'))
  const started = Date.now()
  let crashed: unknown
  let life: LifeRig | undefined
  try {
    life = await startLifeRig(root)
    await run(life)
  } catch (error) {
    crashed = error
    check('lifecycle', false, `the run stopped: ${(error as Error).stack ?? String(error)}`)
  } finally {
    if (life) {
      await stopRig(life.rig).catch((error: Error) => check('end', false, `stop: ${error.message}`))
      await life.bucket.stop().catch(() => undefined)
    }
  }
  number('run_ms', Date.now() - started)
  const passed = writeResult(out, 'lifecycle')
  const ok = crashed === undefined && passed
  if (ok) rmSync(root, { recursive: true, force: true })
  else console.log(`logs kept in ${root}`)
  console.log(
    `${ok ? 'ALL PASSED' : 'FAILED'}: workspace lifecycle; result in ${join(out, 'result.json')}`,
  )
  process.exit(ok ? 0 : 1)
}
