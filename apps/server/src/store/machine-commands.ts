// workspace-scoped (POD-6959)
/**
 * Machine commands (POD-7688; ADR 15 D5): the `machine_commands` table and each machine's
 * numbers in `machine_command_heads`. Pure persistence; the lifecycle (creation rules, the
 * hand-over, reports, cancel, expiry, epochs) lives in `modules/machine-commands/`.
 *
 * STATE MOVES ARE GUARDED IN SQL: every move names the states it moves from in its `WHERE`, so
 * a repeated report, a late cancel or a second hand-over changes nothing. `after_seq IS NULL`
 * means "never handed over"; it is set once, by the hand-over.
 *
 * Nothing here is synced to client apps: an effect record, or the feature's natural record
 * (a message, a session row), keeps what the user sees. Declare the command's status as
 * `docs/agents/command-status.md` describes.
 */

import type { MachineId, UserId } from '@podium/model'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import type { machineCommandHeads, machineCommands } from '../migrations/schema'
import type { StoreTables, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'
import { throughIndex } from './index-hints'

type CommandSelect = typeof machineCommands.$inferSelect
type HeadsSelect = typeof machineCommandHeads.$inferSelect

/** The states a command has not ended in. */
export const OPEN_MACHINE_COMMAND_STATES = ['waiting', 'received', 'running'] as const

/** The states a command has ended in. */
export const ENDED_MACHINE_COMMAND_STATES = [
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'expired',
  'unknown',
] as const

/** One command as the server holds it. Times are epoch milliseconds. */
export interface MachineCommandRow {
  readonly id: string
  readonly machineId: MachineId
  readonly seq: number
  readonly kind: string
  readonly partition: string
  /** The body's JSON text, exactly as stored. */
  readonly bodyJson: string
  readonly onBehalfOf: UserId | null
  readonly startBy: number | null
  /** The condition's JSON text, or null. */
  readonly runIfJson: string | null
  readonly state: string
  readonly reason: string | null
  /** The result's JSON text, or null. */
  readonly resultJson: string | null
  readonly cancelRequested: boolean
  readonly filesClosed: boolean
  /** Null until the command is handed over. */
  readonly afterSeq: number | null
  readonly epoch: number | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly sentAt: number | null
  readonly endedAt: number | null
}

/** One machine's numbers. */
export interface MachineCommandHeads {
  readonly machineId: MachineId
  readonly epoch: number
  readonly lastSeq: number
  readonly offered: number
  readonly received: number
  readonly databaseId: string | null
}

/** What a new command is stored with. */
export interface NewMachineCommandRow {
  readonly id: string
  readonly machineId: MachineId
  readonly seq: number
  readonly kind: string
  readonly partition: string
  readonly bodyJson: string
  readonly onBehalfOf: UserId | null
  readonly startBy: number | null
  readonly runIfJson: string | null
  readonly now: number
}

/** How a command ends. */
export interface MachineCommandEnding {
  readonly state: string
  readonly reason: string | null
  readonly resultJson: string | null
  readonly now: number
}

const toRow = (r: CommandSelect): MachineCommandRow => ({
  id: r.id,
  machineId: r.machineId,
  seq: r.seq,
  kind: r.kind,
  partition: r.partitionKey,
  bodyJson: r.bodyJson,
  onBehalfOf: r.onBehalfOf,
  startBy: r.startBy,
  runIfJson: r.runIfJson,
  state: r.state,
  reason: r.reason,
  resultJson: r.resultJson,
  cancelRequested: r.cancelRequested,
  filesClosed: r.filesClosed,
  afterSeq: r.afterSeq,
  epoch: r.epoch,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  sentAt: r.sentAt,
  endedAt: r.endedAt,
})

const toHeads = (r: HeadsSelect): MachineCommandHeads => ({
  machineId: r.machineId,
  epoch: r.epoch,
  lastSeq: r.lastSeq,
  offered: r.offered,
  received: r.received,
  databaseId: r.databaseId,
})

const P = (name: string) => sql.placeholder(name)
const mc = (t: StoreTables) => t.machineCommands
const idIs = (t: StoreTables) => eq(mc(t).id, param(mc(t).id, 'id'))
const machineIs = (t: StoreTables) => eq(mc(t).machineId, param(mc(t).machineId, 'machineId'))
const open = (t: StoreTables) => inArray(mc(t).state, [...OPEN_MACHINE_COMMAND_STATES])
const handedOver = (t: StoreTables) => isNotNull(mc(t).afterSeq)
/** Waiting and never handed over. */
const unsent = (t: StoreTables) => and(eq(mc(t).state, 'waiting'), isNull(mc(t).afterSeq))
const headsMachineIs = (t: StoreTables) =>
  eq(t.machineCommandHeads.machineId, param(t.machineCommandHeads.machineId, 'machineId'))

const commandById = prepared((db, t) =>
  db
    .select()
    .from(mc(t))
    .where(inWorkspace(mc(t), idIs(t)))
    .prepare(),
)

const insertCommand = prepared((db, t) =>
  db
    .insert(mc(t))
    .values({
      workspaceId: WORKSPACE,
      id: P('id'),
      machineId: P('machineId'),
      seq: P('seq'),
      kind: P('kind'),
      partitionKey: P('partition'),
      bodyJson: P('bodyJson'),
      onBehalfOf: P('onBehalfOf'),
      startBy: P('startBy'),
      runIfJson: P('runIfJson'),
      state: 'waiting',
      createdAt: P('now'),
      updatedAt: P('now'),
    })
    .returning()
    .prepare(),
)

/** Raise a machine's last number by one and return it; the first command gets 1. */
const nextSeq = prepared((db, t) =>
  db
    .insert(t.machineCommandHeads)
    .values({
      workspaceId: WORKSPACE,
      machineId: P('machineId'),
      lastSeq: 1,
      updatedAt: P('now'),
    })
    .onConflictDoUpdate({
      target: [t.machineCommandHeads.workspaceId, t.machineCommandHeads.machineId],
      set: {
        lastSeq: sql`${t.machineCommandHeads.lastSeq} + 1`,
        updatedAt: P('now'),
      },
    })
    .returning({ lastSeq: t.machineCommandHeads.lastSeq })
    .prepare(),
)

const ensureHeads = prepared((db, t) =>
  db
    .insert(t.machineCommandHeads)
    .values({ workspaceId: WORKSPACE, machineId: P('machineId'), updatedAt: P('now') })
    .onConflictDoNothing({
      target: [t.machineCommandHeads.workspaceId, t.machineCommandHeads.machineId],
    })
    .prepare(),
)

const headsOf = prepared((db, t) =>
  db
    .select()
    .from(t.machineCommandHeads)
    .where(inWorkspace(t.machineCommandHeads, headsMachineIs(t)))
    .prepare(),
)

const writeHeads = prepared((db, t) =>
  db
    .update(t.machineCommandHeads)
    .set({
      epoch: P('epoch'),
      offered: P('offered'),
      received: P('received'),
      databaseId: P('databaseId'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(t.machineCommandHeads, headsMachineIs(t)))
    .prepare(),
)

/**
 * How many commands wait for a machine, and how many of those are in one partition: the two
 * backlogs a creation is checked against (POD-7907), in one statement over the machine's waiting
 * rows, read through `idx_machine_commands_machine_state` (workspace, machine, state) on both
 * engines: at most the machine's cap of rows, never the command history. Bare column names in
 * the select list, because on SQLite the FROM is an INDEXED BY clause; named, because Postgres
 * would name both expressions after their function (POD-7103).
 */
const waitingCounts = prepared((db, t) =>
  db
    .select({
      machine: sql<number>`count(*)`.mapWith(Number).as('machine'),
      partition:
        sql<number>`coalesce(sum(case when partition_key = ${param(mc(t).partitionKey, 'partition')} then 1 else 0 end), 0)`
          .mapWith(Number)
          .as('partition'),
    })
    .from(throughIndex(db, mc(t), 'idx_machine_commands_machine_state'))
    .where(inWorkspace(mc(t), machineIs(t), eq(mc(t).state, 'waiting')))
    .prepare(),
)

/** A machine's waiting commands above a number, in number order. */
const waitingAbove = prepared((db, t) =>
  db
    .select()
    .from(mc(t))
    .where(
      inWorkspace(
        mc(t),
        machineIs(t),
        eq(mc(t).state, 'waiting'),
        gt(mc(t).seq, param(mc(t).seq, 'above')),
      ),
    )
    .orderBy(asc(mc(t).seq))
    .limit(P('limit'))
    .prepare(),
)

const handOver = prepared((db, t) =>
  db
    .update(mc(t))
    .set({
      afterSeq: P('afterSeq'),
      epoch: P('epoch'),
      bodyJson: P('bodyJson'),
      sentAt: P('now'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(mc(t), idIs(t), unsent(t)))
    .returning()
    .prepare(),
)

/** End one command that was never handed over. */
const endUnsent = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: P('state'), reason: P('reason'), endedAt: P('now'), updatedAt: P('now') })
    .where(inWorkspace(mc(t), idIs(t), unsent(t)))
    .returning()
    .prepare(),
)

/** The machine's report of a start: only a handed-over command that has not started. */
const startReported = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: 'running', updatedAt: P('now') })
    .where(
      inWorkspace(
        mc(t),
        idIs(t),
        machineIs(t),
        handedOver(t),
        inArray(mc(t).state, ['waiting', 'received']),
      ),
    )
    .returning()
    .prepare(),
)

