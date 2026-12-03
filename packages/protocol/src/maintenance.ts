import {
  type AutomationId,
  AutomationIdField,
  type AutomationRunId,
  asAutomationRunId,
  IssueIdField,
  MachineIdField,
  SessionIdField,
  UserIdField,
} from '@podium/model'
import { z } from 'zod'

/**
 * Janitor compatibility is intentionally stricter than the public client wire.
 * Any incompatible janitor-read schema or command contract change bumps one of
 * these values so an old sibling stops before acquiring/renewing a lease.
 * Additive job kinds are backward-compatible for older janitors that only send
 * previously defined kinds.
 */
// v2: the session-auto-archive job kind — a new janitor sending
// it to a v1 server must be version-gated out, not hard-fail command parsing.
// v3 (POD-1229): both auto-archive observations replace the unqualified
// `readAt` with `readerUserId`. This is the case the version gate exists for —
// a v2 janitor's observation still PARSES under a permissive reader but means
// something else, so the mismatch has to be refused at the handshake rather
// than discovered as a silently empty sweep.
// v4 (POD-564): the `worktree-gc` job kind, and the two handshake fields that
// carry its policy. Additive for an OLD janitor — it simply never sends the new
// kind — but not for a NEW one: a v4 janitor's worktree-gc command fails a v3
// server's `MaintenanceCommand` parse outright, which is a 400 rather than a
// refusal with a reason. Same bump, same reason, as v2's session-auto-archive.
// schema v5 (POD-4765): message expiry reads `messages.delivery_status` and its
// expiry indexes, which exist only from that migration. A v5 janitor facing a
// v4 server's database would fail every expiry read; the handshake refuses it
// instead. The command shapes are unchanged, so the protocol version is too.
// v5 (POD-4787): the message-expiry observation names the row's delivery status
// (`deliveryStatus: 'stored'`) instead of the legacy word (`status: 'queued'`).
// A v4 janitor's observation fails a v5 server's parse, and the reverse, so the
// handshake refuses the mismatch.
// v6: change-log retention observations and replay keys name the tenant; the
// planner reads sync_feed bounds and the covering tenant/time/seq index.
// v7 (POD-7035): the `applied-mutations-prune` and `queued-messages-expiry` job
// kinds and the two lease fields that carry their horizons. The receipt prune
// left the server's boot path for the janitor, so a v6 janitor facing a v7
// server would leave `applied_mutations` unpruned; the handshake refuses it.
// The planners also read `idx_maintenance_commands_applied_at` (same migration).
// NOT bumped for POD-7765's `projector-lag` kind: the janitor is a worker thread of
// the server it serves (POD-2505, PDM-27; no janitor process or unit is started any
// more), so a janitor that sends the kind always talks to a server that parses it.
// The v4 bump guarded a janitor of one release against a server of another, which
// can no longer meet.
export const MAINTENANCE_PROTOCOL_VERSION = 7
export const MAINTENANCE_SCHEMA_VERSION = 'maintenance-v7'
export const MESSAGE_WAIT_TTL_MS = 7 * 24 * 60 * 60_000

/** Shared retention constants the janitor and server both honor. */
export const EVENT_RETENTION_MAX_AGE_DAYS = 14
export const EVENT_RETENTION_MAX_ROWS = 50_000
export const EVENT_PRUNE_BATCH_ROWS = 500
export const CHANGE_KEEP_ROWS = 500_000
export const CHANGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const CHANGE_PRUNE_BATCH_ROWS = 100
/** Keep applied maintenance command rows long enough for overlap/replay proof. */
export const MAINTENANCE_COMMAND_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
export const MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS = 500
/** Read-gated completion decay window. */
export const AUTO_ARCHIVE_READ_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/**
 * Receipts deleted per `applied-mutations-prune` command (POD-7035). Small,
 * because a receipt carries its command's result: 12.8 KB a row on average on
 * the operator's database, and a few hundred KB for the largest. 100 rows keep
 * one delete to about a megabyte in the common case.
 */
