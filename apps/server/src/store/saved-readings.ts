// workspace-scoped (POD-6959)
/**
 * SAVED READINGS (POD-8050): the last-known value of a live reading, one row per record, in a
 * typed table of its own outside the change log. Pure persistence: what a value is, when it is
 * live and how it is delivered belong to `modules/live-readings/`, the only caller.
 *
 * Each statement is the
 * table's own: a saved reading's columns are its declared saved schema, so a statement cannot be
 * shared across tables without losing the types. A second table adds its statements here.
 *
 * Nothing here is captured: the table is no record source, so a write is no `captureWrite`.
 */

import type {
  MachineId,
  SessionAgentStateSaved,
  SessionContextUseSaved,
  SessionId,
  SessionStatus,
  UserId,
} from '@podium/model'
import {
  type AnyColumn,
  and,
  eq,
  type GetColumnData,
  inArray,
  isNull,
  type SQL,
  sql,
} from 'drizzle-orm'
import { dialectOf } from './executor/dialect-prepared'
import type {
  StoreDrizzle,
  StoreTables,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  sameWorkspace,
  WORKSPACE,
} from './executor/sync-drizzle'
import { aliased } from './index-hints'
import { jobDatabaseNow as databaseNow } from './job-clock'

/** The saved value of `session.activity`: the declaration's saved schema, field for field. */
export interface SavedSessionActivity {
  readonly busy: boolean
  readonly active: boolean
  readonly lastInputAt: string | null
  readonly lastHumanInputAt: string | null
  readonly lastOutputAt: string | null
  readonly activityAt: string | null
  readonly submittedAt: string | null
  readonly personSubmittedAt: string | null
}

/** A saved row with what the reader needs to judge it. */
export type SavedSessionActivityRow = SavedSessionRow<SavedSessionActivity>
export type SavedSessionContextUseRow = SavedSessionRow<SessionContextUseSaved>
export type SavedSessionAgentStateRow = SavedSessionRow<SessionAgentStateSaved>

export interface SavedSessionRow<Value> {
  readonly sessionId: SessionId
  readonly value: Value
  /** The reporting machine's time of the value. */
  readonly observedAt: string
  /** The machine that reported it. */
  readonly machineId: MachineId
  /** The database's clock at the write, epoch milliseconds. */
  readonly savedAt: number
  /**
   * The session row as it stands, read in the same statement: `undefined` for a session that
   * no longer exists.
   */
  readonly session:
    | {
        readonly status: SessionStatus
        readonly machineId: MachineId
        readonly deleted: boolean
      }
    | undefined
  /**
   * The server process that holds the reporting machine's link now, by its `machine_links` row
   * (POD-8030): `undefined` when no process does. A row can outlive a killed holder until an
   * asker finds it stale; the reader trusts its own process's links over its own rows.
   */
  readonly linkHolder: string | undefined
}

const P = (name: string) => sql.placeholder(name)
const activity = (t: StoreTables) => t.sessionActivity
const contextUse = (t: StoreTables) => t.sessionContextUse
const agentState = (t: StoreTables) => t.sessionAgentState

/**
 * THE SAVE: one upsert that answers whether the row changed. A stored row is replaced when
 * another machine reported it (a move, a handoff) or when the new value is later
 * (`observed_at` is the reporting machine's time, which its daemon keeps strictly increasing per
 * value; ISO text in one canonical form compares as time on SQLite, and `timestamptz` on
 * Postgres). A replaced row gets the database's clock as `saved_at`. An older or repeated value
 * of the same machine writes nothing and returns no row.
 */
const save = prepared((db, t) =>
  db
    .insert(activity(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      busy: P('busy'),
      active: P('active'),
      lastInputAt: P('lastInputAt'),
      lastHumanInputAt: P('lastHumanInputAt'),
      lastOutputAt: P('lastOutputAt'),
      activityAt: P('activityAt'),
      submittedAt: P('submittedAt'),
      personSubmittedAt: P('personSubmittedAt'),
      observedAt: P('observedAt'),
      machineId: P('machineId'),
      savedAt: databaseNow(db),
    })
    .onConflictDoUpdate({
      target: [activity(t).workspaceId, activity(t).sessionId],
      set: {
        busy: sql`excluded.busy`,
        active: sql`excluded.active`,
        lastInputAt: sql`excluded.last_input_at`,
        lastHumanInputAt: sql`excluded.last_human_input_at`,
        lastOutputAt: sql`excluded.last_output_at`,
        activityAt: sql`excluded.activity_at`,
        submittedAt: sql`excluded.submitted_at`,
        personSubmittedAt: sql`excluded.person_submitted_at`,
        observedAt: sql`excluded.observed_at`,
        machineId: sql`excluded.machine_id`,
        savedAt: sql`excluded.saved_at`,
      },
      setWhere: sql`${activity(t).machineId} <> excluded.machine_id OR ${activity(t).observedAt} < excluded.observed_at`,
    })
    .returning({ sessionId: activity(t).sessionId })
    .prepare(),
)

