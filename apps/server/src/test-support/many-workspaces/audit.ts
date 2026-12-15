/**
 * THE DATABASE'S OWN TIMELINE OF WHO HELD A WORKSPACE LIVE (POD-8096; design POD-8084, task 8b).
 *
 * Scenarios g, h, i and l assert an ORDER across processes: the old holder deleted its link rows
 * and cleared its live holder before its sockets closed; the new holder loaded afterwards; no two
 * processes held a workspace live at once; no workspace was loaded twice. No process logs those
 * steps, and the processes' clocks are one clock here but their logs are written late. So the
 * harness asks the database, which serializes those writes on each workspace's lock row: two triggers,
 * installed by the harness on the run's own database (never by the server, never in a migration),
 * copy each change of a workspace's live holder (`sync_feed.live_holder`, POD-8469) and each write
 * of a `machine_links` row into `harness.audit`, with `clock_timestamp()` in epoch milliseconds.
 *
 * A live holder is taken by a live load's compare-and-set after the holder check, and cleared by
 * the live composition's close as its last step (store/live-holder.ts): from its take to its clear
 * is that process's live interval of the workspace (the "mark" of the audit's names). A killed
 * process cannot clear its mark: the harness records its confirmed exit on the same timeline,
 * under the workspace's lock, before a replacement can count as a safe handover. A replacement
 * without a prior clear or confirmed exit still counts as overlap. The audit table lives in
 * its own schema, so no query of the server sees it.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { connectPgTest, type PgTestClient } from '../pg-test-database'
import type { HarnessProcess } from './cluster'

export type AuditWhat =
  | 'mark-written'
  | 'mark-replaced'
  | 'mark-cleared'
  | 'process-exited'
  | 'link-written'
  | 'link-updated'
  | 'link-deleted'

export interface AuditRow {
  readonly seq: number
  /** Epoch milliseconds, the database's clock (the same computer as the harness). */
  readonly atMs: number
  readonly workspaceId: string
  readonly what: AuditWhat
  readonly holder: string | null
  /** For `mark-replaced`: the holder it replaced. */
  readonly previous: string | null
}

/** One process's live interval: from its mark's write to its clear or confirmed process exit. */
export interface LiveInterval {
  readonly workspaceId: string
  readonly holder: string
  readonly from: number
  /** Undefined while neither a clear, a confirmed exit nor a replacement has been observed. */
  readonly to: number | undefined
  /** A replacement without a prior clear or confirmed exit remains an overlap failure. */
  readonly ended: 'cleared' | 'exited' | 'replaced' | 'open'
}

/** The install, one statement each (a function body holds semicolons of its own). */
const INSTALL = [
  'CREATE SCHEMA IF NOT EXISTS harness',
  `CREATE TABLE IF NOT EXISTS harness.audit (
  seq bigserial PRIMARY KEY,
  at_ms double precision NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000),
  workspace_id text NOT NULL,
  what text NOT NULL,
  holder text,
  previous text
)`,
  `CREATE OR REPLACE FUNCTION harness.audit_mark() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.live_holder IS NOT DISTINCT FROM NEW.live_holder AND OLD.live_epoch = NEW.live_epoch THEN
    RETURN NEW;
  END IF;
  IF NEW.live_holder IS NULL THEN
    INSERT INTO harness.audit (workspace_id, what, holder)
    VALUES (NEW.workspace_id, 'mark-cleared', OLD.live_holder);
  ELSIF OLD.live_holder IS NULL THEN
    INSERT INTO harness.audit (workspace_id, what, holder)
    VALUES (NEW.workspace_id, 'mark-written', NEW.live_holder);
  ELSE
    INSERT INTO harness.audit (workspace_id, what, holder, previous)
    VALUES (NEW.workspace_id, 'mark-replaced', NEW.live_holder, OLD.live_holder);
  END IF;
  RETURN NEW;
END $$`,
  `CREATE OR REPLACE FUNCTION harness.audit_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO harness.audit (workspace_id, what, holder)
    VALUES (OLD.workspace_id, 'link-deleted', OLD.holder);
    RETURN OLD;
  END IF;
  INSERT INTO harness.audit (workspace_id, what, holder, previous)
  VALUES (NEW.workspace_id, CASE WHEN TG_OP = 'UPDATE' THEN 'link-updated' ELSE 'link-written' END,
          NEW.holder, CASE WHEN TG_OP = 'UPDATE' THEN OLD.holder ELSE NULL END);
  RETURN NEW;
END $$`,
  'DROP TRIGGER IF EXISTS harness_audit_mark ON sync_feed',
  `CREATE TRIGGER harness_audit_mark AFTER UPDATE OF live_holder, live_epoch ON sync_feed
  FOR EACH ROW EXECUTE FUNCTION harness.audit_mark()`,
  'DROP TRIGGER IF EXISTS harness_audit_link ON machine_links',
  `CREATE TRIGGER harness_audit_link AFTER INSERT OR UPDATE OR DELETE ON machine_links
  FOR EACH ROW EXECUTE FUNCTION harness.audit_link()`,
]

export class DatabaseAudit {
  private readonly sql: PgTestClient

  private constructor(private readonly url: string) {
    this.sql = connectPgTest(url)
  }

