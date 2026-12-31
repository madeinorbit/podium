/**
 * THE DAEMON DATABASE'S SCHEMA, AS CODE (POD-7685).
 *
 * drizzle-kit reads this file (`drizzle.config.daemon.ts`) and writes the migrations under
 * `./drizzle/`; `scripts/build-drizzle-manifest.ts` bundles them into
 * `./drizzle-manifest.generated.ts`, which `open.ts` applies at open. Change a table here, then
 * generate a migration; never edit a generated file by hand.
 *
 * Feature tables arrive with the tasks that move a store onto this database (POD-7667 design §5):
 * the settings came with POD-7689, the reports waiting for the server's confirmation and the
 * delivery records with POD-7687.
 */
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/**
 * Facts about the database itself, one row per key.
 *
 * `created_at` and `database_id` are written on the first open and never again: the id tells a
 * restored or replaced disk apart from the one the daemon wrote (POD-7688).
 */
export const daemonMeta = sqliteTable('daemon_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  /** Milliseconds since the epoch of the last write of this row. */
  updatedAt: integer('updated_at').notNull(),
})

/**
 * SETTINGS HELD BY THE DAEMON (POD-7689; POD-7667 design §3), one row per scope, scope id and
 * key: the newest whole value the server sent, and what the daemon has made of it.
 *
 * A row is stored before it is acted on, and `revision` only ever grows. The daemon acts while
 * `revision > acted_on_revision`, at start as well, with or without a link to the server.
 */
export const settings = sqliteTable(
  'settings',
  {
    /** `machine` or `session`. */
    scope: text('scope').notNull(),
    /** The machine id or the session id. */
    scopeId: text('scope_id').notNull(),
    /** The feature, for example `hibernation`. */
    key: text('key').notNull(),
    /** The newest revision the server sent. */
    revision: integer('revision').notNull(),
    /** The whole value of `revision`, as JSON text. */
    value: text('value').notNull(),
    /** The newest revision the daemon finished acting on; 0 when none. */
    actedOnRevision: integer('acted_on_revision').notNull().default(0),
    /** `done` or `refused`, for `acted_on_revision`; NULL while it is 0. */
    outcome: text('outcome'),
    /** Why `acted_on_revision` was refused. */
    reason: text('reason'),
    /** The newest acted-on revision the server confirmed it stored; 0 when none. */
    confirmedRevision: integer('confirmed_revision').notNull().default(0),
    /** Milliseconds since the epoch of the last write of this row. */
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.scopeId, table.key] })],
)

/**
 * REPORTS WAITING FOR THE SERVER'S CONFIRMATION (POD-7687; ADR 15 D4, D6).
 *
 * One row per message the daemon has promised to deliver: a runtime event, a queue-drain report,
 * or any other durable message (`enqueueDurable`). The row is inserted before the producer's
 * call returns and deleted when the server confirms its `delivery_id` after its own commit.
 *
 * - `seq` is the send order, shared by every kind of report, and a machine report's number
 *   (POD-7725). It is AUTOINCREMENT: SQLite keeps the highest number it ever gave out in
 *   `sqlite_sequence`, in the same transaction as the insert, so a number is never used twice,
 *   also after the table was empty, after a restart, or after a row was replaced. A new row always
 *   sorts after every row still waiting, and a replaced value goes to the end.
 * - `type` is the message's own `type` (`runtimeEvent`, `runtimeQueueDrainAbandoned`), and for a
 *   machine report its kind (`sessionAgentState`, ...). `body` is the whole message as JSON, its
 *   delivery id included, exactly as it is sent; for a machine report the report's body.
 * - `value_key` is set for a value (`enqueueValue`): only the newest report with one key waits,
 *   so an hour offline holds one state per key and not every state in between. NULL for an event.
 *
 * There is no limit on the number of rows: reports collect until the disk is full (the operator's
 * decision of 2026-12-01; running agents keep going while the machine is offline).
 */
export const reports = sqliteTable(
  'reports',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    /** The id the server confirms: `deliveryId`, or a queue-drain report's `reportId`. */
    deliveryId: text('delivery_id').notNull(),
    type: text('type').notNull(),
    valueKey: text('value_key'),
    body: text('body').notNull(),
    /** Milliseconds since the epoch when the report was stored. */
    enqueuedAt: integer('enqueued_at').notNull(),
    /**
     * A machine report's mark (POD-8012): `removed` (the body names a key that no longer exists)
     * or `restated` (every current value of the kind was reported again; the body is empty), or
     * `at-once` (POD-8054: a value whose change goes past its kind's smallest gap; the sender
     * sends it as a plain value). `NULL` for every other report.
     */
    mark: text('mark'),
  },
  (table) => [
    uniqueIndex('reports_delivery_id').on(table.deliveryId),
    uniqueIndex('reports_value_key').on(table.valueKey),
    // Each kind is read in send order; the row id rides in every index entry.
    index('reports_type').on(table.type),
  ],
)