/** The machine's report of an end: only a handed-over command that has not ended. */
const endReported = prepared((db, t) =>
  db
    .update(mc(t))
    .set({
      state: P('state'),
      reason: P('reason'),
      resultJson: P('resultJson'),
      endedAt: P('now'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(mc(t), idIs(t), machineIs(t), handedOver(t), open(t)))
    .returning()
    .prepare(),
)

/** The daemon stated its mark: every handed-over waiting command at or below it is received. */
const receivedUpTo = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: 'received', updatedAt: P('now') })
    .where(
      inWorkspace(
        mc(t),
        machineIs(t),
        eq(mc(t).state, 'waiting'),
        handedOver(t),
        lte(mc(t).seq, param(mc(t).seq, 'mark')),
      ),
    )
    .prepare(),
)

/** Every handed-over command of a machine that has not ended becomes `unknown`. */
const endSentOfMachine = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: 'unknown', reason: P('reason'), endedAt: P('now'), updatedAt: P('now') })
    .where(inWorkspace(mc(t), machineIs(t), open(t), handedOver(t)))
    .returning()
    .prepare(),
)

/** Every never-handed-over command of a machine ends in `state`. */
const endUnsentOfMachine = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: P('state'), reason: P('reason'), endedAt: P('now'), updatedAt: P('now') })
    .where(inWorkspace(mc(t), machineIs(t), unsent(t)))
    .returning()
    .prepare(),
)

