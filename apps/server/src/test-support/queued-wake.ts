/** Shared saved-wake fixture, including the trigger run by real Core processes (POD-7919). */
import { asSessionId, asThreadId, asUserId, type MachineId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import { type SessionInboxDeps, SYSTEM_INBOX_PRINCIPAL } from '../modules/sessions/inbox'
import type { SessionRegistry } from '../relay'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { seedMessage } from './seed-message'
import { seedSessionRow } from './session-row-seed'

export const QUEUED_WAKE_SESSION = asSessionId('queued-wake-session')
export const QUEUED_WAKE_ROW = 'queued-wake-message'
export const QUEUED_WAKE_TEXT = 'Resume and read this queued text'
export const QUEUED_WAKE_SCENARIO = 'inbox.queued-wake'

/** The inbox keeps the store behind its ports; tests reach the actual production port. */
export function queuedWakeDeps(registry: SessionRegistry): SessionInboxDeps {
  return (registry.modules.sessions.inbox as unknown as { deps: SessionInboxDeps }).deps
}

export async function seedQueuedWake(registry: SessionRegistry, machineId: MachineId) {
  const store = registry.sessionStore
  const owner = await store.users.earliestAdmin()
  const composition = composedLedgerOf(store)
  if (!owner || !composition) throw new Error('the queued-wake fixture needs the writing registry')
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) => {
      await seedSessionRow(store, scope, {
        id: QUEUED_WAKE_SESSION,
        ownerUserId: asUserId(owner.id),
        agentKind: 'claude-code',
        cwd: '/core-test',
        title: 'Queued wake',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: 'claude-session',
        resumeValue: 'queued-wake-resume',
        status: 'hibernated',
        exitCode: null,
        durableLabel: `podium-${QUEUED_WAKE_SESSION}`,
        createdAt: '2026-12-01T00:00:00.000Z',
        lastActiveAt: '2026-12-01T00:00:00.000Z',
        lastOutputAt: null,
        lastInputAt: null,
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      })
      await seedMessage(store.messages, {
        id: QUEUED_WAKE_ROW,
        threadId: asThreadId(QUEUED_WAKE_ROW),
        inReplyTo: null,
        fromKind: 'system',
        fromName: 'queued-wake-test',
        fromSession: null,
        fromIssue: null,
        toKind: 'session',
        toId: QUEUED_WAKE_SESSION,
        kind: 'message',
        urgency: 'next-turn',
        lifecycle: 'wait',
        body: QUEUED_WAKE_TEXT,
        expiresAt: null,
        createdAt: '2026-12-04T00:00:00.000Z',
        deliveryStatus: 'dispatched',
        deliveredAt: null,
        deliveredTo: QUEUED_WAKE_SESSION,
        ackedBy: null,
        hop: 0,
        clampedFrom: null,
        remindedAt: null,
      })
    },
  })
}

export async function queueWake(registry: SessionRegistry): Promise<void> {
  const composition = composedLedgerOf(registry.sessionStore)
  if (!composition) throw new Error('the queued-wake fixture needs a writer')
  const answer = await registry.modules.sessions.queueText({
    writer: composition.writes.system('messages.delivery'),
    sessionId: QUEUED_WAKE_SESSION,
    text: QUEUED_WAKE_TEXT,
    sourceMessageId: QUEUED_WAKE_ROW,
    principal: SYSTEM_INBOX_PRINCIPAL,
  })
  if (!answer.ok) throw new Error(`queueing failed: ${answer.reason}`)
}

export async function queuedWakeState(registry: SessionRegistry) {
  const store = registry.sessionStore
  const session = await store.sessions.getSession(QUEUED_WAKE_SESSION)
  if (!session?.machineId) throw new Error('the queued-wake session needs its machine')
  const open = (await store.machineCommands.openOfKind(session.machineId, 'session.run')).filter(
    (run) => run.partition === `session:${QUEUED_WAKE_SESSION}`,
  )
  const runs = await Promise.all(
    open.map(async (run) => {
      const row = await store.machineCommands.get(run.id)
      if (!row) throw new Error('the queued-wake run disappeared')
      return row
    }),
  )
  return {
    queued: await store.sync.listQueuedMessages(QUEUED_WAKE_SESSION),
    runs,
    alarms: await store.events.listEventsSince(0, {
      kinds: ['message.needs_attention'],
      subject: QUEUED_WAKE_ROW,
      limit: 100,
    }),
  }
}

export const QUEUED_WAKE_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  [QUEUED_WAKE_SCENARIO]: {
    seed: async (registry, { machineId }) => await seedQueuedWake(registry, machineId),
    trigger: queueWake,
    count: async (registry) => {
      const { queued, runs } = await queuedWakeState(registry)
      if (queued.length !== runs.length)
        throw new Error(`${queued.length} queued rows but ${runs.length} open run commands`)
      return runs.length
    },
  },
}
