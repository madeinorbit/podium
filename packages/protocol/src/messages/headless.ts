import { AccountIdField, SessionIdField } from '@podium/model'
import { z } from 'zod'

// ---- Headless harness sessions ----
// A headless session is a persistent harness session driven turn-by-turn by the
// daemon (Claude Agent SDK / `codex exec resume` / session-pinned one-shots)
// with NO PTY — the harness owns context via its resume id, and its transcript
// file feeds the normal tail → transcriptDelta pipeline. The event schemas
// feed the server→web activity frame in the ServerMessage union.

const HeadlessHarnessSessionFields = z.object({
  /** The harness's own session id (resume value for the next turn).
   *  UNBRANDED BY DECISION: harness-minted, so it names the harness's id space
   *  and not Podium's `SessionId` — see `ids/brands.ts`, which lists a resume
   *  ref among the ids that must stay raw. */
  harnessSessionId: z.string().optional(),
})

/** Mid-turn progress from the daemon driver: cumulative partial assistant text
 *  (claude/codex only) or a coarse status change. Small on purpose — the real
 *  transcript items arrive via the transcript tail; these only animate the turn. */
export const HeadlessTurnEvent = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('partial-text'),
    /** Cumulative text of the CURRENT assistant message (not a delta). */
    text: z.string(),
    /** Driver-specific hint identifying the in-progress item (message uuid/item id). */
    itemHint: z.string().optional(),
  }),
  z.object({
    kind: z.literal('status'),
    status: z.enum(['starting', 'running', 'tool']),
    /** Human label (e.g. the tool name) for status 'tool'. */
    label: z.string().optional(),
    ...HeadlessHarnessSessionFields.shape,
  }),
])
export type HeadlessTurnEvent = z.infer<typeof HeadlessTurnEvent>

// server -> web: live turn activity for a headless session (Phase B emits it;
// schema defined now). Extends the turn event with turn boundary markers.
export const HeadlessActivityEvent = z.discriminatedUnion('kind', [
  ...HeadlessTurnEvent.options,
  z.object({ kind: z.literal('turn-start') }),
  z.object({ kind: z.literal('turn-end'), error: z.string().optional() }),
])
export type HeadlessActivityEvent = z.infer<typeof HeadlessActivityEvent>
export const HeadlessActivityMessage = z.object({
  type: z.literal('headlessActivity'),
  sessionId: SessionIdField,
  event: HeadlessActivityEvent,
})
export type HeadlessActivityMessage = z.infer<typeof HeadlessActivityMessage>

export const HeadlessTurnAckMessage = z.object({
  type: z.literal('headlessTurnAck'),
  turnId: z.string(),
  sessionId: SessionIdField,
  accountId: AccountIdField,
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
})
