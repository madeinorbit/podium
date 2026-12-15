/**
 * THE `secrets.seal` JOB (POD-8454): see `secrets-seal.ts` for when it is scheduled.
 *
 * SAFE TO REPEAT: `sealInPlace` skips a sealed row and replaces a plain one only while it still
 * holds the value read. A vault that cannot seal (locked, or its key file missing) fails the
 * run; the row is retried and then parked, and self-hosted plain rows stay readable meanwhile.
 * Hosted never adopts plaintext: the scan leaves it untouched and warns with its key name.
 */
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { SECRETS_SEAL } from './secrets-seal'

/** Declare the kind with `registry`; tests pass their own. */
export function defineSecretsSealJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...SECRETS_SEAL,
    // A handful of rows: three per workspace, three per install.
    maxItems: 1,
    run: async (ctx) => {
      if (ctx.store) await ctx.store.secrets.sealInPlace()
      else await ctx.database.sealInstallSecrets()
      return 'done'
    },
  })
}

export const SECRETS_SEAL_JOB = defineSecretsSealJob()
