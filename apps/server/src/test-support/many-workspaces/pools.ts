/**
 * POOLS OF SYNC PROCESSES AND BACKGROUND WORKERS (POD-8487), ONE SCENARIO PER RUN.
 *
 *   bun --conditions=@podium/source apps/server/src/test-support/many-workspaces/pools.ts \
 *     <a|b|c|d|e|f|g> [--workspaces=N] [--out=<folder>]
 *
 * Every earlier proof of the hosted shape ran ONE Sync process and ONE worker-only process. Each
 * scenario here starts the deployment of the harness (POD-8183, proof.ts `startRig`) with POOLS:
 * 2 api, 2 machine, 3 Sync and 3 worker-only processes on one Postgres database, N = 50
 * workspaces, the test router in front (`/feed` to the Sync pool in round robin; a dial may name
 * its process, router.ts). It prints `PASS`/`FAIL` and `NUMBER` lines and writes
 * `<out>/result.json` (figures.ts).
 *
 * - a: delivery across Sync processes. Each workspace has three client apps' feeds, one on each
 *   Sync process. Changes are written through both api processes (renames), the machine process
 *   (a machine's harness login, reported by its daemon) and worker jobs (a session row): every
 *   feed must carry every change of the log, in log order, with no gap, overlap or refusal.
 * - b: member access across processes (criterion 11 of POD-7288). A member disabled through api
 *   process 1 loses the feed on every Sync process within the wake-up latency; with the
 *   member-access signal dropped in every Sync process, within the poll; a role change becomes
 *   the role of the member's connection on every Sync process, both ways.
 * - c: a Sync process killed (SIGKILL), then one stopped (SIGTERM, the stop window of POD-8483):
 *   its feeds come back on the others by their position, with no refusal (a refused resume is a
 *   full reload); the gap is healed over `/sync/delta`; time and statements are reported.
 * - d: 1,000 jobs of mixed kinds (a recurring kind included) on three workers: each runs exactly
 *   once per due time, by the run ledger in the database (ledger-jobs.ts, `harness.job_events`).
 * - e: a worker killed in the middle of a held run (another takes it after the hold), one stopped
 *   (the run is handed back at once), one paused past its hold and resumed (its late finish must
 *   change nothing): the effect is never doubled.
 * - f: lane `identity` on two workers with the identity seams: each job runs once, with its own
 *   workspace's seam.
 * - g: the re-reading of POD-6954-sync-service.md section 9 with several writer processes: how
 *   many rows each writer's access-move pass evaluates, and how many it reads again in a replay of
 *   a range another process wrote; and how often the member-access follower reads a member row.
 *
 * Out of scope (POD-8096, POD-8169): machine processes and placement; load and capacity.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_METADATA_DELTA,
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  SYNC_WIRE_VERSION_HEADER,
} from '@podium/protocol'
import WebSocket from 'ws'
import { DEFAULT_WORKER_STOP_GRACE_MS } from '../../stop-grace'
import type { WakeUpSignal } from '../../store/workspace-wake-up'
import { WORKSPACE_ID_HEADER } from '../../workspace-edge'
import { fixtureInventory } from '../daemon-inventory'
import { liveDial } from '../live-dial'
import { connectPgTest, type PgTestClient } from '../pg-test-database'
import type { HarnessProcess } from './cluster'
import { CALLER_HEADER, callerAddressOf, type WorkspaceDriver } from './driver'
import { check, inBatches, number, round, spread, waitUntil, writeResult } from './figures'
import {
  LEDGER_HELD,
  LEDGER_HELD_HOLD_MS,
  LEDGER_HOLD_MS,
  LEDGER_IDENTITY,
  LEDGER_JOBS_ENV,
  LEDGER_MARK,
  LEDGER_ONCE,
  LEDGER_RECURRING,
  LEDGER_RECURRING_EVERY_MS,
  type LedgerJobPayload,
  parseMark,
} from './ledger-jobs'
import {
  ACCESS_FIGURES_ENV,
  type AccessApplied,
  type AccessFigures,
  IDENTITY_SEAMS_ENV,
  type WakeUpsDroppedAnswer,
} from './process-hooks'
import { flag, keepAlive, PIN_HEADER, type Rig, type RigOptions, startRig, stopRig } from './proof'
import type { ProvisionedWorkspace } from './provision'
import { FAULTS_ENV, STATEMENT_FIGURES_ENV } from './server-root'

const SYNCS = 3
const WORKERS = 3
/** The job poll of every process (the runner's default). */
const JOB_POLL_MS = 3_000
/** The wake-up poll of every process (`DEFAULT_WAKE_UP_POLL_MS`). */
const WAKE_UP_POLL_MS = 5_000

// ---- the deployment ---------------------------------------------------------------------------

function poolOptions(
  n: number | undefined,
  root: string,
  extra: Partial<RigOptions> = {},
): RigOptions {
  const common = { [ACCESS_FIGURES_ENV]: '1', [FAULTS_ENV]: '1', [STATEMENT_FIGURES_ENV]: '1' }
  return {
    workspaces: n ?? 50,
    machines: 2,
    apis: 2,
    syncs: SYNCS,
    workers: WORKERS,
    root,
    machineEnv: common,
    envOf: (kind) => ({
      ...common,
      ...(kind === 'worker' ? { [LEDGER_JOBS_ENV]: '1' } : {}),
    }),
    ...extra,
  }
}

const syncsOf = (rig: Rig) => rig.cluster.of('sync')
const apisOf = (rig: Rig) => rig.cluster.of('api')
const workersOf = (rig: Rig) => rig.cluster.of('worker')

/** The process id a job holder names (`<lane>:<pid>:<id>`, runner.ts). */
const pidOfHolder = (holder: string | null) => Number(holder?.split(':')[1])

/** Which process a job holder id belongs to. */
function processOfHolder(rig: Rig, holder: string | null): string {
  if (holder === null) return 'none'
  const pid = pidOfHolder(holder)
  return rig.cluster.processes.find((entry) => entry.pid === pid)?.name ?? `unknown(${holder})`
}

function processOfPid(rig: Rig, pid: number): string {
  return rig.cluster.processes.find((entry) => entry.pid === pid)?.name ?? `pid-${pid}`
}

function push(into: Record<string, number[]>, key: string, value: number): void {
  const list = into[key] ?? []
  list.push(value)
  into[key] = list
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1
  return counts
}

// ---- the database's view: the change log and the job ledger -----------------------------------

const JOB_LEDGER_INSTALL = [
  'CREATE SCHEMA IF NOT EXISTS harness',
  `CREATE TABLE IF NOT EXISTS harness.job_events (
  seq bigserial PRIMARY KEY,
  at_ms double precision NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000),
  what text NOT NULL,
  workspace_id text NOT NULL,
  kind text NOT NULL,
  job_key text NOT NULL,
  holder text,
  attempt bigint,
  old_holder text,
  old_due bigint,
  new_due bigint,
  last_error text
)`,
  `CREATE OR REPLACE FUNCTION harness.job_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO harness.job_events (what, workspace_id, kind, job_key, holder, attempt, old_due)
    VALUES ('deleted', OLD.workspace_id, OLD.kind, OLD.job_key, OLD.holder, OLD.attempt, OLD.due_at);
    RETURN OLD;
  END IF;
  IF NEW.holder IS NOT NULL AND NEW.attempt = OLD.attempt + 1 THEN
    INSERT INTO harness.job_events
      (what, workspace_id, kind, job_key, holder, attempt, old_holder, old_due, new_due)
    VALUES ('claim', NEW.workspace_id, NEW.kind, NEW.job_key, NEW.holder, NEW.attempt,
      OLD.holder, OLD.due_at, NEW.due_at);
  ELSIF OLD.holder IS NOT NULL AND NEW.holder IS NULL THEN
    INSERT INTO harness.job_events
      (what, workspace_id, kind, job_key, holder, attempt, old_due, new_due, last_error)
    VALUES ('released', NEW.workspace_id, NEW.kind, NEW.job_key, OLD.holder, OLD.attempt,
      OLD.due_at, NEW.due_at, NEW.last_error);
  END IF;
  RETURN NEW;
END
$$`,
  'DROP TRIGGER IF EXISTS harness_job_events ON jobs',
  `CREATE TRIGGER harness_job_events AFTER UPDATE OR DELETE ON jobs FOR EACH ROW
WHEN (OLD.kind LIKE 'harness.%' AND OLD.kind <> '${LEDGER_MARK}')
EXECUTE FUNCTION harness.job_event()`,
]

interface JobEvent {
  readonly seq: number
  readonly atMs: number
  readonly what: 'claim' | 'released' | 'deleted'
  readonly workspaceId: string
  readonly kind: string
  readonly key: string
  readonly holder: string | null
  readonly attempt: number
  readonly oldHolder: string | null
  readonly lastError: string | null
}

interface Mark {
  readonly kind: string
  readonly workspaceId: string
  readonly key: string
  readonly pid: number
  readonly attempt: number
  readonly what: string
  readonly atMs: number
}

interface SeedJob {
  readonly workspace: string
  readonly kind: string
  readonly key: string
  readonly lane: 'worker' | 'identity'
  /** From the database's clock now. */
  readonly dueInMs: number
  readonly payload?: LedgerJobPayload
}

class Ledger {
  readonly sql: PgTestClient
  constructor(url: string) {
    this.sql = connectPgTest(url, 4)
  }

  async install(): Promise<void> {
    for (const statement of JOB_LEDGER_INSTALL) await this.sql.unsafe(statement)
  }

  /** Insert job rows as a feature schedules them, and send the job signal of each workspace. */
  async seed(rows: readonly SeedJob[]): Promise<void> {
    for (let at = 0; at < rows.length; at += 500) {
      const batch = rows.slice(at, at + 500)
      await this.sql.unsafe(
        `WITH now_ms AS (SELECT (floor(extract(epoch FROM statement_timestamp()) * 1000))::bigint AS ms)
         INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, payload_json, created_at, updated_at)
         SELECT r.w, r.k, r.key, r.lane, now_ms.ms + r.due_in, CAST(r.payload AS json), now_ms.ms, now_ms.ms
         FROM json_to_recordset(CAST(CAST($1 AS text) AS json)) AS r(w text, k text, key text, lane text, due_in bigint, payload text), now_ms`,
        [
          JSON.stringify(
            batch.map((row) => ({
              w: row.workspace,
              k: row.kind,
              key: row.key,
              lane: row.lane,
              due_in: row.dueInMs,
              payload: row.payload === undefined ? null : JSON.stringify(row.payload),
            })),
          ),
        ],
      )
    }
    const workspaces = [...new Set(rows.map((row) => row.workspace))]
    // The job signal a schedule sends after its commit: the runners need not wait for the poll.
    await this.sql.unsafe(
      `SELECT pg_notify('podium_job_due', w) FROM json_array_elements_text(CAST(CAST($1 AS text) AS json)) AS t(w)`,
      [JSON.stringify(workspaces)],
    )
  }

