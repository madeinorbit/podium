/** The job that looks whether anybody still uses a sandbox, by name (POD-9333): what asking for
 *  it needs. The handler is in `end.ts`. */
import type { MachineId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

/** One row per sandbox (key: its machine id): a burst of ends looks once. */
export const SANDBOX_END: JobKindRef<undefined> = Object.freeze({
  kind: 'cloud-sandbox-end',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

/**
 * Somebody may have stopped or started using `machineId`: look, in the caller's transaction.
 * Nothing for a machine that is no sandbox.
 */
export async function askSandboxEnd(
  store: SessionStore,
  machineId: MachineId | null | undefined,
): Promise<void> {
  if (!machineId || (await store.cloudMachines.get(machineId))?.purpose !== 'sandbox') return
  await scheduleJob(store.database, SANDBOX_END, {
    workspaceId: store.workspaceId,
    key: machineId,
    payload: undefined,
  })
}
