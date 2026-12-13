/**
 * A SIGN-IN ATTEMPT'S SAVED DEADLINE: THE HANDLER (POD-8117).
 *
 * One `credentials.sign-in-expire` row per attempt (key: the attempt's id), due when the attempt
 * must next be looked at: its `expires_at` while it is open (30 minutes after the start, or 30 s
 * after its terminal exited 0), and 15 minutes after its end, when its row is deleted. The run
 * decides from the row in ONE transaction with the job's finish ({@link signInAttemptDue}), so a
 * run twice, or too early, changes nothing and schedules itself again. Database only: it runs in
 * the background worker, which holds no session object and no machine link.
 */
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { commandEndedContext } from '../machine-commands'
import { SIGN_IN_EXPIRE_JOB, signInAttemptDue } from './sign-in-attempts'

/** Declare the kind with `registry`; tests pass their own registry and clock. */
export function defineSignInExpireJob(registry: JobKinds = jobKinds, now: () => number = Date.now) {
  return registry.define({
    ...SIGN_IN_EXPIRE_JOB,
    maxItems: 1,
    run: async (ctx) => {
      const store = ctx.store
      if (store === undefined) throw new Error(`${ctx.kind} is a workspace's job`)
      return await ctx.commit(
        async () =>
          await signInAttemptDue(commandEndedContext(store), ctx.payload.attemptId, now()),
        (next) => (next === undefined ? 'done' : { again: { at: next } }),
      )
    },
  })
}

export const SIGN_IN_EXPIRE_JOB_KIND = defineSignInExpireJob()
