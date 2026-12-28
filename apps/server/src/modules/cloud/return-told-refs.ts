/** The job that says a sandbox came back, by name (POD-9333); the handler is `return-told.ts`. */
import type { MachineId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

export const SANDBOX_RETURN_TOLD: JobKindRef<undefined> = Object.freeze({
  kind: 'cloud-sandbox-return-told',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

export async function scheduleReturnTold(store: SessionStore, machineId: MachineId): Promise<void> {
  await scheduleJob(store.database, SANDBOX_RETURN_TOLD, {
    workspaceId: store.workspaceId,
    key: machineId,
    payload: undefined,
  })
}
