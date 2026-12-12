/**
 * THE MESSAGE DELIVERY JOB IN A TEST (POD-7917): run the `messages.deliver` rows of a store with a
 * given message service, as the machine-link runner would, and read them. A unit test's service is
 * not a process's modules, so its kind resolves the service it is given.
 */
import { MESSAGE_PENDING, type WorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import type { SessionRegistry } from '../live/relay'
import { createJobKinds, type JobKinds } from '../modules/jobs/kinds'
import type { JobRunResult } from '../modules/jobs/runner'
import { defineMessageDeliveryJob } from '../modules/messages/delivery-job'
import { MESSAGE_DELIVERY_JOB } from '../modules/messages/delivery-job-schedule'
import type { MessageDeliveryService } from '../modules/messages/service'
import { type DeliveryTarget, deliveryTargetKey } from '../modules/messages/targets'
import type { SessionStore } from '../store'
import type { JobRow } from '../store/jobs'
import type { MessageRow } from '../store/types'
import { runJobNow } from './jobs'
import { storeSql } from './store-sql'

export const DELIVERY_KIND = MESSAGE_DELIVERY_JOB.kind

/** A registry holding the delivery kind, bound to `service`. */
export function deliveryJobKinds(
  service: Pick<MessageDeliveryService, 'deliverTarget'>,
  options: { readonly holdMs?: number; readonly maxItems?: number } = {},
): JobKinds {
  const kinds = createJobKinds()
  defineMessageDeliveryJob(kinds, { serviceOf: () => service, ...options })
  return kinds
}

/** The store's delivery job rows, in key order (up to `limit`). */
export async function deliveryJobs(store: SessionStore, limit = 10_000): Promise<JobRow[]> {
  return await store.database.jobs.ofKind(store.workspaceId, DELIVERY_KIND, limit)
}

/** One target's delivery job row, or undefined. */
export async function deliveryJob(
  store: SessionStore,
  target: DeliveryTarget,
): Promise<JobRow | undefined> {
  return await store.database.jobs.get(store.workspaceId, DELIVERY_KIND, deliveryTargetKey(target))
}

/**
 * Run the delivery job of every row due now (`due`, the default: what a trigger scheduled), or of
 * every row (`all`: what the safety net, a cooldown's end and the 30-minute re-check would run
 * later), once each, in key order. Rows a run schedules are left for the next call.
 */
export async function runDeliveryJobs(
  store: SessionStore,
  service: Pick<MessageDeliveryService, 'deliverTarget'>,
  opts: { readonly which?: 'due' | 'all'; readonly kinds?: JobKinds } = {},
): Promise<JobRunResult[]> {
  const kinds = opts.kinds ?? deliveryJobKinds(service)
  const now = Date.now()
  const rows = (await deliveryJobs(store)).filter(
    (row) => opts.which === 'all' || (row.dueAt !== null && row.dueAt <= now),
  )
  const results: JobRunResult[] = []
  for (const row of rows) {
    const result = await runJobNow(store.database, kinds, {
      kind: DELIVERY_KIND,
      workspace: store.workspaceId as WorkspaceId,
      key: row.key,
    })
    if (result) results.push(result)
  }
  return results
}

/** Run one target's delivery job now (its row is made due, or created). */
export async function runDeliveryJob(
  store: SessionStore,
  service: Pick<MessageDeliveryService, 'deliverTarget'>,
  target: DeliveryTarget,
  kinds: JobKinds = deliveryJobKinds(service),
): Promise<JobRunResult | undefined> {
  if (!(await deliveryJob(store, target))) {
    await store.messages.scheduleDelivery([target], { delayMs: 0 })
  }
  return await runJobNow(store.database, kinds, {
    kind: DELIVERY_KIND,
    workspace: store.workspaceId,
    key: deliveryTargetKey(target),
  })
}

/**
 * THE INVARIANT (design 10, POD-7974): every waiting message (`stored`, addressed to a session or
 * an issue) has a `messages.deliver` row for its target, unless it waits for its recipient: no
 * session takes it now and no time changes that, so its target has no row and a session or issue
 * change re-arms it. Answers the waiting messages that break it.
 *
 * With `service`, a target with no row is run once, as its job would be: it must hand nothing on
 * and set no time (`done`, every row still waiting). A row it hands on, or a time it asks for,
 * means the target needed its job. Without `service` every waiting message must have its row.
 */
export async function messagesWithoutDeliveryJob(
  store: SessionStore,
  service?: Pick<MessageDeliveryService, 'deliverTarget'>,
): Promise<string[]> {
  const keys = new Set((await deliveryJobs(store)).map((row) => row.key))
  const missing = new Map<string, { target: DeliveryTarget; ids: string[] }>()
  let after: { createdAt: string; id: string } | undefined
  for (;;) {
    const page = await store.messages.waitingAddressPage({
      ...(after ? { after } : {}),
      limit: 500,
    })
    for (const row of page) {
      const target: DeliveryTarget = { kind: row.toKind, id: row.toId }
      const key = deliveryTargetKey(target)
      if (keys.has(key)) continue
      const entry = missing.get(key) ?? { target, ids: [] }
      entry.ids.push(row.id)
      missing.set(key, entry)
    }
    const last = page.at(-1)
    if (page.length < 500 || !last) break
    after = { createdAt: last.createdAt, id: last.id }
  }
  if (!service) return [...missing.values()].flatMap((entry) => entry.ids)
  const broken: string[] = []
  for (const { target, ids } of missing.values()) {
    const outcome = await service.deliverTarget(target)
    const still = new Set(
      (await store.messages.getMessages(ids))
        .filter((message) => message.deliveryStatus === 'stored')
        .map((message) => message.id),
    )
    if (outcome !== 'done' || still.size < ids.length) broken.push(...ids)
  }
  return broken
}

/** {@link runDeliveryJobs} for a whole registry: its store, its message service. */
export async function runRegistryDeliveryJobs(
  registry: Pick<SessionRegistry, 'sessionStore' | 'services'>,
  which: 'due' | 'all' = 'due',
): Promise<JobRunResult[]> {
  return await runDeliveryJobs(registry.sessionStore, registry.services.messages, { which })
}

/**
 * Every pending row of the store's workspace (held, on its way or lost track of), oldest first:
 * what the removed `listQueued` read, for a test's assertions. Ids by raw SQL, rows through the
 * repository.
 */
export async function pendingMessages(store: SessionStore, limit = 500): Promise<MessageRow[]> {
  const rows = await storeSql(store).all<{ id: string }>(
    sql`SELECT id FROM messages WHERE workspace_id = ${store.workspaceId} AND delivery_status IN (${sql.join(
      MESSAGE_PENDING.map((status) => sql`${status}`),
      sql`, `,
    )}) ORDER BY created_at, id LIMIT ${limit}`,
  )
  const byId = new Map(
    (await store.messages.getMessages(rows.map((row) => row.id))).map((row) => [row.id, row]),
  )
  return rows.flatMap((row) => byId.get(row.id) ?? [])
}
