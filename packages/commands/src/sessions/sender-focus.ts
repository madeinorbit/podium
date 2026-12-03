/**
 * SENDER FOCUS: what the sending client app has on screen at the moment of a
 * send, and a session the person attached to that one message (POD-7777).
 *
 * Every chat send may carry it (`sessions.sendText`, `sessions.resumeAndSend`),
 * for every session: the server keeps it on the message only until the
 * message's context is composed, and hands it to the message context providers
 * then. It was the superagent's own turn input (`superagentUserFocus`) and
 * moved here, definition and all, when the ordinary message gained a place for
 * context; `superagentUserFocus` is this same object under its old name.
 */
import { IssueIdField, SessionIdField } from '@podium/model'
import { z } from 'zod'

/**
 * WHAT THE CLIENT SAYS THE USER IS LOOKING AT (#225). Moved from
 * `apps/server/src/modules/superagent/global.ts`, definition and all, rather
 * than restated: a second `z.object({…})` with the same keys is
 * byte-identical on the wire and therefore INVISIBLE to the golden fixtures
 * (POD-305). One instance exists, the contracts below reference it, and
 * `contracts.test.ts` asserts identity with `toBe` per arm. No re-export shim
 * was left in `global.ts` — every import site was repointed, which is the rule
 * POD-311 set when it absorbed the protocol contract sets.
 *
 * Ids only. The server resolves them to names and titles so a client cannot
 * dress them up — the reason `focusedSessionId` is `.max(128).pipe(...)` and
 * not a free string. The `.max(128)` before the shared brand is POD-362's
 * shape and is KEPT: a local `.brand()` here would be byte-identical and
 * invisible to every fixture.
 */
export const senderScreenFocus = z.object({
  /** The web's top-level surface: 'workspace' | 'issues' | 'settings' | … */
  view: z.string().max(40).optional(),
  /** Selected worktree/repo path in the sidebar. */
  worktreePath: z.string().max(1024).optional(),
  /** Selected issue (issue-as-workspace), by id. */
  issueId: z.string().max(128).pipe(IssueIdField).optional(),
  /** The session in the focused pane, and any other on-screen ones. */
  focusedSessionId: z.string().max(128).pipe(SessionIdField).optional(),
  /** Raised from 4 to 8 (POD-782). Four was the two-pane world's number, and a
   *  layout may split further — a pane the operator can see but the payload
   *  silently dropped is the orchestrator being told a smaller truth than the
   *  screen tells. Still bounded: this is a prompt block, not a session list. */
  visibleSessionIds: z.array(z.string().max(128).pipe(SessionIdField)).max(8).optional(),
  /** An open file tab in the focused pane. */
  filePath: z.string().max(1024).optional(),
  /**
   * EVERY file/artifact tab on screen, not just the focused pane's (POD-782).
   *
   * `filePath` reports one tab and only when it happens to hold focus, so
   * "what tabs do I have open" — the question a person means when they say
   * "this file" or "these files" — was unanswerable. The focused one stays
   * separately named because focus is a different fact from openness.
   */
  openFilePaths: z.array(z.string().max(1024)).max(12).optional(),
  /**
   * The issue DETAIL DRAWER, when one is open (POD-782). It sits over the
   * workspace and is what the operator is actually reading, while `issueId`
   * still names the selected workspace underneath — so reporting only the
   * latter names the wrong issue for the whole time the drawer is up.
   */
  openIssueId: z.string().max(128).pipe(IssueIdField).optional(),
})
export type SenderScreenFocus = z.infer<typeof senderScreenFocus>

/**
 * The focus a chat send carries: the screen, plus ONE session the person
 * attached to this message. Attaching is an act done once (the superagent's
 * "Ask (BTW)"), not a fact of the screen, so it is a field of its own and is
 * never inferred from a session merely being on screen.
 */
export const senderFocus = senderScreenFocus.extend({
  attachedSessionId: z.string().max(128).pipe(SessionIdField).optional(),
})
export type SenderFocus = z.infer<typeof senderFocus>