/**
 * THE CURRENT VALUE OF EACH KEY OF A SIMPLE VALUE KIND OF MACHINE REPORT (POD-7725; ADR 15 D6).
 *
 * A value kind of report either keeps its current values in a table of its own (the agent state,
 * the observer checkpoint) or here, so a simple kind needs no table of its own. The machine
 * report mechanism writes a row and queues its report in one transaction, stores nothing for an
 * unchanged value, and reads these rows to report every current value again when the server
 * starts a new epoch.
 */
export const reportValues = sqliteTable(
  'report_values',
  {
    kind: text('kind').notNull(),
    key: text('key').notNull(),
    /** The current value, the report's body as JSON. */
    body: text('body').notNull(),
    /** Milliseconds since the epoch of the last write of this row. */
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.key] })],
)

/**
 * WHAT THE DAEMON KNOWS ABOUT ONE MESSAGE ROW IT TYPES INTO AN AGENT (POD-5556; POD-7687).
 *
 * The harness's delivery queue keeps these through `DeliveryJournal`: that a row was admitted
 * (`stored_at`), that typing it began (`started_at`, the fence written before the driver's first
 * byte), and its newest delivery outcome. After a daemon restart they decide whether a row may be
 * typed again. A row is removed when the server confirms its final outcome.
 *
 * A stored row with no `started_at` is the proof that nothing was typed. The old file store
 * trusted that proof only while its files showed an unbroken history; the database is
 * transactional, so a row here is always the newest truth.
 */
export const deliveryRecords = sqliteTable(
  'delivery_records',
  {
    sessionId: text('session_id').notNull(),
    rowId: text('row_id').notNull(),
    /** ISO time the row was admitted to the queue, unset when that was not seen. */
    storedAt: text('stored_at'),
    /** ISO time typing began; unset when it never began or a refusal proved nothing was typed. */
    startedAt: text('started_at'),
    /** The newest delivery outcome, a `{ t: 'delivery', ... }` runtime event body as JSON. */
    outcome: text('outcome'),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.rowId] })],
)

/**
 * THE MACHINE COMMANDS THIS DAEMON HOLDS (POD-7688; ADR 15 D5).
 *
 * One row per command the server handed over, from the moment it is stored until the server
 * confirms its result report. `seq` is the server's running number for this machine; the row is
 * inserted in the same transaction that raises the mark in `machine_command_marks`, so a command
 * is stored exactly when the mark says so.
 *
 * - `state`: `received`, `running`, then one of `succeeded`, `failed`, `skipped`, `cancelled`,
 *   `unknown`. The end state and its result report are written in one transaction.
 * - `body`, `run_if` and `result` are JSON text; `run_if` is NULL when the command has none.
 * - `cancel_requested` is set when the server asked to stop it; a command that has not started
 *   then ends `cancelled` without running.
 * - `epoch` is the epoch the command was received in.
 */
export const machineCommands = sqliteTable(
  'machine_commands',
  {
    seq: integer('seq').primaryKey(),
    id: text('id').notNull(),
    epoch: integer('epoch').notNull(),
    kind: text('kind').notNull(),
    partitionKey: text('partition_key').notNull(),
    body: text('body').notNull(),
    runIf: text('run_if'),
    state: text('state').notNull(),
    reason: text('reason'),
    result: text('result'),
    cancelRequested: integer('cancel_requested').notNull().default(0),
    /** Milliseconds since the epoch. */
    receivedAt: integer('received_at').notNull(),
    startedAt: integer('started_at'),
    endedAt: integer('ended_at'),
  },
  (table) => [
    uniqueIndex('machine_commands_id').on(table.id),
    // The runner reads the open commands of every partition in number order.
    index('machine_commands_state').on(table.state),
  ],
)

/**
 * THE MARK (POD-7688): one row, `id = 1`. `mark` is "commands received up to this number" and
 * `epoch` the epoch of this daemon's command history, as the server gave it out. A fresh
 * database has no row, which reads as epoch 0 and mark 0.
 */
