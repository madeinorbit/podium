/**
 * THE HTTP ANSWER TO A WRITE A SUSPENSION REFUSED (POD-8490). A workspace's write lock refuses
 * every write while the workspace is suspended (`WorkspaceSuspendedError`,
 * `store/executor/errors.ts`); every Hono error handler that can see a write asks this first,
 * so the refusal answers `workspace_suspended` (403) in words, not 500. tRPC answers the same
 * refusal in `trpc.ts`.
 */

import { workspaceSuspendedIn } from './store/executor/errors'

/** The HTTP answer to a write a suspension refused: `workspace_suspended`, 403. */
export interface WorkspaceSuspendedAnswer {
  readonly status: 403
  readonly body: { readonly error: 'workspace_suspended'; readonly message: string }
}

/**
 * The HTTP answer for `error` when it is, or wraps, a write a suspension refused
 * (`WorkspaceSuspendedError`); undefined for anything else. Every Hono error handler that can
 * see a write asks this first, so the refusal answers in words, not 500.
 */
export function workspaceSuspendedAnswer(error: unknown): WorkspaceSuspendedAnswer | undefined {
  const suspended = workspaceSuspendedIn(error)
  if (suspended === undefined) return undefined
  return { status: 403, body: { error: suspended.code, message: suspended.message } }
}