/**
 * THE READ: the saved rows of these sessions with each session's row and the link holder of the
 * machine that reported the value (`machine_links`, POD-8030), in one statement. Left joins, so
 * the value of a hard-deleted session still reads (and the reader judges it), and a machine with
 * no link reads a null holder.
 */
const byIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: activity(t).sessionId,
      busy: activity(t).busy,
      active: activity(t).active,
      lastInputAt: activity(t).lastInputAt,
      lastHumanInputAt: activity(t).lastHumanInputAt,
      lastOutputAt: activity(t).lastOutputAt,
      activityAt: activity(t).activityAt,
      submittedAt: activity(t).submittedAt,
      personSubmittedAt: activity(t).personSubmittedAt,
      observedAt: activity(t).observedAt,
      machineId: activity(t).machineId,
      savedAt: activity(t).savedAt,
      // Aliased: the rows are keyed by column name, and `machine_id` is a column of both
      // tables. Unaliased, the session's column took the place of the saved row's and every
      // field after it moved by one.
      sessionStatus: sql<string | null>`${t.sessions.status}`.as('session_status'),
      sessionMachineId: sql<MachineId | null>`${t.sessions.machineId}`.as('session_machine_id'),
      sessionDeletedAt: sql<unknown>`${t.sessions.deletedAt}`.as('session_deleted_at'),
      linkHolder: sql<string | null>`${t.machineLinks.holder}`.as('link_holder'),
    })
    .from(activity(t))
    .leftJoin(
      t.sessions,
      and(sameWorkspace(t.sessions, activity(t)), eq(t.sessions.id, activity(t).sessionId)),
    )
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, activity(t)),
        eq(t.machineLinks.machineId, activity(t).machineId),
      ),
    )
    .where(inWorkspace(activity(t), inListOf(activity(t).sessionId, size)))
    .prepare(),
)

/** The feed reads only these fields. A server read also selects the request or error content. */
const agentLiveColumns = (t: StoreTables) => ({
  state: agentState(t).state,
  since: agentState(t).since,
  needKind: agentState(t).needKind,
  outcome: agentState(t).outcome,
  errorClass: agentState(t).errorClass,
  errorRetryable: agentState(t).errorRetryable,
  errorDetail: agentState(t).errorDetail,
  waitingAgents: agentState(t).waitingAgents,
  waitingCommands: agentState(t).waitingCommands,
  waitingTimers: agentState(t).waitingTimers,
  turnStartedAt: agentState(t).turnStartedAt,
  turnFinishedAt: agentState(t).turnFinishedAt,
  workingMsTotal: agentState(t).workingMsTotal,
})

/**
 * THE RUNNING SET WITH ITS ACTIVITY (POD-8049, POD-9449): every running session, the two
 * independently saved readings and the link of the machine it belongs to now. One statement,
 * driven by the session status index, with all three joins by primary key.
 */
const runningColumns = (t: StoreTables) => ({
  sessionId: t.sessions.id,
  sessionMachineId: t.sessions.machineId,
  busy: activity(t).busy,
  activityAt: activity(t).activityAt,
  ...agentLiveColumns(t),
  // Aliased like the read above: both saved readings have machine_id and saved_at.
  savedMachineId: sql<MachineId | null>`${activity(t).machineId}`.as('saved_machine_id'),
  savedAt: activity(t).savedAt,
  agentMachineId: sql<MachineId | null>`${agentState(t).machineId}`.as('agent_machine_id'),
  agentSavedAt: sql<number | null>`${agentState(t).savedAt}`.as('agent_saved_at'),
  linkHolder: sql<string | null>`${t.machineLinks.holder}`.as('link_holder'),
})

const runningFrom = (db: StoreDrizzle, t: StoreTables) =>
  db
    .select(runningColumns(t))
    .from(t.sessions)
    .leftJoin(
      activity(t),
      and(sameWorkspace(activity(t), t.sessions), eq(activity(t).sessionId, t.sessions.id)),
    )
    .leftJoin(
      agentState(t),
      and(sameWorkspace(agentState(t), t.sessions), eq(agentState(t).sessionId, t.sessions.id)),
    )
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, t.sessions),
        eq(t.machineLinks.machineId, t.sessions.machineId),
      ),
    )

const running = (t: StoreTables) => [
  inArray(t.sessions.status, ['starting', 'live']),
  isNull(t.sessions.deletedAt),
]

const runningAll = prepared((db, t) =>
  runningFrom(db, t)
    .where(inWorkspace(t.sessions, ...running(t)))
    .prepare(),
)

const runningByIds = preparedFamily((db, t, size: number) =>
  runningFrom(db, t)
    .where(inWorkspace(t.sessions, inListOf(t.sessions.id, size), ...running(t)))
    .prepare(),
)