export const APPLIED_MUTATION_PRUNE_BATCH_ROWS = 100
/**
 * HOW LONG A QUEUED SESSION INPUT MAY WAIT (POD-7035): 14 days.
 *
 * A row waits in `queued_messages` until its session can take input. A parked
 * session's queue used to wait forever, because only a queue whose session is
 * gone was dropped. 14 days is the longest any producer of a row still waits on
 * it: a client outbox entry lives 14 days (ADR 3 D10) and a durable message
 * expires undelivered after 7 (`MESSAGE_WAIT_TTL_MS`). Older input is typing
 * nobody is waiting for, into a session nobody has resumed in two weeks.
 */
export const QUEUED_MESSAGE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

/**
 * WHEN A PROJECTOR COUNTS AS LAGGING (POD-7765).
 *
 * `runtime.board.v1` sat on one event from 2026-11-30 to 2026-12-03. Retention
 * is fenced on its cursor, so the event log grew to 15 times its cap and every
 * scan of it slowed the server, and the only sign was a repeated warn line. The
 * janitor now compares each projector's cursor with the event log every
 * {@link PROJECTOR_LAG_CHECK_EVERY_MS}. A projector is lagging when runtime
 * events it has not applied were waiting at two checks in a row and either the
 * oldest of them has waited {@link PROJECTOR_LAG_MAX_MS} or there are
 * {@link PROJECTOR_LAG_MAX_ROWS} of them or more. An idle workspace leaves the
 * cursor still with nothing waiting: that is not lag.
 *
 * The oldest event's wait runs from the later of its own time and the cursor's
 * last move. Its own time alone would overstate it for a historical transcript
 * replay, which appends old timestamps under new ids; the cursor's last move
 * alone would call an idle workspace's first new event long overdue.
 */
export const PROJECTOR_LAG_CHECK_EVERY_MS = 5 * 60_000
/** The oldest unprojected runtime event waiting this long is a stall. */
export const PROJECTOR_LAG_MAX_MS = 15 * 60_000
/**
 * This many unprojected runtime events is lagging even while the cursor moves.
 * The janitor counts at most one more than this (a capped index walk), never
 * the whole backlog: the 2026-12-03 stall was about 680,000 rows behind.
 */
export const PROJECTOR_LAG_MAX_ROWS = 10_000

const VersionClaim = {
  protocolVersion: z.number().int().positive(),
  schemaVersion: z.string().min(1).max(128),
}

export const MaintenanceHandshake = z.object({
  ...VersionClaim,
  generationId: z.string().min(1).max(128),
})
export type MaintenanceHandshake = z.infer<typeof MaintenanceHandshake>

export const MaintenanceHandshakeReply = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    fencingToken: z.number().int().positive(),
    expiresAt: z.string().datetime(),
    messageWaitTtlMs: z.number().int().positive(),
    autoArchiveReadWindowMs: z.number().int().positive(),
    eventRetentionMaxAgeDays: z.number().int().positive(),
    eventRetentionMaxRows: z.number().int().nonnegative(),
    changeKeepRows: z.number().int().nonnegative(),
    changeMaxAgeMs: z.number().int().nonnegative(),
    maintenanceCommandMaxAgeMs: z.number().int().positive(),
    /** The server's receipt horizon (`APPLIED_MUTATIONS_MAX_AGE_MS`, ADR 2 D11). */
    appliedMutationMaxAgeMs: z.number().int().positive(),
    queuedMessageMaxAgeMs: z.number().int().positive(),
    /**
     * The worktree-GC policy, as SETTINGS have it right now (POD-564) — not a
     * protocol constant like every field above it, which is why it rides the
     * lease rather than the janitor's own build.
     *
     * `off` is the janitor's instruction to not sweep at all; `propose` and
     * `auto` both sweep, and the difference is what the SERVER does with the
     * command. The janitor re-handshakes ahead of every lease expiry, so a
     * settings flip is picked up within one lease TTL without a restart.
     */
    worktreeGcMode: z.enum(['off', 'propose', 'auto']),
    worktreeGcAfterDays: z.number().int().positive(),
  }),
  z.object({
    status: z.literal('busy'),
    retryAt: z.string().datetime(),
  }),
  z.object({
    status: z.literal('incompatible'),
    expectedProtocolVersion: z.number().int().positive(),
    expectedSchemaVersion: z.string().min(1),
  }),
])
export type MaintenanceHandshakeReply = z.infer<typeof MaintenanceHandshakeReply>

