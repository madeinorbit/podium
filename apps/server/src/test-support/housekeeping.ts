/** Focused fixture for the real housekeeping handlers, over either store engine. */
import {
  actorUser,
  asAutomationId,
  asMachineId,
  asSessionId,
  asThreadId,
  asUserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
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
import { fixtureInventory } from './daemon-inventory'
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
    urgency: 'fyi',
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
        kind: sql.placeholder('kind'),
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

export async function seedHousekeepingBacklog(
  store: SessionStore,
  rows: number,
  kind = 'test.housekeeping',
): Promise<void> {
  const queries = workspaceQueries(store.database.queries, store.workspaceId)
  await seedRows(store, async () => {
    for (let n = 0; n < rows; n += 500)
      await events(queries.db, Math.min(500, rows - n)).run({ kind })
    await scheduleHousekeeping(store.database, store.workspaceId, 'event-log-prune')
  })
}
export async function housekeepingRemaining(store: SessionStore): Promise<number> {
  return (
    (await remaining(workspaceQueries(store.database.queries, store.workspaceId).db).get())?.n ?? 0
  )
}
export async function seedHousekeepingMessage(
  store: SessionStore,
  id: string,
  sessionId?: string,
): Promise<void> {
  const row = expiryMessage(id)
  if (sessionId) {
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('test workspace needs an owner')
    row.fromKind = 'operator'
    row.toKind = 'session'
    row.toId = sessionId
    row.attribution = { actor: actorUser(asUserId(owner.id)), onBehalfOf: asUserId(owner.id) }
  }
  await seedRows(store, async () => {
    await seedMessage(store.messages, row)
  })
}

/** Saved enrollment and inventory, with no machine process or daemon. */
export async function seedAutomationMachine(store: SessionStore) {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('test workspace needs an owner')
  const id = asMachineId('offline-automation-machine')
  await store.machines.upsertMachine({
    id,
    name: 'Offline',
    hostname: 'offline',
    tokenHash: 'test',
    ownerUserId: asUserId(owner.id),
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.setMachineInventory(
    id,
    JSON.stringify(
      fixtureInventory({
        homePath: '/home/owner',
        runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
      }),
    ),
  )
  return id
}

export async function seedHousekeepingAutomation(
  store: SessionStore,
  id: string,
  due: number,
  targetSessionId?: string,
): Promise<void> {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('test workspace needs an owner')
  const now = new Date().toISOString()
  await seedRows(store, async () => {
    await store.automations.insert(fixtureWriteScope(), {
      id: asAutomationId(id),
      name: 'No-client occurrence',
      enabled: true,
      repoPath: null,
      scheduleKind: targetSessionId ? 'once' : 'cron',
      cron: targetSessionId ? null : '0 0 * * *',
      runAt: targetSessionId ? new Date(due).toISOString() : null,
      targetSessionId: targetSessionId ? asSessionId(targetSessionId) : null,
      agentKind: 'claude-code',
      model: 'auto',
      effort: 'auto',
      prompt: 'Scheduled test',
      sessionMode: 'fresh',
      nextRunAt: new Date(due).toISOString(),
      lastRunAt: null,
      createdAt: now,
      ownerUserId: asUserId(owner.id),
      createdByActor: `user:${owner.id}`,
      createdByOnBehalfOf: asUserId(owner.id),
    })
    await scheduleHousekeeping(store.database, store.workspaceId, 'automation-fires', id, due)
  })
}

/** An issue subscriber must find its running sessions from rows, without a session id on the event. */
export async function seedStewardEvent(store: SessionStore, sessionId: string) {
  const session = await store.sessions.getSession(asSessionId(sessionId))
  if (!session?.issueId) throw new Error('need an issue with a running session')
  const subscriberId = session.issueId
  return await seedRows(store, async () => {
    await store.events.activateBackgroundSteward()
    const ts = new Date().toISOString()
    await store.events.addSubscription({
      id: 'watch-closed',
      subscriberKind: 'issue',
      subscriberId,
      event: 'issue.closed',
      sourceKind: 'issue',
      sourceRef: 'watched',
      deliverNudge: true,
      deliverNotify: false,
      origin: 'custom',
      enabled: true,
      createdAt: ts,
    })
    await store.events.appendEvent({
      ts,
      kind: 'issue.closed',
      subject: 'watched',
      payload: { seq: 42 },
    })
    return await store.events.maxEventId()
  })
}
