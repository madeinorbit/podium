import type { JobKinds } from './modules/jobs/kinds'
import { scheduleJob } from './modules/jobs/schedule'
import type { PluginJobs } from './plugins'
import type { StoreDatabase } from './store'

/** The plugin's scheduler shares the server's payload checks, upsert and after-commit wake-up. */
export function pluginJobs(database: StoreDatabase, kinds: JobKinds): PluginJobs {
  return {
    schedule: async (kind, { dueAt, ...options }) => {
      const registered = kinds.get(kind.kind)
      if (!registered) throw new Error(`plugin job kind '${kind.kind}' is not defined`)
      if (kind.lane !== 'worker' || registered.lane !== 'worker') {
        throw new Error(`plugin job kind '${kind.kind}' must use lane 'worker'`)
      }
      return await scheduleJob(database, registered, {
        ...options,
        ...(dueAt === undefined ? {} : { due: { at: dueAt } }),
      })
    },
  }
}
