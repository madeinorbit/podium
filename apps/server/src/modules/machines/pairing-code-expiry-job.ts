import { defineExpiryJobKind } from '../jobs/expiry-kind'
import type { JobKinds } from '../jobs/kinds'
import { MACHINE_PAIRING_CODE_EXPIRY } from './pairing-code-expiry-refs'

export { MACHINE_PAIRING_CODE_EXPIRY } from './pairing-code-expiry-refs'

/** Expired machine pairing codes leave in batches; a redeem deletes its own code (POD-7998). */
export function definePairingCodeExpiryJob(registry?: JobKinds, now?: () => number) {
  return defineExpiryJobKind(MACHINE_PAIRING_CODE_EXPIRY, {
    ...(registry ? { registry } : {}),
    ...(now ? { now } : {}),
    removeExpired: async ({ store }, time, limit) => {
      await store.machinePairingCodes.removeExpired(time, limit)
      return await store.machinePairingCodes.earliestExpiry()
    },
  })
}

export const PAIRING_CODE_EXPIRY_JOB = definePairingCodeExpiryJob()