export const machineCommandMarks = sqliteTable('machine_command_marks', {
  id: integer('id').primaryKey(),
  epoch: integer('epoch').notNull(),
  mark: integer('mark').notNull(),
  /** Milliseconds since the epoch of the last change. */
  updatedAt: integer('updated_at').notNull(),
})

/**
 * THE AGENT STATE THE DAEMON OWNS (POD-7682; ADR 15 D2, D3): one row per session, the whole
 * current `AgentRuntimeState` as JSON, including the working time total and the turn marker, and
 * the `AgentState` it means (POD-9448).
 *
 * Only the agent-state module writes it. Every changed state is written in both forms at once.
 * What was last reported is the session's `sessionAgentState` row in `report_values`: a state the
 * send gate still held when the daemon stopped differs from it, and is reported at the next start.
 * After a daemon restart reducing continues from this row; a row is kept after its session ends,
 * so a resume on this machine carries the working time total over.
 */
export const sessionAgentState = sqliteTable('session_agent_state', {
  sessionId: text('session_id').primaryKey(),
  /** The whole state as JSON text: the last observation, which the reducer folds from. */
  state: text('state').notNull(),
  /**
   * The `AgentState` of `state`, as JSON text (POD-9448): the next one is worked out from it (the
   * turn's start and its last finish). NULL on a row written before it existed.
   */
  agentState: text('agent_state'),
  /** Not used since POD-9448, and NULL: `report_values` holds what was last reported. */
  reportedState: text('reported_state'),
  /**
   * 1 once the agent process reported its own state (POD-9458): `agent_state` is then what it
   * said, no longer the form of `state`. Until the next start of a process it stays so.
   */
  selfReported: integer('self_reported'),
  /** Milliseconds since the epoch of the last write of this row. */
  updatedAt: integer('updated_at').notNull(),
})

/**
 * THE OBSERVER'S CHECKPOINT, KEPT WHERE THE OBSERVATION IS MADE (POD-7682; ADR 15 D2, D4): one
 * row per session of a causal provider (claude-code, codex, grok, antigravity).
 *
 * The daemon runs the acceptance check (`acceptAgentObservation`) against this row, and stores
 * an accepted observation's checkpoint here before the observer handles the next hook; a change
 * of the lease's identity is reported with it (`sessionObserverIdentity`, POD-7757). The server
 * keeps no copy of the checkpoint. After a daemon restart the observer continues from it, so a
 * hook accepted before the restart is not applied again.
 *
 * The lease columns say which observer the checkpoint belongs to. The generation comes from the
 * server in the spawn and reattach messages; the binding version and the provider session id
 * move when the agent replaces its own provider session (a `sessionProviderRebound` report).
 */
export const observationCheckpoints = sqliteTable('observation_checkpoints', {
  sessionId: text('session_id').primaryKey(),
  /** The observation provider (`OBSERVATION_PROVIDER_KINDS`). */
  provider: text('provider').notNull(),
  /** The provider's own session id, or NULL before the agent named one. */
  providerSessionId: text('provider_session_id'),
  bindingVersion: integer('binding_version').notNull(),
  observerGeneration: integer('observer_generation').notNull(),
  /** `SessionObservationCheckpointV1` as JSON, or NULL before the first accepted observation. */
  checkpoint: text('checkpoint'),
  /** Milliseconds since the epoch of the last write of this row. */
  updatedAt: integer('updated_at').notNull(),
})

/**
 * THE SESSIONS THIS DAEMON HOLDS (POD-7684; ADR 15 D2, D4): one row per session the daemon is
 * responsible for, from the moment a start or a server-ordered reattach is accepted (before
 * anything is launched) until the session ends.
 *
 * It holds what no other daemon store holds and what a recovery after a daemon restart needs;
 * the binding (`binding-store.ts`), the launch terms (`session-posture-store.ts`), the engine
 * journal and the observer checkpoint (`observation_checkpoints`) stay where they are.
 *
 * - `state`: `starting`, `running`, `recovering` or `parking`; `reason` says what a recovery waits
 *   for, or why the session is being parked.
 * - `bind`: the facts of the session's last bind as JSON (command, folder, driver, what the
 *   driver can change, pictures), restated in the list the server asks for after a connect.
 * - `observer_generation`: the highest observer generation the daemon used for the session.
 * - `resume`, `path_hint`, `geometry`: JSON text or NULL.
 * - `purpose` (POD-7681): `login` for a session started to sign a harness in; NULL otherwise.
 * - `ever_typed` (POD-7681): 1 once a person typed into the session. Rows from before the column
 *   read 1, so an upgrade never makes a used shell look untouched.
 * - `parking` (POD-7681): while the state is `parking`, the `sessionEnded` end the daemon's
 *   hibernation reports once the process is gone (`parked` or `retired`, with the rule), as JSON.
 *
 * A row is removed in the same transaction that stores the `sessionEnded` report for the server
 * (an exit, a failed start, a failed recovery), and with the session's processes when the server
 * stops it.
 */
