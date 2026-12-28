/**
 * AN ASSISTANT CONNECTION ENDED: THE HANDLER (POD-9275).
 *
 * Tells every plugin that keeps tokens for assistants, so the platform deletes the ended
 * connection's refresh tokens and grants. The hook runs in the background worker, awaited; one
 * that throws fails the run, which is retried with backoff. It is safe to call again.
 *
 * The row is read again first: a job for a connection that is live deletes nothing.
 */
import { asAssistantConnectionId } from '@podium/model'
import type { PodiumPlugin } from '../../plugins'
import type { StoreDatabase } from '../../store'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { ASSISTANT_CONNECTION_ENDED } from './ended-refs'

export interface ConnectionEndedParts {
  readonly plugins: readonly Pick<PodiumPlugin, 'name' | 'onAssistantConnectionEnded'>[]
}

/** Live process parts only, by database, as the workspace purge holds its plugins. */
const parts = new WeakMap<StoreDatabase, ConnectionEndedParts>()

/**
 * Give the job its plugins, in a process that runs lane `worker`. Without them it refuses to
 * run, rather than leave the platform's tokens behind and say it is done.
 */
export function bindAssistantConnectionEnded(
  database: StoreDatabase,
  given: ConnectionEndedParts,
): void {
  parts.set(database, given)
}

export function defineConnectionEndedJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...ASSISTANT_CONNECTION_ENDED,
    maxItems: 1,
    run: async (ctx) => {
      const { store, workspaceId } = ctx
      if (store === undefined || workspaceId === undefined) {
        throw new Error(`${ctx.kind} is a workspace's job`)
      }
      const bound = parts.get(ctx.database)
      if (!bound) throw new Error(`${ctx.kind} requires its plugins (bindAssistantConnectionEnded)`)
      const connectionId = asAssistantConnectionId(ctx.payload.connectionId)
      const row = await store.assistantConnections.get(connectionId)
      if (row !== undefined && row.revokedAt === null) return 'drop'
      for (const plugin of bound.plugins) {
        ctx.signal.throwIfAborted()
        await plugin.onAssistantConnectionEnded?.({ workspaceId, connectionId })
      }
      return 'done'
    },
  })
}

export const ASSISTANT_CONNECTION_ENDED_JOB = defineConnectionEndedJob()
