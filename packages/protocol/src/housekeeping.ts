/** Shared housekeeping policies and durable outside-effect occurrence identities. */
import {
  type AutomationId,
  type AutomationRunId,
  asAutomationRunId,
  IssueIdField,
  MachineIdField,
} from '@podium/model'
import { z } from 'zod'

export const MESSAGE_WAIT_TTL_MS = 7 * 24 * 60 * 60_000
export const EVENT_RETENTION_MAX_AGE_DAYS = 14
export const EVENT_RETENTION_MAX_ROWS = 50_000
export const EVENT_PRUNE_BATCH_ROWS = 500
export const CHANGE_KEEP_ROWS = 500_000
export const CHANGE_MAX_AGE_MS = 30 * 24 * 60 * 60_000
export const CHANGE_PRUNE_BATCH_ROWS = 100
export const MAINTENANCE_COMMAND_MAX_AGE_MS = 14 * 24 * 60 * 60_000
export const MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS = 500
export const AUTO_ARCHIVE_READ_WINDOW_MS = 7 * 24 * 60 * 60_000
export const APPLIED_MUTATION_PRUNE_BATCH_ROWS = 100
/** Session input shares the 14-day client outbox horizon. */
export const QUEUED_MESSAGE_MAX_AGE_MS = 14 * 24 * 60 * 60_000

/** Observe twice, five minutes apart, before warning about an idle projector. */
export const PROJECTOR_LAG_CHECK_EVERY_MS = 5 * 60_000
export const PROJECTOR_LAG_MAX_MS = 15 * 60_000
export const PROJECTOR_LAG_MAX_ROWS = 10_000
export const ProjectorLagObservation = z.object({
  projector: z.string().max(128),
  state: z.enum(['lagging', 'caught-up']),
  lastEventId: z.number().int().nonnegative(),
  cursorUpdatedAt: z.string(),
  pendingEventId: z.number().int().nonnegative().nullable(),
  pendingSince: z.string().nullable(),
  unprojectedRows: z
    .number()
    .int()
    .min(0)
    .max(PROJECTOR_LAG_MAX_ROWS + 1),
})
export type ProjectorLagObservation = z.infer<typeof ProjectorLagObservation>

export const WorktreeGcObservation = z.object({
  issueId: IssueIdField,
  worktreePath: z.string(),
  stage: z.string(),
  closedReason: z.string().nullable(),
  closedAt: z.string(),
  deletedAt: z.null(),
  mode: z.enum(['propose', 'auto']),
  afterDays: z.number(),
})
export type WorktreeGcObservation = z.infer<typeof WorktreeGcObservation>
export const ConnectScanObservation = z.object({
  machineId: MachineIdField,
  lastSeenAt: z.string(),
  deep: z.literal(false),
})
export type ConnectScanObservation = z.infer<typeof ConnectScanObservation>

/** Only effects whose refusal/completion must survive a retry retain receipts. */
export const MaintenanceCommandReply = z.object({
  status: z.enum(['applied', 'already-applied']),
  jobKind: z.string(),
  runKey: z.string(),
  deleted: z.number().optional(),
  asked: z.number().int().nonnegative().optional(),
})
export type MaintenanceCommandReply = z.infer<typeof MaintenanceCommandReply>
const encode = encodeURIComponent
export function worktreeGcRunKey(o: WorktreeGcObservation): string {
  return [
    'worktree-gc',
    encode(o.issueId),
    encode(o.worktreePath),
    encode(o.closedAt),
    encode(o.mode),
  ].join('/')
}
export function connectScanRunKey(o: ConnectScanObservation): string {
  return ['connect-scan', encode(o.machineId), encode(o.lastSeenAt)].join('/')
}
export function automationOccurrenceRunId(
  automationId: AutomationId,
  firedAt: string,
): AutomationRunId {
  return asAutomationRunId(`arun_${encode(automationId)}_${encode(firedAt)}`.slice(0, 128))
}