/** The hard delete of a session takes its saved readings (`purgeSession`). */
const deleteOfSession = prepared((db, t) =>
  db
    .delete(activity(t))
    .where(inWorkspace(activity(t), eq(activity(t).sessionId, param(activity(t).sessionId, 'id'))))
    .prepare(),
)

const saveContext = prepared((db, t) =>
  db
    .insert(contextUse(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      usedTokens: P('usedTokens'),
      capacityTokens: P('capacityTokens'),
      percent: P('percent'),
      measuredAt: P('measuredAt'),
      observedAt: P('observedAt'),
      machineId: P('machineId'),
      savedAt: databaseNow(db),
    })
    .onConflictDoUpdate({
      target: [contextUse(t).workspaceId, contextUse(t).sessionId],
      set: {
        usedTokens: sql`excluded.used_tokens`,
        capacityTokens: sql`excluded.capacity_tokens`,
        percent: sql`excluded.percent`,
        measuredAt: sql`excluded.measured_at`,
        observedAt: sql`excluded.observed_at`,
        machineId: sql`excluded.machine_id`,
        savedAt: sql`excluded.saved_at`,
      },
      setWhere: sql`${contextUse(t).machineId} <> excluded.machine_id OR ${contextUse(t).observedAt} < excluded.observed_at`,
    })
    .returning({ sessionId: contextUse(t).sessionId })
    .prepare(),
)

const contextByIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: contextUse(t).sessionId,
      usedTokens: contextUse(t).usedTokens,
      capacityTokens: contextUse(t).capacityTokens,
      percent: contextUse(t).percent,
      measuredAt: contextUse(t).measuredAt,
      observedAt: contextUse(t).observedAt,
      machineId: contextUse(t).machineId,
      savedAt: contextUse(t).savedAt,
      // Aliased: the rows are keyed by column name, and `machine_id` is a column of both
      // tables. Unaliased, the session's column took the place of the saved row's and every
      // field after it moved by one.
      sessionStatus: sql<string | null>`${t.sessions.status}`.as('session_status'),
      sessionMachineId: sql<MachineId | null>`${t.sessions.machineId}`.as('session_machine_id'),
      sessionDeletedAt: sql<unknown>`${t.sessions.deletedAt}`.as('session_deleted_at'),
      linkHolder: sql<string | null>`${t.machineLinks.holder}`.as('link_holder'),
    })
    .from(contextUse(t))
    .leftJoin(
      t.sessions,
      and(sameWorkspace(t.sessions, contextUse(t)), eq(t.sessions.id, contextUse(t).sessionId)),
    )
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, contextUse(t)),
        eq(t.machineLinks.machineId, contextUse(t).machineId),
      ),
    )
    .where(inWorkspace(contextUse(t), inListOf(contextUse(t).sessionId, size)))
    .prepare(),
)

const deleteContextOfSession = prepared((db, t) =>
  db
    .delete(contextUse(t))
    .where(
      inWorkspace(contextUse(t), eq(contextUse(t).sessionId, param(contextUse(t).sessionId, 'id'))),
    )
    .prepare(),
)

/**
 * As {@link save}, with one difference: the time of the last finished turn stays when the report
 * names none. A machine that takes a session over does not know the turns before it.
 */
const saveAgentState = prepared((db, t) =>
  db
    .insert(agentState(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      state: P('state'),
      since: P('since'),
      needKind: P('needKind'),
      outcome: P('outcome'),
      errorClass: P('errorClass'),
      errorRetryable: P('errorRetryable'),
      errorDetail: P('errorDetail'),
      waitingAgents: P('waitingAgents'),
      waitingCommands: P('waitingCommands'),
      waitingTimers: P('waitingTimers'),
      turnStartedAt: P('turnStartedAt'),
      turnFinishedAt: P('turnFinishedAt'),
      workingMsTotal: P('workingMsTotal'),
      contentJson: P('contentJson'),
      observedAt: P('observedAt'),
      machineId: P('machineId'),
      savedAt: databaseNow(db),
    })
    .onConflictDoUpdate({
      target: [agentState(t).workspaceId, agentState(t).sessionId],
      set: {
        state: sql`excluded.state`,
        since: sql`excluded.since`,
        needKind: sql`excluded.need_kind`,
        outcome: sql`excluded.outcome`,
        errorClass: sql`excluded.error_class`,
        errorRetryable: sql`excluded.error_retryable`,
        errorDetail: sql`excluded.error_detail`,
        waitingAgents: sql`excluded.waiting_agents`,
        waitingCommands: sql`excluded.waiting_commands`,
        waitingTimers: sql`excluded.waiting_timers`,
        turnStartedAt: sql`excluded.turn_started_at`,
        turnFinishedAt: sql`COALESCE(excluded.turn_finished_at, ${agentState(t).turnFinishedAt})`,
        workingMsTotal: sql`excluded.working_ms_total`,
        contentJson: sql`excluded.content_json`,
        observedAt: sql`excluded.observed_at`,
        machineId: sql`excluded.machine_id`,
        savedAt: sql`excluded.saved_at`,
      },
      setWhere: sql`${agentState(t).machineId} <> excluded.machine_id OR ${agentState(t).observedAt} < excluded.observed_at`,
    })
    .returning({ sessionId: agentState(t).sessionId })
    .prepare(),
)

