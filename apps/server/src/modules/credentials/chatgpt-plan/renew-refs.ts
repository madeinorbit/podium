import { z } from 'zod'
import type { JobKindRef } from '../../jobs/kinds'

/** What a caller asks of a renewal: the token must have at least this long left afterwards. */
export interface ChatgptRenewPayload {
  readonly minLeftMs: number
}

/**
 * Renews one ChatGPT sign-in with OpenAI (POD-8106): one row per (workspace, credential id), so
 * one renewal call is in flight per sign-in across every server process. A caller that needs a
 * fresh token schedules it due now and waits for the stored token set to change
 * (`keeper.ts`); the handler is `renew-job.ts`.
 */
export const CHATGPT_RENEW: JobKindRef<ChatgptRenewPayload> = Object.freeze({
  kind: 'credentials.chatgpt-renew',
  lane: 'worker',
  payload: z.object({ minLeftMs: z.number().int().nonnegative() }),
})
