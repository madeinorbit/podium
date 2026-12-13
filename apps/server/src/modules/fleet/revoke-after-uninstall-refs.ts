/**
 * THE MACHINE LEAVES THE WORKSPACE AFTER ITS UNINSTALL: THE SCHEDULING HALF (POD-8116).
 *
 * A `machine.uninstall` command that succeeded schedules this job in the transaction that ended
 * it (`uninstall-command.ts`); the background worker's handler revokes the machine in its own
 * transaction (`revoke-after-uninstall-job.ts`). The revoke is not done in the ending transaction
 * itself: revoking ends the machine's commands, and that transaction is the command service's own
 * end of one of them. This module imports no handler, so the kind's module can schedule without
 * loading the job's.
 */
import { asMachineId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { JobKindRef } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

/** The machine to revoke, and the command whose success asked for it (who asked, by its row). */
export const RevokeAfterUninstallPayload = z
  .object({
    machineId: z.string().min(1).max(512),
    commandId: z.string().min(1).max(512),
  })
  .strict()
export type RevokeAfterUninstallPayload = z.infer<typeof RevokeAfterUninstallPayload>

/** One row per machine (key: the machine id): a second schedule joins the first. */
export const MACHINE_REVOKE_AFTER_UNINSTALL: JobKindRef<RevokeAfterUninstallPayload> =
  Object.freeze({
    kind: 'machine.revoke-after-uninstall',
    lane: 'worker',
    payload: RevokeAfterUninstallPayload,
  })

/** Schedule the revoke of `payload.machineId`, due now, in the caller's transaction. */
export async function scheduleRevokeAfterUninstall(
  store: SessionStore,
  payload: RevokeAfterUninstallPayload,
): Promise<void> {
  await scheduleJob(store.database, MACHINE_REVOKE_AFTER_UNINSTALL, {
    workspaceId: store.workspaceId,
    key: asMachineId(payload.machineId),
    payload,
  })
}
