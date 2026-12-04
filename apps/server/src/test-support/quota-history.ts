/** Quota fixtures shared by the retention tests and real Core processes. */
import type { QuotaSample } from '@podium/model'
import { sql } from 'drizzle-orm'
import { scheduleJob } from '../modules/jobs/schedule'
import {
  QUOTA_HISTORY_PRUNE_JOB,
  QUOTA_HISTORY_RETENTION_MS,
} from '../modules/quota-history/prune-job-refs'
import type { SessionStore } from '../store'
import { storeSql } from './store-sql'

export function quotaSample(resetsAtMs: number, overrides: Partial<QuotaSample> = {}): QuotaSample {
  return {
    accountKey: 'codex::person@example.com',
    agent: 'codex',
    windowKey: 'weekly',
    label: 'Weekly',
    usedPercent: 20,
    resetsAtMs,
    windowMinutes: 10_080,
    atMs: resetsAtMs - 60_000,
    source: 'live',
    ...overrides,
  }
}

/** Bulk history, as an older install stored it; optionally schedule its retention. */
export async function seedQuotaWindows(
  store: SessionStore,
  resets: readonly number[],
  schedule = true,
  prefix = 'history',
): Promise<void> {
  const raw = storeSql(store)
  await raw.transaction(async () => {
    for (let offset = 0; offset < resets.length; offset += 500) {
      const values = resets.slice(offset, offset + 500).map(
        (reset, i) => sql`(${store.workspaceId}, ${`${prefix}-${offset + i}`}, 'codex', 'weekly',
          ${Math.floor(reset / 60_000)}, 'Weekly', ${reset}, 10080, ${reset - 60_000},
          ${reset - 60_000}, 20, 20, 20, 1, ${raw.engine === 'pg' ? false : 0}, 'live', '[]')`,
      )
      await raw.run(sql`INSERT INTO quota_windows (workspace_id, account_key, agent, window_key,
        resets_at_bucket, label, resets_at_ms, window_minutes, first_seen_ms, last_seen_ms,
        first_percent, peak_percent, last_percent, sample_count, partial, source, trail_json)
        VALUES ${sql.join(values, sql`, `)}`)
    }
    if (schedule && resets.length > 0) {
      await scheduleJob(store.database, QUOTA_HISTORY_PRUNE_JOB, {
        workspaceId: store.workspaceId,
        payload: undefined,
        due: { at: Math.min(...resets) + QUOTA_HISTORY_RETENTION_MS },
      })
    }
  })
}
