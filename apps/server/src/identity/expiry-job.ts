import { sweepIdentityExpiry } from '@podium/identity'
import { type JobKinds, jobKinds } from '../modules/jobs/kinds'
import { IDENTITY_CODE_EXPIRY, IDENTITY_INVITATION_EXPIRY } from './expiry-refs'

export function defineIdentityExpiryJobs(registry: JobKinds, now = Date.now) {
  return [IDENTITY_INVITATION_EXPIRY, IDENTITY_CODE_EXPIRY].map((ref) =>
    registry.define({
      ...ref,
      maxItems: 100,
      run: async (ctx) =>
        await ctx.commit(
          async () => {
            const database = ctx.store?.identityDatabase() ?? ctx.database.identityCodesDatabase()
            const result = await sweepIdentityExpiry(database, {
              workspaceId: ctx.workspaceId,
              now: new Date(now()),
              limit: ctx.maxItems,
            })
            return result.next
          },
          (next) => (next === undefined ? 'done' : { again: { at: next } }),
        ),
    }),
  )
}
export const IDENTITY_EXPIRY_JOBS = defineIdentityExpiryJobs(jobKinds)