  async events(kinds: readonly string[]): Promise<JobEvent[]> {
    const rows = await this.sql.unsafe<{
      seq: string | number
      at_ms: number
      what: JobEvent['what']
      workspace_id: string
      kind: string
      job_key: string
      holder: string | null
      attempt: string | number | null
      old_holder: string | null
      last_error: string | null
    }>(
      'SELECT seq, at_ms, what, workspace_id, kind, job_key, holder, attempt, old_holder, last_error ' +
        'FROM harness.job_events WHERE kind IN (SELECT json_array_elements_text(CAST(CAST($1 AS text) AS json))) ' +
        'ORDER BY seq',
      [JSON.stringify(kinds)],
    )
    return rows.map((row) => ({
      seq: Number(row.seq),
      atMs: Number(row.at_ms),
      what: row.what,
      workspaceId: row.workspace_id,
      kind: row.kind,
      key: row.job_key,
      holder: row.holder,
      attempt: Number(row.attempt ?? 0),
      oldHolder: row.old_holder,
      lastError: row.last_error,
    }))
  }

  async marks(): Promise<Mark[]> {
    const rows = await this.sql.unsafe<{ job_key: string; created_at: string | number }>(
      `SELECT job_key, created_at FROM jobs WHERE workspace_id = '' AND kind = $1`,
      [LEDGER_MARK],
    )
    return rows.flatMap((row) => {
      const parsed = parseMark(row.job_key)
      return parsed ? [{ ...parsed, atMs: Number(row.created_at) }] : []
    })
  }

  async rowsOf(kind: string): Promise<number> {
    const [row] = await this.sql.unsafe<{ n: string | number }>(
      'SELECT count(*) AS n FROM jobs WHERE kind = $1',
      [kind],
    )
    return Number(row?.n ?? 0)
  }

  /** The head of a workspace's change log. */
  async head(workspaceId: string): Promise<number> {
    const [row] = await this.sql.unsafe<{ head: string | number | null }>(
      'SELECT max(seq) AS head FROM changes WHERE workspace_id = $1',
      [workspaceId],
    )
    return Number(row?.head ?? 0)
  }

  /** The changes of a workspace's log after `from`: seq, entity and the payload's text. */
  async log(
    workspaceId: string,
    from: number,
  ): Promise<{ seq: number; entity: string; entityId: string; text: string }[]> {
    const rows = await this.sql.unsafe<{
      seq: string | number
      entity: string
      entity_id: string
      text: string | null
    }>(
      'SELECT seq, entity, entity_id, CAST(payload AS text) AS text FROM changes ' +
        'WHERE workspace_id = $1 AND seq > $2 ORDER BY seq',
      [workspaceId, from],
    )
    return rows.map((row) => ({
      seq: Number(row.seq),
      entity: row.entity,
      entityId: row.entity_id,
      text: row.text ?? '',
    }))
  }

  /** A member row as the Sync processes read it: role, generation, disabled. */
  async memberRow(workspaceId: string, memberId: string): Promise<string[]> {
    const rows = await this.sql.unsafe<{
      role: string
      generation: string | number
      disabled: boolean
    }>(
      'SELECT role, authz_generation AS generation, disabled_at IS NOT NULL AS disabled ' +
        'FROM users WHERE workspace_id = $1 AND id = $2',
      [workspaceId, memberId],
    )
    return rows.map((row) => `${row.role}${row.disabled ? ' disabled' : ''}`)
  }

  async close(): Promise<void> {
    await this.sql.close({ timeout: 5 })
  }
}

// ---- a client app's feed, with its ledger -----------------------------------------------------

export interface SeenChange {
  readonly seq: number
  readonly entity: string
  readonly entityId: string
  readonly text: string
  readonly at: number
  readonly via: 'socket' | 'http'
}

interface FeedCursor {
  feedId: string
  epoch: string
  seq: number
}

/** A sign-in through the api pool: the cookie. */
async function signIn(
  routerUrl: string,
  workspace: ProvisionedWorkspace,
  email: string,
  password: string,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${routerUrl}/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WORKSPACE_ID_HEADER]: workspace.id,
        [CALLER_HEADER]: callerAddressOf(workspace.index),
      },
      body: JSON.stringify({ email, password }),
    })
    const body = await response.text()
    if (response.status === 429 && attempt < 20) {
      await delay((Number(response.headers.get('retry-after')) || 5) * 1_000)
      continue
    }
    if (response.status !== 200) throw new Error(`sign-in ${email}: ${response.status} ${body}`)
    return response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; ')
  }
}

/**
 * ONE CLIENT APP'S `/feed`, AS A CLIENT APP KEEPS IT. Dialed through the router (to the Sync
 * process `pin` names, when it names one), it presents its cursor in `hello` once it has one,
 * so a redial resumes by position. Every frame is kept as a ledger: the certified ranges must
 * chain (`fromSeq` of each frame = the cursor), every change is recorded with its arrival time,
 * and a range the socket skipped (a resume framed above the cursor) is a gap. With `heal` on it
 * heals as a client app does, over `/sync/delta`: `(cursor, head]` at every resume it presented
 * a cursor for (the replica's rung-1 read; a socket joining a tail already past its cursor is
 * framed from the tail, and nothing else tells it of the range below), and a gap a frame shows.
 * A refused resume (`feedResyncRequired`, `feedRescope`) is a full reload for a client app: it
 * is recorded, and the cursor starts again from the next frame.
 */
export class LedgerFeed {
  socket: WebSocket | undefined
  cursor: FeedCursor | undefined
  /** The Sync process the next dial names. */
  pin: string | undefined
  keepOpen = false
  heal = false
  readonly seen = new Map<number, SeenChange>()
  readonly resumes: {
    at: number
    type: string
    presented: number | undefined
    seq: number | undefined
    reason?: string
  }[] = []
  readonly gaps: { from: number; to: number; at: number }[] = []
  readonly heals: {
    from: number
    to: number
    why: 'gap' | 'reconnect'
    ms: number
    rows: number
    status: number
  }[] = []
  readonly closes: { at: number; code: number; reason: string; on: string | undefined }[] = []
  readonly dialErrors: string[] = []
  overlaps = 0
  duplicates = 0
  bootstraps = 0
  /** Where the current socket was dialed (the pinned name), if pinned. */
  on: string | undefined
  /**
   * THE LOAD RUN (POD-8488). `onChange` sees every change as it arrives, by socket or heal;
   * with `keepSeen` false nothing is kept per change (a two-hour run), so `seen` stays empty and
   * duplicates are not counted.
   */
  onChange:
    | ((change: Record<string, unknown>, at: number, via: SeenChange['via']) => void)
    | undefined
  keepSeen = true
  /** Dial attempts of one redial before it gives up (the load run keeps dialling). */
  redialAttempts = 31
  private presented: number | undefined
  private rebase = false
  private readonly waiters = new Set<() => void>()
  private redialing = false
  private readonly pending = new Set<Promise<unknown>>()

