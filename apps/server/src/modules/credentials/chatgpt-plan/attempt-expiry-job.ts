import { defineExpiryJobKind } from '../../jobs/expiry-kind'
import type { JobKinds } from '../../jobs/kinds'
import { CHATGPT_ATTEMPT_EXPIRY } from './attempt-expiry-refs'

export { CHATGPT_ATTEMPT_EXPIRY } from './attempt-expiry-refs'

/** ChatGPT sign-in attempts leave in batches at their `delete_at` (POD-7999). */
export function defineChatgptAttemptExpiryJob(registry?: JobKinds, now?: () => number) {
  return defineExpiryJobKind(CHATGPT_ATTEMPT_EXPIRY, {
    ...(registry ? { registry } : {}),
    ...(now ? { now } : {}),
    removeExpired: async ({ store }, time, limit) => {
      await store.chatgptSignInAttempts.removeExpired(time, limit)
      return await store.chatgptSignInAttempts.earliestDeleteAt()
    },
  })
}

export const CHATGPT_ATTEMPT_EXPIRY_JOB = defineChatgptAttemptExpiryJob()
