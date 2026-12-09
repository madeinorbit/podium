import { type JobKindRef, NO_PAYLOAD } from '../../jobs/kinds'

/**
 * Deletes ChatGPT sign-in attempts ten minutes after they ended (POD-7999). One row per workspace
 * that holds an attempt: the start schedules it, due at the attempt's `delete_at`, in the
 * transaction that saves the attempt.
 */
export const CHATGPT_ATTEMPT_EXPIRY: JobKindRef<undefined> = Object.freeze({
  kind: 'credentials.chatgpt-attempt-expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
})