  constructor(
    readonly label: string,
    private readonly deps: {
      readonly routerUrl: () => string
      readonly workspace: ProvisionedWorkspace
      readonly cookie: string
      /** The Sync processes running now: a redial names one other than the one that closed. */
      readonly syncs: () => readonly string[]
    },
  ) {}

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }

  /** Dial and wait for the answer to `hello` (a resume, or a refusal). */
  async connect(timeoutMs = 20_000): Promise<void> {
    const before = this.resumes.length
    const socket = new WebSocket(
      liveDial(`${this.deps.routerUrl().replace(/^http/, 'ws')}/feed?cap=${CAP_SYNC_HTTP_V1}`),
      {
        headers: {
          [WORKSPACE_ID_HEADER]: this.deps.workspace.id,
          [CALLER_HEADER]: callerAddressOf(this.deps.workspace.index),
          cookie: this.deps.cookie,
          ...(this.pin ? { [PIN_HEADER]: this.pin } : {}),
        },
        perMessageDeflate: false,
      },
    )
    this.on = this.pin
    socket.on('error', () => {})
    socket.on('message', (raw, binary) => {
      if (binary) return
      try {
        this.frame(JSON.parse(raw.toString()) as Record<string, unknown>)
      } catch {
        // Not a frame.
      }
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('unexpected-response', (_request, response) => {
        let body = ''
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        response.on('end', () => reject(new Error(`/feed ${response.statusCode} ${body}`)))
      })
      socket.once('close', (code) => reject(new Error(`/feed closed ${code} before it opened`)))
    })
    this.socket = socket
    socket.once('close', (code, reason) => {
      this.closes.push({ at: Date.now(), code, reason: reason.toString(), on: this.on })
      if (this.socket === socket) this.socket = undefined
      this.wake()
      if (this.keepOpen) void this.redial()
    })
    this.presented = this.cursor?.seq
    socket.send(
      JSON.stringify({
        type: 'hello',
        clientId: '',
        viewport: { cols: 80, rows: 24, dpr: 1 },
        caps: [CAP_SYNC_HTTP_V1, CAP_METADATA_DELTA],
        wireVersion: CLIENT_WIRE_VERSION,
        ...(this.cursor ? { feedCursor: { ...this.cursor } } : {}),
      }),
    )
    await this.until(() => this.resumes.length > before, `${this.label} answered`, timeoutMs)
  }

  /**
   * A client app's redial: after a random delay of up to 2 s, to another Sync process (named, so
   * the ledger knows where each feed is; the router's round robin would spread them alike).
   */
  private async redial(): Promise<void> {
    if (this.redialing) return
    this.redialing = true
    const left = this.on
    try {
      for (let attempt = 0; this.keepOpen && !this.open; attempt++) {
        await delay(Math.floor(Math.random() * 2_000))
        const others = this.deps.syncs().filter((name) => name !== left)
        this.pin = others[Math.floor(Math.random() * others.length)]
        try {
          await this.connect()
        } catch (error) {
          this.dialErrors.push((error as Error).message.slice(0, 200))
          if (attempt >= this.redialAttempts) return
        }
      }
    } finally {
      this.redialing = false
    }
  }

  private frame(frame: Record<string, unknown>): void {
    const now = Date.now()
    const type = String(frame.type)
    if (type === 'feedResume') {
      const seq = Number(frame.seq)
      this.resumes.push({ at: now, type, presented: this.presented, seq })
      this.cursor = { feedId: String(frame.feedId), epoch: String(frame.epoch), seq }
      this.rebase = false
      // A client app's rung-1 heal: every reconnect with a cursor reads `(cursor, head]` over
      // HTTP, whatever the socket frames next (client-core `replica/feed/sink.ts`).
      if (this.heal && this.presented !== undefined) {
        this.track(this.healOverHttp(this.cursor, undefined, 'reconnect'))
      }
    } else if (type === 'feedResyncRequired' || type === 'feedRescope') {
      this.resumes.push({
        at: now,
        type,
        presented: this.presented,
        seq: frame.seq === undefined ? undefined : Number(frame.seq),
        reason: String(frame.reason ?? ''),
      })
      this.rebase = true
    } else if (type === 'feedBootstrap') {
      this.bootstraps++
    } else if (type === 'feedDelta') {
      const fromSeq = Number(frame.fromSeq)
      const seq = Number(frame.seq)
      if (this.cursor === undefined || this.rebase) {
        this.cursor = { feedId: String(frame.feedId), epoch: String(frame.epoch), seq: fromSeq }
        this.rebase = false
      }
      if (fromSeq > this.cursor.seq) {
        this.gaps.push({ from: this.cursor.seq, to: fromSeq, at: now })
        if (this.heal) this.track(this.healOverHttp(this.cursor, fromSeq, 'gap'))
      } else if (fromSeq < this.cursor.seq) this.overlaps++
      for (const change of (frame.changes as Record<string, unknown>[] | undefined) ?? []) {
        this.record(change, now, 'socket')
      }
      this.cursor = { ...this.cursor, seq: Math.max(this.cursor.seq, seq) }
    }
    this.wake()
  }

  private record(change: Record<string, unknown>, at: number, via: SeenChange['via']): void {
    this.onChange?.(change, at, via)
    if (!this.keepSeen) return
    const seq = Number(change.seq)
    if (this.seen.has(seq)) {
      if (via === 'socket') this.duplicates++
      return
    }
    this.seen.set(seq, {
      seq,
      entity: String(change.entity),
      entityId: String(change.entityId),
      text: JSON.stringify(change.value ?? null),
      at,
      via,
    })
  }

  /**
   * The client app's heal over `/sync/delta` through the api pool: of a skipped range (`to`),
   * or at a reconnect up to the head. What it brings moves the feed's position.
   */
  private async healOverHttp(
    cursor: FeedCursor,
    to: number | undefined,
    why: 'gap' | 'reconnect',
  ): Promise<void> {
    const started = performance.now()
    const query = new URLSearchParams({
      feedId: cursor.feedId,
      epoch: cursor.epoch,
      from: String(cursor.seq),
      ...(to === undefined ? {} : { to: String(to) }),
    })
    let status = 0
    let rows = 0
    let through = cursor.seq
    try {
      const response = await fetch(`${this.deps.routerUrl()}/sync/delta?${query}`, {
        headers: {
          [WORKSPACE_ID_HEADER]: this.deps.workspace.id,
          [CALLER_HEADER]: callerAddressOf(this.deps.workspace.index),
          cookie: this.deps.cookie,
          [SYNC_WIRE_VERSION_HEADER]: String(CLIENT_WIRE_VERSION),
          'accept-encoding': 'identity',
        },
      })
      status = response.status
      const text = await response.text()
      for (const line of text.split('\n')) {
        if (!line.startsWith('{')) continue
        const parsed = JSON.parse(line) as { seq?: number; changes?: Record<string, unknown>[] }
        if (typeof parsed.seq === 'number') through = Math.max(through, parsed.seq)
        for (const change of parsed.changes ?? []) {
          rows++
          this.record(change, Date.now(), 'http')
        }
      }
    } catch {
      status = -1
    }
    const now = this.cursor
    if (
      status === 200 &&
      now !== undefined &&
      now.feedId === cursor.feedId &&
      now.epoch === cursor.epoch &&
      through > now.seq
    ) {
      this.cursor = { ...now, seq: through }
      this.wake()
    }
    this.heals.push({
      from: cursor.seq,
      to: to ?? through,
      why,
      ms: performance.now() - started,
      rows,
      status,
    })
  }

  private track(work: Promise<unknown>): void {
    this.pending.add(work)
    void work.finally(() => this.pending.delete(work))
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.pending])
  }

  private wake(): void {
    for (const wake of [...this.waiters]) wake()
  }

  /** Resolve once `test` holds (checked at every frame and close), or fail after `timeoutMs`. */
  async until(test: () => boolean, what: string, timeoutMs: number): Promise<void> {
    if (test()) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new Error(`timed out: ${what}`))
      }, timeoutMs)
      const waiter = () => {
        if (!test()) return
        clearTimeout(timer)
        this.waiters.delete(waiter)
        resolve()
      }
      this.waiters.add(waiter)
    })
  }

  async close(): Promise<void> {
    this.keepOpen = false
    const socket = this.socket
    if (!socket || socket.readyState === WebSocket.CLOSED) return
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close(1000, 'client app leaves')
    await Promise.race([closed, delay(5_000)])
  }
}

/** Open `perWorkspace` feeds per workspace, one per Sync process in turn, as `cookie`. */
async function openFeeds(
  rig: Rig,
  workspaces: readonly ProvisionedWorkspace[],
  cookieOf: (workspace: ProvisionedWorkspace) => Promise<string>,
  label: string,
): Promise<Map<string, LedgerFeed[]>> {
  const syncs = syncsOf(rig)
  const feeds = new Map<string, LedgerFeed[]>()
  await inBatches(workspaces, 10, async (workspace) => {
    const cookie = await cookieOf(workspace)
    const list: LedgerFeed[] = []
    for (const sync of syncs) {
      const feed = new LedgerFeed(`${label} ${workspace.index} on ${sync.name}`, {
        routerUrl: () => rig.router.url,
        workspace,
        cookie,
        syncs: () => syncsOf(rig).map((entry) => entry.name),
      })
      feed.pin = sync.name
      await feed.connect()
      list.push(feed)
    }
    feeds.set(workspace.id, list)
  })
  return feeds
}

// ---- writes, and where they landed in the log -------------------------------------------------

interface Write {
  readonly workspace: ProvisionedWorkspace
  readonly source: string
  /** Text the change's payload holds (renames, job sessions); none for a machine's login. */
  readonly marker: string | undefined
  readonly entity: 'session' | 'machine'
  readonly sentAt: number
  confirmedAt?: number
  error?: string
  seq?: number
}

/** A machine's inventory with one harness logged out (or none): its machine row changes. */
function loginInventory(out: boolean) {
  const inventory = fixtureInventory()
  return {
    ...inventory,
    agents: inventory.agents.map((agent, index) =>
      index === 0 && out ? { ...agent, login: { state: 'out' as const } } : agent,
    ),
  }
}

/**
 * Write for `ms` to each driver's workspace: a rename every `renameMs` through the api process
 * named in turn, a machine login change every `machineMs` through the machine process, a job
 * every `jobMs` that writes a session row on a worker. Returns every write, in order.
 */
async function writeFor(
  rig: Rig,
  ledger: Ledger,
  drivers: readonly WorkspaceDriver[],
  ms: number,
  every: { renameMs: number; machineMs: number; jobMs: number },
): Promise<Write[]> {
  const writes: Write[] = []
  const until = Date.now() + ms
  const apis = apisOf(rig).map((api) => api.name)
  const loops = drivers.flatMap((driver) => {
    const workspace = driver.workspace
    const renames = (async () => {
      for (let n = 0; Date.now() < until; n++) {
        const source = apis[n % apis.length] as string
        driver.client.extraHeaders = { [PIN_HEADER]: source }
        const write: Write = {
          workspace,
          source,
          marker: undefined,
          entity: 'session',
          sentAt: Date.now(),
        }
        writes.push(write)
        try {
          ;(write as { marker: string | undefined }).marker = await driver.client.rename()
          write.confirmedAt = Date.now()
        } catch (error) {
          write.error = (error as Error).message.slice(0, 200)
        }
        await delay(every.renameMs)
      }
      driver.client.extraHeaders = {}
    })()
    const logins = (async () => {
      for (let n = 0; Date.now() < until; n++) {
        const write: Write = {
          workspace,
          source: 'machine',
          marker: undefined,
          entity: 'machine',
          sentAt: Date.now(),
        }
        writes.push(write)
        try {
          await driver.daemon.report(loginInventory(n % 2 === 0))
          write.confirmedAt = Date.now()
        } catch (error) {
          write.error = (error as Error).message.slice(0, 200)
        }
        await delay(every.machineMs)
      }
    })()
    const jobs = (async () => {
      for (let n = 0; Date.now() < until; n++) {
        const marker = `${workspace.marker}job-${n}-${randomBytes(3).toString('hex')}`
        const write: Write = {
          workspace,
          source: 'worker',
          marker,
          entity: 'session',
          sentAt: Date.now(),
        }
        writes.push(write)
        try {
          await ledger.seed([
            {
              workspace: workspace.id,
              kind: LEDGER_ONCE,
              key: marker,
              lane: 'worker',
              dueInMs: 0,
              payload: {
                session: { sessionId: marker, machineId: workspace.machineId, title: marker },
              },
            },
          ])
        } catch (error) {
          write.error = (error as Error).message.slice(0, 200)
        }
        await delay(every.jobMs)
      }
    })()
    return [renames, logins, jobs]
  })
  await Promise.all(loops)
  return writes
}

/**
 * Place each write in its workspace's log: a rename or job by the text its payload holds, a
 * machine login change by order (the n-th machine change after `from` is the n-th report that
 * changed the row). Fills `seq`; for a job, `confirmedAt` is its commit (the run ledger).
 */
async function placeWrites(
  ledger: Ledger,
  writes: readonly Write[],
  from: Map<string, number>,
): Promise<Map<string, { seq: number; entity: string; entityId: string; text: string }[]>> {
  const logs = new Map<string, { seq: number; entity: string; entityId: string; text: string }[]>()
  const finishes = new Map<string, number>()
  for (const event of await ledger.events([LEDGER_ONCE])) {
    if (event.what === 'deleted') finishes.set(event.key, event.atMs)
  }
  for (const [workspaceId, start] of from) {
    const log = await ledger.log(workspaceId, start)
    logs.set(workspaceId, log)
    const own = writes.filter((write) => write.workspace.id === workspaceId)
    for (const write of own) {
      if (write.marker === undefined) continue
      write.seq = log.find((row) => row.text.includes(write.marker as string))?.seq
      if (write.source === 'worker') {
        const at = finishes.get(write.marker)
        if (at !== undefined) write.confirmedAt = at
      }
    }
    const machineChanges = log.filter((row) => row.entity === 'machine')
    own
      .filter((write) => write.entity === 'machine' && write.confirmedAt !== undefined)
      .forEach((write, index) => {
        write.seq = machineChanges[index]?.seq
      })
  }
  return logs
}

