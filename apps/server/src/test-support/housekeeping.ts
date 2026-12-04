/** Focused fixture for the real housekeeping handlers, over either store engine. */
import { asThreadId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { scheduleHousekeeping } from '../modules/housekeeping/schedule'
import type { MessageRow, SessionStore } from '../store'
import {
  inWorkspace,
  prepared,
  preparedFamily,
  WORKSPACE,
  workspaceQueries,
} from '../store/executor/sync-drizzle'
import { seedMessage } from './seed-message'
import { seedRows } from './seed-rows'

export function expiryMessage(
  id: string,
  expiresAt: string | null = '2000-01-01T00:00:00.000Z',
): MessageRow {
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'system',
    fromSession: null,
    fromName: 'housekeeping-test',
    fromIssue: null,
    toKind: 'operator',
    toId: null,
    kind: 'notification',
    urgency: 'normal',
    lifecycle: 'wait',
    body: 'Expiry test',
    expiresAt,
    createdAt: '2000-01-01T00:00:00.000Z',
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
    factKey: null,
    factTarget: null,
    expectsResponse: false,
  }
}
const events = preparedFamily((db, t, size: number) =>
  db
    .insert(t.podiumEvents)
    .values(
      Array.from({ length: size }, () => ({
        workspaceId: WORKSPACE,
        ts: '2000-01-01T00:00:00.000Z',
        kind: 'test.housekeeping',
        subject: '',
      })),
    )
    .prepare(),
)
const remaining = prepared((db, t) =>
  db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(t.podiumEvents)
    .where(inWorkspace(t.podiumEvents, sql`${t.podiumEvents.kind} = 'test.housekeeping'`))
    .prepare(),
)

export async function seedHousekeepingBacklog(store: SessionStore, rows: number): Promise<void> {
  const queries = workspaceQueries(store.database.queries, store.workspaceId)
  await seedRows(store, async () => {
    for (let n = 0; n < rows; n += 500) await events(queries.db, Math.min(500, rows - n)).run()
    await scheduleHousekeeping(store.database, store.workspaceId, 'event-log-prune')
  })
}
export async function housekeepingRemaining(store: SessionStore): Promise<number> {
  return (
    (await remaining(workspaceQueries(store.database.queries, store.workspaceId).db).get())?.n ?? 0
  )
}
export async function seedHousekeepingMessage(store: SessionStore, id: string): Promise<void> {
  await seedRows(store, async () => {
    await seedMessage(store.messages, expiryMessage(id))
    await scheduleHousekeeping(store.database, store.workspaceId, 'message-expiry', id)
  })
}
