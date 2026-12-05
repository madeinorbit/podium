/**
 * THE DEPTH BRAKE'S AMBIENT SCOPE (POD-7842, POD-7833 design D11).
 *
 * A reaction's handler writes through the same write path, so its write can schedule
 * reactions, itself included. While the job runner runs a `reaction.*` handler it opens this
 * scope: "inside reaction R at depth n". The scheduler (`schedule.ts`) stamps depth n+1 on the
 * job rows it saves there (0 outside any), and past {@link REACTION_DEPTH_LIMIT} saves the row
 * {@link REACTION_LOOP_DELAY_MS} later, logs an error naming both reactions, and counts the
 * brake on the scope, which the runner adds to its diagnostics (`loopBraked`).
 *
 * Async context, as the write provenance scope (`write-provenance.ts`): two handlers run at
 * once in one process, and each one's writes are its own.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** Every reaction's job kind starts with this. */
export const REACTION_KIND_PREFIX = 'reaction.'

/** The deepest chain of reactions saved due at once; a deeper one is braked. */
export const REACTION_DEPTH_LIMIT = 8

/** How much later a braked reaction is due: a true loop turns once per this. */
export const REACTION_LOOP_DELAY_MS = 10 * 60_000

/** The reaction a handler runs as, and the brakes its writes met. */
export interface ReactionScope {
  /** The running reaction's job kind (`reaction.<id>`). */
  readonly reaction: string
  /** Its row's depth: 0 when a write outside any reaction scheduled it. */
  readonly depth: number
  /** Job rows its writes saved past the depth limit. */
  braked: number
}

const storage = new AsyncLocalStorage<ReactionScope>()

/** Run `fn` as `scope`'s handler, until it settles. */
export function runInsideReaction<T>(scope: ReactionScope, fn: () => Promise<T>): Promise<T> {
  return storage.run(scope, fn)
}

/** Start independent work without inheriting the caller's reaction scope. */
export function runOutsideReaction<T>(fn: () => T): T {
  return storage.exit(fn)
}

/** The reaction whose handler is running in this async context, if any. */
export function currentReaction(): ReactionScope | undefined {
  return storage.getStore()
}

/** Whether a job kind is a reaction's. */
export function isReactionKind(kind: string): boolean {
  return kind.startsWith(REACTION_KIND_PREFIX)
}