// ---- a: delivery across Sync processes ----------------------------------------------------------

async function scenarioA(rig: Rig): Promise<void> {
  const ledger = new Ledger(rig.database.url)
  await ledger.install()
  try {
    const drivers = rig.drivers
    const feeds = await openFeeds(
      rig,
      drivers.map((driver) => driver.workspace),
      async (workspace) => (rig.drivers[workspace.index] as WorkspaceDriver).client.cookie,
      'a',
    )
    const all = [...feeds.values()].flat()
    check(
      'a',
      all.every((feed) => feed.resumes.length === 1 && feed.resumes[0]?.type === 'feedResume'),
      `${all.length} feeds (${drivers.length} workspaces × ${SYNCS} Sync processes) opened and resumed`,
    )
    number('a_feed_dials', rig.router.stats().feedDials)
    const from = new Map<string, number>()
    for (const workspace of rig.workspaces) {
      const feedsOf = feeds.get(workspace.id) ?? []
      from.set(workspace.id, Math.max(...feedsOf.map((feed) => feed.resumes[0]?.seq ?? 0)))
    }
    const started = Date.now()
    const writes = await writeFor(rig, ledger, drivers, 60_000, {
      renameMs: 2_000,
      machineMs: 4_000,
      jobMs: 6_000,
    })
    number('a_write_ms', Date.now() - started)
    // Every job run, then every feed at its workspace's head.
    const jobs = writes.filter((write) => write.source === 'worker' && write.error === undefined)
    await waitUntil(
      async () => (await ledger.rowsOf(LEDGER_ONCE)) === 0,
      'every job of scenario a ran',
      60_000,
      500,
    ).catch(() => undefined)
    const heads = new Map<string, number>()
    for (const workspace of rig.workspaces) heads.set(workspace.id, await ledger.head(workspace.id))
    const lagging: string[] = []
    await inBatches(all, 50, async (feed) => {
      const workspaceId = [...feeds].find(([, list]) => list.includes(feed))?.[0] as string
      const head = heads.get(workspaceId) ?? 0
      await feed
        .until(() => (feed.cursor?.seq ?? 0) >= head, `${feed.label} at ${head}`, 30_000)
        .catch(() => lagging.push(`${feed.label}: ${feed.cursor?.seq} < ${head}`))
    })
    check(
      'a',
      lagging.length === 0,
      `every feed reached its workspace's head; behind: ${JSON.stringify(lagging.slice(0, 5))}`,
    )
    const logs = await placeWrites(ledger, writes, from)
    const failedWrites = writes.filter((write) => write.error !== undefined)
    const unplaced = writes.filter((write) => write.error === undefined && write.seq === undefined)
    number('a_writes', {
      total: writes.length,
      bySource: countBy(writes, (write) => write.source),
      failed: failedWrites.length,
      failedSample: failedWrites.slice(0, 3).map((write) => write.error),
      notInLog: countBy(unplaced, (write) => write.source),
      jobs: jobs.length,
    })
    check(
      'a',
      failedWrites.length === 0 && unplaced.length === 0,
      `${writes.length} writes (${JSON.stringify(countBy(writes, (write) => write.source))}): ` +
        `${failedWrites.length} failed, ${unplaced.length} not found in the log`,
    )
    // The ledger: each feed against the log, and the three feeds of a workspace against each other.
    let gaps = 0
    let overlaps = 0
    let duplicates = 0
    let refusals = 0
    let outOfOrder = 0
    const missingByEntity: Record<string, number> = {}
    const missingWrites: Record<string, number> = {}
    const latencies: Record<string, number[]> = {}
    const bySync: Record<string, number[]> = {}
    let disagreeing = 0
    for (const workspace of rig.workspaces) {
      const list = feeds.get(workspace.id) ?? []
      const log = logs.get(workspace.id) ?? []
      const head = heads.get(workspace.id) ?? 0
      const sets: string[] = []
      for (const feed of list) {
        gaps += feed.gaps.length
        overlaps += feed.overlaps
        duplicates += feed.duplicates
        refusals += feed.resumes.filter((resume) => resume.type !== 'feedResume').length
        const seqs = [...feed.seen.keys()]
        for (let i = 1; i < seqs.length; i++) {
          if ((seqs[i] as number) <= (seqs[i - 1] as number)) outOfOrder++
        }
        for (const row of log) {
          if (row.seq > head) continue
          if (!feed.seen.has(row.seq))
            missingByEntity[row.entity] = (missingByEntity[row.entity] ?? 0) + 1
        }
        const start = from.get(workspace.id) ?? 0
        sets.push(seqs.filter((seq) => seq > start && seq <= head).join(','))
        for (const write of writes) {
          if (write.workspace.id !== workspace.id || write.seq === undefined) continue
          const seen = feed.seen.get(write.seq)
          if (!seen) {
            missingWrites[write.source] = (missingWrites[write.source] ?? 0) + 1
            continue
          }
          if (write.confirmedAt !== undefined) {
            const ms = seen.at - write.confirmedAt
            push(latencies, write.source, ms)
            push(bySync, feed.on ?? '?', ms)
          }
        }
      }
      if (new Set(sets).size > 1) disagreeing++
    }
    number('a_ledger', {
      gaps,
      overlaps,
      duplicates,
      refusals,
      outOfOrder,
      missingByEntity,
      missingWrites,
      workspacesWhoseFeedsDisagree: disagreeing,
      logRows: [...logs.values()].reduce((sum, log) => sum + log.length, 0),
    })
    check(
      'a',
      gaps + overlaps + duplicates + refusals + outOfOrder === 0,
      `every feed chained: ${gaps} gaps, ${overlaps} overlaps, ${duplicates} duplicates, ` +
        `${refusals} refused resumes, ${outOfOrder} out of log order`,
    )
    check(
      'a',
      Object.keys(missingByEntity).length === 0 && Object.keys(missingWrites).length === 0,
      `every change of the log reached every feed: missing by entity ${JSON.stringify(missingByEntity)}, ` +
        `writes missing by source ${JSON.stringify(missingWrites)}`,
    )
    check(
      'a',
      disagreeing === 0,
      `the three feeds of each workspace carried the same changes (${disagreeing} workspaces differ)`,
    )
    number(
      'a_latency_ms_by_source',
      Object.fromEntries(Object.entries(latencies).map(([key, values]) => [key, spread(values)])),
    )
    number(
      'a_latency_ms_by_sync',
      Object.fromEntries(Object.entries(bySync).map(([key, values]) => [key, spread(values)])),
    )
    await Promise.all(all.map((feed) => feed.close()))
  } finally {
    await ledger.close()
  }
}

// ---- b: member access across processes ----------------------------------------------------------

/** Every wake-up signal kind (`WakeUpSignal`). */
const ALL_SIGNALS = [
  'log',
  'machine-nudge',
  'member-access',
  'job',
  'visibility',
  'effect',
  'credential',
  'saved-reading',
  'machine-link',
  'client-log-level',
  'workspace-state',
] as const satisfies readonly WakeUpSignal[]

const DISABLE_MODES = {
  signal: 'signal delivered',
  dropped: 'member-access signal dropped in every Sync process',
  'all-dropped': 'every wake-up signal dropped in every Sync process: the polls alone',
} as const

/** Drop (or stop dropping) these wake-up signals in every Sync process; answers the drops. */
async function dropSignals(rig: Rig, signals: readonly string[]): Promise<number> {
  let dropped = 0
  for (const sync of syncsOf(rig)) {
    const answer = await sync.ask<WakeUpsDroppedAnswer>(
      { type: 'drop-wake-ups', signals } as { type: string },
      'wake-ups-dropped',
    )
    dropped += answer.count
  }
  return dropped
}

