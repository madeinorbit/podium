// workspace-scoped (POD-6959)
/**
 * MOVES OF A SESSION TO ANOTHER MACHINE, AS ROWS (POD-8072): the `machine_moves` table.
 *
 * Pure persistence; what a move does is `modules/sessions/handoff/move.ts`. Any server process
 * over this database moves a row on: the request that opens it, the end of each of its machine
 * commands (in whatever process ended it, the background worker's expiry job included), a
 * person's cancel, the session's delete.
 *
 * - **One open move per session**: the partial unique index over `outcome IS NULL`. The opening
 *   inserts with `ON CONFLICT DO NOTHING` and then reads the open move, so two openings at once
 *   both answer the one that won (on Postgres a failed statement would end the transaction).
 * - **Every write is one guarded statement** on the state the caller read: the step and an open
 *   outcome for a move that is open, the outcome for a late abort's result after the end. A second
 *   call for the same end, or a move that already moved on, changes nothing and answers so.
 * - **No free-form field, no secret.**
 *
 * Server-only: not a record source, never synced, no change-log row.
 */

import type { MachineId, SessionId, UserId } from '@podium/model'
import { asc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import { dialectPrepared } from './executor/dialect-prepared'
import {
  inWorkspace,
  param,
  prepared,
  type StoreTables,
  type TransactionRunner,
  WORKSPACE,
  type WorkspaceQueries,
} from './executor/sync-drizzle'
import { throughIndex } from './index-hints'

/** The steps of a move: each names the machine command that is open. */
export const MOVE_STEPS = [
  'cloning',
  'preparing',
  'exporting',
  'importing',
  'committing-source',
  'committing-target',
  'aborting',
] as const
export type MoveStep = (typeof MOVE_STEPS)[number]

/** How a move ended. */
export const MOVE_OUTCOMES = [
  'done',
  'rolled-back',
  'target-kept',
  'failed',
  'cancelled',
  'session-deleted',
] as const
export type MoveOutcome = (typeof MOVE_OUTCOMES)[number]

/** One side's abort. */
export type MoveAbortState = 'open' | 'ended' | 'failed'

/** A move as saved. */
export interface MachineMoveRow {
  readonly id: string
  readonly sessionId: SessionId
  readonly sourceMachineId: MachineId
  readonly targetMachineId: MachineId
  readonly step: MoveStep
  readonly round: 1 | 2
  readonly outcome: MoveOutcome | null
  readonly reason: string | null
  readonly requestedBy: string
  readonly accountableMember: UserId
  readonly effectId: string
  readonly sourceRepoPath: string
  readonly targetRepoPath: string | null
  readonly targetCwd: string | null
  readonly sourceAbort: MoveAbortState | null
  readonly targetAbort: MoveAbortState | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** The columns a write may change. */
export type MoveChange = Partial<
  Pick<
    MachineMoveRow,
    | 'step'
    | 'round'
    | 'outcome'
    | 'reason'
    | 'targetRepoPath'
    | 'targetCwd'
    | 'sourceAbort'
    | 'targetAbort'
  >
>

const m = (t: StoreTables) => t.machineMoves

const columns = (t: StoreTables) => ({
  id: m(t).id,
  sessionId: m(t).sessionId,
  sourceMachineId: m(t).sourceMachineId,
  targetMachineId: m(t).targetMachineId,
  step: m(t).step,
  round: m(t).round,
  outcome: m(t).outcome,
  reason: m(t).reason,
  requestedBy: m(t).requestedBy,
  accountableMember: m(t).accountableMember,
  effectId: m(t).effectId,
  sourceRepoPath: m(t).sourceRepoPath,
  targetRepoPath: m(t).targetRepoPath,
  targetCwd: m(t).targetCwd,
  sourceAbort: m(t).sourceAbort,
  targetAbort: m(t).targetAbort,
  createdAt: m(t).createdAt,
  updatedAt: m(t).updatedAt,
})

type Selected = {
  [K in keyof ReturnType<typeof columns>]: unknown
}

const toRow = (r: Selected): MachineMoveRow => ({
  id: r.id as string,
  sessionId: r.sessionId as SessionId,
  sourceMachineId: r.sourceMachineId as MachineId,
  targetMachineId: r.targetMachineId as MachineId,
  step: r.step as MoveStep,
  round: Number(r.round) === 2 ? 2 : 1,
  outcome: (r.outcome as MoveOutcome | null) ?? null,
  reason: (r.reason as string | null) ?? null,
  requestedBy: r.requestedBy as string,
  accountableMember: r.accountableMember as UserId,
  effectId: r.effectId as string,
  sourceRepoPath: r.sourceRepoPath as string,
  targetRepoPath: (r.targetRepoPath as string | null) ?? null,
  targetCwd: (r.targetCwd as string | null) ?? null,
  sourceAbort: (r.sourceAbort as MoveAbortState | null) ?? null,
  targetAbort: (r.targetAbort as MoveAbortState | null) ?? null,
  createdAt: Number(r.createdAt),
  updatedAt: Number(r.updatedAt),
})

const byId = (t: StoreTables) => eq(m(t).id, param(m(t).id, 'id'))
const P = (name: string) => sql.placeholder(name)

// The partial unique index refuses a second open move of one session; DO NOTHING keeps the
// transaction usable on Postgres, and the caller reads the open one.
const insertMove = prepared((db, t) =>
  db
    .insert(m(t))
    .values({
      workspaceId: WORKSPACE,
      id: P('id'),
      sessionId: P('sessionId'),
      sourceMachineId: P('sourceMachineId'),
      targetMachineId: P('targetMachineId'),
      step: P('step'),
      round: 1,
      requestedBy: P('requestedBy'),
      accountableMember: P('accountableMember'),
      effectId: P('effectId'),
      sourceRepoPath: P('sourceRepoPath'),
      targetRepoPath: P('targetRepoPath'),
      createdAt: P('now'),
      updatedAt: P('now'),
    })
    .onConflictDoNothing()
    .returning({ id: m(t).id })
    .prepare(),
)

const moveById = prepared((db, t) =>
  db
    .select(columns(t))
    .from(m(t))
    .where(inWorkspace(m(t), byId(t)))
    .prepare(),
)

const openOfSession = prepared((db, t) =>
  db
    .select(columns(t))
    .from(m(t))
    .where(
      inWorkspace(
        m(t),
        eq(m(t).sessionId, param(m(t).sessionId, 'sessionId')),
        isNull(m(t).outcome),
      ),
    )
    .prepare(),
)

// The workspace's open moves only (machine_moves_open_session). While the
// source packs its files, the target can be idle and still have no session.
const incoming = prepared((db, t) =>
  db
    .select({ id: m(t).id })
    .from(m(t))
    .where(
      inWorkspace(
        m(t),
        isNull(m(t).outcome),
        eq(m(t).targetMachineId, param(m(t).targetMachineId, 'machineId')),
      ),
    )
    .limit(1)
    .prepare(),
)

const changeSet = () => ({
  step: P('step'),
  round: P('round'),
  outcome: P('outcome'),
  reason: P('reason'),
  targetRepoPath: P('targetRepoPath'),
  targetCwd: P('targetCwd'),
  sourceAbort: P('sourceAbort'),
  targetAbort: P('targetAbort'),
  updatedAt: P('now'),
})

// An open move, still at the step the caller read.
const writeOpen = prepared((db, t) =>
  db
    .update(m(t))
    .set(changeSet())
    .where(
      inWorkspace(m(t), byId(t), isNull(m(t).outcome), eq(m(t).step, param(m(t).step, 'fromStep'))),
    )
    .returning(columns(t))
    .prepare(),
)

// An ended move: only its late abort results (the one case where an end is recorded after the END).
const writeEnded = prepared((db, t) =>
  db
    .update(m(t))
    .set({
      sourceAbort: P('sourceAbort'),
      targetAbort: P('targetAbort'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(m(t), byId(t), eq(m(t).outcome, param(m(t).outcome, 'fromOutcome'))))
    .returning(columns(t))
    .prepare(),
)

// Select only a batch from the ended-time range, then fetch each selected row directly.
// SQLite needs the partial index named even when planner statistics favor the primary key.
// Postgres must fetch this statement's ctids: an id IN subquery becomes a hash join that
// scans the history even though the batch itself is read through the retention index.
const purgeEnded = dialectPrepared<{ cutoff: number; limit: number }, { id: string }>()({
  sqlite: (db, t) =>
    db
      .delete(m(t))
      .where(
        inWorkspace(
          m(t),
          inArray(
            m(t).id,
            db
              .select({ id: sql<string>`id` })
              .from(throughIndex(db, m(t), 'idx_machine_moves_ended'))
              .where(
                inWorkspace(
                  m(t),
                  isNotNull(m(t).outcome),
                  lte(m(t).updatedAt, param(m(t).updatedAt, 'cutoff')),
                ),
              )
              .orderBy(asc(m(t).updatedAt), asc(m(t).id))
              .limit(P('limit')),
          ),
        ),
      )
      .returning({ id: m(t).id })
      .prepare(),
  pg: (db, t) =>
    db
      .delete(m(t))
      .where(
        inWorkspace(
          m(t),
          sql`ctid = ANY(ARRAY(${db
            .select({ ctid: sql`ctid` })
            .from(m(t))
            .where(
              inWorkspace(
                m(t),
                isNotNull(m(t).outcome),
                lte(m(t).updatedAt, param(m(t).updatedAt, 'cutoff')),
              ),
            )
            .orderBy(asc(m(t).updatedAt), asc(m(t).id))
            .limit(P('limit'))}))`,
        ),
      )
      .returning({ id: m(t).id })
      .prepare(),
})

/** What an opening saves. */
export interface NewMachineMove {
  readonly id: string
  readonly sessionId: SessionId
  readonly sourceMachineId: MachineId
  readonly targetMachineId: MachineId
  readonly step: 'cloning' | 'preparing'
  readonly requestedBy: string
  readonly accountableMember: UserId
  readonly effectId: string
  readonly sourceRepoPath: string
  readonly targetRepoPath: string | null
  readonly now: number
}

export class MachineMovesRepository {
  private readonly createOrJoinTransaction: TransactionRunner

  constructor(private readonly queries: WorkspaceQueries) {
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  private get db() {
    return this.queries.db
  }

  /**
   * Save a new open move, unless the session has one. Answers the session's open move after the
   * statement: the new one, or the one that was there.
   */
  async insertOrOpen(
    move: NewMachineMove,
  ): Promise<{ readonly move: MachineMoveRow; readonly inserted: boolean } | undefined> {
    return await this.createOrJoinTransaction(async () => {
      const inserted =
        (
          await insertMove(this.db).all({
            id: move.id,
            sessionId: move.sessionId,
            sourceMachineId: move.sourceMachineId,
            targetMachineId: move.targetMachineId,
            step: move.step,
            requestedBy: move.requestedBy,
            accountableMember: move.accountableMember,
            effectId: move.effectId,
            sourceRepoPath: move.sourceRepoPath,
            targetRepoPath: move.targetRepoPath,
            now: move.now,
          })
        ).length > 0
      const open = await this.openOf(move.sessionId)
      return open ? { move: open, inserted } : undefined
    })
  }

  /** The move as saved, whatever its state. One read. */
  async get(id: string): Promise<MachineMoveRow | undefined> {
    const row = (await moveById(this.db).get({ id })) as Selected | undefined
    return row ? toRow(row) : undefined
  }

  async hasIncoming(machineId: MachineId): Promise<boolean> {
    return (await incoming(this.db).get({ machineId })) !== undefined
  }

  /** The session's open move. One read. */
  async openOf(sessionId: SessionId): Promise<MachineMoveRow | undefined> {
    const row = (await openOfSession(this.db).get({ sessionId })) as Selected | undefined
    return row ? toRow(row) : undefined
  }

  /**
   * Write `change` over the move as the caller read it (`read`): only while it is still open at
   * `read.step`. The row after the write, or `undefined` when it moved on.
   */
  async writeOpen(
    read: MachineMoveRow,
    change: MoveChange,
    now: number,
  ): Promise<MachineMoveRow | undefined> {
    const next = { ...read, ...change }
    const row = (await writeOpen(this.db).get({
      id: read.id,
      fromStep: read.step,
      step: next.step,
      round: next.round,
      outcome: next.outcome,
      reason: next.reason,
      targetRepoPath: next.targetRepoPath,
      targetCwd: next.targetCwd,
      sourceAbort: next.sourceAbort,
      targetAbort: next.targetAbort,
      now,
    })) as Selected | undefined
    return row ? toRow(row) : undefined
  }

  /** A late abort's result on an ended move (as the caller read it). */
  async writeEndedAborts(
    read: MachineMoveRow,
    change: Pick<MoveChange, 'sourceAbort' | 'targetAbort'>,
    now: number,
  ): Promise<MachineMoveRow | undefined> {
    if (read.outcome === null) return undefined
    const row = (await writeEnded(this.db).get({
      id: read.id,
      fromOutcome: read.outcome,
      sourceAbort: change.sourceAbort ?? read.sourceAbort,
      targetAbort: change.targetAbort ?? read.targetAbort,
      now,
    })) as Selected | undefined
    return row ? toRow(row) : undefined
  }

  /** Delete at most `limit` ended moves last written at or before `cutoff`, oldest first. */
  async purgeEnded(cutoff: number, limit: number): Promise<number> {
    return (await purgeEnded(this.db).all({ cutoff, limit })).length
  }
}
