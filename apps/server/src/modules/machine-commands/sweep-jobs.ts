/**
 * THE MACHINE COMMAND SWEEP AS JOBS: THE SCHEDULING HALF (POD-7291).
 *
 * The sweep that ran on a timer in every process is two background jobs, one row each per
 * workspace (key `''`):
 *
 * - `machine-commands.expire` is due at the earliest `start_by` of a waiting command never
 *   handed over. Creating such a command schedules it (the earlier due time wins); a run expires
 *   what is past `start_by` and schedules itself at the next one, or finishes.
 * - `machine-commands.purge` is due when the earliest ended command leaves its retention time.
 *   Every end of a command schedules it (`announceEnded`); a run removes what is past retention
 *   and schedules itself at the next one, or finishes.
 *
 * Both run in the caller's transaction, so the job exists exactly when its reason does. The
 * handlers are in `sweep-job-kinds.ts`, which reads this module's names; this module imports no
 * handler, so `commands.ts` can schedule without an import cycle.
 */
import type { SessionStore } from '../../store'
import type { MachineCommandRow } from '../../store/machine-commands'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

export const MACHINE_COMMAND_EXPIRE_JOB: JobKindRef<undefined> = Object.freeze({
  kind: 'machine-commands.expire',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

export const MACHINE_COMMAND_PURGE_JOB: JobKindRef<undefined> = Object.freeze({
  kind: 'machine-commands.purge',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

/** How long an ended command stays in the server's table (operator, 2026-12-01). */
export const MACHINE_COMMAND_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** A command with this `start_by` was created: the expiry job is due by then. */
export async function scheduleCommandExpiry(store: SessionStore, startBy: number): Promise<void> {
  await scheduleJob(store.database, MACHINE_COMMAND_EXPIRE_JOB, {
    workspaceId: store.workspaceId,
    payload: undefined,
    due: { at: startBy },
  })
}

/** These commands ended: the removal job is due when the earliest leaves its retention. */
export async function scheduleCommandPurge(
  store: SessionStore,
  rows: readonly MachineCommandRow[],
): Promise<void> {
  let earliest: number | undefined
  for (const row of rows) {
    if (row.endedAt === null) continue
    earliest = earliest === undefined ? row.endedAt : Math.min(earliest, row.endedAt)
  }
  if (earliest === undefined) return
  await scheduleJob(store.database, MACHINE_COMMAND_PURGE_JOB, {
    workspaceId: store.workspaceId,
    payload: undefined,
    due: { at: earliest + MACHINE_COMMAND_RETENTION_MS },
  })
}