/** A membership change, as an administrator asks it, through the api process named. */
async function changeMember(
  rig: Rig,
  workspace: ProvisionedWorkspace,
  cookie: string,
  api: string,
  path: 'disable' | 'enable' | 'role',
  body: Record<string, unknown>,
): Promise<void> {
  const response = await fetch(`${rig.router.url}/auth/members/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [WORKSPACE_ID_HEADER]: workspace.id,
      [CALLER_HEADER]: callerAddressOf(workspace.index),
      [PIN_HEADER]: api,
      cookie,
    },
    body: JSON.stringify({ ...body, current: workspace.password }),
  })
  if (response.status !== 200) {
    throw new Error(`${path} on ${api}: ${response.status} ${await response.text()}`)
  }
}

async function scenarioB(rig: Rig): Promise<void> {
  const K = Math.min(10, rig.workspaces.length)
  const workspaces = rig.workspaces.slice(0, K)
  const apis = apisOf(rig)
  const api1 = (apis[1] ?? apis[0]) as HarnessProcess
  const adminCookies = new Map<string, string>()
  for (const workspace of workspaces) {
    adminCookies.set(
      workspace.id,
      await signIn(rig.router.url, workspace, workspace.email, workspace.password),
    )
  }
  const memberFeeds = async (n: number) =>
    await openFeeds(
      rig,
      workspaces,
      async (workspace) => {
        const member = workspace.members[n]
        if (!member) throw new Error(`workspace ${workspace.index} has no member ${n}`)
        return await signIn(rig.router.url, workspace, member.email, member.password)
      },
      `b member-${n}`,
    )
  const results: Record<string, unknown> = {}
  // b1, b2: disable, with the signal, without it, and with every signal dropped (the log's too:
  // a delivery that moves access re-reads the member, so only then is the poll alone left).
  const disabledFeeds = await memberFeeds(0)
  const third = Math.ceil(K / 3)
  for (const [mode, half] of [
    ['signal', workspaces.slice(0, third)],
    ['dropped', workspaces.slice(third, 2 * third)],
    ['all-dropped', workspaces.slice(2 * third)],
  ] as const) {
    const bound = mode === 'signal' ? 2_000 : WAKE_UP_POLL_MS + 2_000
    if (mode === 'dropped') await dropSignals(rig, ['member-access', 'visibility'])
    if (mode === 'all-dropped') await dropSignals(rig, ALL_SIGNALS)
    const times: number[] = []
    const codes: Record<string, number> = {}
    const failures: string[] = []
    let dropped = 0
    try {
      await Promise.all(
        half.map(async (workspace) => {
          const feeds = disabledFeeds.get(workspace.id) ?? []
          if (feeds.some((feed) => !feed.open))
            failures.push(`${workspace.index}: a feed closed early`)
          await changeMember(
            rig,
            workspace,
            adminCookies.get(workspace.id) as string,
            api1.name,
            'disable',
            {
              id: workspace.members[0]?.memberId,
            },
          )
          const committed = Date.now()
          await Promise.all(
            feeds.map(async (feed) => {
              try {
                await feed.until(() => !feed.open, `${feed.label} closed`, bound + 15_000)
                const close = feed.closes.at(-1)
                const ms = (close?.at ?? Date.now()) - committed
                times.push(ms)
                const code = `${close?.code} ${close?.reason}`
                codes[code] = (codes[code] ?? 0) + 1
              } catch (error) {
                failures.push(`${feed.label}: ${(error as Error).message}`)
              }
            }),
          )
        }),
      )
    } finally {
      if (mode !== 'signal') dropped = await dropSignals(rig, [])
    }
    results[`disable_${mode}`] = { closeMs: spread(times), codes, dropped, boundMs: bound }
    check(
      'b',
      failures.length === 0 && times.length === half.length * SYNCS && Math.max(...times) <= bound,
      `disabled through ${api1.name} (${DISABLE_MODES[mode]}): ` +
        `${times.length}/${half.length * SYNCS} feeds closed, slowest ${round(Math.max(...times))} ms (bound ${bound} ms)` +
        (failures.length ? `; ${JSON.stringify(failures.slice(0, 3))}` : ''),
    )
    if (mode !== 'signal') {
      check(
        'b',
        dropped > 0,
        `the dropped run dropped ${dropped} signals (a canary: the drop took effect)`,
      )
    }
  }
  // b3: a role change, without the signal and with it, both ways: each Sync process applies the
  // new role to the member's sockets there. Each step opens the member's feeds anew.
  const ledger = new Ledger(rig.database.url)
  try {
    for (const [mode, role] of [
      ['dropped', 'admin'],
      ['dropped', 'member'],
      ['signal', 'admin'],
      ['signal', 'member'],
    ] as const) {
      const roleFeeds = await memberFeeds(1)
      const bound = mode === 'signal' ? 2_000 : WAKE_UP_POLL_MS + 2_000
      const figuresBefore = await accessFiguresOf(rig)
      if (mode === 'dropped') await dropSignals(rig, ['member-access', 'visibility'])
      const times: number[] = []
      const failures: string[] = []
      const closes: string[] = []
      const rows: string[] = []
      let dropped = 0
      try {
        await Promise.all(
          workspaces.map(async (workspace) => {
            const memberId = workspace.members[1]?.memberId as string
            const before = new Map(syncsOf(rig).map((sync) => [sync.name, sync.events.length]))
            await changeMember(
              rig,
              workspace,
              adminCookies.get(workspace.id) as string,
              api1.name,
              'role',
              { id: memberId, role },
            )
            const committed = Date.now()
            for (const sync of syncsOf(rig)) {
              const applied = () =>
                sync.events
                  .slice(before.get(sync.name) ?? 0)
                  .find(
                    (event) =>
                      (event as unknown as AccessApplied).memberId === memberId &&
                      (event as unknown as AccessApplied).workspaceId === workspace.id,
                  ) as AccessApplied | undefined
              try {
                await waitUntil(
                  () => applied() !== undefined,
                  `${sync.name} applied`,
                  bound + 10_000,
                  50,
                )
                const event = applied() as AccessApplied
                times.push(event.at - committed)
                if (event.role !== role || event.reason !== 'role') {
                  failures.push(
                    `${sync.name} ${workspace.index}: applied ${event.reason} ${event.role}`,
                  )
                }
              } catch (error) {
                failures.push(`${sync.name} ${workspace.index}: ${(error as Error).message}`)
              }
            }
            for (const feed of roleFeeds.get(workspace.id) ?? []) {
              for (const close of feed.closes) {
                closes.push(`${close.code} ${close.reason} +${close.at - committed}ms`)
              }
            }
            rows.push(...(await ledger.memberRow(workspace.id, memberId)))
          }),
        )
      } finally {
        if (mode === 'dropped') dropped = await dropSignals(rig, [])
      }
      const figures = diffFigures(await accessFiguresOf(rig), figuresBefore)
      results[`role_${mode}_${role}`] = {
        appliedMs: spread(times),
        dropped,
        boundMs: bound,
        closes: countBy(closes, (close) => close.replace(/ \+\d+ms$/, '')),
        closeSamples: closes.slice(0, 4),
        rows: countBy(rows, (row) => row),
        follower: Object.fromEntries(
          Object.entries(figures)
            .filter(([name]) => name.startsWith('sync'))
            .map(([name, row]) => [
              name,
              {
                reads: row.followerReads,
                members: row.followerMembers,
                applied: row.followerApplied,
              },
            ]),
        ),
        failures: failures.slice(0, 6),
      }
      check(
        'b',
        failures.length === 0 &&
          closes.length === 0 &&
          times.length === K * SYNCS &&
          Math.max(...times) <= bound,
        `role ${role} through ${api1.name} (${mode === 'signal' ? 'signal delivered' : 'member-access signal dropped'}): ` +
          `applied on ${times.length}/${K * SYNCS} (Sync process × workspace), slowest ` +
          `${round(Math.max(...times))} ms (bound ${bound} ms); ${closes.length} member feeds closed` +
          (failures.length ? `; ${JSON.stringify(failures.slice(0, 3))}` : ''),
      )
      for (const list of roleFeeds.values()) await Promise.all(list.map((feed) => feed.close()))
    }
  } finally {
    await ledger.close()
  }
  number('b_access', results)
  for (const list of disabledFeeds.values()) {
    await Promise.all(list.map((feed) => feed.close()))
  }
}

// ---- c: a Sync process killed, one stopped ------------------------------------------------------

async function pipelinesOf(processes: readonly HarnessProcess[]): Promise<number> {
  let total = 0
  for (const entry of processes) {
    total += (await entry.statementFigures().catch(() => undefined))?.figures.pipelines ?? 0
  }
  return total
}

/**
 * What a feed left behind its workspace's head shows: where it is, how it got there, what it saw
 * last, the log's last rows, and what a fresh feed on the same Sync process with the same cursor
 * is sent (the process's tail behind, or this socket missed a frame).
 */
async function lagOf(
  rig: Rig,
  ledger: Ledger,
  workspace: ProvisionedWorkspace,
  feed: LedgerFeed,
  head: number,
  endAt: number,
): Promise<Record<string, unknown>> {
  const rel = (at: number) => at - endAt
  const seen = [...feed.seen.values()].sort((a, b) => a.seq - b.seq).slice(-3)
  const tail = (await ledger.log(workspace.id, Math.max(0, head - 3))).map((row) => ({
    seq: row.seq,
    entity: row.entity,
  }))
  const times = await ledger.sql
    .unsafe<{ seq: string | number; at: string | number | null }>(
      'SELECT seq, event_time AS at FROM changes WHERE workspace_id = $1 ORDER BY seq DESC LIMIT 3',
      [workspace.id],
    )
    .catch(() => [])
  let probe: Record<string, unknown> = { skipped: 'no cursor or process' }
  if (feed.cursor && feed.on) {
    const fresh = new LedgerFeed(`${feed.label} probe`, {
      routerUrl: () => rig.router.url,
      workspace,
      cookie: (rig.drivers[workspace.index] as WorkspaceDriver).client.cookie,
      syncs: () => [],
    })
    fresh.pin = feed.on
    fresh.cursor = { ...feed.cursor }
    try {
      await fresh.connect()
      await fresh
        .until(() => (fresh.cursor?.seq ?? 0) >= head, 'probe at head', 6_000)
        .catch(() => undefined)
      probe = {
        resumes: fresh.resumes.map((resume) => `${resume.type} ${resume.presented}->${resume.seq}`),
        cursor: fresh.cursor?.seq,
        gaps: fresh.gaps,
        seen: [...fresh.seen.keys()],
      }
    } catch (error) {
      probe = { error: (error as Error).message.slice(0, 200) }
    } finally {
      await fresh.close()
    }
  }
  return {
    feed: feed.label,
    on: feed.on,
    open: feed.open,
    cursor: feed.cursor?.seq,
    head,
    resumes: feed.resumes.map(
      (resume) => `${resume.type} ${resume.presented}->${resume.seq} @${rel(resume.at)}`,
    ),
    closes: feed.closes.map((close) => `${close.code} on ${close.on} @${rel(close.at)}`),
    gaps: feed.gaps.map((gap) => `${gap.from}->${gap.to} @${rel(gap.at)}`),
    heals: feed.heals.map(
      (heal) => `${heal.why} ${heal.from}->${heal.to} ${heal.status} rows=${heal.rows}`,
    ),
    lastSeen: seen.map(
      (change) => `${change.seq} ${change.entity} ${change.via} @${rel(change.at)}`,
    ),
    logTail: tail,
    logTimes: times.map((row) => `${row.seq} @${row.at === null ? '?' : rel(Number(row.at))}`),
    probe,
  }
}

/**
 * The changes of `log` up to `head` the feed holds neither itself nor by a later change of the
 * same record: a heal is collapsed (POD-7981), so a row superseded inside it is not sent.
 */
function uncovered(
  log: readonly { seq: number; entity: string; entityId: string }[],
  feed: LedgerFeed,
  head: number,
): number {
  const latestSeen = new Map<string, number>()
  for (const change of feed.seen.values()) {
    const key = `${change.entity}|${change.entityId}`
    latestSeen.set(key, Math.max(latestSeen.get(key) ?? 0, change.seq))
  }
  return log.filter(
    (row) =>
      row.seq <= head &&
      !feed.seen.has(row.seq) &&
      (latestSeen.get(`${row.entity}|${row.entityId}`) ?? 0) < row.seq,
  ).length
}

async function scenarioC(rig: Rig): Promise<void> {
  const ledger = new Ledger(rig.database.url)
  await ledger.install()
  keepAlive(rig.drivers, true)
  try {
    const feeds = await openFeeds(
      rig,
      rig.workspaces,
      async (workspace) => (rig.drivers[workspace.index] as WorkspaceDriver).client.cookie,
      'c',
    )
    const all = [...feeds.values()].flat()
    for (const feed of all) {
      feed.keepOpen = true
      feed.heal = true
    }
    // Writes all through: a rename of every workspace every 3 s.
    let writing = true
    const writer = (async () => {
      while (writing) {
        await inBatches(rig.drivers, 10, async (driver) => {
          await driver.client.rename().catch(() => undefined)
        })
        await delay(3_000)
      }
    })()
    for (const [step, how] of [
      ['kill', 'SIGKILL'],
      ['stop', 'SIGTERM'],
    ] as const) {
      await delay(5_000)
      const victim = syncsOf(rig)[0] as HarnessProcess
      const on = all.filter((feed) => feed.open && feed.on === victim.name)
      const others = syncsOf(rig).filter((sync) => sync !== victim)
      const statementProcesses = [...others, ...apisOf(rig)]
      const baselineStart = await pipelinesOf(statementProcesses)
      await delay(10_000)
      const baseline = (await pipelinesOf(statementProcesses)) - baselineStart
      const closesBefore = new Map(on.map((feed) => [feed, feed.closes.length]))
      const resumesBefore = new Map(on.map((feed) => [feed, feed.resumes.length]))
      const cursorsAt = new Map(on.map((feed) => [feed, feed.cursor?.seq ?? 0]))
      const before = await pipelinesOf(statementProcesses)
      const t0 = Date.now()
      if (how === 'SIGKILL') victim.killIntentionally('pools c: sync failover')
      else void victim.stop(60_000)
      await rig.refreshPools()
      const back = () =>
        on.every((feed) => feed.open && feed.resumes.length > (resumesBefore.get(feed) ?? 0))
      const recoveredMs = await waitUntil(
        back,
        `the feeds of ${victim.name} are back`,
        60_000,
        100,
      ).catch(() => Number.NaN)
      await Promise.all(on.map((feed) => feed.settled()))
      const after = await pipelinesOf(statementProcesses)
      const elapsed = Date.now() - t0
      const resumes = on.map((feed) => feed.resumes.slice(resumesBefore.get(feed) ?? 0))
      const first = resumes.map((list) => list[0])
      const granted = first.filter(
        (resume) => resume?.type === 'feedResume' && resume.seq === resume.presented,
      )
      const refused = first.filter((resume) => resume !== undefined && resume.type !== 'feedResume')
      const closeOffsets = on.flatMap((feed) => {
        const close = feed.closes[closesBefore.get(feed) ?? 0]
        return close ? [close.at - t0] : []
      })
      const resumedOffsets = first.flatMap((resume) => (resume ? [resume.at - t0] : []))
      const heals = on.flatMap((feed) =>
        feed.heals.filter((heal) => heal.from >= (cursorsAt.get(feed) ?? 0)),
      )
      number(`c_${step}`, {
        victim: victim.name,
        feeds: on.length,
        recoveredMs,
        closeOffsetMs: spread(closeOffsets),
        closeCodes: countBy(on, (feed) => String(feed.closes[closesBefore.get(feed) ?? 0]?.code)),
        resumedOffsetMs: spread(resumedOffsets),
        granted: granted.length,
        refused: refused.map((resume) => `${resume?.type} ${resume?.reason}`),
        heals: {
          n: heals.length,
          rows: heals.reduce((sum, heal) => sum + heal.rows, 0),
          ms: spread(heals.map((heal) => heal.ms)),
          statuses: countBy(heals, (heal) => String(heal.status)),
          why: countBy(heals, (heal) => heal.why),
        },
        pipelines: { recovery: after - before, recoveryMs: elapsed, baseline, baselineMs: 10_000 },
        dialErrors: on.flatMap((feed) => feed.dialErrors).slice(0, 3),
      })
      check(
        'c',
        !Number.isNaN(recoveredMs) && granted.length === on.length && refused.length === 0,
        `${how} of ${victim.name}: ${granted.length}/${on.length} of its feeds resumed on another Sync ` +
          `process at their own position (no full reload: ${refused.length} refused) within ${round(recoveredMs)} ms`,
      )
      check(
        'c',
        heals.every((heal) => heal.status === 200),
        `${how}: ${heals.length} heals over /sync/delta (at reconnect and of gaps), all answered 200`,
      )
      if (how === 'SIGTERM') {
        const spreadMs = Math.max(...closeOffsets) - Math.min(...closeOffsets)
        check(
          'c',
          closeOffsets.length === on.length &&
            spreadMs >= 2_000 &&
            Math.max(...closeOffsets) <= 15_000,
          `SIGTERM spread its ${closeOffsets.length} closes over ${round(spreadMs)} ms ` +
            `(first ${round(Math.min(...closeOffsets))} ms, last ${round(Math.max(...closeOffsets))} ms; window 10 s)`,
        )
      }
      // The pool back to three.
      await rig.cluster.start('sync', {
        env: { [ACCESS_FIGURES_ENV]: '1', [FAULTS_ENV]: '1', [STATEMENT_FIGURES_ENV]: '1' },
      })
      await rig.refreshPools()
    }
    writing = false
    await writer
    // At the end every feed holds the whole log, by socket or by its heals.
    const missing: string[] = []
    const behind: Record<string, unknown>[] = []
    let notCovered = 0
    const endAt = Date.now()
    for (const workspace of rig.workspaces) {
      const head = await ledger.head(workspace.id)
      for (const feed of feeds.get(workspace.id) ?? []) {
        const late = await feed
          .until(() => (feed.cursor?.seq ?? 0) >= head, `${feed.label} at head`, 30_000)
          .then(
            () => false,
            () => true,
          )
        if (late) {
          missing.push(`${feed.label}: at ${feed.cursor?.seq} of ${head}`)
          behind.push(await lagOf(rig, ledger, workspace, feed, head, endAt))
        }
        await feed.settled()
        const start = feed.resumes[0]?.seq ?? 0
        const log = await ledger.log(workspace.id, start)
        notCovered += uncovered(log, feed, head)
      }
    }
    number('c_end', { feedsBehind: missing.length, changesNeitherDeliveredNorHealed: notCovered })
    if (behind.length > 0) number('c_behind', behind.slice(0, 6))
    check(
      'c',
      missing.length === 0,
      `every feed is at its workspace's head at the end${missing.length ? `: ${JSON.stringify(missing.slice(0, 3))}` : ''}`,
    )
    number(
      'c_note',
      'a healed range is collapsed (POD-7981): a row superseded inside it is not sent',
    )
    number('c_router', rig.router.stats().feedDials)
    await Promise.all(all.map((feed) => feed.close()))
  } finally {
    keepAlive(rig.drivers, false)
    await ledger.close()
  }
}

