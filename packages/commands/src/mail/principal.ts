/**
 * THE mail principal policy — the answer to "who is `operator`?" once `operator`
 * stops being one person.
 *
 * Today `senderFromCapability` maps capability scope `all` to sender kind
 * `operator`, and that kind carries real privileges in the substrate: the body is
 * delivered UNWRAPPED and byte-faithful, the sender skips the wake cooldown, its
 * spawns are free of the daily budget, and the rendered labels read "the
 * operator". That was sound while exactly one human held scope `all`. With
 * several people it is a role held by everyone who can log in, and readiness
 * §3.2 requires every role-level attribution to name a person.
 *
 * This module is the recorded policy, as pure functions, at L1 — so the delivery
 * service, the brakes and the label renderer all consult ONE answer rather than
 * three `fromKind === 'operator'` comparisons that can drift apart. It decides
 * nothing about transport and touches no service.
 *
 * WHAT IT DOES NOT DO: it never derives a principal from payload. Every function
 * here takes an ALREADY-STAMPED sender (ADR 3 D7); there is no input through
 * which a client could name itself.
 */

import type { IssueId, SessionId, UserId } from '@podium/model'

/**
 * A sender principal as the mail substrate stamps it, with the multi-user half
 * added. This is the L3 `MessageSender` union widened by `user` — the human at
 * the root of the delegation chain (readiness §3.1.3 A1: exactly one human per
 * chain), resolved live at every apply, never a capability snapshot.
 *
 * `user: null` is the single-user present, and it is also the permanent answer
 * for the principal that never gets a human: a `system` job (ADR 3 Amendment 1 D21.2 — "has no `onBehalfOf` and
 * must not be assigned one") and a legacy row written before user accounts.
 */
export interface MailSenderPrincipal {
  readonly kind: 'operator' | 'system' | 'agent'
  readonly user: UserId | null
  readonly issueId?: IssueId
  readonly sessionId?: SessionId
  readonly name?: string
}

/**
 * Is this a HUMAN typing, as opposed to something acting for one?
 *
 * DECISION (recorded for the acceptance criterion "which principal earns the
 * unwrapped byte-faithful body"): the unwrapped body belongs to **any
 * authenticated human principal**, not to an admin grade.
 *
 * Why not admin-only: "unwrapped = a person typed this" is an invariant the
 * receiver's prime rules trust — it is the reason a question is the one carve-out
 * (a question needs its envelope to constrain the answer). Being a person is not
 * a privilege level. Gating byte-fidelity on admin grade would mean a member's
 * words arrive rewritten while an admin's arrive verbatim, which is a fidelity
 * difference dressed up as a permission, and it would make the receiver's
 * "unwrapped means a human" reading FALSE for members rather than merely narrow.
 *
 * Why not "anyone with scope all": that is the thing being replaced. Scope `all`
 * is a capability breadth; `operator` must become an identity.
 */
export const isHumanPrincipal = (sender: MailSenderPrincipal): boolean => sender.kind === 'operator'

/**
 * Byte-faithful, envelope-free delivery (readiness §3.2): a person's own words.
 * Questions are excepted because the envelope is what constrains the receiver to
 * answer-then-resume. No server sender is delivered this way: auto-continue was
 * the one exception (POD-4846) and is wrapped since POD-4868, so every message
 * that is not a person's own words carries its id in the text.
 */
export const deliversUnwrapped = (sender: MailSenderPrincipal, kind: string): boolean =>
  isHumanPrincipal(sender) && kind !== 'question'

/**
 * The system sender that types 'continue' into an errored agent (POD-4846).
 * Its message is wrapped in the short frame, like an automation's prompt
 * (POD-4868): the id line and the end line, none of the rules for mail an
 * agent answers.
 */
export const AUTO_CONTINUE_SENDER = 'auto-continue'

export const exemptFromWakeCooldown = (sender: MailSenderPrincipal): boolean =>
  isHumanPrincipal(sender) || sender.kind === 'system'

export function senderBrakeKey(sender: MailSenderPrincipal): string {
  switch (sender.kind) {
    case 'agent':
      return `agent:${sender.sessionId ?? sender.issueId ?? '?'}`
    case 'system':
      return `system:${sender.name ?? '?'}`
    case 'operator':
      return sender.user === null ? sender.kind : `${sender.kind}:${sender.user}`
  }
}

export const operatorAddressee = (sender: MailSenderPrincipal): UserId | null => {
  if (sender.kind === 'system') return null
  return sender.user
}

/**
 * How the envelope names the sender. `'the operator'` was a role reading as an
 * identity; §3.2 requires a person. `displayName` is resolved by the caller from
 * the user aggregate (POD-1075) — this function decides WHICH name is used, not
 * where it is stored.
 */
export function senderLabel(
  sender: MailSenderPrincipal,
  displayName: (user: UserId) => string | null,
): string {
  if (sender.kind === 'operator') {
    const name = sender.user === null ? null : displayName(sender.user)
    return name ?? 'the operator'
  }
  if (sender.kind === 'system') return sender.name ?? 'system'
  return sender.sessionId ? `session:${sender.sessionId}` : 'an agent'
}
