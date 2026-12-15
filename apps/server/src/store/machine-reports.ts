// workspace-scoped (POD-6959)
/**
 * Machine reports (POD-7725; ADR 15 D4, D6): each machine's report epoch and "saved through" in
 * `machine_report_heads`, the last applied value per key in `machine_report_values`, and the
 * reports whose apply failed in `machine_reports_parked`. Pure
 * persistence; the handshake, the batch apply and the kinds live in `modules/machine-reports/`.
 */

import { createHash } from 'node:crypto'
import type { MachineId } from '@podium/model'
import { and, asc, eq, gt, gte, or, sql } from 'drizzle-orm'
import type { machineReportHeads, machineReportsParked } from '../migrations/schema'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, preparedFamily, WORKSPACE } from './executor/sync-drizzle'

type HeadsSelect = typeof machineReportHeads.$inferSelect
type ParkedSelect = typeof machineReportsParked.$inferSelect

/** One machine's report history, as the server saved it. */
export interface MachineReportHeads {
  readonly machineId: MachineId
  /** `null` before the machine first stated its history. */
  readonly databaseId: string | null
  readonly epoch: number
  readonly savedThrough: number
}

/** One parked report. Times are epoch milliseconds. */
export interface ParkedMachineReport {
  readonly machineId: MachineId
  readonly epoch: number
  readonly seq: number
  readonly kind: string
  /** The body's JSON text. */
  readonly body: string
  readonly error: string
  readonly parkedAt: number
}

const toHeads = (r: HeadsSelect): MachineReportHeads => ({
  machineId: r.machineId,
  databaseId: r.databaseId,
  epoch: r.epoch,
  savedThrough: r.savedThrough,
})

const toParked = (r: ParkedSelect): ParkedMachineReport => ({
  machineId: r.machineId,
  epoch: r.epoch,
  seq: r.seq,
  kind: r.kind,
  body: r.body,
  error: r.error,
  parkedAt: r.parkedAt,
})

const P = (name: string) => sql.placeholder(name)
/** Daemon keys may contain NUL (diagnostics) or exceed a Postgres B-tree entry (paths). */
const receiptKey = (kind: string, key: string): string =>
  kind === '' ? '' : createHash('sha256').update(key).digest('hex')
const heads = (t: StoreTables) => t.machineReportHeads
const parked = (t: StoreTables) => t.machineReportsParked
const headsMachineIs = (t: StoreTables) =>
  eq(heads(t).machineId, param(heads(t).machineId, 'machineId'))

const ensureHeads = prepared((db, t) =>
  db
    .insert(heads(t))
    .values({ workspaceId: WORKSPACE, machineId: P('machineId'), updatedAt: P('now') })
    .onConflictDoNothing({ target: [heads(t).workspaceId, heads(t).machineId] })
    .prepare(),
)

const headsOf = prepared((db, t) =>
  db
    .select()
    .from(heads(t))
    .where(inWorkspace(heads(t), headsMachineIs(t)))
    .prepare(),
)