export const MessageExpiryObservation = z.object({
  messageId: z.string().min(1).max(256),
  /** Only a row the server still holds can expire [POD-4765]. */
  deliveryStatus: z.literal('stored'),
  lifecycle: z.enum(['wait', 'wake']),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(),
})
export type MessageExpiryObservation = z.infer<typeof MessageExpiryObservation>

export const EventLogPruneObservation = z.object({
  maxAgeDays: z.number().int().positive(),
  maxRows: z.number().int().nonnegative(),
  cutoff: z.string().datetime(),
  capThroughId: z.number().int().nonnegative(),
  batchSize: z.number().int().positive(),
  /** Lowest eligible event id at plan time — advances after each successful batch. */
  fromId: z.number().int().nonnegative(),
})
export type EventLogPruneObservation = z.infer<typeof EventLogPruneObservation>

export const ChangeLogPruneObservation = z.object({
  tenantId: z.string().min(1),
  keepRows: z.number().int().nonnegative(),
  maxAgeMs: z.number().int().nonnegative(),
  thresholdSeq: z.number().int(),
  batchSize: z.number().int().positive(),
  /** Lowest retained seq at plan time — advances after each successful batch. */
  fromSeq: z.number().int().nonnegative(),
})
export type ChangeLogPruneObservation = z.infer<typeof ChangeLogPruneObservation>

export const MaintenanceCommandsPruneObservation = z.object({
  maxAgeMs: z.number().int().positive(),
  cutoffAppliedAt: z.string().datetime(),
  batchSize: z.number().int().positive(),
  /** Lowest eligible rowid at plan time — advances after each successful batch. */
  fromRowId: z.number().int().nonnegative(),
})
export type MaintenanceCommandsPruneObservation = z.infer<
  typeof MaintenanceCommandsPruneObservation
>

/**
 * DECLARED LEGITIMATE — do NOT compose this from the issue aggregate (POD-367,
 * inventory #16). It resembles a restatement of issue fields and is not one.
 *
 * Divergence class: **a validation gate over untrusted input.** Every difference
 * from the canonical issue vocabulary is load-bearing, and composing them away
 * converts a gate that REFUSES a bad payload into one that accepts it — fail-open,
 * while a diff reads as tidying and every instrument stays green:
 *  - `archived: z.literal(false)` and `deletedAt: z.null()` are PRECONDITIONS, not
 *    field types. They are the point of the schema: it refuses an observation
 *    claiming an already-archived or deleted issue. As the aggregate's `boolean`
 *    and optional string, the gate would accept exactly what it exists to reject.
 *  - `.min(1).max(256)` / `.max(64)` are INPUT BOUNDS on a steward-supplied
 *    payload, not properties of the issue's fields.
 *  - `.datetime()` is STRICTER than the entity's plain string; composing loosens
 *    the parse.
 *
 * The reason is recorded here, next to the exemption, deliberately: an unexplained
 * exemption is indistinguishable from someone silencing a detector. If a
 * representation audit counts this shape, it must count it as declared-legitimate
 * WITH this reason, not as debt to be cleared — "not yet composed" and "composing
 * would be wrong" have opposite correct actions.
 *
 * `SessionAutoArchiveObservation` below is the same class (POD-366's #23).
 */