/** A machine's never-handed-over commands past `start_by` expire. */
const expireDueOfMachine = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: 'expired', reason: 'start-by-passed', endedAt: P('now'), updatedAt: P('now') })
    .where(
      inWorkspace(
        mc(t),
        machineIs(t),
        unsent(t),
        isNotNull(mc(t).startBy),
        lte(mc(t).startBy, param(mc(t).startBy, 'now')),
      ),
    )
    .returning()
    .prepare(),
)

/** The workspace's never-handed-over commands past `start_by`, a batch at a time. */
const expireDue = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ state: 'expired', reason: 'start-by-passed', endedAt: P('now'), updatedAt: P('now') })
    .where(
      inWorkspace(
        mc(t),
        inArray(
          mc(t).id,
          db
            // Bare column name: on SQLite the FROM is an INDEXED BY clause.
            .select({ id: sql<string>`id` })
            .from(throughIndex(db, mc(t), 'idx_machine_commands_state_start_by'))
            .where(
              inWorkspace(
                mc(t),
                eq(mc(t).state, 'waiting'),
                isNotNull(mc(t).startBy),
                lte(mc(t).startBy, param(mc(t).startBy, 'now')),
                isNull(mc(t).afterSeq),
              ),
            )
            .limit(P('limit')),
        ),
      ),
    )
    .returning()
    .prepare(),
)

