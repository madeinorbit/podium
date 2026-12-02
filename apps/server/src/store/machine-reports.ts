// workspace-scoped (POD-6959)
/**
 * Machine reports (POD-7725; ADR 15 D4, D6): each machine's report epoch and "saved through" in
 * `machine_report_heads`, and the reports whose apply failed in `machine_reports_parked`. Pure
 * persistence; the handshake, the batch apply and the kinds live in `modules/machine-reports/`.
 */

import type { MachineId } from '@podium/model'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { machineReportHeads, machineReportsParked } from '../migrations/schema'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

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
