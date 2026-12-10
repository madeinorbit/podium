/**
 * UNINSTALLING PODIUM FROM A MACHINE (managed installs, section 12 item 14).
 *
 * `podium uninstall` on the machine, and "Uninstall Podium" in the machine
 * menu, do the same thing: stop Podium's services, undo the edits Podium made
 * in the person's harness folders, remove Podium's service units, and remove
 * Podium's own files. The person's own harness installs and folders are never
 * removed.
 *
 * The menu asks with the machine command `machine.uninstall` (POD-8116). Its
 * body is {@link MachineUninstallCommandBody}. The daemon undoes the home edits,
 * schedules `podium uninstall` outside its own service a few seconds later,
 * and reports {@link MachineUninstallCommandResult}; the removal then stops the
 * services (the daemon with them) and removes the rest. Once the command has
 * succeeded, the server removes the machine from the workspace by a job of the
 * background worker.
 */

import { z } from 'zod'

/**
 * What became of one edit Podium made in a harness folder:
 * - `restored`: the prior value is back (or the file Podium owned is gone);
 * - `changed`: the file changed since Podium's edit, so it was left alone;
 * - `failed`: the undo could not be done (`reason` says why).
 */
export const UninstallEditStatus = z.enum(['restored', 'changed', 'failed'])
export type UninstallEditStatus = z.infer<typeof UninstallEditStatus>

export const UninstallEditOutcome = z.object({
  harness: z.string(),
  /** The file Podium had edited. */
  file: z.string(),
  status: UninstallEditStatus,
  reason: z.string().optional(),
})
export type UninstallEditOutcome = z.infer<typeof UninstallEditOutcome>

/** True when nothing stands in the way of removing Podium's state folder. */
export function everyEditRestored(outcomes: readonly UninstallEditOutcome[]): boolean {
  return outcomes.every((outcome) => outcome.status === 'restored')
}

/**
 * THE BODY OF A `machine.uninstall` COMMAND: uninstall Podium from this
 * machine. With `force`, Podium's state folder is removed even when an edit
 * could not be undone. The machine is the command's own.
 */
export const MachineUninstallCommandBody = z
  .object({
    force: z.boolean().optional(),
  })
  .strict()
export type MachineUninstallCommandBody = z.infer<typeof MachineUninstallCommandBody>

/** The most edit outcomes a result carries; a machine with more reports the first ones. */
export const UNINSTALL_OUTCOMES_MAX = 500

/**
 * What a `machine.uninstall` command ends with.
 * - `succeeded`: `scheduled` (the removal starts a few seconds later, outside
 *   the daemon's service); `outcomes`, each edit's result, and `removesState`,
 *   false when an edit was not restored and `force` was not given (the
 *   services are removed but Podium's state folder stays). A daemon that
 *   restarted after scheduling reports `scheduled` alone.
 * - `failed`: `error`, the machine's own words; `outcomes` when the edits were
 *   undone but the removal could not start.
 */
export const MachineUninstallCommandResult = z.object({
  scheduled: z.boolean().optional(),
  outcomes: z.array(UninstallEditOutcome).max(UNINSTALL_OUTCOMES_MAX).optional(),
  removesState: z.boolean().optional(),
  error: z.string().max(2000).optional(),
})
export type MachineUninstallCommandResult = z.infer<typeof MachineUninstallCommandResult>
