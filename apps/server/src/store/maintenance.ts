// workspace-scoped (POD-6959)
import { MaintenanceCommandReply, type MaintenanceCommandReply as Reply } from '@podium/protocol'
import { asc, eq, lt, sql } from 'drizzle-orm'
import type { TransactionRunner, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** Durable receipts only for outside effects that need an occurrence key. */

const commandResult = prepared((db, t) =>
  db
    .select({ resultJson: t.maintenanceCommands.resultJson })
    .from(t.maintenanceCommands)
    .where(
      inWorkspace(
        t.maintenanceCommands,
        eq(t.maintenanceCommands.jobKind, param(t.maintenanceCommands.jobKind, 'jobKind')),
        eq(t.maintenanceCommands.runKey, param(t.maintenanceCommands.runKey, 'runKey')),
      ),
    )
    .prepare(),
)

const commandTime = prepared((db, t) =>
  db
    .select({ appliedAt: t.maintenanceCommands.appliedAt })
    .from(t.maintenanceCommands)
    .where(
      inWorkspace(
        t.maintenanceCommands,
        eq(t.maintenanceCommands.jobKind, param(t.maintenanceCommands.jobKind, 'jobKind')),
        eq(t.maintenanceCommands.runKey, param(t.maintenanceCommands.runKey, 'runKey')),
      ),
    )
    .prepare(),
)

const insertCommand = prepared((db, t) =>
  db
    .insert(t.maintenanceCommands)
    .values({
      workspaceId: WORKSPACE,
      jobKind: sql.placeholder('jobKind'),
      runKey: sql.placeholder('runKey'),
      resultJson: sql.placeholder('resultJson'),
      appliedAt: sql.placeholder('appliedAt'),
    })
    .prepare(),
)

const pruneOldestCommands = prepared((db, t) => {
  const oldest = db
    .select({ jobKind: t.maintenanceCommands.jobKind, runKey: t.maintenanceCommands.runKey })
    .from(t.maintenanceCommands)
    .where(
      inWorkspace(
        t.maintenanceCommands,
        lt(
          t.maintenanceCommands.appliedAt,
          param(t.maintenanceCommands.appliedAt, 'cutoffAppliedAt'),
        ),
      ),
    )
    .orderBy(
      asc(t.maintenanceCommands.appliedAt),
      asc(t.maintenanceCommands.jobKind),
      asc(t.maintenanceCommands.runKey),
    )
    .limit(sql.placeholder('batchSize'))
  return (
    db
      .delete(t.maintenanceCommands)
      // The victims by their key (a row value), not by `rowid`, which Postgres has not.
      .where(
        inWorkspace(
          t.maintenanceCommands,
          sql`(${t.maintenanceCommands.jobKind}, ${t.maintenanceCommands.runKey}) IN ${oldest}`,
        ),
      )
      .prepare()
  )
})

export class MaintenanceRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /**
   * The query builder every method below reads through [spec rules 34, 34a].
   *
   * A GETTER, not a field assigned in the constructor: rule 35 makes transaction
   * routing ambient, so this has to resolve the ENCLOSING transaction on every
   * access, and a field frozen at construction never could. B1 changes this one
   * line; no call site moves.
   */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  async getCommand(jobKind: string, runKey: string): Promise<Reply | undefined> {
    const row = await commandResult(this.db).get({ jobKind, runKey })
    if (!row) return undefined
    // NOT `mode: 'json'` and not quarantined: an unparseable row in the server's
    // own idempotency ledger throws, which is the behaviour this column has and
    // which the conversion preserves (spec §6 rule 4).
    return MaintenanceCommandReply.parse(JSON.parse(row.resultJson))
  }

  /** When the command was applied, epoch ms; undefined when no receipt is kept. */
  async commandAppliedAt(jobKind: string, runKey: string): Promise<number | undefined> {
    const row = await commandTime(this.db).get({ jobKind, runKey })
    return row === undefined ? undefined : Date.parse(row.appliedAt)
  }

  async recordCommand(reply: Reply, appliedAt: string): Promise<void> {
    await insertCommand(this.db).run({
      jobKind: reply.jobKind,
      runKey: reply.runKey,
      resultJson: JSON.stringify(reply),
      appliedAt,
    })
  }

  /**
   * Bounded head prune of the maintenance idempotency ledger [POD-845 residual].
   * Deletes oldest rows with applied_at strictly before cutoff, in batches.
   *
   * STILL ONE STATEMENT. The bound and the order live in a SUBQUERY over the key,
   * exactly as the raw form did: selecting the victims first and deleting them
   * second would be two statements with a window between them, and after the flip
   * that window contains awaits.
   */
  async pruneCommandsBatch(cutoffAppliedAt: string, batchSize: number): Promise<number> {
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new RangeError('batchSize must be a positive integer')
    }
    const result = await pruneOldestCommands(this.db).run({ cutoffAppliedAt, batchSize })
    return Number(result.changes)
  }
}