// ---- d: 1,000 jobs on three workers -------------------------------------------------------------

interface KeyLedger {
  claims: JobEvent[]
  done: Mark[]
  checkpoints: Mark[]
  released: JobEvent[]
}

function byKey(events: readonly JobEvent[], marks: readonly Mark[]): Map<string, KeyLedger> {
  const keys = new Map<string, KeyLedger>()
  const of = (workspace: string, kind: string, key: string) => {
    const id = `${workspace}|${kind}|${key}`
    let entry = keys.get(id)
    if (!entry) {
      entry = { claims: [], done: [], checkpoints: [], released: [] }
      keys.set(id, entry)
    }
    return entry
  }
  for (const event of events) {
    const entry = of(event.workspaceId, event.kind, event.key)
    if (event.what === 'claim') entry.claims.push(event)
    if (event.what === 'released') entry.released.push(event)
  }
  for (const mark of marks) {
    const entry = of(mark.workspaceId, mark.kind, mark.key)
    if (mark.what === 'checkpoint') entry.checkpoints.push(mark)
    else entry.done.push(mark)
  }
  return keys
}

async function scenarioD(rig: Rig): Promise<void> {
  const ledger = new Ledger(rig.database.url)
  await ledger.install()
  try {
    type Variant = 'once' | 'failFirst' | 'slow' | 'held' | 'recurring' | 'later'
    const variants: Variant[] = [
      'once',
      'once',
      'once',
      'once',
      'once',
      'failFirst',
      'slow',
      'held',
      'recurring',
      'later',
    ]
    const seeded: (SeedJob & { variant: Variant })[] = []
    for (let i = 0; i < 1_000; i++) {
      const workspace = rig.workspaces[i % rig.workspaces.length] as ProvisionedWorkspace
      const variant = variants[i % variants.length] as Variant
      seeded.push({
        variant,
        workspace: workspace.id,
        kind:
          variant === 'held'
            ? LEDGER_HELD
            : variant === 'recurring'
              ? LEDGER_RECURRING
              : LEDGER_ONCE,
        key: `d-${i}`,
        lane: 'worker',
        dueInMs:
          variant === 'recurring'
            ? 0
            : variant === 'later'
              ? 20_000 + (i % 20) * 1_000
              : (i % 40) * 500,
        ...(variant === 'failFirst'
          ? { payload: { failFirst: true } }
          : variant === 'slow'
            ? { payload: { sleepMs: 1_500 } }
            : variant === 'held'
              ? { payload: { sleepMs: 500 } }
              : {}),
      })
    }
    const started = Date.now()
    await ledger.seed(seeded)
    const oneShot = seeded.filter((job) => job.variant !== 'recurring').length
    const doneMs = await waitUntil(
      async () => (await ledger.rowsOf(LEDGER_ONCE)) + (await ledger.rowsOf(LEDGER_HELD)) === 0,
      'every one-shot job of scenario d ran',
      180_000,
      1_000,
    ).catch(() => Number.NaN)
    // The recurring kind runs on for at least 45 s, then its rows are removed.
    const recurringFor = 45_000
    const left = recurringFor - (Date.now() - started)
    if (left > 0) await delay(left)
    const stopAt = Date.now()
    await ledger.sql.unsafe('DELETE FROM jobs WHERE kind = $1', [LEDGER_RECURRING])
    await delay(LEDGER_HOLD_MS / 3)
    const events = await ledger.events([LEDGER_ONCE, LEDGER_HELD, LEDGER_RECURRING])
    const marks = (await ledger.marks()).filter((mark) => mark.key.startsWith('d-'))
    const keys = byKey(events, marks)
    const variantOf = new Map(
      seeded.map((job) => [`${job.workspace}|${job.kind}|${job.key}`, job.variant]),
    )
    const doubled: string[] = []
    const missing: string[] = []
    const extraRuns: string[] = []
    const recurringGaps: number[] = []
    let recurringPeriods = 0
    let recurringDoubled = 0
    let recurringLate = 0
    for (const [id, variant] of variantOf) {
      const entry = keys.get(id) ?? { claims: [], done: [], checkpoints: [], released: [] }
      if (variant === 'recurring') {
        const times = entry.done.map((mark) => mark.atMs).sort((a, b) => a - b)
        recurringPeriods += times.length
        if (times.length === 0) missing.push(id)
        for (let i = 1; i < times.length; i++) {
          const gap = (times[i] as number) - (times[i - 1] as number)
          recurringGaps.push(gap)
          if (gap < LEDGER_RECURRING_EVERY_MS - 50) recurringDoubled++
          if (gap > LEDGER_RECURRING_EVERY_MS + JOB_POLL_MS + 2_000) recurringLate++
        }
        if (entry.claims.length - entry.done.length > 1)
          extraRuns.push(`${id}: ${entry.claims.length} claims, ${entry.done.length} finished`)
        continue
      }
      if (entry.done.length > 1) doubled.push(`${id}: ${entry.done.length} finished runs`)
      if (entry.done.length === 0) missing.push(id)
      const expectedClaims = variant === 'failFirst' ? 2 : 1
      if (entry.claims.length !== expectedClaims) {
        extraRuns.push(`${id} (${variant}): ${entry.claims.length} claims`)
      }
      if (variant === 'held' && entry.checkpoints.length !== entry.claims.length) {
        extraRuns.push(
          `${id} (held): ${entry.checkpoints.length} checkpoints for ${entry.claims.length} claims`,
        )
      }
    }
    const claims = events.filter((event) => event.what === 'claim')
    number('d_jobs', {
      seeded: seeded.length,
      byVariant: countBy(seeded, (job) => job.variant),
      oneShot,
      oneShotDoneMs: doneMs,
      claimsByWorker: countBy(claims, (event) => processOfHolder(rig, event.holder)),
      finishesByWorker: countBy(
        marks.filter((mark) => mark.what === 'done'),
        (mark) => processOfPid(rig, mark.pid),
      ),
      doubled: doubled.length,
      missing: missing.length,
      unexpectedClaims: extraRuns.length,
      recurring: {
        periods: recurringPeriods,
        gapMs: spread(recurringGaps),
        doubledPeriods: recurringDoubled,
        latePeriods: recurringLate,
        ranForMs: stopAt - started,
      },
      samples: {
        doubled: doubled.slice(0, 3),
        missing: missing.slice(0, 3),
        unexpected: extraRuns.slice(0, 5),
      },
    })
    check(
      'd',
      !Number.isNaN(doneMs),
      `the ${oneShot} one-shot jobs all finished, in ${round(doneMs)} ms`,
    )
    check(
      'd',
      doubled.length === 0 && recurringDoubled === 0,
      `doubled runs: ${doubled.length} one-shot, ${recurringDoubled} recurring periods`,
    )
    check(
      'd',
      missing.length === 0,
      `missing runs: ${missing.length} (${JSON.stringify(missing.slice(0, 3))})`,
    )
    check(
      'd',
      extraRuns.length === 0,
      `every job was claimed as often as it had due times (a first attempt that fails: twice): ` +
        `${extraRuns.length} differ ${JSON.stringify(extraRuns.slice(0, 3))}`,
    )
    check(
      'd',
      recurringLate === 0,
      `the recurring kind ran every period: ${recurringPeriods} periods, gap ${JSON.stringify(spread(recurringGaps))} ms, ` +
        `${recurringLate} later than every + poll + 2 s`,
    )
    const workersUsed = Object.keys(countBy(claims, (event) => processOfHolder(rig, event.holder)))
    check(
      'd',
      workersUsed.length === WORKERS,
      `claims spread over ${workersUsed.length}/${WORKERS} workers`,
    )
  } finally {
    await ledger.close()
  }
}

