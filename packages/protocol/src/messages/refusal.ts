import { NOT_IN_CONVERSATION_CAUSES, type NotInConversationCause } from '@podium/model'
import { z } from 'zod'

// ---------------------------------------------------------------------------
// Refusals — synchronous and EXPECTED, not errors
// ---------------------------------------------------------------------------

export const RefusalReason = z.enum([
  'needs_user',
  'lease_held',
  'unsupported',
  'no_resume_ref',
  'session_ended',
  'not_running',
  'staging_failed',
  'busy',
  // APPENDED, and the position matters: the golden fixture samples enum member
  // `min(arm, len-1)` over arms 0..7, so a ninth member added at the END leaves
  // every existing sample byte-identical. See __fixtures__/sampler.ts.
  'no_archive_yet',
  // APPENDED for the same reason, and behind `no_archive_yet` for the same
  // arithmetic: a tenth member at the END leaves every existing golden sample
  // byte-identical. `configure()` with a value the harness cannot take
  // (POD-3081) — the field is real, the value is not.
  'invalid_value',
  // APPENDED, last for the same arithmetic. An interrupt named a turn
  // (POD-6397) and that turn had already ended: nothing was stopped, and the
  // turn running now, if any, was not touched.
  'turn_ended',
  // APPENDED, last for the same arithmetic. The terminal's input box held
  // text Podium may not send for the whole wait (POD-9033): nothing was typed.
  'input_held',
])
export type RefusalReason = z.infer<typeof RefusalReason>

export const DELIVERY_FAILURE_CAUSES = [
  'not-accepting-input',
  'unconfirmed',
  'rejected-by-agent',
  // A PROVEN "NO" FROM THE PROGRAM'S OWN EVIDENCE (POD-4887; POD-4819 §6.1 N2b,
  // N3, N4): typed, and not in the agent's conversation. See
  // `NOT_IN_CONVERSATION_CAUSES` for each, and CAP_DELIVERY_NOT_IN_CONVERSATION
  // for who may be told.
  ...NOT_IN_CONVERSATION_CAUSES,
] as const
export type DeliveryFailureCause = (typeof DELIVERY_FAILURE_CAUSES)[number]

export const Refusal = z.object({
  reason: RefusalReason,
  /** Harness detail for diagnostics. NEVER parsed for control flow — that is
   *  what the typed `reason` is for. */
  detail: z.string().optional(),
  /** Direct request-rejection evidence. A newer cause never costs the refusal. */
  cause: z.enum(DELIVERY_FAILURE_CAUSES).optional().catch(undefined),
})
export type Refusal = z.infer<typeof Refusal>
