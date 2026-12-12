import { COUNTED_LIMIT_EXPIRY_KIND } from '../../migrations/counted-limit-expiry'
import { type JobKinds, jobKinds, NO_PAYLOAD } from '../jobs/kinds'

/** Deadline triggers schedule one install job per scope, due at its earliest expiry. */
export function defineCountedLimitExpiry(registry: JobKinds, now = Date.now) {
  return registry.define({
    kind: COUNTED_LIMIT_EXPIRY_KIND,
    payload: NO_PAYLOAD,
    maxItems: 100,
    run: async (ctx) =>
      await ctx.commit(
        async () => await ctx.database.countedLimits.sweep(ctx.key, now(), ctx.maxItems),
        (result) => (result.next === undefined ? 'done' : { again: { at: result.next } }),
      ),
  })
}

export const COUNTED_LIMIT_EXPIRY = defineCountedLimitExpiry(jobKinds)
