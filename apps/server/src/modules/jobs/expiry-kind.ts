/**
 * A JOB KIND THAT DELETES EXPIRED ROWS OF ONE WORKSPACE TABLE (POD-7998; design POD-7997 section
 * 2.4). The shape of `identity/expiry-job.ts`, for the server's own short-lived rows.
 *
 * The transaction that inserts a row schedules the kind for the row's workspace, due at the row's
 * expiry (`scheduleJob`, the earlier time wins). A run deletes one bounded batch inside
 * `ctx.commit`, so the batch and the finish commit together, and answers `done` when no row is
 * left or `again` at the earliest remaining expiry. An expiry in the past (a full batch left more
 * expired rows) makes the row due at once. With no rows there is no job row, so an idle
 * workspace costs nothing beyond the due scan every runner issues anyway.
 *
 * Expiry is also checked on every read of such a row; the job only reclaims the space.
 */

import type { WorkspaceId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKind, type JobKindRef, type JobKinds, jobKinds } from './kinds'

/** The most rows one run deletes. */
export const EXPIRY_JOB_BATCH = 100

/** What an expiry kind's `removeExpired` is given: the run's workspace and its store. */
export interface ExpiryJobContext {
  readonly kind: string
  readonly workspaceId: WorkspaceId
  readonly store: SessionStore
}

export interface ExpiryJobKindOptions {
  /**
   * Delete at most `limit` rows that expired at or before `now`, and answer the earliest expiry
   * of the rows left (expired or not), or `undefined` when none is left. Runs inside the run's
   * finishing transaction.
   */
  removeExpired(ctx: ExpiryJobContext, now: number, limit: number): Promise<number | undefined>
  /** Default: the server's registry. Tests pass their own. */
  readonly registry?: JobKinds
  /** Default: `Date.now`. */
  readonly now?: () => number
}

/** Define `ref` as a workspace's expiry kind on lane `worker`. */
export function defineExpiryJobKind(
  ref: JobKindRef<undefined>,
  options: ExpiryJobKindOptions,
): JobKind<undefined> {
  const { removeExpired, registry = jobKinds, now = Date.now } = options
  return registry.define({
    ...ref,
    maxItems: EXPIRY_JOB_BATCH,
    run: async (ctx) => {
      const { store, workspaceId } = ctx
      if (!store || !workspaceId) throw new Error(`${ctx.kind} is a workspace's job`)
      return await ctx.commit(
        async () =>
          await removeExpired({ kind: ctx.kind, workspaceId, store }, now(), ctx.maxItems),
        (next) => (next === undefined ? 'done' : { again: { at: next } }),
      )
    },
  })
}