export const heldSessions = sqliteTable(
  'held_sessions',
  {
    sessionId: text('session_id').primaryKey(),
    durableLabel: text('durable_label').notNull(),
    agentKind: text('agent_kind').notNull(),
    cwd: text('cwd').notNull(),
    /** The driver the server asked for; NULL for the harness's default. */
    requestedDriverId: text('requested_driver_id'),
    /** The driver the daemon bound; NULL before the first bind, or for a shell. */
    boundDriverId: text('bound_driver_id'),
    /** `ResumeRef` as JSON. */
    resume: text('resume'),
    /** The recorded transcript segment the observer re-binds to. */
    pathHint: text('path_hint'),
    /** The session's original start time, milliseconds since the epoch. */
    createdAtMs: integer('created_at_ms'),
    /** The last size applied to the session's terminal, `{ cols, rows }` as JSON. */
    geometry: text('geometry'),
    state: text('state').notNull(),
    reason: text('reason'),
    bind: text('bind'),
    observerGeneration: integer('observer_generation'),
    purpose: text('purpose'),
    everTyped: integer('ever_typed').notNull().default(1),
    parking: text('parking'),
    /** Milliseconds since the epoch: the start, the last bind or the last recovery. */
    lastActiveAt: integer('last_active_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  // A recovery takes the most recently active first.
  (table) => [index('held_sessions_last_active').on(table.lastActiveAt)],
)

/**
 * THE SESSION RECORDS (POD-7709): one small JSON record per namespace and session, written all
 * or nothing. They were one file each under the daemon's state folder until POD-7709.
 *
 * - The engine bindings of the agent families (`claude-engines`, `opencode-servers`,
 *   `opencode2-servers`, `codex-app-servers`, `grok-acp-servers`): what the daemon needs to adopt
 *   a running engine again after its own restart.
 * - `session-access`: the marker "this session needs a credential". Never the secret itself.
 * - `session-posture`: the posture a session was started on, for a launch with no spawn frame.
 *
 * Only `session/journal.ts` (`createEngineJournal`) and the import of the old files write it.
 */
export const sessionRecords = sqliteTable(
  'session_records',
  {
    namespace: text('namespace').notNull(),
    sessionId: text('session_id').notNull(),
    /** The record as JSON text. */
    body: text('body').notNull(),
    /** Milliseconds since the epoch of the last write of this row. */
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.namespace, table.sessionId] })],
)

/**
 * WHERE EACH SESSION'S FINISHED ITEMS STAND ON THIS MACHINE (POD-9055): one row per session, the
 * last finished conversation item the daemon put in its outbox. It is written in the transaction
 * that stores the item's outbox row, and only moves forward. After a daemon restart, or when the
 * daemon adopts the session again, the session's driver reads its native source on from it, so
 * what the harness wrote meanwhile reaches the server once.
 *
 * A row whose `item_key` is NULL is a session this daemon started: everything in its source is
 * new. No row: a session the daemon adopted without a position, which starts at the end of its
 * source. A row is kept after its session ends, like the observer checkpoint.
 */
export const itemPositions = sqliteTable('item_positions', {
  sessionId: text('session_id').primaryKey(),
  /** The item's key, as the server's item store keys it: its id, else its cursor. */
  itemKey: text('item_key'),
  /** The item's cursor in its native source, when it has one. */
  itemCursor: text('item_cursor'),
  /** The item's own time (ISO), when it has one. */
  itemTs: text('item_ts'),
  /**
   * The item's content fingerprint (`itemFingerprint` in the harness's read-on): finds the item
   * again in a source that names it differently from the live stream (POD-9055: codex's rollout
   * records no id for a message or a thought).
   */
  itemFingerprint: text('item_fingerprint'),
  /**
   * 1 once the session was read on from the server's own newest item, or when it began under this
   * daemon (POD-9567). Until then the position says only what was sent, and the daemon asks the
   * server first: 0.5.0-edge.1 moved it past items the server had refused.
   */
  serverChecked: integer('server_checked').notNull().default(0),
  /** Milliseconds since the epoch of the last write of this row. */
  updatedAt: integer('updated_at').notNull(),
})