/**
 * "READ BY WHOM?" — the answer, and why the timestamp is gone (POD-1229).
 *
 * POD-1210 settled the POLICY: the sweep asks the one viewer the shared
 * `archived` flag speaks for. ANY-user is wrong (one person opening a done issue
 * would archive it off everyone's board) and ALL-users never fires (an absent
 * row means "never read", and there is no membership roster to bound "all"
 * against). That decision stands and is not reopened here; see
 * `docs/agents/pod-1210-auto-archive-reader-evidence.md`.
 *
 * What POD-1210 left, and this fixes, is that the wire never SAID so. A bare
 * `readAt: z.string().datetime()` is a per-user fact with no user attached — a
 * singleton in the exact sense `per-user-singletons` counts. The janitor picked
 * a reader (`ARCHIVE_VIEWER`) and the server picked one (`broadcastViewer()`),
 * and the two agreed only because both spell `firstAdminMemberId()`. Nothing on
 * the wire could express a disagreement, so nothing could TEST for one — and the
 * next step of POD-1077, passing the request's real principal at one of those
 * two sites and not the other, would have killed auto-archive silently for the
 * third time, with every existing test green.
 *
 * So the observation now names its reader and drops the timestamp:
 *
 *  - `readerUserId` is the principal on whose behalf the read-gate was
 *    evaluated. The server REFUSES (`precondition`) any observation naming
 *    anyone other than the viewer it archives for. The policy stays on the
 *    authority; the wire fact makes the agreement checked instead of assumed.
 *  - `readAt` is REMOVED rather than re-keyed. Carrying the authority's own
 *    per-user state back to it as a string to compare bought a compare-and-swap
 *    that the freshness check already subsumes: a re-read moves `readAt`
 *    forward, which the server's own cutoff rejects as `not-due`, and marking it
 *    unread deletes the row, which the server rejects as `precondition`. Both
 *    are covered by tests that fail if either check is removed.
 *
 * The run keys below carry `readerUserId` in `readAt`'s place, so an occurrence
 * is still identified by (entity, reader, shared preconditions). The one thing
 * this loses is re-archival of an issue that was unarchived AND re-read inside
 * the 14-day `maintenance_commands` retention: its run key no longer changes, so
 * the replay answers `already-applied` until that row is pruned, after which the
 * next sweep archives it. Self-healing, and the neighbouring hole — unarchived
 * WITHOUT a re-read — was already there when `readAt` was in the key.
 */
export const AppliedMutationsPruneObservation = z.object({
  maxAgeMs: z.number().int().positive(),
  /** Epoch ms: receipts applied strictly before it are past the horizon. */
  cutoffAppliedAt: z.number().int().nonnegative(),
  batchSize: z.number().int().positive(),
  /** Oldest eligible `applied_at` at plan time; it advances as batches land. */
  fromAppliedAt: z.number().int().nonnegative(),
  /** This batch's place in the plan, so two batches of one plan differ. */
  batch: z.number().int().nonnegative(),
})
export type AppliedMutationsPruneObservation = z.infer<typeof AppliedMutationsPruneObservation>

/** One session's rows queued too long ago (POD-7035). */
export const QueuedMessagesExpiryObservation = z.object({
  sessionId: z.string().min(1).max(256).pipe(SessionIdField),
  maxAgeMs: z.number().int().positive(),
  /** Epoch ms: the newest of the session's rows past the horizon, as observed. */
  throughQueuedAt: z.number().int().nonnegative(),
  /** How many rows the janitor saw at or before `throughQueuedAt`. */
  rows: z.number().int().positive(),
})
export type QueuedMessagesExpiryObservation = z.infer<typeof QueuedMessagesExpiryObservation>

export const IssueAutoArchiveObservation = z.object({
  issueId: z.string().min(1).max(256).pipe(IssueIdField),
  stage: z.string().min(1).max(64),
  closedReason: z.string().nullable(),
  readerUserId: z.string().min(1).max(256).pipe(UserIdField),
  archived: z.literal(false),
  deletedAt: z.null(),
})
export type IssueAutoArchiveObservation = z.infer<typeof IssueAutoArchiveObservation>

export const SessionAutoArchiveObservation = z.object({
  sessionId: z.string().min(1).max(256).pipe(SessionIdField),
  issueId: z.string().min(1).max(256).pipe(IssueIdField).nullable(),
  stoppedAt: z.string().datetime(),
  readerUserId: z.string().min(1).max(256).pipe(UserIdField),
  archived: z.literal(false),
})
export type SessionAutoArchiveObservation = z.infer<typeof SessionAutoArchiveObservation>