/** Ended commands past the cutoff leave, a batch at a time. */
const purgeEnded = prepared((db, t) =>
  db
    .delete(mc(t))
    .where(
      inWorkspace(
        mc(t),
        inArray(
          mc(t).id,
          db
            .select({ id: sql<string>`id` })
            .from(throughIndex(db, mc(t), 'idx_machine_commands_state_ended'))
            .where(
              inWorkspace(
                mc(t),
                inArray(mc(t).state, [...ENDED_MACHINE_COMMAND_STATES]),
                lte(mc(t).endedAt, param(mc(t).endedAt, 'cutoff')),
              ),
            )
            .limit(P('limit')),
        ),
      ),
    )
    .returning({ id: mc(t).id })
    .prepare(),
)

/**
 * The earliest `start_by` of a never-handed-over waiting command: when the expiry job is next
 * due (POD-7291). The index's order after its equality columns is `start_by`.
 */
const nextStartBy = prepared((db, t) =>
  db
    .select({ startBy: sql<number>`start_by` })
    .from(throughIndex(db, mc(t), 'idx_machine_commands_state_start_by'))
    .where(
      inWorkspace(
        mc(t),
        eq(mc(t).state, 'waiting'),
        isNotNull(mc(t).startBy),
        isNull(mc(t).afterSeq),
      ),
    )
    .orderBy(sql`start_by`)
    .limit(1)
    .prepare(),
)

/**
 * The earliest `ended_at` of each ended state, one arm per state so each is a seek to the first
 * row of its index range: when the removal job is next due (POD-7291).
 */
const oldestEndedPerState = prepared((db, t) => {
  const arm = (state: string) =>
    db
      .select({ endedAt: sql<number | null>`MIN(${mc(t).endedAt})`.as('oldest_ended_at') })
      .from(mc(t))
      .where(inWorkspace(mc(t), eq(mc(t).state, state)))
  const [first, ...rest] = ENDED_MACHINE_COMMAND_STATES
  let union = arm(first).$dynamic()
  for (const state of rest) union = union.unionAll(arm(state)).$dynamic()
  return union.prepare()
})

const requestCancel = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ cancelRequested: true, updatedAt: P('now') })
    .where(inWorkspace(mc(t), idIs(t), open(t)))
    .returning()
    .prepare(),
)

/** Sleep checks only whether any command is waiting or running. */
const anyOpen = prepared((db, t) =>
  db
    .select({ present: sql<number>`1` })
    .from(throughIndex(db, mc(t), 'idx_machine_commands_machine_state'))
    .where(inWorkspace(mc(t), machineIs(t), open(t)))
    .limit(1)
    .prepare(),
)

/** A machine's commands of one kind that have not ended: each one's id, partition and body. */
const openOfKind = prepared((db, t) =>
  db
    .select({
      id: mc(t).id,
      partition: mc(t).partitionKey,
      bodyJson: mc(t).bodyJson,
      cancelRequested: mc(t).cancelRequested,
    })
    .from(mc(t))
    .where(inWorkspace(mc(t), machineIs(t), open(t), eq(mc(t).kind, param(mc(t).kind, 'kind'))))
    .prepare(),
)

/**
 * A machine's handed-over commands whose cancel was asked for and that the machine may still
 * run: those that have not ended, and those a person stopped waiting for (POD-8060: ended
 * `unknown` here, still held by the daemon until it reports).
 */
const cancelsOfMachine = prepared((db, t) =>
  db
    .select({ id: mc(t).id })
    .from(mc(t))
    .where(
      inWorkspace(
        mc(t),
        machineIs(t),
        inArray(mc(t).state, [...OPEN_MACHINE_COMMAND_STATES, 'unknown']),
        handedOver(t),
        eq(mc(t).cancelRequested, true),
      ),
    )
    .prepare(),
)

/**
 * Stop waiting for a handed-over command that has not ended (POD-8060): it ends `unknown` with
 * the reason, and its cancel is asked for, so the machine still hears it.
 */
const abandonSent = prepared((db, t) =>
  db
    .update(mc(t))
    .set({
      state: 'unknown',
      reason: P('reason'),
      cancelRequested: true,
      endedAt: P('now'),
      updatedAt: P('now'),
    })
    .where(inWorkspace(mc(t), idIs(t), open(t), handedOver(t)))
    .returning()
    .prepare(),
)

/**
 * The machine reported the end of a command the server had already ended (a person stopped
 * waiting for it): its cancel need not be sent again.
 */
