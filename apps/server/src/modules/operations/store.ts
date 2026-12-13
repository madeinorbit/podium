// workspace-scoped (POD-6959)
import { UpdateChannel } from '@podium/model'
import type { UpdateTarget } from '@podium/protocol'
import {
  isTerminalOperationState,
  Operation,
  parseOperation,
  TERMINAL_OPERATION_STATES,
} from '@podium/protocol'
import { asc, desc, eq, notExists, notInArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { operations } from '../../migrations/schema'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from '../../store/executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from '../../store/executor/sync-drizzle'

/**
 * Persistence for durable operations (POD-2097) — the `operations` table and
 * nothing else. The state MACHINE lives in `engine.ts`; this file only knows
 * how a row becomes an object and back.
 *
 * WHY THE COLUMNS EXIST WHEN THE PAYLOAD ALREADY HAS THE FACTS
 * -----------------------------------------------------------
 * `state`, `exclusion_group` and the three timestamps are duplicated out of the
 * JSON deliberately. They are the facts the engine has to ask SQLite — is this
 * group busy, what belongs in history, what may be swept — and, more
 * importantly, they are the facts that must remain legible when the payload is
 * NOT. A successor server can write an operation this binary cannot parse (a
 * state it has never heard of); single-flight still has to hold across that
 * downgrade, so it is decided from the column, never from the parse.
 */

/**
 * What the engine hands the store: an operation that has already been stamped.
 * Requiring these at the type level is what keeps "persisted but unageable"
 * unrepresentable — a row with no heartbeat could never go stale, which would
 * quietly disable the liveness half of the contract (P4).
 */
export type PersistedOperation = Operation & {
  exclusionGroup: string
  createdAt: number
  updatedAt: number
}

export interface OperationRow {
  id: string
  kind: string
  exclusionGroup: string
  /** The column, which is authoritative for scheduling. */
  state: string
  createdAt: number
  updatedAt: number
  finishedAt: number | null
  /** The stored bytes, verbatim — what `operations.active` serves. */
  payload: string
  /**
   * The parsed object, or `null` when these bytes are not an operation THIS
   * binary can read. Callers that schedule must use the columns; callers that
   * render must tolerate the null, because during an update the reader is
   * routinely older than the writer.
   */
  operation: Operation | null
}

/**
 * What {@link OperationStore.claimGroup} answers: the group is yours, or here is
 * the operation that already holds it. There is no third arm — see that method
 * for why a refusal always carries its holder.
 */
export type GroupClaim = { claimed: true } | { claimed: false; heldBy: OperationRow }

/**
 * The stored row as this module's shape.
 *
 * WHAT WENT WITH THE CONVERSION [spec §6 rule 6]: the per-field casts and the
 * `Number(...)` coercions. Every one of them existed because the raw handle
 * returned `Record<string, unknown>` — the columns are TEXT and INTEGER and
 * always were, and drizzle's execution path applies the schema's declared types,
 * so the casts were re-stating what the schema already says.
 *
 * WHAT STAYED, because it is a decision and not a cast: the `finished_at`
 * normalisation and {@link parseStored}. The column is nullable and the domain
 * type is `number | null`; the parse is the downgrade tolerance this whole file
 * is built around.
 */
type StoredRow = typeof operations.$inferSelect

function toRow(r: StoredRow): OperationRow {
  return {
    id: r.id,
    kind: r.kind,
    exclusionGroup: r.exclusionGroup,
    state: r.state,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    finishedAt: r.finishedAt ?? null,
    payload: r.payload,
    operation: parseStored(r.payload),
  }
}

function parseStored(payload: string): Operation | null {
  try {
    return parseOperation(JSON.parse(payload))
  } catch {
    // Not even JSON. The row stays visible through its columns; see above.
    return null
  }
}

/**
 * How many past operations a history read returns by default.
 *
 * QUALIFIED ON PURPOSE (POD-2219). `packages/model` already exports
 * `DEFAULT_HISTORY_LIMIT` — the draft document's revision cap — and the model
 * owns its feature names exclusively, so a second unrelated constant under that
 * name is a `feature-single-home` violation and two numbers free to drift while
 * reading as one. This history is a different thing entirely; the name says so.
 */
export const DEFAULT_OPERATION_HISTORY_LIMIT = 20
/** §9.6: twenty operations, server-side. */
export const DEFAULT_RETENTION = 20

// ---------------------------------------------------------------------------
// Every query this store runs, prepared once per store [POD-6147, server-data
// rule 1], each held to the store's workspace (POD-6959 design 2.4): an
// operation is started by a member on the workspace's machines, so its group,
// its history and its sweep are that workspace's.
// ---------------------------------------------------------------------------

/** The eight columns of a row, as placeholders named after {@link rowFor}'s fields. */
const rowPlaceholders = {
  id: sql.placeholder('id'),
  kind: sql.placeholder('kind'),
  exclusionGroup: sql.placeholder('exclusionGroup'),
  state: sql.placeholder('state'),
  createdAt: sql.placeholder('createdAt'),
  updatedAt: sql.placeholder('updatedAt'),
  finishedAt: sql.placeholder('finishedAt'),
  payload: sql.placeholder('payload'),
}

const idIs = (t: StoreTables) =>
  inWorkspace(t.operations, eq(t.operations.id, param(t.operations.id, 'id')))

const insertOperation = prepared((db, t) =>
  db
    .insert(t.operations)
    .values({ workspaceId: WORKSPACE, ...rowPlaceholders })
    .prepare(),
)

/**
 * The claim: the row, inserted only while no live operation of this workspace
 * holds its group (see {@link OperationStore.claimGroup}).
 *
 * The terminal states are the protocol's, bound as literal values when the
 * statement is prepared: one definition of terminality, shared with
 * `activeByGroup` and everything that renders one. Unknown states stay live,
 * including rows whose newer payload this binary cannot parse.
 */
const claimOperationGroup = prepared((db, t) =>
  db
    .insert(t.operations)
    .select(
      db
        // The values as named placeholders, in the column order {@link rowFor}
        // states, after the workspace. `(SELECT 1)` is the one-row source SQLite
        // needs to hang a `WHERE` on a constant row — the predicate below is the
        // whole point of the statement.
        .select({
          workspaceId: sql`${WORKSPACE}`.as('workspace_id'),
          id: sql`${rowPlaceholders.id}`.as('id'),
          kind: sql`${rowPlaceholders.kind}`.as('kind'),
          exclusionGroup: sql`${rowPlaceholders.exclusionGroup}`.as('exclusion_group'),
          state: sql`${rowPlaceholders.state}`.as('state'),
          createdAt: sql`${rowPlaceholders.createdAt}`.as('created_at'),
          updatedAt: sql`${rowPlaceholders.updatedAt}`.as('updated_at'),
          finishedAt: sql`${rowPlaceholders.finishedAt}`.as('finished_at'),
          payload: sql`${rowPlaceholders.payload}`.as('payload'),
        })
        .from(sql`(SELECT 1)`)
        .where(
          notExists(
            db
              .select({ live: sql`1` })
              .from(t.operations)
              .where(
                inWorkspace(
                  t.operations,
                  eq(t.operations.exclusionGroup, sql.placeholder('exclusionGroup')),
                  notInArray(t.operations.state, [...TERMINAL_OPERATION_STATES]),
                ),
              ),
          ),
        ),
    )
    .returning({ id: t.operations.id })
    .prepare(),
)

/** Every column but the key and the payload: the update that leaves the bytes alone. */
const updateOperationColumns = prepared((db, t) =>
  db
    .update(t.operations)
    .set({
      kind: sql.placeholder('kind'),
      exclusionGroup: sql.placeholder('exclusionGroup'),
      state: sql.placeholder('state'),
      createdAt: sql.placeholder('createdAt'),
      updatedAt: sql.placeholder('updatedAt'),
      finishedAt: sql.placeholder('finishedAt'),
    })
    .where(idIs(t))
    .prepare(),
)

/** Every column but the key, the merged payload included. */
const updateOperationWithPayload = prepared((db, t) =>
  db
    .update(t.operations)
    .set({
      kind: sql.placeholder('kind'),
      exclusionGroup: sql.placeholder('exclusionGroup'),
      state: sql.placeholder('state'),
      createdAt: sql.placeholder('createdAt'),
      updatedAt: sql.placeholder('updatedAt'),
      finishedAt: sql.placeholder('finishedAt'),
      payload: sql.placeholder('payload'),
    })
    .where(idIs(t))
    .prepare(),
)

/** THREE COLUMNS, and `payload` is not one of them: see {@link OperationStore.markTerminal}. */
const markOperationTerminal = prepared((db, t) =>
  db
    .update(t.operations)
    .set({
      state: sql.placeholder('state'),
      updatedAt: sql.placeholder('at'),
      finishedAt: sql.placeholder('at'),
    })
    .where(idIs(t))
    .prepare(),
)

const operationById = prepared((db, t) => db.select().from(t.operations).where(idIs(t)).prepare())

const operationsOfGroupNewestFirst = prepared((db, t) =>
  db
    .select()
    .from(t.operations)
    .where(
      inWorkspace(
        t.operations,
        eq(t.operations.exclusionGroup, param(t.operations.exclusionGroup, 'group')),
      ),
    )
    .orderBy(desc(t.operations.createdAt))
    .prepare(),
)

const operationsNewestFirst = prepared((db, t) =>
  db
    .select()
    .from(t.operations)
    .where(inWorkspace(t.operations))
    .orderBy(desc(t.operations.createdAt))
    .prepare(),
)

const operationsByUpdate = prepared((db, t) =>
  db
    .select()
    .from(t.operations)
    .where(inWorkspace(t.operations))
    .orderBy(asc(t.operations.updatedAt))
    .prepare(),
)

const kindIs = (t: StoreTables) =>
  inWorkspace(t.operations, eq(t.operations.kind, param(t.operations.kind, 'kind')))

const recentOperations = prepared((db, t) =>
  db
    .select()
    .from(t.operations)
    .where(inWorkspace(t.operations))
    .orderBy(desc(t.operations.createdAt))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

const recentOperationsOfKind = prepared((db, t) =>
  db
    .select()
    .from(t.operations)
    .where(kindIs(t))
    .orderBy(desc(t.operations.createdAt))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

/** Every operation of a kind, newest first: what the approval scan reads, unbounded. */
const operationsOfKindNewestFirst = prepared((db, t) =>
  db.select().from(t.operations).where(kindIs(t)).orderBy(desc(t.operations.createdAt)).prepare(),
)

/**
 * TWO COLUMNS, named rather than spread [spec rule 39]: the statement this
 * replaced read `id, state` out of the eight, and a sweep that dragged the
 * payload of every finished operation back with it would read seven columns
 * nobody asked for, on every row, on every sweep.
 */
const sweepCandidates = prepared((db, t) =>
  db
    .select({ id: t.operations.id, state: t.operations.state })
    .from(t.operations)
    .where(kindIs(t))
    .orderBy(desc(t.operations.createdAt))
    .prepare(),
)

const deleteOperation = prepared((db, t) => db.delete(t.operations).where(idIs(t)).prepare())

/** Whether a terminal operation's kind cleanup still waits for a retry (`details.cleanup`). */
export function isCleanupPending(operation: Operation): boolean {
  const details = operation.details
  if (!details || typeof details !== 'object') return false
  const cleanup = details.cleanup
  return (
    typeof cleanup === 'object' &&
    cleanup !== null &&
    'status' in cleanup &&
    cleanup.status === 'pending'
  )
}

/** A terminal row whose cleanup is pending: what the `operations.cleanup` job retries. */
function awaitsCleanup(state: string, operation: Operation | null): boolean {
  return isTerminalOperationState(state) && operation !== null && isCleanupPending(operation)
}

export class OperationStore {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /**
   * One workspace's queries (POD-6959 design 2.4): every statement binds its workspace.
   * `cleanupPending` schedules the `operations.cleanup` job (POD-8127, `cleanup.ts`); it is
   * called in the transaction of the write that first marks a row's cleanup pending.
   */
  constructor(
    queries: WorkspaceQueries,
    private readonly cleanupPending: () => Promise<void> = async () => undefined,
  ) {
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
  private get db(): WorkspaceDb {
    return this.scope
  }

  /** Unconditional seeding/restoration write. New starts must use {@link claimGroup}. */
  async insert(operation: PersistedOperation): Promise<void> {
    await insertOperation(this.db).run(rowFor(operation))
  }

  /**
   * Claim the exclusion group with the insert itself (P6, POD-3524).
   *
   * The NOT EXISTS predicate is load-bearing: an awaited activeByGroup() followed
   * by insert() lets two starts pass the check before either writes (spec rule 54).
   * The conditional write lets the database refuse the loser atomically.
   *
   * The transaction keeps a refused claim and its holder lookup in one write
   * lease, so the holder cannot finish between them. It contains only database
   * work; planning, announcements and runners must stay outside this span.
   * Terminality comes from the protocol (bound into the statement when it is
   * prepared), avoiding a schema-level state list that would need a migration
   * when the protocol gains an outcome.
   */
  async claimGroup(operation: PersistedOperation): Promise<GroupClaim> {
    const values = rowFor(operation)
    return await this.createOrJoinTransaction(async () => {
      const claimed = await claimOperationGroup(this.db).all(values)
      if (claimed.length === 1) return { claimed: true }
      const held = await this.activeByGroup(operation.exclusionGroup)
      if (held) return { claimed: false, heldBy: held }
      // The predicate found a live row in this same transaction. Losing it
      // means the claim/lookup invariant was broken; never return a missing id.
      throw new Error(
        `operations: the group ${operation.exclusionGroup} refused a claim but holds no live operation`,
      )
    })
  }

  /** Preserve successor fields while replacing this binary's known fields.
   * The read and write share the executor's write lease (or enclosing span),
   * so another writer cannot add payload data between them. Unreadable payloads
   * follow markTerminal's policy: update columns, leave the bytes alone.
   */
  async update(operation: PersistedOperation): Promise<void> {
    await this.createOrJoinTransaction(async () => {
      const current = await this.get(operation.id)
      if (!current) return
      // The reason for the cleanup job and the job commit together; a retry that leaves the
      // row pending schedules nothing (the run answers its own `again`).
      if (
        awaitsCleanup(operation.state, operation) &&
        !awaitsCleanup(current.state, current.operation)
      ) {
        await this.cleanupPending()
      }
      const { payload, ...columns } = rowFor(operation)
      if (current.operation) {
        await updateOperationWithPayload(this.db).run({
          ...columns,
          payload: JSON.stringify(
            mergePayload(JSON.parse(current.payload), JSON.parse(payload), Operation),
          ),
        })
      } else {
        await updateOperationColumns(this.db).run(columns)
      }
    })
  }

  /**
   * Stamp an outcome onto the COLUMNS and leave the payload exactly as found.
   *
   * The one case that needs it: a row this binary cannot parse, which is what a
   * successor server's operation looks like after a downgrade. Something has to
   * release the exclusion group, and rewriting bytes we could not read would
   * destroy the newer server's record of what actually happened. So the column
   * says the operation stopped and the payload keeps the writer's last word;
   * the columns are authoritative for scheduling, which is the same rule that
   * governs every other read here.
   */
  async markTerminal(id: string, state: string, at: number): Promise<void> {
    // THREE COLUMNS, and `payload` is not one of them — see above. A `set` names
    // exactly the columns it lists, so the bytes are left untouched rather than
    // rewritten with a value this binary may not have been able to read.
    await markOperationTerminal(this.db).run({ id, state, at })
  }

  async get(id: string): Promise<OperationRow | undefined> {
    const r = await operationById(this.db).get({ id })
    return r ? toRow(r) : undefined
  }

  /**
   * The single-flight query (P6): the one non-terminal operation in a group.
   *
   * Terminality is evaluated in TypeScript rather than as a SQL `NOT IN (…)`
   * list so that the set of terminal states has exactly one definition, in the
   * protocol package, shared with everything that renders one. The candidate
   * set is at most a handful of rows — history is swept to twenty.
   */
  async activeByGroup(group: string): Promise<OperationRow | undefined> {
    const rows = await operationsOfGroupNewestFirst(this.db).all({ group })
    return rows.map(toRow).find((row) => !isTerminalOperationState(row.state))
  }

  /**
   * Every live operation, newest first — what boot adoption sweeps (§3.4).
   *
   * Deliberately NOT "one per registered group": a kind this binary no longer
   * registers still has a row, and that row still holds its group. Finding it
   * is what lets adoption resolve it instead of leaving the group wedged by an
   * operation nothing will ever drive.
   */
  async active(): Promise<OperationRow[]> {
    const rows = await operationsNewestFirst(this.db).all()
    return rows.map(toRow).filter((row) => !isTerminalOperationState(row.state))
  }

  /** Terminal rows whose kind cleanup still needs an idempotent retry. */
  async pendingCleanup(): Promise<OperationRow[]> {
    const rows = await operationsByUpdate(this.db).all()
    return rows.map(toRow).filter((row) => awaitsCleanup(row.state, row.operation))
  }

  /** Newest first — what Settings → Updates lists (§3.7). */
  async history(
    kind?: string,
    limit: number = DEFAULT_OPERATION_HISTORY_LIMIT,
  ): Promise<OperationRow[]> {
    // The two arms stay two statements rather than one with a conditional
    // predicate: an absent `kind` means EVERY kind here, not a kind that is
    // null, and folding them would make that distinction a runtime accident.
    const rows =
      kind === undefined
        ? await recentOperations(this.db).all({ limit })
        : await recentOperationsOfKind(this.db).all({ kind, limit })
    return rows.map(toRow)
  }

  /** Durable consent comes only from a user-started, non-canceled update. */
  async approvedTarget(channel: UpdateChannel): Promise<UpdateTarget | undefined> {
    return (await this.approvalRows()).find((row) => row.operation?.details?.channel === channel)
      ?.operation?.details?.target as UpdateTarget | undefined
  }

  private async approvalRows(): Promise<OperationRow[]> {
    const rows = await operationsOfKindNewestFirst(this.db).all({ kind: 'update' })
    return rows.map(toRow).filter((row) => {
      const operation = row.operation
      const target = operation?.details?.target as UpdateTarget | undefined
      return (
        row.state !== 'canceled' &&
        operation?.createdBy === 'user' &&
        UpdateChannel.safeParse(operation.details?.channel).success &&
        typeof target?.version === 'string'
      )
    })
  }

  /**
   * Drops all but the newest `keep` FINISHED operations of a kind, and returns
   * how many went. Live operations are never counted and never swept: a
   * retention rule that could delete the row a running engine is driving would
   * turn a full history into a lost update.
   */
  async sweepRetention(kind: string, keep: number = DEFAULT_RETENTION): Promise<number> {
    // Two columns only: see `sweepCandidates`.
    const finished = (await sweepCandidates(this.db).all({ kind })).filter((r) =>
      isTerminalOperationState(r.state),
    )
    // KEEP THE NEWEST SETTLED APPROVAL PER CHANNEL. It is the cancel fallback for
    // any active update, so these few durable rows are exempt from history
    // retention. dev/mw added this protection; the merge took this method from
    // our side, which predates it, and dropped it -- so the fallback an active
    // update depends on was being swept away by ordinary retention.
    const protectedIds = new Set<string>()
    if (kind === 'update') {
      const channels = new Set<unknown>()
      for (const row of await this.approvalRows()) {
        const channel = row.operation?.details?.channel
        if (!isTerminalOperationState(row.state) || channels.has(channel)) continue
        channels.add(channel)
        protectedIds.add(row.id)
      }
    }
    const doomed = finished.slice(keep).filter((row) => !protectedIds.has(row.id))
    for (const row of doomed) {
      await deleteOperation(this.db).run({ id: row.id })
    }
    return doomed.length
  }
}

/**
 * The eight columns of a row, from the operation the engine stamped.
 *
 * NAMED RATHER THAN POSITIONAL. The tuple this replaces was shared by the
 * insert and the update, which took it and dropped its first element — so the
 * update's column list and the insert's were the same list minus one, expressed
 * as an offset. Named fields say that directly, and the update destructures the
 * key it matches on rather than counting past it.
 *
 * EVERY COLUMN IS SUPPLIED, which is why rule 43 cannot bite here: the original
 * INSERT named all eight, so there is no column the conversion newly binds. And
 * `operations` declares no DEFAULT on any of its eight (verified with
 * `pragma table_info` against the migrated table), so there is no default for an
 * explicit null to override even in principle. `workspace_id` is not one of the
 * eight: the store's workspace handle fills it (POD-6959 design 2.4).
 */
function rowFor(
  operation: PersistedOperation,
): Required<Omit<typeof operations.$inferInsert, 'workspaceId'>> {
  return {
    id: operation.id,
    kind: operation.kind,
    exclusionGroup: operation.exclusionGroup,
    state: operation.state,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    finishedAt: operation.finishedAt ?? null,
    payload: JSON.stringify(operation),
  }
}

/** Schema-owned keys may be cleared; keys outside the schema survive. Arrays
 * retain the incoming membership/order and match named children by stable id,
 * never by index (a removed step must not donate fields to its successor).
 * Open kind-specific details remain owned by their caller and are replaced.
 */
function mergePayload(stored: unknown, incoming: unknown, schema: z.ZodTypeAny): unknown {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return mergePayload(stored, incoming, schema.unwrap())
  }
  if (schema instanceof z.ZodArray && Array.isArray(stored) && Array.isArray(incoming)) {
    return incoming.map((value) => {
      const old =
        isObject(value) && typeof value.id === 'string'
          ? stored.find((entry) => isObject(entry) && entry.id === value.id)
          : undefined
      return mergePayload(old, value, schema.element)
    })
  }
  if (!(schema instanceof z.ZodObject) || !isObject(stored) || !isObject(incoming)) return incoming
  const shape: Record<string, z.ZodTypeAny> = schema.shape
  if (Object.keys(shape).length === 0) return incoming
  const result = { ...stored, ...incoming }
  for (const [key, child] of Object.entries(shape)) {
    if (Object.hasOwn(incoming, key)) result[key] = mergePayload(stored[key], incoming[key], child)
    else delete result[key]
  }
  return result
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
