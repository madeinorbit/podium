import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'

/**
 * Deletes expired machine pairing codes (POD-7998). One row per workspace that holds a code: the
 * mint schedules it, due at the code's expiry, in the transaction that saves the code.
 */
export const MACHINE_PAIRING_CODE_EXPIRY: JobKindRef<undefined> = Object.freeze({
  kind: 'machines.pairing-code-expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
})
