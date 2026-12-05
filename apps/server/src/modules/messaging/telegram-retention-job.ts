import { type JobKinds, jobKinds } from '../jobs/kinds'
import {
  TELEGRAM_PRUNE,
  TELEGRAM_PRUNE_BATCH_ROWS,
  TELEGRAM_RETENTION_MS,
} from './telegram-job-refs'

export { TELEGRAM_PRUNE_BATCH_ROWS, TELEGRAM_RETENTION_MS } from './telegram-job-refs'

export function defineTelegramRetentionJob(registry: JobKinds, now = Date.now) {
  return registry.define({
    ...TELEGRAM_PRUNE,
    maxItems: TELEGRAM_PRUNE_BATCH_ROWS,
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error('Telegram retention requires a workspace')
      const time = now()
      return await ctx.commit(
        async () => {
          const counts = await store.telegramPoll.pruneBatch(
            new Date(time - TELEGRAM_RETENTION_MS).toISOString(),
            new Date(time).toISOString(),
            ctx.maxItems,
          )
          if (Object.values(counts).some((n) => n >= ctx.maxItems)) return 'more' as const
          const next = await store.telegramPoll.nextPruneAt(
            new Date(time - TELEGRAM_RETENTION_MS).toISOString(),
            new Date(time).toISOString(),
          )
          return next === undefined ? ('done' as const) : { again: { at: next } }
        },
        (outcome) => outcome,
      )
    },
  })
}

export const telegramRetentionJob = defineTelegramRetentionJob(jobKinds)
