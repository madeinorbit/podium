import type { UserId } from '@podium/model'
import type { HostMachine } from '../../host-machine'
import type { SessionStore } from '../../store'

/**
 * Give this server's own machine to `ownerUserId` when nobody holds it yet: rows only, so the
 * installation's start (setup enrollment, the staged first password, `podium setup`) grants it
 * without a registry. False when there is no host machine, its row is missing or revoked, or it
 * already has a custodian.
 */
export async function grantHostMachineIfUnowned(
  store: Pick<SessionStore, 'machines'>,
  host: HostMachine,
  ownerUserId: UserId,
): Promise<boolean> {
  if (!host) return false
  const row = await store.machines.getMachine(host.id)
  if (!row || row.revokedAt || (await store.machines.custodian(host.id)) !== null) return false
  await store.machines.setMachineOwner(host.id, ownerUserId)
  return true
}