/**
 * One reclaimable checkout on a finished issue (POD-564).
 *
 * Same declared-legitimate class as the two observations above: `deletedAt:
 * z.null()` is a PRECONDITION the gate exists to refuse, not a restatement of
 * the issue aggregate's field type, and the bounds are input bounds on a
 * janitor-supplied payload.
 *
 * What is deliberately NOT a precondition here is `archived`. The archive seam
 * (POD-567) frees the checkout on its way past, so an archived row that still
 * has a `worktreePath` is one whose free was REFUSED — dirty tree, live session
 * — or one archived before that seam existed. Those are exactly the directories
 * this sweep is for, so gating them out would exclude its best candidates.
 *
 * `mode` and `afterDays` ride the wire for POD-1229's reason, and the stakes are
 * higher here than they were for `readerUserId`: if the janitor believes `auto`
 * and settings say `propose`, an unattended job deletes ~97 directories the
 * operator asked to only be SHOWN. The server refuses any observation whose
 * policy disagrees with the one it would apply, so a disagreement is a
 * `precondition` with a reason rather than a silent over-reach in either
 * direction.
 */
export const WorktreeGcObservation = z.object({
  issueId: z.string().min(1).max(256).pipe(IssueIdField),
  worktreePath: z.string().min(1).max(4096),
  stage: z.string().min(1).max(64),
  closedReason: z.string().nullable(),
  /** The stable close anchor the age gate measures from — never `updatedAt`. */
  closedAt: z.string().datetime(),
  deletedAt: z.null(),
  /** `off` never reaches the wire: it stops the sweep at the janitor. */
  mode: z.enum(['propose', 'auto']),
  afterDays: z.number().int().positive(),
})
export type WorktreeGcObservation = z.infer<typeof WorktreeGcObservation>

/** One due automation occurrence. firedAt is the scheduled nextRunAt, not wall clock. */
export const AutomationFireObservation = z.object({
  automationId: z.string().min(1).max(256).pipe(AutomationIdField),
  enabled: z.literal(true),
  nextRunAt: z.string().datetime(),
  scheduleKind: z.enum(['cron', 'once']),
  cron: z.string().nullable(),
  lastSessionId: SessionIdField.nullable(),
})
export type AutomationFireObservation = z.infer<typeof AutomationFireObservation>

/**
 * Steward poll window: process durable events (cursor, maxEventId].
 * Cursor advances only after deliveries for the window are durable.
 */
export const StewardPollObservation = z.object({
  fromCursor: z.number().int().nonnegative(),
  toEventId: z.number().int().positive(),
})
export type StewardPollObservation = z.infer<typeof StewardPollObservation>

/** Automatic connect-scan orchestration only (deep scans stay interactive). */
export const ConnectScanObservation = z.object({
  machineId: z.string().min(1).max(256).pipe(MachineIdField),
  lastSeenAt: z.string().datetime(),
  deep: z.literal(false),
})
export type ConnectScanObservation = z.infer<typeof ConnectScanObservation>

/**
 * One projector's position against the event log (POD-7765), sent when the
 * janitor's verdict on it changes. `lagging` opens a notice for the
 * workspace's admins; `caught-up` resolves it. The server re-reads the cursor:
 * a `lagging` observation of a cursor that has since moved is stale.
 */
export const ProjectorLagObservation = z.object({
  projector: z.string().min(1).max(128),
  state: z.enum(['lagging', 'caught-up']),
  /** The cursor as observed. */
  lastEventId: z.number().int().nonnegative(),
  cursorUpdatedAt: z.string().datetime(),
  /** The oldest runtime event the projector has not applied, null with none. */
  pendingEventId: z.number().int().positive().nullable(),
  /** Since when it has waited: the later of its own time and the cursor's last move. */
  pendingSince: z.string().datetime().nullable(),
  /** Unprojected runtime events, counted up to {@link PROJECTOR_LAG_MAX_ROWS} + 1. */
  unprojectedRows: z
    .number()
    .int()
    .nonnegative()
    .max(PROJECTOR_LAG_MAX_ROWS + 1),
})
export type ProjectorLagObservation = z.infer<typeof ProjectorLagObservation>

const MessageExpiryCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('message-expiry'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: MessageExpiryObservation,
})

const EventLogPruneCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('event-log-prune'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: EventLogPruneObservation,
})

const ChangeLogPruneCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('change-log-prune'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: ChangeLogPruneObservation,
})

const MaintenanceCommandsPruneCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('maintenance-commands-prune'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: MaintenanceCommandsPruneObservation,
})

const AppliedMutationsPruneCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('applied-mutations-prune'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: AppliedMutationsPruneObservation,
})

const QueuedMessagesExpiryCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('queued-messages-expiry'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: QueuedMessagesExpiryObservation,
})

const IssueAutoArchiveCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('issue-auto-archive'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: IssueAutoArchiveObservation,
})

const SessionAutoArchiveCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('session-auto-archive'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: SessionAutoArchiveObservation,
})

const AutomationFireCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('automation-fire'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: AutomationFireObservation,
})

const StewardPollCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('steward-poll'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: StewardPollObservation,
})

const ConnectScanCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('connect-scan'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: ConnectScanObservation,
})

const WorktreeGcCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('worktree-gc'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: WorktreeGcObservation,
})

const ProjectorLagCommand = z.object({
  ...VersionClaim,
  jobKind: z.literal('projector-lag'),
  runKey: z.string().min(1).max(1024),
  fencingToken: z.number().int().positive(),
  observed: ProjectorLagObservation,
})

export const MaintenanceCommand = z.discriminatedUnion('jobKind', [
  MessageExpiryCommand,
  EventLogPruneCommand,
  ChangeLogPruneCommand,
  MaintenanceCommandsPruneCommand,
  AppliedMutationsPruneCommand,
  QueuedMessagesExpiryCommand,
  IssueAutoArchiveCommand,
  SessionAutoArchiveCommand,
  AutomationFireCommand,
  StewardPollCommand,
  ConnectScanCommand,
  WorktreeGcCommand,
  ProjectorLagCommand,
])
export type MaintenanceCommand = z.infer<typeof MaintenanceCommand>

export const MaintenanceJobKind = z.enum([
  'message-expiry',
  'event-log-prune',
  'change-log-prune',
  'maintenance-commands-prune',
  'applied-mutations-prune',
  'queued-messages-expiry',
  'issue-auto-archive',
  'session-auto-archive',
  'automation-fire',
  'steward-poll',
  'connect-scan',
  'worktree-gc',
  'projector-lag',
])
export type MaintenanceJobKind = z.infer<typeof MaintenanceJobKind>

export const MaintenanceStaleReason = z.enum([
  'fenced',
  'lease-expired',
  'incompatible',
  'invalid-run-key',
  'precondition',
  'not-due',
])
export type MaintenanceStaleReason = z.infer<typeof MaintenanceStaleReason>

const CommandResultIdentity = {
  jobKind: MaintenanceJobKind,
  runKey: z.string().min(1),
}

export const MaintenanceCommandReply = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('applied'),
    ...CommandResultIdentity,
    deleted: z.number().int().nonnegative().optional(),
  }),
  z.object({
    status: z.literal('already-applied'),
    ...CommandResultIdentity,
    deleted: z.number().int().nonnegative().optional(),
  }),
  z.object({
    status: z.literal('stale'),
    ...CommandResultIdentity,
    reason: MaintenanceStaleReason,
  }),
])
export type MaintenanceCommandReply = z.infer<typeof MaintenanceCommandReply>

const encode = (value: string): string => encodeURIComponent(value)

/** Stable occurrence identity: changing any observed row fact creates a new key. */
export function messageExpiryRunKey(observed: MessageExpiryObservation): string {
  return [
    'message-expiry',
    encode(observed.messageId),
    encode(observed.createdAt),
    encode(observed.lifecycle),
    encode(observed.expiresAt ?? 'implicit'),
  ].join('/')
}

export function eventLogPruneRunKey(observed: EventLogPruneObservation): string {
  return [
    'event-log-prune',
    encode(observed.cutoff),
    String(observed.capThroughId),
    String(observed.batchSize),
    String(observed.fromId),
  ].join('/')
}

