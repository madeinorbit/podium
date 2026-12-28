/** A member opts in once. Job rows contain IDs only, never paths or file contents. */
import { joinKey, keySegment } from '@podium/blob-store'
import type { MachineId, UserId } from '@podium/model'
import type { SessionStore } from '../../store'
import { deleteBlobsLater } from '../files/delete-blobs-later'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

export const SANDBOX_SETUP_PREFERENCE = 'sandboxes.bringAgentSetup'
export const SETUP_REFRESH: JobKindRef<undefined> = {
  kind: 'machines.setup-refresh',
  lane: 'worker',
  payload: NO_PAYLOAD,
}
export const SETUP_INSTALL: JobKindRef<undefined> = {
  kind: 'machines.setup-install',
  lane: 'worker',
  payload: NO_PAYLOAD,
}
export const setupKey = (id: string) => joinKey('sandbox-setup', keySegment(id))

export async function setupEnabled(store: SessionStore, owner: UserId) {
  return (
    (await store.settings.userPreferences.get(owner, SANDBOX_SETUP_PREFERENCE)) === true &&
    !!(await store.users.get(owner))
  )
}

function schedule(store: SessionStore, kind: JobKindRef<undefined>, key: string) {
  return scheduleJob(store.database, kind, {
    workspaceId: store.workspaceId,
    key,
    payload: undefined,
  })
}

export async function forgetSandboxSetup(store: SessionStore, owner: UserId) {
  await store.database.jobs.cancel(store.workspaceId, SETUP_REFRESH.kind, owner)
  const ref = await store.settings.sandboxSetup(owner)
  if (ref.saved) await deleteBlobsLater(store, store.workspaceId, [setupKey(ref.saved.id)])
  // Keep the counter across opt-outs. A previous disk can still have a receipt.
  await store.settings.saveSandboxSetup(owner, { version: ref.version + 1 })
}

// A first sandbox, or a new one after a quiet week, starts the checks
// alongside provisioning even if the member already has a saved copy.
export async function setupSandboxCreated(store: SessionStore, owner: UserId) {
  if (await setupEnabled(store, owner)) await schedule(store, SETUP_REFRESH, owner)
}

/** In the same transaction as the member's own preference edit. */
export async function sandboxSetupChanged(store: SessionStore, owner: UserId) {
  if (await setupEnabled(store, owner)) await schedule(store, SETUP_REFRESH, owner)
  else await forgetSandboxSetup(store, owner)
}

/** The first connection and every wake. A cloud machine can never be a donor. */
export async function setupMachineConnected(store: SessionStore, machine: MachineId) {
  const owner = await store.machines.custodian(machine)
  if (!owner || !(await setupEnabled(store, owner))) return
  const cloud = await store.cloudMachines.get(machine)
  if (!cloud) await schedule(store, SETUP_REFRESH, owner)
  else if (cloud.purpose === 'sandbox' && cloud.createdByUserId === owner)
    await schedule(store, SETUP_INSTALL, machine)
}

/** Every route through clone-start ends at this hand-over, including a login
 * release, a move or a wake. No second durable wait: a stalled worker must
 * never block a start. Only the daemon waits, at most two seconds. */
export async function sandboxSetupForRun(
  store: SessionStore,
  machine: MachineId,
  owner: UserId,
): Promise<{ sandboxSetupVersion?: number }> {
  const cloud = await store.cloudMachines.get(machine)
  if (
    cloud?.purpose !== 'sandbox' ||
    cloud.createdByUserId !== owner ||
    !(await setupEnabled(store, owner))
  )
    return {}
  const ref = await store.settings.sandboxSetup(owner)
  if (!ref.saved) await schedule(store, SETUP_REFRESH, owner)
  else await schedule(store, SETUP_INSTALL, machine)
  return { sandboxSetupVersion: ref.saved ? ref.version : ref.version + 1 }
}
