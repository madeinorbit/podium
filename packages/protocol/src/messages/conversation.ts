/**
 * PLACING A CONVERSATION FOR ANOTHER CREDENTIAL (credential management §9,
 * "Switching a session to another credential"; epic plan Task 11).
 *
 * A harness keeps its conversation in a file under its configuration
 * directory, and each Podium home is such a directory (§10). Before a session
 * resumes on a credential that lives in another home, the daemon puts the
 * conversation there, as step b of the session's `session.run` command
 * (`SessionRunConversationPlan`): it finds the newest copy of the conversation
 * in any home of the harness, places it at the same relative path in the
 * target home and leaves the source as it was. For a harness whose hidden
 * reasoning is tied to the account that produced it (Codex), a conversation
 * that continues on another account is written without those records
 * (POD-6893 §3).
 *
 * `account` names the account the session is about to run on; `fromAccount`
 * the one it ran on, when the server knows it (a switch saved on the session,
 * POD-8118). Both are a credential id or `none` (the harness's own login).
 * Neither is a secret.
 */

import { AgentKind, ResumeRef, SessionIdField } from '@podium/model'
import { z } from 'zod'

/** A credential id, or `none` for the harness's own login. */
const ConversationAccount = z.string().min(1).max(128)

/** Where a resume's conversation goes, and from which account it comes. */
export const ConversationPlan = z.object({
  sessionId: SessionIdField,
  agentKind: AgentKind,
  resume: ResumeRef,
  /** The home the session resumes in (`default`: the harness's own directory). */
  toHomeId: z.string().min(1),
  /**
   * How the target credential reaches the harness. `env` with `toHomeId`
   * `default` is a credential Podium passes in: on a machine with a managed
   * install of the harness it runs in the Podium home instead (managed
   * installs §4.3), so the daemon places the conversation there.
   */
  toDelivery: z.enum(['env', 'home']).optional(),
  account: ConversationAccount,
  fromAccount: ConversationAccount.optional(),
  /** Codex: the model provider the target runs on, recorded in the copy. */
  modelProvider: z.string().min(1).max(64).optional(),
})
export type ConversationPlan = z.infer<typeof ConversationPlan>

/**
 * `in-place`: the newest copy was already in the target home and nothing was
 * written. `copied`: placed from another home. `rewritten`: rewritten in the
 * target home without the old account's reasoning (the original kept aside).
 */
export const ConversationPlacement = z.enum(['in-place', 'copied', 'rewritten'])
export type ConversationPlacement = z.infer<typeof ConversationPlacement>
