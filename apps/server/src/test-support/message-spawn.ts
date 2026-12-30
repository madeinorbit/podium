/** The spawn guard's saved effects, shared by its unit and two-Core checks. */
import { randomUUID } from 'node:crypto'
import { asIssueId, asSessionId, asThreadId, asUserId, type IssueId } from '@podium/model'
import type { IssueService } from '../modules/issues/service'
import { type MessageDeliveryDeps, MessageDeliveryService } from '../modules/messages/service'
import type { MessageWriter } from '../modules/messages/writer'
import type { MessageRow, SessionStore } from '../store'
import { spanOpen } from '../store/executor/executor'
import { messageTestWriter } from './message-writer'
import { seedSessionRow } from './session-row-seed'

export const SPAWN_ISSUE = asIssueId('spawn-budget-issue')
export const SPAWN_AT = '2026-12-04T00:00:00.000Z'
export const SPAWN_SESSION_PREFIX = 'message-spawn-'

export function spawnMessage(id = 'spawn-once'): MessageRow {
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'system',
    fromName: 'spawn-guard-test',
    fromSession: null,
    fromIssue: null,
    toKind: 'issue',
    toId: SPAWN_ISSUE,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wake',
    body: 'Start an agent for this message',
    expiresAt: null,
    createdAt: SPAWN_AT,
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
  }
}

export async function spawnedSessionCount(
  store: SessionStore,
  messagePrefix = '',
): Promise<number> {
  return (await store.sessions.sessionsWithIdPrefix(`${SPAWN_SESSION_PREFIX}${messagePrefix}`))
    .length
}

/** Reach the guard with a stale row, as two delivery passes that already read it would. */
export async function attemptSpawn(
  service: MessageDeliveryService,
  writer: MessageWriter,
  message = spawnMessage(),
  issueId: IssueId | null = SPAWN_ISSUE,
) {
  const inside = service as unknown as {
    trySpawn(
      writer: MessageWriter,
      message: MessageRow,
      issueId: IssueId | null,
    ): Promise<{ ok: boolean; disposition: string; reason?: string }>
  }
  return await inside.trySpawn(writer, message, issueId)
}

/**
 * A real service and repositories, with the spawn's launch record replaced by saving a fresh
 * session in the same unit (POD-8388). Count those rows, not process-local calls. A Core supplies
 * its ordinary composed writer.
 */
export async function spawnFixture(
  store: SessionStore,
  options: {
    writer?: MessageWriter
    transact?: MessageDeliveryDeps['transact']
    now?: () => string
  } = {},
) {
  const writer = options.writer ?? messageTestWriter(store)
  const owner = await store.users.earliestAdmin()
  const [machineId] = await store.machines.recordIds()
  if (!owner || !machineId) throw new Error('spawn fixture needs an administrator and a machine')
  const now = options.now ?? (() => SPAWN_AT)
  const spawnOnWake: NonNullable<MessageDeliveryDeps['spawnOnWake']> = {
    spawn: async ({ message }) => {
      // The record commits with the message's hand-off, in one unit (POD-8388).
      if (!spanOpen()) throw new Error("the spawn's record must commit with its hand-off")
      const sessionId = asSessionId(`${SPAWN_SESSION_PREFIX}${message.id}-${randomUUID()}`)
      await writer.commit({
        write: async (scope) =>
          await seedSessionRow(store, scope, {
            id: sessionId,
            ownerUserId: asUserId(owner.id),
            agentKind: 'claude-code',
            cwd: '/message-spawn',
            issueId: null,
            title: 'Spawn guard',
            name: null,
            originKind: 'spawn',
            conversationId: null,
            resumeKind: null,
            resumeValue: null,
            status: 'hibernated',
            exitCode: null,
            durableLabel: `podium-${sessionId}`,
            createdAt: now(),
            finalActivityAt: now(),
            lastResumedAt: null,
            archived: false,
            workState: null,
            machineId,
          }),
      })
      return { ok: true, sessionId }
    },
  }
  const service = new MessageDeliveryService({
    writers: { daemon: writer, delivery: writer },
    messages: store.messages,
    notificationFacts: store.notificationFacts,
    events: store.events,
    transact: options.transact ?? store.transact.bind(store),
    soleActiveMember: async () => asUserId(owner.id),
    legacyRowOwner: async () => asUserId(owner.id),
    issues: { reports: { getMeta: async () => undefined } } as unknown as IssueService,
    sessions: {
      sessionById: async () => undefined,
      listSessionsForIssue: async () => [],
      readSessionFactsByIssue: async () => [],
      readSessionFactsByWorktree: async () => [],
      sendText: async () => ({ ok: false }),
      queueText: async () => ({ ok: true, queued: true }),
      interruptText: async () => ({ ok: false }),
    },
    spawnOnWake,
    now,
  })
  return {
    service,
    writer,
    spawnOnWake,
    seed: async (message = spawnMessage()) =>
      await writer.commit({
        write: async (scope) => await store.messages.addMessage(scope, message),
      }),
    trigger: async (message = spawnMessage(), issueId: IssueId | null = SPAWN_ISSUE) =>
      await attemptSpawn(service, writer, message, issueId),
  }
}
