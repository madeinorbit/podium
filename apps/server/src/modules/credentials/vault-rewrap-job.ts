/**
 * Rewraps data keys only. Each workspace write is scoped, safe during suspension,
 * and compares the wrap read before encryption, so a reset or purge cannot be undone.
 * A crash may repeat a page; already current wraps do no work. The cursor and finish
 * commit together, and the next sweep starts at the beginning to catch late writers.
 */
import { isWorkspaceWrappedDataKey } from '@podium/runtime/vault-key'
import { rewrapWorkspaceVaultKey, vaultKeyRotationPage } from '../../store/credentials'
import { fleetDb, systemWriteQueries } from '../../store/executor/sync-drizzle'
import { systemWrite } from '../../workspace-lifecycle'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { VAULT_REWRAP, VAULT_REWRAP_EVERY_MS } from './vault-rewrap'

export function defineVaultRewrapJob(registry: JobKinds = jobKinds, maxItems = 50) {
  return registry.define({
    ...VAULT_REWRAP,
    maxItems,
    recurring: { everyMs: VAULT_REWRAP_EVERY_MS },
    run: async (ctx) => {
      if (ctx.workspaceId !== undefined) throw new Error('vault.rewrap is an install job')
      const provider = await ctx.database.vaultKeyProvider()
      ctx.signal.throwIfAborted()
      await ctx.database.installSecrets.rewrapVaultKey(provider)
      const page = await vaultKeyRotationPage(
        fleetDb(ctx.database.queries),
        ctx.payload?.after ?? '',
        ctx.maxItems,
      )
      for (const row of page) {
        ctx.signal.throwIfAborted()
        if (
          row.keyId === provider.keyId &&
          isWorkspaceWrappedDataKey(Buffer.from(row.wrappedDataKey, 'base64'))
        )
          continue
        const queries = systemWriteQueries(ctx.database.queries, row.workspaceId, systemWrite)
        await rewrapWorkspaceVaultKey(queries, provider)
      }
      ctx.signal.throwIfAborted()
      const last = page.at(-1)
      const payload = page.length === ctx.maxItems && last ? { after: last.workspaceId } : undefined
      const more = payload !== undefined
      return await ctx.commit(
        async () => {
          await scheduleJob(ctx.database, VAULT_REWRAP, {
            payload,
            due: { delayMs: more ? 0 : VAULT_REWRAP_EVERY_MS },
          })
        },
        more ? 'more' : 'done',
      )
    },
  })
}

export const VAULT_REWRAP_JOB = defineVaultRewrapJob()