  /**
   * Hold the rows `lockSql` selects (`… FOR UPDATE`) in a transaction of its own connection for
   * `ms`: a write of the server to those rows waits until it ends (scenario f's long write).
   * `locked` resolves once the rows are held, `done` once the transaction ended.
   */
  hold(
    lockSql: string,
    params: unknown[],
    ms: number,
  ): { locked: Promise<void>; done: Promise<void> } {
    const connection = connectPgTest(this.url)
    let lockedNow: () => void = () => undefined
    let failed: (error: unknown) => void = () => undefined
    const locked = new Promise<void>((resolve, reject) => {
      lockedNow = resolve
      failed = reject
    })
    const done = (async () => {
      try {
        // One connection (the client's `max` is 1): the three statements are one transaction.
        await connection.unsafe('BEGIN')
        await connection.unsafe(lockSql, params)
        lockedNow()
        await delay(ms)
        await connection.unsafe('COMMIT')
      } catch (error) {
        failed(error)
        throw error
      } finally {
        await connection.close({ timeout: 5 })
      }
    })()
    return { locked, done }
  }

  /** Install the triggers on the run's database (before any server process starts). */
  static async install(url: string): Promise<DatabaseAudit> {
    const audit = new DatabaseAudit(url)
    for (const statement of INSTALL) await audit.sql.unsafe(statement)
    return audit
  }

  /**
   * Observe an actual child exit, never just a sent signal or a refused pipe. Lock each stale
   * mark's workspace row so this observation and the next take have an unambiguous sequence.
   * If a replacement already won, it gets no exit row: a later death cannot excuse an earlier
   * overlap. The database mark is left untouched for the production takeover and recovery.
   */
  async observeExit(
    holder: string,
    process: Pick<HarnessProcess, 'exited' | 'running'>,
  ): Promise<void> {
    await process.exited
    if (process.running()) throw new Error('cannot audit an exit of a running process')
    await this.sql.unsafe(
      `WITH exited AS MATERIALIZED (
         SELECT workspace_id FROM sync_feed WHERE live_holder = $1 FOR UPDATE
       )
       INSERT INTO harness.audit (workspace_id, what, holder)
       SELECT workspace_id, 'process-exited', $1 FROM exited`,
      [holder],
    )
  }

  async rows(since = 0): Promise<AuditRow[]> {
    const rows = await this.sql.unsafe<{
      seq: string | number
      at_ms: number
      workspace_id: string
      what: AuditWhat
      holder: string | null
      previous: string | null
    }>(
      'SELECT seq, at_ms, workspace_id, what, holder, previous FROM harness.audit ' +
        'WHERE at_ms >= $1 ORDER BY seq',
      [since],
    )
    return rows.map((row) => ({
      seq: Number(row.seq),
      atMs: Number(row.at_ms),
      workspaceId: row.workspace_id,
      what: row.what,
      holder: row.holder,
      previous: row.previous,
    }))
  }

  /** Any statement on the run's database (the harness's own reads and faults). */
  async query<T>(text: string, params: unknown[] = []): Promise<T[]> {
    return await this.sql.unsafe<T>(text, params)
  }

  async close(): Promise<void> {
    await this.sql.close({ timeout: 5 })
  }
}

/** Every live interval in `rows`, by workspace, in order. */
export function liveIntervals(rows: readonly AuditRow[]): Map<string, LiveInterval[]> {
  const byWorkspace = new Map<string, LiveInterval[]>()
  const open = new Map<string, { holder: string; from: number }>()
  const close = (workspaceId: string, to: number, ended: LiveInterval['ended']) => {
    const current = open.get(workspaceId)
    if (!current) return
    open.delete(workspaceId)
    const list = byWorkspace.get(workspaceId) ?? []
    list.push({ workspaceId, holder: current.holder, from: current.from, to, ended })
    byWorkspace.set(workspaceId, list)
  }
  for (const row of rows) {
    if (row.what === 'mark-written' || row.what === 'mark-replaced') {
      if (open.get(row.workspaceId)?.holder === row.holder) continue
      close(row.workspaceId, row.atMs, 'replaced')
      open.set(row.workspaceId, { holder: row.holder ?? '?', from: row.atMs })
    } else if (row.what === 'mark-cleared' || row.what === 'process-exited') {
      if (open.get(row.workspaceId)?.holder !== row.holder) continue
      close(row.workspaceId, row.atMs, row.what === 'mark-cleared' ? 'cleared' : 'exited')
    }
  }
  for (const [workspaceId, current] of open) {
    const list = byWorkspace.get(workspaceId) ?? []
    list.push({
      workspaceId,
      holder: current.holder,
      from: current.from,
      to: undefined,
      ended: 'open',
    })
    byWorkspace.set(workspaceId, list)
  }
  return byWorkspace
}

/** Every replacement of a still-live holder, in database sequence order. */
export function overlaps(rows: readonly AuditRow[], ids: ReadonlySet<string>): string[] {
  const found: string[] = []
  for (const [id, intervals] of liveIntervals(rows)) {
    if (!ids.has(id)) continue
    for (const interval of intervals) {
      if (interval.ended === 'replaced') {
        found.push(`${id}: ${interval.holder}'s mark was replaced by another holder's while open`)
      }
    }
  }
  return found
}

/** Live loads (mark writes) per workspace in `rows`. */
export function liveLoads(rows: readonly AuditRow[]): Map<string, number> {
  const loads = new Map<string, number>()
  for (const row of rows) {
    if (row.what !== 'mark-written' && row.what !== 'mark-replaced') continue
    loads.set(row.workspaceId, (loads.get(row.workspaceId) ?? 0) + 1)
  }
  return loads
}