const cancelSettled = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ cancelRequested: false, updatedAt: P('now') })
    .where(
      inWorkspace(
        mc(t),
        idIs(t),
        machineIs(t),
        handedOver(t),
        eq(mc(t).cancelRequested, true),
        inArray(mc(t).state, [...ENDED_MACHINE_COMMAND_STATES]),
      ),
    )
    .prepare(),
)

/** A body that held a person's text, emptied at the command's end (POD-8060, `scrubOnEnd`). */
const scrubBody = prepared((db, t) =>
  db
    .update(mc(t))
    .set({ bodyJson: '{}' })
    .where(inWorkspace(mc(t), idIs(t)))
    .prepare(),
)

/** One partition's commands of one kind (POD-7680: a session's `session.run` commands). */
const partitionKindIs = (t: StoreTables) =>
  and(
    eq(mc(t).partitionKey, param(mc(t).partitionKey, 'partition')),
    eq(mc(t).kind, param(mc(t).kind, 'kind')),
  )

/**
 * The commands of a kind in a partition that have not ended (POD-7907: a session's parks): a few
 * rows, read through the partition's key instead of every open command of the machine.
 */
const openAllOfKindInPartition = prepared((db, t) =>
  db
    .select({
      id: mc(t).id,
      machineId: mc(t).machineId,
      bodyJson: mc(t).bodyJson,
      cancelRequested: mc(t).cancelRequested,
    })
    .from(mc(t))
    .where(inWorkspace(mc(t), partitionKindIs(t), open(t)))
    .prepare(),
)

/**
 * The commands of a partition, of any kind, that wait on the server and were never handed over
 * (POD-8066: a deleted session's commands that are cancelled before its tombstone).
 */
const unsentInPartition = prepared((db, t) =>
  db
    .select({ id: mc(t).id, kind: mc(t).kind })
    .from(mc(t))
    .where(
      inWorkspace(mc(t), eq(mc(t).partitionKey, param(mc(t).partitionKey, 'partition')), unsent(t)),
    )
    .orderBy(mc(t).createdAt)
    .prepare(),
)

/** The newest command of a kind in a partition, whatever its state. */
const newestOfKindInPartition = prepared((db, t) =>
  db
    .select()
    .from(mc(t))
    .where(inWorkspace(mc(t), partitionKindIs(t)))
    .orderBy(desc(mc(t).createdAt))
    .limit(1)
    .prepare(),
)

/**
 * The commands of a kind in a partition whose id starts with a prefix, whatever their state
 * (POD-8062: one queued row's `session.deliver` tries, `deliver:<row>:<n>`). Read through the
 * partition's key; the prefix is a `LIKE` pattern with `\` escaping, compared in the column's own
 * order on both engines.
 */
const ofKindInPartitionWithIdPrefix = prepared((db, t) =>
  db
    .select()
    .from(mc(t))
    .where(
      inWorkspace(
        mc(t),
        partitionKindIs(t),
        sql`${mc(t).id} LIKE ${param(mc(t).id, 'pattern')} ESCAPE '\\'`,
      ),
    )
    .prepare(),
)

/** The newest command of a kind in a partition that has not ended. */
const openOfKindInPartition = prepared((db, t) =>
  db
    .select()
    .from(mc(t))
    .where(inWorkspace(mc(t), partitionKindIs(t), open(t)))
    .orderBy(desc(mc(t).createdAt))
    .limit(1)
    .prepare(),
)