/** Before every machine's clock: any report is later. */
const NEVER_OBSERVED = new Date(0).toISOString()

/**
 * A START: nothing is known of what the agent does. The turn times and the working time stay. So
 * does `observed_at` on the machine that reported the row, because it is that machine's clock: its
 * next value is later, and an earlier one is still refused.
 */
const startState = prepared((db, t) =>
  db
    .insert(agentState(t))
    .values({
      workspaceId: WORKSPACE,
      sessionId: P('sessionId'),
      state: 'unknown',
      since: P('since'),
      waitingAgents: 0,
      waitingCommands: 0,
      waitingTimers: 0,
      observedAt: NEVER_OBSERVED,
      machineId: P('machineId'),
      savedAt: databaseNow(db),
    })
    .onConflictDoUpdate({
      target: [agentState(t).workspaceId, agentState(t).sessionId],
      set: {
        state: sql`excluded.state`,
        since: sql`excluded.since`,
        needKind: null,
        outcome: null,
        errorClass: null,
        errorRetryable: null,
        errorDetail: null,
        waitingAgents: 0,
        waitingCommands: 0,
        waitingTimers: 0,
        contentJson: null,
        observedAt: sql`CASE WHEN ${agentState(t).machineId} = excluded.machine_id THEN ${agentState(t).observedAt} ELSE excluded.observed_at END`,
        machineId: sql`excluded.machine_id`,
        savedAt: sql`excluded.saved_at`,
      },
    })
    .prepare(),
)

/**
 * Set a session's agent state to `unknown` for a start on `machineId`, in the transaction that
 * writes `starting` (`SessionsRepository`, the only caller).
 */
export async function startAgentState(
  db: WorkspaceDb,
  sessionId: SessionId,
  machineId: MachineId,
): Promise<void> {
  await startState(db).run({ sessionId, machineId, since: new Date().toISOString() })
}

const agentStateColumns = (t: StoreTables) => ({
  ...agentLiveColumns(t),
  contentJson: agentState(t).contentJson,
})

const agentStateByIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: agentState(t).sessionId,
      ...agentStateColumns(t),
      observedAt: agentState(t).observedAt,
      machineId: agentState(t).machineId,
      savedAt: agentState(t).savedAt,
      // Aliased as in {@link byIds}.
      sessionStatus: sql<string | null>`${t.sessions.status}`.as('session_status'),
      sessionMachineId: sql<MachineId | null>`${t.sessions.machineId}`.as('session_machine_id'),
      sessionDeletedAt: sql<unknown>`${t.sessions.deletedAt}`.as('session_deleted_at'),
      linkHolder: sql<string | null>`${t.machineLinks.holder}`.as('link_holder'),
    })
    .from(agentState(t))
    .leftJoin(
      t.sessions,
      and(sameWorkspace(t.sessions, agentState(t)), eq(t.sessions.id, agentState(t).sessionId)),
    )
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, agentState(t)),
        eq(t.machineLinks.machineId, agentState(t).machineId),
      ),
    )
    .where(inWorkspace(agentState(t), inListOf(agentState(t).sessionId, size)))
    .prepare(),
)

/**
 * THE PRESENT OF SESSIONS, RUNNING OR NOT (POD-9448): each session's row with its saved agent
 * state, its activity time, its context use and the link of the machine it is on, in one
 * statement. Only that machine's link counts: a reading of another one is never live. A tombstone
 * reads no row.
 */