// ---- e: a worker killed, stopped and paused in the middle of a held run -------------------------

async function scenarioE(rig: Rig): Promise<void> {
  const ledger = new Ledger(rig.database.url)
  await ledger.install()
  const workerEnv = {
    [ACCESS_FIGURES_ENV]: '1',
    [FAULTS_ENV]: '1',
    [STATEMENT_FIGURES_ENV]: '1',
    [LEDGER_JOBS_ENV]: '1',
  }
  try {
    const steps = [
      // A held kind renews its hold: killed, its row waits out the hold, then another takes it.
      { step: 'kill', kind: LEDGER_HELD, sleepMs: 20_000, holdMs: LEDGER_HELD_HOLD_MS },
      // A plain kind does not renew, so its run must fit its hold (15 s).
      { step: 'kill-plain', kind: LEDGER_ONCE, sleepMs: 10_000, holdMs: LEDGER_HOLD_MS },
      // Stopped (SIGTERM), a worker lets its runs finish within its stop grace (20 s) ...
      { step: 'stop-in-grace', kind: LEDGER_HELD, sleepMs: 12_000, holdMs: LEDGER_HELD_HOLD_MS },
      // ... and hands back the ones still going at the grace, for another to take at once.
      { step: 'stop-past-grace', kind: LEDGER_HELD, sleepMs: 40_000, holdMs: LEDGER_HELD_HOLD_MS },
      // Paused past its hold, resumed: its late finish must change nothing.
      { step: 'pause', kind: LEDGER_HELD, sleepMs: 12_000, holdMs: LEDGER_HELD_HOLD_MS },
    ] as const
    for (const { step, kind, sleepMs, holdMs } of steps) {
      const jobs = rig.workspaces.slice(0, 6).map((workspace, index) => ({
        workspace: workspace.id,
        kind,
        key: `e-${step}-${index}`,
        lane: 'worker' as const,
        dueInMs: 0,
        payload: { sleepMs },
      }))
      await ledger.seed(jobs)
      const ids = new Set(jobs.map((job) => job.key))
      const claimed = async () =>
        (await ledger.events([kind])).filter(
          (event) => event.what === 'claim' && ids.has(event.key),
        )
      await waitUntil(
        async () => (await claimed()).length >= jobs.length,
        `the ${step} jobs are claimed`,
        30_000,
        200,
      )
      await delay(2_000)
      const firstClaims = await claimed()
      const holders = countBy(firstClaims, (event) => event.holder ?? '')
      const [holder] = Object.entries(holders).sort((a, b) => b[1] - a[1])[0] as [string, number]
      const victim = rig.cluster.processes.find(
        (entry) => entry.pid === pidOfHolder(holder),
      ) as HarnessProcess
      const theirs = firstClaims
        .filter((event) => event.holder === holder)
        .map((event) => event.key)
      const t0 = Date.now()
      const stopping = step === 'stop-in-grace' || step === 'stop-past-grace'
      if (step === 'kill' || step === 'kill-plain') victim.killIntentionally(`pools: ${step}`)
      else if (stopping) void victim.stop(60_000)
      else victim.signal('SIGSTOP')
      const takenOver = async () =>
        (await claimed()).filter((event) => theirs.includes(event.key) && event.holder !== holder)
      const takeoverMs =
        step === 'stop-in-grace'
          ? Number.NaN
          : await waitUntil(
              async () => (await takenOver()).length >= theirs.length,
              `the ${step} victim's jobs were taken over`,
              holdMs + 60_000,
              100,
            ).catch(() => Number.NaN)
      const takeovers = await takenOver()
      const takeoverOffsets = takeovers.map((event) => event.atMs - t0)
      if (step === 'pause') {
        await delay(1_000)
        victim.signal('SIGCONT')
      }
      const finished = async () =>
        (await ledger.marks()).filter((mark) => ids.has(mark.key) && mark.what === 'done')
      const doneMs = await waitUntil(
        async () => (await finished()).length >= jobs.length,
        `the ${step} jobs finished`,
        sleepMs + holdMs + 60_000,
        500,
      ).catch(() => Number.NaN)
      await delay(step === 'pause' ? sleepMs : 2_000)
      const marks = (await ledger.marks()).filter((mark) => ids.has(mark.key))
      const events = (await ledger.events([kind])).filter((event) => ids.has(event.key))
      const done = countBy(
        marks.filter((mark) => mark.what === 'done'),
        (mark) => mark.key,
      )
      const doubled = Object.values(done).filter((count) => count > 1).length
      const missing = jobs.filter((job) => !done[job.key]).length
      const victimAfter = events.filter(
        (event) => event.holder === holder && event.what !== 'claim' && event.atMs > t0 + 500,
      )
      const victimMarksAfter = marks.filter(
        (mark) => mark.pid === victim.pid && mark.atMs > t0 + 500,
      )
      const expectedMs =
        step === 'stop-past-grace'
          ? DEFAULT_WORKER_STOP_GRACE_MS + JOB_POLL_MS + 2_000
          : holdMs + JOB_POLL_MS + 2_000
      number(`e_${step}`, {
        victim: victim.name,
        itsJobs: theirs.length,
        takeoverMs: spread(takeoverOffsets),
        allTakenOverMs: takeoverMs,
        expectedWithinMs: expectedMs,
        doneMs,
        doubled,
        missing,
        victimFinishesAfter: victimAfter.map((event) => `${event.what} ${event.key}`),
        victimMarksAfter: victimMarksAfter.map((mark) => `${mark.what} ${mark.key}`),
        checkpoints: countBy(
          marks.filter((mark) => mark.what === 'checkpoint'),
          (mark) => processOfPid(rig, mark.pid),
        ),
        releasedAtStop: events.filter(
          (event) => event.what === 'released' && event.holder === holder,
        ).length,
      })
      const released = events.filter(
        (event) => event.what === 'released' && event.holder === holder,
      ).length
      const victimDone = victimMarksAfter.filter((mark) => mark.what === 'done').length
      if (step === 'stop-in-grace') {
        check(
          'e',
          takeovers.length === 0 && released === 0 && victimDone === theirs.length,
          `stop-in-grace: ${victim.name} finished ${victimDone}/${theirs.length} of its runs within its stop ` +
            `grace (${DEFAULT_WORKER_STOP_GRACE_MS} ms); ${released} handed back, ${takeovers.length} taken over`,
        )
      } else {
        check(
          'e',
          !Number.isNaN(takeoverMs) && Math.max(...takeoverOffsets) <= expectedMs,
          `${step} (${kind}): ${takeovers.length}/${theirs.length} of ${victim.name}'s runs taken over by another ` +
            `worker, slowest ${round(Math.max(...takeoverOffsets))} ms after the signal (expected within ${expectedMs} ms)`,
        )
        check(
          'e',
          victimDone === 0,
          `${step}: ${victimDone} finishes of ${victim.name}'s runs after another worker took them`,
        )
      }
      check(
        'e',
        doubled === 0 && missing === 0,
        `${step}: every job finished exactly once (${doubled} doubled, ${missing} missing)`,
      )
      if (step === 'stop-past-grace') {
        check(
          'e',
          released >= theirs.length,
          `stop-past-grace: ${released}/${theirs.length} runs handed back at the end of the grace`,
        )
      }
      if (step === 'pause') {
        check('e', victim.running(), `pause: ${victim.name} runs on after SIGCONT`)
      } else {
        await rig.cluster.start('worker', { env: workerEnv })
      }
    }
  } finally {
    await ledger.close()
  }
}