export class MachineCommandsRepository {
  private readonly scope: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.scope = queries.db
  }

  private get db(): WorkspaceDb {
    return this.scope
  }

  async get(id: string): Promise<MachineCommandRow | undefined> {
    const row = await commandById(this.db).get({ id })
    return row ? toRow(row) : undefined
  }

  /** Raise the machine's last number and return the new one. */
  async nextSeq(machineId: MachineId, now: number): Promise<number> {
    const [row] = await nextSeq(this.db).all({ machineId, now })
    if (!row) throw new Error(`no command number was given out for machine ${machineId}`)
    return row.lastSeq
  }

  async insert(command: NewMachineCommandRow): Promise<MachineCommandRow> {
    const [row] = await insertCommand(this.db).all({ ...command })
    if (!row) throw new Error(`machine command ${command.id} was not stored`)
    return toRow(row)
  }

  /** The machine's numbers; a row of zeros is created when there is none. */
  async heads(machineId: MachineId, now: number): Promise<MachineCommandHeads> {
    await ensureHeads(this.db).run({ machineId, now })
    const row = await headsOf(this.db).get({ machineId })
    if (!row) throw new Error(`machine ${machineId} has no command numbers`)
    return toHeads(row)
  }

  async writeHeads(
    heads: Pick<MachineCommandHeads, 'machineId' | 'epoch' | 'offered' | 'received' | 'databaseId'>,
    now: number,
  ): Promise<void> {
    await writeHeads(this.db).run({
      machineId: heads.machineId,
      epoch: heads.epoch,
      offered: heads.offered,
      received: heads.received,
      databaseId: heads.databaseId,
      now,
    })
  }

  /** The machine's waiting commands, and those of them in `partition`. */
  async waitingCounts(
    machineId: MachineId,
    partition: string,
  ): Promise<{ machine: number; partition: number }> {
    const row = await waitingCounts(this.db).get({ machineId, partition })
    return { machine: row?.machine ?? 0, partition: row?.partition ?? 0 }
  }

  async waitingAbove(
    machineId: MachineId,
    above: number,
    limit: number,
  ): Promise<MachineCommandRow[]> {
    return (await waitingAbove(this.db).all({ machineId, above, limit })).map(toRow)
  }

  /** Record the first hand-over; false when the command was handed over or ended meanwhile. */
  async handOver(input: {
    id: string
    afterSeq: number
    epoch: number
    bodyJson: string
    now: number
  }): Promise<MachineCommandRow | undefined> {
    const [row] = await handOver(this.db).all(input)
    return row ? toRow(row) : undefined
  }

  /** End a command that was never handed over; `undefined` when it was, or has ended. */
  async endUnsent(
    id: string,
    ending: Omit<MachineCommandEnding, 'resultJson'>,
  ): Promise<MachineCommandRow | undefined> {
    const [row] = await endUnsent(this.db).all({
      id,
      state: ending.state,
      reason: ending.reason,
      now: ending.now,
    })
    return row ? toRow(row) : undefined
  }

  /** The start report moved the command to `running`: its row. `undefined`: it did not. */
  async startReported(
    id: string,
    machineId: MachineId,
    now: number,
  ): Promise<MachineCommandRow | undefined> {
    const [row] = await startReported(this.db).all({ id, machineId, now })
    return row ? toRow(row) : undefined
  }

  async endReported(
    id: string,
    machineId: MachineId,
    ending: MachineCommandEnding,
  ): Promise<MachineCommandRow | undefined> {
    const [row] = await endReported(this.db).all({ id, machineId, ...ending })
    return row ? toRow(row) : undefined
  }

  async receivedUpTo(machineId: MachineId, mark: number, now: number): Promise<void> {
    await receivedUpTo(this.db).run({ machineId, mark, now })
  }

  async endSentOfMachine(
    machineId: MachineId,
    reason: string,
    now: number,
  ): Promise<MachineCommandRow[]> {
    return (await endSentOfMachine(this.db).all({ machineId, reason, now })).map(toRow)
  }

  async endUnsentOfMachine(
    machineId: MachineId,
    state: string,
    reason: string,
    now: number,
  ): Promise<MachineCommandRow[]> {
    return (await endUnsentOfMachine(this.db).all({ machineId, state, reason, now })).map(toRow)
  }

  async expireDueOfMachine(machineId: MachineId, now: number): Promise<MachineCommandRow[]> {
    return (await expireDueOfMachine(this.db).all({ machineId, now })).map(toRow)
  }

  async expireDue(now: number, limit: number): Promise<MachineCommandRow[]> {
    return (await expireDue(this.db).all({ now, limit })).map(toRow)
  }

  /** Remove at most `limit` ended commands past `cutoff`; the ids removed. */
  async purgeEnded(cutoff: number, limit: number): Promise<string[]> {
    return (await purgeEnded(this.db).all({ cutoff, limit })).map((row) => row.id)
  }

  /** The earliest `start_by` among waiting commands never handed over; `undefined`: none. */
  async nextStartBy(): Promise<number | undefined> {
    const [row] = await nextStartBy(this.db).all()
    return row === undefined ? undefined : Number(row.startBy)
  }

  /** The earliest `ended_at` among ended commands; `undefined`: none. */
  async oldestEnded(): Promise<number | undefined> {
    const times = (await oldestEndedPerState(this.db).all())
      .map((row) => (row.endedAt === null ? undefined : Number(row.endedAt)))
      .filter((at): at is number => at !== undefined)
    return times.length === 0 ? undefined : Math.min(...times)
  }

  /** Note a cancel request on a command that has not ended; `undefined` when it has. */
  async requestCancel(id: string, now: number): Promise<MachineCommandRow | undefined> {
    const [row] = await requestCancel(this.db).all({ id, now })
    return row ? toRow(row) : undefined
  }

  async hasOpen(machineId: MachineId): Promise<boolean> {
    return (await anyOpen(this.db).get({ machineId })) !== undefined
  }

  /**
   * The commands of `kind` on the machine that have not ended (POD-7756: a session's parks), with
   * their body's JSON text (POD-7880: an access stop says what it is for) and whether their cancel
   * was asked for.
   */
  async openOfKind(
    machineId: MachineId,
    kind: string,
  ): Promise<{ id: string; partition: string; bodyJson: string; cancelRequested: boolean }[]> {
    return (await openOfKind(this.db).all({ machineId, kind })).map((row) => ({
      ...row,
      cancelRequested: Boolean(row.cancelRequested),
    }))
  }

  async cancelsOfMachine(machineId: MachineId): Promise<string[]> {
    return (await cancelsOfMachine(this.db).all({ machineId })).map((row) => row.id)
  }

  /** End a handed-over open command `unknown` and ask for its cancel; `undefined` when not. */
  async abandonSent(
    id: string,
    reason: string,
    now: number,
  ): Promise<MachineCommandRow | undefined> {
    const [row] = await abandonSent(this.db).all({ id, reason, now })
    return row ? toRow(row) : undefined
  }

  /** The machine reported an end the server already had: stop sending its cancel. */
  async cancelSettled(id: string, machineId: MachineId, now: number): Promise<void> {
    await cancelSettled(this.db).run({ id, machineId, now })
  }

  /** Replace the stored body by `{}`. */
  async scrubBody(id: string): Promise<void> {
    await scrubBody(this.db).run({ id })
  }

  /** The newest command of `kind` in `partition` that has not ended (POD-7680). */
  async openOfKindInPartition(
    partition: string,
    kind: string,
  ): Promise<MachineCommandRow | undefined> {
    const [row] = await openOfKindInPartition(this.db).all({ partition, kind })
    return row ? toRow(row) : undefined
  }

  /** The commands of `kind` in `partition` that have not ended, with their body (POD-7907). */
  async openAllOfKindInPartition(
    partition: string,
    kind: string,
  ): Promise<{ id: string; machineId: string; bodyJson: string; cancelRequested: boolean }[]> {
    return (await openAllOfKindInPartition(this.db).all({ partition, kind })).map((row) => ({
      ...row,
      cancelRequested: Boolean(row.cancelRequested),
    }))
  }

  /**
   * The commands of `kind` in `partition` whose id starts with `prefix`, whatever their state
   * (POD-8062): the tries of one queued row.
   */
  async ofKindInPartitionWithIdPrefix(
    partition: string,
    kind: string,
    prefix: string,
  ): Promise<MachineCommandRow[]> {
    const pattern = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    // SQLite's LIKE folds ASCII case: the exact test is here.
    return (await ofKindInPartitionWithIdPrefix(this.db).all({ partition, kind, pattern }))
      .filter((row) => row.id.startsWith(prefix))
      .map(toRow)
  }

  /**
   * The commands of `partition` that wait on the server and were never handed over, oldest
   * first, whatever their kind (POD-8066).
   */
  async unsentInPartition(partition: string): Promise<{ id: string; kind: string }[]> {
    return await unsentInPartition(this.db).all({ partition })
  }

  /** The newest command of `kind` in `partition`, whatever its state (POD-7680). */
  async newestOfKindInPartition(
    partition: string,
    kind: string,
  ): Promise<MachineCommandRow | undefined> {
    const [row] = await newestOfKindInPartition(this.db).all({ partition, kind })
    return row ? toRow(row) : undefined
  }
}