const presentByIds = preparedFamily((db, t, size: number) =>
  db
    .select({
      sessionId: t.sessions.id,
      status: t.sessions.status,
      createdAt: t.sessions.createdAt,
      ownerUserId: t.sessions.ownerUserId,
      ...agentStateColumns(t),
      // Aliased: `machine_id` is a column of three of the tables.
      sessionMachineId: sql<MachineId>`${t.sessions.machineId}`.as('session_machine_id'),
      savedMachineId: sql<MachineId | null>`${agentState(t).machineId}`.as('saved_machine_id'),
      activityAt: activity(t).activityAt,
      usedTokens: contextUse(t).usedTokens,
      capacityTokens: contextUse(t).capacityTokens,
      percent: contextUse(t).percent,
      measuredAt: contextUse(t).measuredAt,
      contextObservedAt: sql<string | null>`${contextUse(t).observedAt}`
        .mapWith(contextUse(t).observedAt)
        .as('context_observed_at'),
      contextMachineId: sql<MachineId | null>`${contextUse(t).machineId}`.as('context_machine_id'),
      linkHolder: sql<string | null>`${t.machineLinks.holder}`.as('link_holder'),
    })
    .from(t.sessions)
    .leftJoin(
      agentState(t),
      and(sameWorkspace(agentState(t), t.sessions), eq(agentState(t).sessionId, t.sessions.id)),
    )
    .leftJoin(
      activity(t),
      and(sameWorkspace(activity(t), t.sessions), eq(activity(t).sessionId, t.sessions.id)),
    )
    .leftJoin(
      contextUse(t),
      and(sameWorkspace(contextUse(t), t.sessions), eq(contextUse(t).sessionId, t.sessions.id)),
    )
    .leftJoin(
      t.machineLinks,
      and(
        sameWorkspace(t.machineLinks, t.sessions),
        eq(t.machineLinks.machineId, t.sessions.machineId),
      ),
    )
    .where(inWorkspace(t.sessions, inListOf(t.sessions.id, size), isNull(t.sessions.deletedAt)))
    .prepare(),
)

/**
 * {@link presentByIds}'s agent state and activity joined to a listing of sessions, so a listing that
 * needs them costs no statement more ({@link SessionsRepository.seatFacts}). For a FROM that names
 * its index, which takes no drizzle join: `from` goes behind the sessions table, and every column is
 * aliased, because the three tables share names.
 */
export const joinedPresent = (db: StoreDrizzle, t: StoreTables) => {
  const agent = agentState(t)
  const at = activity(t)
  const s = t.sessions
  // With a few ids or resume keys Postgres can sort the sessions and walk every reading
  // in the workspace. Keep one primary-key probe per selected session. The pair is unique,
  // so LIMIT 1 keeps the lookup correlated without discarding any matching row.
  const join = (table: typeof agent | typeof at, columns: AnyColumn[]) => {
    const key = sql`${sameWorkspace(table, s)} AND ${table.sessionId} = ${s.id}`
    return dialectOf(db) === 'pg'
      ? sql` LEFT JOIN LATERAL (SELECT ${sql.join(columns, sql`, `)} FROM ${table} WHERE ${key} LIMIT 1) AS ${table} ON true`
      : sql` LEFT JOIN ${table} ON ${key}`
  }
  // Nullable as behind any left join.
  const saved = <C extends AnyColumn>(column: C): SQL.Aliased<GetColumnData<C> | null> =>
    aliased(column, `agent_${column.name}`)
  return {
    from: sql`${join(agent, [...Object.values(agentStateColumns(t)), agent.machineId])}${join(at, [at.activityAt])}`,
    columns: {
      state: saved(agent.state),
      since: saved(agent.since),
      needKind: saved(agent.needKind),
      outcome: saved(agent.outcome),
      errorClass: saved(agent.errorClass),
      errorRetryable: saved(agent.errorRetryable),
      errorDetail: saved(agent.errorDetail),
      waitingAgents: saved(agent.waitingAgents),
      waitingCommands: saved(agent.waitingCommands),
      waitingTimers: saved(agent.waitingTimers),
      turnStartedAt: saved(agent.turnStartedAt),
      turnFinishedAt: saved(agent.turnFinishedAt),
      workingMsTotal: saved(agent.workingMsTotal),
      contentJson: saved(agent.contentJson),
      savedMachineId: saved(agent.machineId),
      activityAt: aliased(at.activityAt, 'present_activity_at'),
    },
  }
}

/** The saved agent state of a row of {@link joinedPresent}. */
export function savedStateOf(
  row: AgentStateColumns & { readonly savedMachineId: MachineId | null },
): SessionPresentRow['saved'] {
  const value = agentStateOf(row)
  return value && row.savedMachineId !== null ? { value, machineId: row.savedMachineId } : undefined
}

/**
 * WHAT A STOP READS (POD-9451): the session's status and final values as they stand, with what its
 * machine last reported of its activity and of its agent, in one statement.
 */
const finalReadings = prepared((db, t) =>
  db
    .select({
      status: t.sessions.status,
      createdAt: t.sessions.createdAt,
      handoffTargetMachineId: t.sessions.handoffTargetMachineId,
      finalActivityAt: t.sessions.finalActivityAt,
      finalTurnFinishedAt: t.sessions.finalTurnFinishedAt,
      finalStateJson: t.sessions.finalStateJson,
      ...agentStateColumns(t),
      activityAt: activity(t).activityAt,
    })
    .from(t.sessions)
    .leftJoin(
      agentState(t),
      and(sameWorkspace(agentState(t), t.sessions), eq(agentState(t).sessionId, t.sessions.id)),
    )
    .leftJoin(
      activity(t),
      and(sameWorkspace(activity(t), t.sessions), eq(activity(t).sessionId, t.sessions.id)),
    )
    .where(
      inWorkspace(
        t.sessions,
        eq(t.sessions.id, param(t.sessions.id, 'id')),
        isNull(t.sessions.deletedAt),
      ),
    )
    .prepare(),
)