// ---- f: lane identity on two workers ------------------------------------------------------------

async function scenarioF(rig: Rig): Promise<void> {
  const ledger = new Ledger(rig.database.url)
  await ledger.install()
  try {
    const jobs: SeedJob[] = rig.workspaces.flatMap((workspace) =>
      [0, 1, 2].map((n) => ({
        workspace: workspace.id,
        kind: LEDGER_IDENTITY,
        key: `f-${n}`,
        lane: 'identity' as const,
        dueInMs: n * 2_000,
      })),
    )
    await ledger.seed(jobs)
    const doneMs = await waitUntil(
      async () => (await ledger.rowsOf(LEDGER_IDENTITY)) === 0,
      'every identity job ran',
      120_000,
      500,
    ).catch(() => Number.NaN)
    const events = await ledger.events([LEDGER_IDENTITY])
    const marks = (await ledger.marks()).filter((mark) => mark.kind === LEDGER_IDENTITY)
    const keys = byKey(events, marks)
    let doubled = 0
    let missing = 0
    let extraClaims = 0
    const wrongSeam: string[] = []
    for (const job of jobs) {
      const entry = keys.get(`${job.workspace}|${job.kind}|${job.key}`)
      const done = entry?.done ?? []
      if (done.length > 1) doubled++
      if (done.length === 0) missing++
      if ((entry?.claims.length ?? 0) !== 1) extraClaims++
      for (const mark of done) {
        if (mark.what !== `seam=${job.workspace}`)
          wrongSeam.push(`${job.workspace} ran with ${mark.what}`)
      }
    }
    const claimsBy = countBy(
      events.filter((event) => event.what === 'claim'),
      (event) => processOfHolder(rig, event.holder),
    )
    const seamWorkers = workersOf(rig)
      .slice(0, 2)
      .map((worker) => worker.name)
    number('f_identity', {
      jobs: jobs.length,
      doneMs,
      claimsByWorker: claimsBy,
      seamWorkers,
      doubled,
      missing,
      extraClaims,
      wrongSeam: wrongSeam.slice(0, 5),
    })
    check(
      'f',
      !Number.isNaN(doneMs),
      `the ${jobs.length} identity jobs all ran, in ${round(doneMs)} ms`,
    )
    check(
      'f',
      doubled === 0 && missing === 0 && extraClaims === 0,
      `each identity job ran exactly once: ${doubled} doubled, ${missing} missing, ${extraClaims} with other than one claim`,
    )
    check(
      'f',
      wrongSeam.length === 0,
      `each ran with its own workspace's seam (${wrongSeam.length} did not)`,
    )
    check(
      'f',
      seamWorkers.every((name) => (claimsBy[name] ?? 0) > 0) &&
        Object.keys(claimsBy).every((name) => seamWorkers.includes(name)),
      `the runs spread over the two workers with seams (${JSON.stringify(claimsBy)}) and none ran elsewhere`,
    )
  } finally {
    await ledger.close()
  }
}

// ---- g: re-reading with several writer processes ------------------------------------------------

async function accessFiguresOf(rig: Rig): Promise<Record<string, AccessFigures>> {
  const figures: Record<string, AccessFigures> = {}
  for (const entry of rig.cluster.processes) {
    if (!entry.running()) continue
    const answer = await entry
      .ask<AccessFigures>({ type: 'access-figures' }, 'access-figures')
      .catch(() => undefined)
    if (answer) figures[entry.name] = answer
  }
  return figures
}

function diffFigures(
  after: Record<string, AccessFigures>,
  before: Record<string, AccessFigures>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const [name, figures] of Object.entries(after)) {
    const base = before[name]
    const row: Record<string, number> = {}
    for (const [key, value] of Object.entries(figures)) {
      if (key === 'type') continue
      row[key] =
        (value as number) - ((base?.[key as keyof AccessFigures] as number | undefined) ?? 0)
    }
    out[name] = row
  }
  return out
}

async function scenarioG(rig: Rig): Promise<void> {
  const ledger = new Ledger(rig.database.url)
  await ledger.install()
  try {
    const K = Math.min(10, rig.drivers.length)
    const drivers = rig.drivers.slice(0, K)
    // The member's feeds on every Sync process, so each process follows their access.
    const memberFeeds = await openFeeds(
      rig,
      drivers.map((driver) => driver.workspace),
      async (workspace) => {
        const member = workspace.members[0]
        if (!member) throw new Error('no member')
        return await signIn(rig.router.url, workspace, member.email, member.password)
      },
      'g member',
    )
    const adminCookies = new Map<string, string>()
    for (const driver of drivers) adminCookies.set(driver.workspace.id, driver.client.cookie)
    const before = await accessFiguresOf(rig)
    const started = Date.now()
    // Writes from every writer process at once: both api processes, the machine process, workers.
    const writing = writeFor(rig, ledger, drivers, 60_000, {
      renameMs: 1_000,
      machineMs: 2_000,
      jobMs: 3_000,
    })
    // Five role changes per workspace through alternating api processes while that runs.
    const apis = apisOf(rig)
    let roleChanges = 0
    for (let round = 0; round < 5; round++) {
      await delay(10_000)
      await Promise.all(
        drivers.map(async (driver) => {
          const workspace = driver.workspace
          await changeMember(
            rig,
            workspace,
            adminCookies.get(workspace.id) as string,
            (apis[round % apis.length] as HarnessProcess).name,
            'role',
            { id: workspace.members[0]?.memberId, role: round % 2 === 0 ? 'admin' : 'member' },
          ).then(
            () => {
              roleChanges++
            },
            () => undefined,
          )
        }),
      )
    }
    const writes = await writing
    await delay(WAKE_UP_POLL_MS + 1_000)
    const after = await accessFiguresOf(rig)
    const delta = diffFigures(after, before)
    const total = (key: string, kinds: readonly string[]) =>
      Object.entries(delta)
        .filter(([name]) => kinds.some((kind) => name.startsWith(kind)))
        .reduce((sum, [, row]) => sum + (row[key] ?? 0), 0)
    const writers = ['api', 'machine', 'worker']
    const passRows = total('passRows', writers)
    const replayRows = total('replayRows', writers)
    const logRows = (
      await Promise.all(
        drivers.map(async (driver) => (await ledger.log(driver.workspace.id, 0)).length),
      )
    ).reduce((sum, n) => sum + n, 0)
    const followerReads = total('followerReads', ['sync', 'machine'])
    number('g_reread', {
      seconds: round((Date.now() - started) / 1_000),
      writes: countBy(writes, (write) => write.source),
      roleChanges,
      byProcess: delta,
      writerTotals: {
        passes: total('passes', writers),
        passRows,
        gapPasses: total('gapPasses', writers),
        replays: total('replays', writers),
        replayRows,
        replayPages: total('replayPages', writers),
        replayRowsPerPassRow: passRows === 0 ? null : round(replayRows / passRows),
      },
      follower: {
        reads: followerReads,
        members: total('followerMembers', ['sync', 'machine']),
        applied: total('followerApplied', ['sync', 'machine']),
        readsPerRoleChangePerSync:
          roleChanges === 0 ? null : round(total('followerReads', ['sync']) / roleChanges / SYNCS),
      },
      logRowsOfTheseWorkspaces: logRows,
    })
    check(
      'g',
      passRows > 0,
      `measured: writer passes evaluated ${passRows} rows and replays read ${replayRows} rows again ` +
        `(${passRows === 0 ? '-' : round(replayRows / passRows)} per row) with ${apis.length} api, ` +
        `${rig.cluster.of('machine').length} machine and ${workersOf(rig).length} worker processes writing`,
    )
    for (const list of memberFeeds.values()) await Promise.all(list.map((feed) => feed.close()))
  } finally {
    await ledger.close()
  }
}

// ---- the run --------------------------------------------------------------------------------------

const SCENARIOS: Record<
  string,
  { options: (n: number | undefined, root: string) => RigOptions; run: (rig: Rig) => Promise<void> }
> = {
  a: { options: (n, root) => poolOptions(n, root), run: scenarioA },
  b: { options: (n, root) => poolOptions(n, root, { members: 2 }), run: scenarioB },
  c: { options: (n, root) => poolOptions(n, root), run: scenarioC },
  d: { options: (n, root) => poolOptions(n, root, { visit: 0 }), run: scenarioD },
  e: { options: (n, root) => poolOptions(n, root, { visit: 0 }), run: scenarioE },
  f: {
    options: (n, root) => {
      const base = poolOptions(n, root, { visit: 0 })
      return {
        ...base,
        envOf: (kind, index) => ({
          ...(base.envOf?.(kind, index) ?? {}),
          ...(kind === 'worker' && index < 2 ? { [IDENTITY_SEAMS_ENV]: '1' } : {}),
        }),
      }
    },
    run: scenarioF,
  },
  g: { options: (n, root) => poolOptions(n, root, { members: 1 }), run: scenarioG },
}

if (import.meta.main) {
  const scenario = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? ''
  const entry = SCENARIOS[scenario]
  if (!entry) {
    console.error(
      `usage: pools.ts <${Object.keys(SCENARIOS).join('|')}> [--workspaces=N] [--out=…]`,
    )
    process.exit(2)
  }
  const out = flag('out') ?? mkdtempSync(join(tmpdir(), 'pools-proof-'))
  mkdirSync(out, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'mwp-'))
  const started = Date.now()
  const n = flag('workspaces')
  let crashed: unknown
  let rig: Rig | undefined
  try {
    rig = await startRig(entry.options(n === undefined ? undefined : Number(n), root))
    number(
      'shape',
      countBy(rig.cluster.processes, (entry) => entry.kind),
    )
    await entry.run(rig)
  } catch (error) {
    crashed = error
    check(scenario, false, `the run stopped: ${(error as Error).stack ?? String(error)}`)
  } finally {
    if (rig)
      await stopRig(rig).catch((error: Error) => check('end', false, `stop: ${error.message}`))
  }
  number('run_ms', Date.now() - started)
  const passed = writeResult(out, `pools-${scenario}`)
  const ok = crashed === undefined && passed
  if (ok) rmSync(root, { recursive: true, force: true })
  else console.log(`logs kept in ${root}`)
  console.log(
    `${ok ? 'ALL PASSED' : 'FAILED'}: pools scenario ${scenario}; result in ${join(out, 'result.json')}`,
  )
  process.exit(ok ? 0 : 1)
}
