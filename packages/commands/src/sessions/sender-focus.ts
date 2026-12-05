import { IssueIdField, SessionIdField } from '@podium/model'
import { z } from 'zod'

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

export const senderFocus = senderScreenFocus.extend({
  attachedSessionId: z.string().max(128).pipe(SessionIdField).optional(),
})
export type SenderFocus = z.infer<typeof senderFocus>