/**
 * {@link finalReadings} of one session, in the caller's transaction (`SessionsRepository`, the only
 * caller). Undefined for a session that is gone or a tombstone.
 */
export async function finalReadingsOf(db: WorkspaceDb, sessionId: SessionId) {
  const [row] = await finalReadings(db).all({ id: sessionId })
  if (!row) return undefined
  const { status, createdAt, handoffTargetMachineId, activityAt } = row
  const { finalActivityAt, finalTurnFinishedAt, finalStateJson } = row
  return {
    status: status as SessionStatus,
    handoffTargetMachineId,
    final: { finalActivityAt: finalActivityAt ?? createdAt, finalTurnFinishedAt, finalStateJson },
    reported: { activityAt, state: agentStateOf(row) },
  }
}

/**
 * A condition on a `sessions` row of a listing (POD-9451): it runs and its agent is blocked or has
 * failed, as the machine it is on last reported. The other half of `sessions.asks_user`, which
 * says so of a stopped one.
 */
export const runningAgentAsks = (t: StoreTables): SQL =>
  sql`(NOT ${t.sessions.archived} AND ${t.sessions.status} IN ('starting', 'live') AND EXISTS (SELECT 1 FROM ${agentState(t)} WHERE ${sameWorkspace(agentState(t), t.sessions)} AND ${agentState(t).sessionId} = ${t.sessions.id} AND ${agentState(t).machineId} = ${t.sessions.machineId} AND ${agentState(t).state} IN ('blocked', 'error')))`

