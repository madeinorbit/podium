/**
 * THE CLEANUP OF A CANCELED OPERATION, AS A JOB (POD-8127).
 *
 * A cancel whose kind cleanup could not finish leaves the operation's row terminal with
 * `details.cleanup.status: 'pending'`. Its retry used to be a timer loop in every process with
 * an engine; it is the job `operations.cleanup` now, one row per workspace, NOT recurring:
 *
 *  - the store schedules it, due now, in the transaction that first marks a row's cleanup
 *    pending ({@link OperationStore.update}), so a pending cleanup always has its job;
 *  - a run retries every pending cleanup through the engine, then answers `again` after
 *    {@link OPERATION_CLEANUP_RETRY_MS} while one is still pending, else `done`, and the row ends;
 *  - a machine process's start schedules it once when a pending cleanup is on record
 *    (`installation.ts`), for a row whose job was parked or never written.
 *
 * Its handler reaches the kind's `onCancel` through the workspace's engine, which lives in the
 * machine process: lane `machine-link` (`cleanup-job.ts`).
 *
 * A leaf module: the store schedules the kind without loading its handler.
 */
import { NO_PAYLOAD } from '../jobs/kinds'

/** One row per workspace (key `''`): a second schedule joins the first. */
export const OPERATIONS_CLEANUP = {
  kind: 'operations.cleanup',
  lane: 'machine-link',
  payload: NO_PAYLOAD,
} as const

/** How long a run waits before it retries a cleanup that is still pending. */
export const OPERATION_CLEANUP_RETRY_MS = 60_000
