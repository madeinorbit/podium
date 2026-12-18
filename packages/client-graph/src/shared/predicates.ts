/** The pool and client-core share the model's scalar lifecycle rules. */
export { isFinished, isClosed, isExcluded } from '@podium/model/browser'

/** Cancelled, duplicate and superseded work contributes no remaining progress (the active-work rule's, POD-5593). */
export { issueAbandoned } from '@podium/model/browser'

/** Two status-glyph answers match when the stage and close reason match. */
export function sameIssueStatus(
  a: { readonly stage: string; readonly closedReason?: string | null } | undefined,
  b: { readonly stage: string; readonly closedReason?: string | null } | undefined,
): boolean {
  return a === b || (!!a && !!b && a.stage === b.stage && a.closedReason === b.closedReason)
}