/** The last finished turn of a `sessions` row, as its machine last reported it, is after `at`. */
export const turnFinishedAfter = (t: StoreTables, at: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${agentState(t)} WHERE ${sameWorkspace(agentState(t), t.sessions)} AND ${agentState(t).sessionId} = ${t.sessions.id} AND ${agentState(t).turnFinishedAt} > ${at})`

/** The last activity of a `sessions` row: what its machine last reported, else its final value. */
export const lastActivityOf = (t: StoreTables, later: SQL): SQL =>
  sql`${later}(coalesce(${t.sessions.finalActivityAt}, ${t.sessions.createdAt}), coalesce((SELECT ${activity(t).activityAt} FROM ${activity(t)} WHERE ${sameWorkspace(activity(t), t.sessions)} AND ${activity(t).sessionId} = ${t.sessions.id}), ${t.sessions.createdAt}))`

const deleteAgentStateOfSession = prepared((db, t) =>
  db
    .delete(agentState(t))
    .where(
      inWorkspace(agentState(t), eq(agentState(t).sessionId, param(agentState(t).sessionId, 'id'))),
    )
    .prepare(),
)

/** Remove a session's saved readings, in the caller's transaction (`purgeSession`). */
export async function deleteSavedReadingsOfSession(
  db: WorkspaceDb,
  sessionId: SessionId,
): Promise<void> {
  await deleteOfSession(db).run({ id: sessionId })
  await deleteContextOfSession(db).run({ id: sessionId })
  await deleteAgentStateOfSession(db).run({ id: sessionId })
}

/** One row of {@link byIds}, as either engine returns it. */
interface ByIdsRow {
  readonly sessionId: SessionId
  readonly busy: boolean | number
  readonly active: boolean | number
  readonly lastInputAt: string | null
  readonly lastHumanInputAt: string | null
  readonly lastOutputAt: string | null
  readonly activityAt: string | null
  readonly submittedAt: string | null
  readonly personSubmittedAt: string | null
  readonly observedAt: string
  readonly machineId: MachineId
  readonly savedAt: number | string
  readonly sessionStatus: string | null
  readonly sessionMachineId: MachineId | null
  readonly sessionDeletedAt: unknown
  readonly linkHolder: string | null
}

const rowOf = (r: ByIdsRow): SavedSessionActivityRow => ({
  sessionId: r.sessionId,
  value: {
    busy: Boolean(r.busy),
    active: Boolean(r.active),
    lastInputAt: r.lastInputAt,
    lastHumanInputAt: r.lastHumanInputAt,
    lastOutputAt: r.lastOutputAt,
    activityAt: r.activityAt,
    submittedAt: r.submittedAt,
    personSubmittedAt: r.personSubmittedAt,
  },
  ...metadataOf(r),
})

const metadataOf = (r: Omit<ByIdsRow, keyof SavedSessionActivity>) => ({
  observedAt: r.observedAt,
  machineId: r.machineId,
  savedAt: Number(r.savedAt),
  session:
    r.sessionStatus === null || r.sessionMachineId === null
      ? undefined
      : {
          status: r.sessionStatus as SessionStatus,
          machineId: r.sessionMachineId,
          deleted: r.sessionDeletedAt !== null && r.sessionDeletedAt !== undefined,
        },
  linkHolder: r.linkHolder ?? undefined,
})

/** The columns of {@link agentStateColumns}, all null where a left join found no row. */
type AgentStateColumns = { [K in keyof SessionAgentStateSaved]: SessionAgentStateSaved[K] | null }

const agentStateOf = (r: AgentStateColumns): SessionAgentStateSaved | undefined =>
  r.state === null || r.since === null
    ? undefined
    : {
        state: r.state,
        since: r.since,
        needKind: r.needKind,
        outcome: r.outcome,
        errorClass: r.errorClass,
        errorRetryable: r.errorRetryable === null ? null : Boolean(r.errorRetryable),
        errorDetail: r.errorDetail,
        waitingAgents: r.waitingAgents ?? 0,
        waitingCommands: r.waitingCommands ?? 0,
        waitingTimers: r.waitingTimers ?? 0,
        turnStartedAt: r.turnStartedAt,
        turnFinishedAt: r.turnFinishedAt,
        workingMsTotal: r.workingMsTotal,
        contentJson: r.contentJson,
      }

/** One session's present, as {@link SavedReadingsRepository.sessionsPresent} reads it. */
export interface SessionPresentRow {
  readonly sessionId: SessionId
  readonly status: SessionStatus
  /** The machine the session belongs to now. */
  readonly machineId: MachineId
  readonly createdAt: string
  readonly ownerUserId: UserId | null
  readonly activityAt: string | null
  /** Its saved agent state; undefined before the first start or report. */
  readonly saved:
    | {
        readonly value: SessionAgentStateSaved
        readonly machineId: MachineId
      }
    | undefined
  /** Its saved context use; undefined before the first measurement. */
  readonly contextUse:
    | {
        readonly value: SessionContextUseSaved
        readonly machineId: MachineId
        readonly observedAt: string
      }
    | undefined
  /** The holder of the link of the machine the session belongs to. */
  readonly linkHolder: string | undefined
}

interface RunningReading<Value> {
  readonly value: Value
  readonly machineId: MachineId
  /** The database's clock at the write, epoch milliseconds. */
  readonly savedAt: number
}

/** One running session with the two readings that supply the activity feed. */
export interface RunningSessionActivityRow {
  readonly sessionId: SessionId
  /** The machine the session runs on. */
  readonly machineId: MachineId
  readonly linkHolder: string | undefined
  readonly activity: RunningReading<Pick<SavedSessionActivity, 'busy' | 'activityAt'>> | undefined
  readonly agent: RunningReading<SessionAgentStateSaved> | undefined
}

interface RunningRow extends Omit<AgentStateColumns, 'contentJson'> {
  readonly sessionId: SessionId
  readonly sessionMachineId: MachineId
  readonly busy: boolean | number | null
  readonly activityAt: string | null
  readonly savedMachineId: MachineId | null
  readonly savedAt: number | string | null
  readonly agentMachineId: MachineId | null
  readonly agentSavedAt: number | string | null
  readonly linkHolder: string | null
}

const runningRowOf = (r: RunningRow): RunningSessionActivityRow => {
  const value = agentStateOf({ ...r, contentJson: null })
  return {
    sessionId: r.sessionId,
    machineId: r.sessionMachineId,
    linkHolder: r.linkHolder ?? undefined,
    activity:
      r.savedMachineId === null || r.savedAt === null
        ? undefined
        : {
            value: { busy: Boolean(r.busy), activityAt: r.activityAt },
            machineId: r.savedMachineId,
            savedAt: Number(r.savedAt),
          },
    agent:
      !value || r.agentMachineId === null || r.agentSavedAt === null
        ? undefined
        : { value, machineId: r.agentMachineId, savedAt: Number(r.agentSavedAt) },
  }
}

/** The saved-readings tables of one workspace. Reached only from `modules/live-readings/`. */
export class SavedReadingsRepository {
  private readonly db: WorkspaceDb

  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /**
   * Save a session's activity as `machineId` observed it at `observedAt`. True when the row was
   * written (new, newer, or another machine's); false when it held a value as new or newer.
   */
  async saveSessionActivity(
    sessionId: SessionId,
    value: SavedSessionActivity,
    observedAt: string,
    machineId: MachineId,
  ): Promise<boolean> {
    const rows = await save(this.db).all({
      sessionId,
      busy: value.busy,
      active: value.active,
      lastInputAt: value.lastInputAt,
      lastHumanInputAt: value.lastHumanInputAt,
      lastOutputAt: value.lastOutputAt,
      activityAt: value.activityAt,
      submittedAt: value.submittedAt,
      personSubmittedAt: value.personSubmittedAt,
      observedAt,
      machineId,
    })
    return rows.length > 0
  }

  /** The saved activity of these sessions that have one, with their session rows. */
  async sessionActivities(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, SavedSessionActivityRow>> {
    const out = new Map<SessionId, SavedSessionActivityRow>()
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += MAX_IDS) {
      const chunk = unique.slice(at, at + MAX_IDS)
      const size = inListSize(chunk.length)
      for (const row of await byIds(this.db, size).all(inListValues(chunk, size))) {
        out.set(row.sessionId, rowOf(row))
      }
    }
    return out
  }

  /**
   * The running sessions (`starting` or `live`, not deleted) with their saved activity, in one
   * statement: every one of the workspace, or only these ids (an id that does not run reads
   * nothing). The activity feed's one read.
   */
  async runningSessionActivities(
    sessionIds?: readonly SessionId[],
  ): Promise<RunningSessionActivityRow[]> {
    if (sessionIds === undefined) return (await runningAll(this.db).all()).map(runningRowOf)
    const out: RunningSessionActivityRow[] = []
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += MAX_IDS) {
      const chunk = unique.slice(at, at + MAX_IDS)
      const size = inListSize(chunk.length)
      for (const row of await runningByIds(this.db, size).all(inListValues(chunk, size))) {
        out.push(runningRowOf(row))
      }
    }
    return out
  }

  /** Save a real context measurement; lower values after compaction still replace older ones. */
  async saveSessionContextUse(
    sessionId: SessionId,
    value: SessionContextUseSaved,
    observedAt: string,
    machineId: MachineId,
  ): Promise<boolean> {
    return (
      (await saveContext(this.db).all({ sessionId, ...value, observedAt, machineId })).length > 0
    )
  }

  /** Save an agent state; the answer is as {@link saveSessionActivity}'s. */
  async saveSessionAgentState(
    sessionId: SessionId,
    value: SessionAgentStateSaved,
    observedAt: string,
    machineId: MachineId,
  ): Promise<boolean> {
    return (
      (await saveAgentState(this.db).all({ sessionId, ...value, observedAt, machineId })).length > 0
    )
  }

  async sessionAgentStates(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, SavedSessionAgentStateRow>> {
    const out = new Map<SessionId, SavedSessionAgentStateRow>()
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += MAX_IDS) {
      const chunk = unique.slice(at, at + MAX_IDS)
      const size = inListSize(chunk.length)
      for (const row of await agentStateByIds(this.db, size).all(inListValues(chunk, size))) {
        const value = agentStateOf(row)
        if (value) out.set(row.sessionId, { sessionId: row.sessionId, value, ...metadataOf(row) })
      }
    }
    return out
  }

  /** The present of these sessions, tombstones left out, in one statement. */
  async sessionsPresent(sessionIds: readonly SessionId[]): Promise<SessionPresentRow[]> {
    const out: SessionPresentRow[] = []
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += MAX_IDS) {
      const chunk = unique.slice(at, at + MAX_IDS)
      const size = inListSize(chunk.length)
      for (const row of await presentByIds(this.db, size).all(inListValues(chunk, size))) {
        out.push({
          sessionId: row.sessionId,
          status: row.status as SessionStatus,
          machineId: row.sessionMachineId,
          createdAt: row.createdAt,
          ownerUserId: row.ownerUserId ?? null,
          activityAt: row.activityAt,
          saved: savedStateOf(row),
          contextUse:
            row.contextMachineId === null ||
            row.contextObservedAt === null ||
            row.usedTokens === null ||
            row.capacityTokens === null ||
            row.percent === null ||
            row.measuredAt === null
              ? undefined
              : {
                  value: {
                    usedTokens: row.usedTokens,
                    capacityTokens: row.capacityTokens,
                    percent: row.percent,
                    measuredAt: row.measuredAt,
                  },
                  machineId: row.contextMachineId,
                  observedAt: row.contextObservedAt,
                },
          linkHolder: row.linkHolder ?? undefined,
        })
      }
    }
    return out
  }

  async sessionContextUses(
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, SavedSessionContextUseRow>> {
    const out = new Map<SessionId, SavedSessionContextUseRow>()
    const unique = [...new Set(sessionIds)]
    for (let at = 0; at < unique.length; at += MAX_IDS) {
      const chunk = unique.slice(at, at + MAX_IDS)
      const size = inListSize(chunk.length)
      for (const row of await contextByIds(this.db, size).all(inListValues(chunk, size))) {
        out.set(row.sessionId, {
          sessionId: row.sessionId,
          value: {
            usedTokens: row.usedTokens,
            capacityTokens: row.capacityTokens,
            percent: row.percent,
            measuredAt: row.measuredAt,
          },
          ...metadataOf(row),
        })
      }
    }
    return out
  }
}

/**
 * The most ids one read binds; a longer list is read in chunks of this. Far above what one
 * connection subscribes to, so a connect's read is one statement; below both engines' limits on
 * bound parameters.
 */
const MAX_IDS = 4096
