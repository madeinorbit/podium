/**
 * Cancellation has two halves (POD-8479). The machine child's engine calls `onCancel`
 * directly to stop its live runners. A terminal row whose cleanup is pending schedules
 * this worker retry in the same transaction. The retry reads only rows and installation
 * files: it never recreates an engine or replays a hook against lost process state.
 */
import { NO_PAYLOAD } from '../jobs/kinds'

/** One row per workspace (key `''`): a second schedule joins the first. */
export const OPERATIONS_CLEANUP = {
  kind: 'operations.cleanup',
  lane: 'worker',
  payload: NO_PAYLOAD,
  selfHostedOnly: true,
} as const

/** A missing release proof needs the operator, rather than an invented successful cancel. */
export type DurableCleanupResult =
  | { status: 'complete' }
  | { status: 'needs-attention'; pending: Array<{ what: string }> }
