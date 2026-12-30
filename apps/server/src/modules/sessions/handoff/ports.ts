/**
 * WHAT A HANDOFF'S CALLERS SHARE (POD-8072): who asks, what a move answers, and the pinned
 * not-found sentence. The move itself is a saved record and machine commands (`move.ts`).
 */
import type { CommandPrincipal } from '../../../command-principal'
import type { Capability } from '../../../issue-authz'

/** What a move that ended on the target answers. */
export type HandoffResult = { ok: true; newCwd: string; notice?: string }

/** The pinned not-found sentence of this command (POD-379's oracle pins it). */
export const HANDOFF_UNKNOWN_SESSION = 'unknown session'

/**
 * WHO is asking: from the authenticated transport, never from the payload (ADR 3 D7). It is a
 * separate argument from the command input on purpose: an identity field inside the input
 * object would be a payload identity channel.
 */
export interface HandoffCaller {
  readonly capability: Capability
  /** Complete transport principal; never reconstructed from the manifest. */
  readonly principal: CommandPrincipal
}