export function changeLogPruneRunKey(observed: ChangeLogPruneObservation): string {
  return [
    'change-log-prune',
    encode(observed.tenantId),
    String(observed.thresholdSeq),
    String(observed.batchSize),
    String(observed.fromSeq),
  ].join('/')
}

export function maintenanceCommandsPruneRunKey(
  observed: MaintenanceCommandsPruneObservation,
): string {
  return [
    'maintenance-commands-prune',
    encode(observed.cutoffAppliedAt),
    String(observed.batchSize),
    String(observed.fromRowId),
  ].join('/')
}

export function appliedMutationsPruneRunKey(observed: AppliedMutationsPruneObservation): string {
  return [
    'applied-mutations-prune',
    String(observed.cutoffAppliedAt),
    String(observed.batchSize),
    String(observed.fromAppliedAt),
    String(observed.batch),
  ].join('/')
}

/** The session and the newest row it expires: rows queued later are a new key. */
export function queuedMessagesExpiryRunKey(observed: QueuedMessagesExpiryObservation): string {
  return [
    'queued-messages-expiry',
    encode(observed.sessionId),
    String(observed.throughQueuedAt),
  ].join('/')
}

export function sessionAutoArchiveRunKey(observed: SessionAutoArchiveObservation): string {
  return [
    'session-auto-archive',
    encode(observed.sessionId),
    encode(observed.stoppedAt),
    encode(observed.readerUserId),
  ].join('/')
}

export function issueAutoArchiveRunKey(observed: IssueAutoArchiveObservation): string {
  return [
    'issue-auto-archive',
    encode(observed.issueId),
    encode(observed.readerUserId),
    encode(observed.stage),
    encode(observed.closedReason ?? 'none'),
  ].join('/')
}

/** Deterministic occurrence identity — also the spawn/outbox mutation id.
 *
 *  Returns the BRAND (POD-361): this is a MINT site, and an id constructor that
 *  returns a bare string forces every caller to cast, which is how a brand ends
 *  up adopted nowhere. The `automationId` parameter stays a plain string so
 *  callers holding either form still compile — POD-362 narrows it. */
/**
 * Occurrence identity for one checkout's release (POD-564).
 *
 * The path is IN the key, not just the issue id: an issue whose worktree was
 * freed and later recreated somewhere else is a new directory to decide about,
 * and `closedAt` does the same job for a reopened-and-reclosed issue.
 *
 * `mode` is in the key for the flip that matters — propose, then auto. Without
 * it the recorded propose would answer `already-applied` forever and the
 * operator's one flip would free nothing. `afterDays` is deliberately NOT: it
 * bounds WHICH rows become candidates, and a widened window should not re-ask
 * about a directory already decided.
 */
export function worktreeGcRunKey(observed: WorktreeGcObservation): string {
  return [
    'worktree-gc',
    encode(observed.issueId),
    encode(observed.worktreePath),
    encode(observed.closedAt),
    encode(observed.mode),
  ].join('/')
}

export function automationOccurrenceRunId(
  automationId: AutomationId,
  firedAt: string,
): AutomationRunId {
  return asAutomationRunId(`arun_${encode(automationId)}_${encode(firedAt)}`.slice(0, 128))
}

export function automationFireRunKey(observed: AutomationFireObservation): string {
  return ['automation-fire', encode(observed.automationId), encode(observed.nextRunAt)].join('/')
}

export function stewardPollRunKey(observed: StewardPollObservation): string {
  return ['steward-poll', String(observed.fromCursor), String(observed.toEventId)].join('/')
}

export function connectScanRunKey(observed: ConnectScanObservation): string {
  return ['connect-scan', encode(observed.machineId), encode(observed.lastSeenAt)].join('/')
}

/**
 * One verdict on one projector position. The pending event is in the key, so a
 * projector that catches up and later stalls on the same cursor raises a new
 * notice; the same stall seen again (a janitor restart) is already applied.
 */
export function projectorLagRunKey(observed: ProjectorLagObservation): string {
  return [
    'projector-lag',
    encode(observed.projector),
    observed.state,
    String(observed.lastEventId),
    String(observed.pendingEventId ?? 'none'),
  ].join('/')
}
