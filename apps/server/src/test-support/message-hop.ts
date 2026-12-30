/** Saved hop context shared by the unit and two-Core checks (POD-7913). */
import { asSessionId, asThreadId, asUserId, type MachineId, type SessionId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import type { MessageDeliveryService } from '../modules/messages/service'
import type { MessageWriter } from '../modules/messages/writer'
import type { MessageRow, SessionStore } from '../store'
import { probeStatements, type StatementProbeHolder } from '../store/executor/statement-probe'
import { saveAgentState } from './agent-state-body'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { applySessionAgentState } from './machine-reports'
import { seedSessionRow } from './session-row-seed'

export const HOP_SESSION = asSessionId('hop-a')
export const HOP_PEER = asSessionId('hop-b')
export const HOP_MESSAGE = 'hop-message'
export const HOP_AT = '2026-12-01T00:00:00.000Z'
export const HOP_WORKING = { phase: 'working', since: HOP_AT, nativeSubagentCount: 0 } as const
export const HOP_IDLE = {
  phase: 'idle',
  since: '2026-12-01T00:01:00.000Z',
  nativeSubagentCount: 0,
} as const

/** Count hop statements using full SQL; profiler keys truncate before the session predicate. */
export async function countHopStatements<T>(store: SessionStore, run: () => T | Promise<T>) {
  const byQuery = new Map<string, number>()
  let statements = 0
  const detach = probeStatements(store as unknown as StatementProbeHolder, ({ sql }) => {
    if (!sql.includes('session_message_hops')) return
    byQuery.set(sql, (byQuery.get(sql) ?? 0) + 1)
    statements++
  })
  try {
    return { result: await run(), statements, byQuery }
  } finally {
    detach()
  }
}

export function hopMessage(): MessageRow {
  return {
    id: HOP_MESSAGE,
    threadId: asThreadId(HOP_MESSAGE),
    inReplyTo: null,
    fromKind: 'agent',
    fromSession: HOP_PEER,
    fromIssue: null,
    toKind: 'session',
    toId: HOP_SESSION,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: 'Start a message-triggered turn',
    expiresAt: null,
    createdAt: HOP_AT,
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 2,
    clampedFrom: null,
    remindedAt: null,
  }
}

/** Reach the three status steps with the same stale row, so a repeat exercises the guard. */
export type HopMark = 'markDispatched' | 'markTyped' | 'markDelivered'
export async function markHop(
  service: MessageDeliveryService,
  writer: MessageWriter,
  mark: HopMark,
  message = hopMessage(),
  sessionId = HOP_SESSION,
): Promise<void> {
  const steps = service as unknown as Record<
    HopMark,
    (writer: MessageWriter, message: MessageRow, sessionId: SessionId, via: 'ack') => Promise<void>
  >
  await steps[mark](writer, message, sessionId, 'ack')
}

export function hopWriter(store: SessionStore) {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('hop fixture needs the writing composition')
  return composition.writes.system('boot.reconcile')
}

/** Parked rows keep the fixture's hand-off under the test's control, without a machine link. */
export async function seedMessageHop(store: SessionStore, machineId: MachineId): Promise<void> {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('hop fixture needs an administrator')
  await hopWriter(store).commit({
    write: async (scope) => {
      for (const id of [HOP_SESSION, HOP_PEER]) {
        await seedSessionRow(store, scope, {
          id,
          ownerUserId: asUserId(owner.id),
          agentKind: 'claude-code',
          cwd: '/message-hop',
          issueId: null,
          title: id,
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'hibernated',
          exitCode: null,
          durableLabel: `podium-${id}`,
          createdAt: HOP_AT,
          finalActivityAt: HOP_AT,
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId,
        })
      }
      await store.messages.addMessage(scope, hopMessage())
    },
  })
  await saveAgentState(store, HOP_SESSION, HOP_WORKING)
}

/** Make the row eligible for the real daemon state-report path, after the hand-off. */
export async function runHopSession(store: SessionStore): Promise<void> {
  const row = await store.sessions.loadSession(HOP_SESSION)
  if (!row) throw new Error('hop session is missing')
  await hopWriter(store).commit({
    write: async (scope) => await seedSessionRow(store, scope, { ...row, status: 'live' }),
  })
}

const unusedSeed = async () => {
  throw new Error('seed the messages.turn-hop scenario first')
}

function sendScenario(id: string): EffectOnceScenario {
  return {
    seed: unusedSeed,
    trigger: async (registry) => {
      await registry.services.messages.send(
        hopWriter(registry.sessionStore),
        { kind: 'agent', sessionId: HOP_SESSION },
        { messageId: id, to: { kind: 'session', id: HOP_PEER }, body: id, lifecycle: 'wait' },
      )
    },
    count: async (registry) => (await registry.sessionStore.messages.getMessage(id))?.hop ?? -1,
  }
}

export const MESSAGE_HOP_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'messages.turn-hop': {
    seed: async (registry, { machineId }) => await seedMessageHop(registry.sessionStore, machineId),
    trigger: async (registry) => {
      await registry.services.messages.onQueuedInputHandingOn(
        hopWriter(registry.sessionStore),
        HOP_MESSAGE,
        HOP_SESSION,
      )
    },
    count: async (registry) =>
      Number((await registry.sessionStore.messages.turnHopOf(HOP_SESSION)) === hopMessage().hop),
  },
  'messages.turn-hop-send': sendScenario('hop-answer'),
  'messages.turn-hop-fresh-send': sendScenario('hop-fresh-answer'),
  'messages.turn-hop-from-zero': {
    seed: unusedSeed,
    trigger: async (registry) => {
      const store = registry.sessionStore
      const message = { ...hopMessage(), id: 'hop-from-zero', hop: 4 }
      await hopWriter(store).commit({
        write: async (scope) => await store.messages.addMessage(scope, message),
      })
      await registry.services.messages.onQueuedInputHandingOn(
        hopWriter(store),
        message.id,
        HOP_SESSION,
      )
    },
    count: async (registry) => (await registry.sessionStore.messages.turnHopOf(HOP_SESSION)) ?? -1,
  },
  'messages.turn-hop-idle': {
    seed: unusedSeed,
    trigger: async (registry: SessionRegistry) => {
      const store = registry.sessionStore
      await runHopSession(store)
      const row = await store.sessions.loadSession(HOP_SESSION)
      if (!row) throw new Error('hop session is missing')
      await applySessionAgentState(registry, row.machineId, {
        sessionId: HOP_SESSION,
        state: HOP_IDLE,
      })
    },
    count: async (registry) =>
      Number((await registry.sessionStore.messages.turnHopOf(HOP_SESSION)) !== undefined),
  },
}