const writeHeads = prepared((db, t) =>
  db
    .update(heads(t))
    .set({
      databaseId: P('databaseId'),
      epoch: P('epoch'),
      savedThrough: P('savedThrough'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(heads(t), headsMachineIs(t)))
    .prepare(),
)

/**
 * Move "saved through" from exactly `expected` to `through` in `epoch`. The write takes the row
 * (and, in a write transaction, comes after the workspace lock), so it is also the check that no
 * other process saved or started an epoch since `expected` was read.
 */
const moveSavedThrough = prepared((db, t) =>
  db
    .update(heads(t))
    .set({ savedThrough: P('through'), updatedAt: P('now') })
    .where(
      inWorkspace(
        heads(t),
        headsMachineIs(t),
        eq(heads(t).epoch, param(heads(t).epoch, 'epoch')),
        eq(heads(t).savedThrough, param(heads(t).savedThrough, 'expected')),
      ),
    )
    .returning({ savedThrough: heads(t).savedThrough })
    .prepare(),
)

const insertParked = prepared((db, t) =>
  db
    .insert(parked(t))
    .values({
      workspaceId: WORKSPACE,
      machineId: P('machineId'),
      epoch: P('epoch'),
      seq: P('seq'),
      kind: P('kind'),
      body: P('body'),
      error: P('error'),
      parkedAt: P('now'),
    })
    .onConflictDoNothing({
      target: [parked(t).workspaceId, parked(t).machineId, parked(t).epoch, parked(t).seq],
    })
    .prepare(),
)

const parkedOfKind = prepared((db, t) =>
  db
    .select()
    .from(parked(t))
    .where(inWorkspace(parked(t), eq(parked(t).kind, param(parked(t).kind, 'kind'))))
    .orderBy(asc(parked(t).machineId), asc(parked(t).epoch), asc(parked(t).seq))
    .limit(P('limit'))
    .prepare(),
)

const parkedAll = prepared((db, t) =>
  db
    .select()
    .from(parked(t))
    .where(inWorkspace(parked(t)))
    .orderBy(asc(parked(t).machineId), asc(parked(t).epoch), asc(parked(t).seq))
    .limit(P('limit'))
    .prepare(),
)

const deleteParked = prepared((db, t) =>
  db
    .delete(parked(t))
    .where(
      inWorkspace(
        parked(t),
        and(
          eq(parked(t).machineId, param(parked(t).machineId, 'machineId')),
          eq(parked(t).epoch, param(parked(t).epoch, 'epoch')),
          eq(parked(t).seq, param(parked(t).seq, 'seq')),
        ),
      ),
    )
    .prepare(),
)

const parkedExists = prepared((db, t) =>
  db
    .select({ seq: t.machineReportsParked.seq })
    .from(t.machineReportsParked)
    .where(
      inWorkspace(
        t.machineReportsParked,
        eq(t.machineReportsParked.machineId, param(t.machineReportsParked.machineId, 'machineId')),
        eq(t.machineReportsParked.epoch, param(t.machineReportsParked.epoch, 'epoch')),
        eq(t.machineReportsParked.seq, param(t.machineReportsParked.seq, 'seq')),
      ),
    )
    .prepare(),
)

const valueAppliedAtOrAfter = prepared((db, t) =>
  db
    .select({ seq: t.machineReportValues.seq })
    .from(t.machineReportValues)
    .where(
      inWorkspace(
        t.machineReportValues,
        eq(t.machineReportValues.machineId, param(t.machineReportValues.machineId, 'machineId')),
        eq(t.machineReportValues.kind, param(t.machineReportValues.kind, 'kind')),
        eq(t.machineReportValues.valueKey, param(t.machineReportValues.valueKey, 'key')),
        or(
          gt(t.machineReportValues.epoch, param(t.machineReportValues.epoch, 'epoch')),
          and(
            eq(t.machineReportValues.epoch, param(t.machineReportValues.epoch, 'epoch')),
            gte(t.machineReportValues.seq, param(t.machineReportValues.seq, 'seq')),
          ),
        ),
      ),
    )
    .prepare(),
)

/** Exact batch sizes: Postgres forbids padding an upsert with duplicate keys. */
const writeValuesApplied = preparedFamily((db, t, size: number) =>
  db
    .insert(t.machineReportValues)
    .values(
      Array.from({ length: size }, (_, i) => ({
        workspaceId: WORKSPACE,
        machineId: P('machineId'),
        kind: P('kind'),
        valueKey: P(`key${i}`),
        epoch: P('epoch'),
        seq: P(`seq${i}`),
      })),
    )
    .onConflictDoUpdate({
      target: [
        t.machineReportValues.workspaceId,
        t.machineReportValues.machineId,
        t.machineReportValues.kind,
        t.machineReportValues.valueKey,
      ],
      set: { epoch: sql`excluded.epoch`, seq: sql`excluded.seq` },
    })
    .prepare(),
)

const clearValuesApplied = prepared((db, t) =>
  db
    .delete(t.machineReportValues)
    .where(
      inWorkspace(
        t.machineReportValues,
        eq(t.machineReportValues.machineId, param(t.machineReportValues.machineId, 'machineId')),
      ),
    )
    .prepare(),
)

export class MachineReportsRepository {
  private readonly scope: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
  }

  private get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * The machine's report history; a row of zeros is created when there is none. Reads only
   * once the row exists, so a batch outside its transaction writes nothing.
   */
  async heads(machineId: MachineId, now: number): Promise<MachineReportHeads> {
    const found = await this.read(machineId)
    if (found) return found
    await ensureHeads(this.db).run({ machineId, now })
    const row = await headsOf(this.db).get({ machineId })
    if (!row) throw new Error(`machine ${machineId} has no report history`)
    return toHeads(row)
  }

  /** The machine's report history as saved, or `undefined` before its first handshake. */
  async read(machineId: MachineId): Promise<MachineReportHeads | undefined> {
    const row = await headsOf(this.db).get({ machineId })
    return row ? toHeads(row) : undefined
  }

  async writeHeads(next: MachineReportHeads, now: number): Promise<void> {
    await writeHeads(this.db).run({
      machineId: next.machineId,
      databaseId: next.databaseId,
      epoch: next.epoch,
      savedThrough: next.savedThrough,
      now,
    })
  }

  /**
   * Move "saved through" from `expected` to `through` in `epoch`, in the caller's transaction.
   * `false` when it was not `expected` there (another process moved it, or the epoch changed).
   */
  async moveSavedThrough(
    machineId: MachineId,
    epoch: number,
    expected: number,
    through: number,
    now: number,
  ): Promise<boolean> {
    const rows = await moveSavedThrough(this.db).all({ machineId, epoch, expected, through, now })
    return rows.length === 1
  }

  async park(report: Omit<ParkedMachineReport, 'parkedAt'>, now: number): Promise<void> {
    await insertParked(this.db).run({ ...report, now })
  }

  /** Recheck a replay's snapshot under the workspace write lock. */
  async hasParked(machineId: MachineId, epoch: number, seq: number): Promise<boolean> {
    return (await parkedExists(this.db).get({ machineId, epoch, seq })) !== undefined
  }

  async valueAppliedAtOrAfter(
    machineId: MachineId,
    kind: string,
    key: string,
    epoch: number,
    seq: number,
  ): Promise<boolean> {
    return (
      (await valueAppliedAtOrAfter(this.db).get({
        machineId,
        kind,
        key: receiptKey(kind, key),
        epoch,
        seq,
      })) !== undefined
    )
  }

  /**
   * The migration's empty-kind receipt bounds history written before per-key receipts existed.
   * These values cannot be replayed safely; the next handshake restates them in a new epoch.
   */
  async valuePredatesReceipts(machineId: MachineId, epoch: number, seq: number): Promise<boolean> {
    return await this.valueAppliedAtOrAfter(machineId, '', '', epoch, seq)
  }

  /** Stamp a successful unit in the same transaction as its writes, once per distinct key. */
  async markValuesApplied(
    machineId: MachineId,
    kind: string,
    epoch: number,
    values: readonly { readonly key: string; readonly seq: number }[],
  ): Promise<void> {
    const newest = new Map<string, number>()
    for (const { key, seq } of values) {
      const hashed = receiptKey(kind, key)
      newest.set(hashed, Math.max(newest.get(hashed) ?? 0, seq))
    }
    const rows = [...newest]
    for (let start = 0; start < rows.length; start += 256) {
      const chunk = rows.slice(start, start + 256)
      const args: Record<string, unknown> = { machineId, kind, epoch }
      for (const [i, [key, seq]] of chunk.entries()) {
        args[`key${i}`] = key
        args[`seq${i}`] = seq
      }
      await writeValuesApplied(this.db, chunk.length).run(args)
    }
  }

  /** A new epoch re-reports every current key; old receipts are no longer needed. */
  async clearValuesApplied(machineId: MachineId): Promise<void> {
    await clearValuesApplied(this.db).run({ machineId })
  }

  /** The parked reports of one kind, oldest first, at most `limit`. */
  async parkedOfKind(kind: string, limit: number): Promise<ParkedMachineReport[]> {
    return (await parkedOfKind(this.db).all({ kind, limit })).map(toParked)
  }

  /** Every parked report, oldest first per machine, at most `limit`: for the diagnostics. */
  async parkedAll(limit: number): Promise<ParkedMachineReport[]> {
    return (await parkedAll(this.db).all({ limit })).map(toParked)
  }

  async unpark(machineId: MachineId, epoch: number, seq: number): Promise<void> {
    await deleteParked(this.db).run({ machineId, epoch, seq })
  }
}
