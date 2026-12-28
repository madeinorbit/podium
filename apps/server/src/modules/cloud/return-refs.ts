/** What a start that waits for a sandbox's return needs to know of it (POD-9333): the wait's name
 *  and whether there is one. The return itself is `return.ts`. */
import type { MachineId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machine-row'

const WAIT = 'sandbox-return:'

/** What `start_waits_on` names while a session waits for the work of its sandbox to come back. */
export const returnWaitId = (machineId: MachineId): string => `${WAIT}${machineId}`
export const isReturnWait = (waitsOn: string | null | undefined): boolean =>
  waitsOn?.startsWith(WAIT) === true

/** A return that is not finished (`cloud_machines.return_json`). */
export const ReturnState = z.object({
  /** The commands not ended yet; a clone names the path the repository had before. */
  open: z.record(z.string(), z.string().nullable()),
  /** Why it stopped, as a person reads it. The next use tries again. */
  failed: z.string().optional(),
})
export type ReturnState = z.infer<typeof ReturnState>

export const returnStateOf = (row: Pick<CloudMachineRow, 'returnJson'>): ReturnState | undefined =>
  row.returnJson ? ReturnState.parse(JSON.parse(row.returnJson)) : undefined

/**
 * What a run on `machineId` waits for: its sandbox is deleted, or is being deleted, or its saved
 * work is not back in it yet. `undefined`: nothing, or it is no sandbox.
 */
export async function returnWaitOf(
  store: Pick<SessionStore, 'cloudMachines'>,
  machineId: MachineId,
): Promise<string | undefined> {
  const row = await store.cloudMachines.get(machineId)
  if (row?.purpose !== 'sandbox') return undefined
  const gone = row.powerDesired === 'deleted' || row.powerObserved === 'deleted'
  return gone || row.returnJson !== null ? returnWaitId(machineId) : undefined
}
