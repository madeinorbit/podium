/**
 * THE GUARDS' TRIGGERS, RUN INSIDE A CORE PROCESS (POD-7911, design POD-7834 D1). The two-process
 * check of `effect-once-processes.ts` cannot hand a function to a child process, so each guard of
 * the group names a scenario here: what to seed (in one process), the trigger (sent to both at the
 * same moment) and how to count the effect from the saved rows. A later task of the group adds its
 * own scenario beside these.
 */

import { asSessionId, asThreadId, asUserId, type MachineId, type SessionId } from '@podium/model'
import type { ApiServices } from '../api-services'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import type { SessionStore } from '../store'
import type { MessageRow } from '../store/types'
import { CHATGPT_RENEW_SCENARIOS } from './chatgpt-renew-scenarios'
import { CREDENTIAL_IDENTITY_SCENARIOS } from './credential-identity-scenarios'
import { CREDENTIAL_RESTART_SCENARIOS } from './credential-restart-scenarios'
import { DOCK_SHELL_SCENARIOS } from './dock-shell-scenarios'
import { ISSUE_CLOSE_SCENARIOS } from './issue-close-scenarios'
import { ISSUE_START_SCENARIOS } from './issue-start-scenarios'
import { LIFECYCLE_PASS_SCENARIOS } from './lifecycle-pass-scenarios'
import { MESSAGE_DUPLICATE_GUARD_SCENARIOS } from './message-duplicate-guards'
import { MESSAGE_HOP_SCENARIOS } from './message-hop'
import { MESSAGE_RETRACT_SCENARIOS } from './message-retract-scenarios'
import { SPAWN_BUDGET_SCENARIOS } from './message-spawn-scenarios'
import { MESSAGE_WAKE_COOLDOWN_SCENARIOS } from './message-wake-cooldown'
import { MUTATION_RECEIPT_SCENARIOS } from './mutation-receipt-scenarios'
import { QUEUED_WAKE_SCENARIOS } from './queued-wake'
import { seedMessage } from './seed-message'
import { SEND_ONCE_SCENARIOS } from './send-once-scenarios'
import { seedSessionRow } from './session-row-seed'
import { UPLOAD_MOVE_SCENARIOS } from './upload-move-scenarios'

/** What a data step may reach in its Core process besides the store. */
export interface EffectOnceDataContext {
  /** The process's request services: a process with the `api` role holds them. */
  readonly services?: ApiServices
  /**
   * The process's own HTTP route, signed in as the workspace's first administrator: a trigger
   * that is a request from a client app sends it here, so it runs the real route.
   */
  readonly request?: { readonly url: string; readonly headers: Readonly<Record<string, string>> }
}

/** One guard's scenario: each step runs inside a Core process. */
export interface EffectOnceScenario {
  /** Optional store-only steps for a process with no live composition. */
  readonly data?: {
    seed(
      store: SessionStore,
      input: { machineId: MachineId },
      context: EffectOnceDataContext,
    ): Promise<void>
    trigger(store: SessionStore, context: EffectOnceDataContext): Promise<unknown>
    count(store: SessionStore, context: EffectOnceDataContext): Promise<number>
  }
  /** Write the rows the trigger needs. Runs in one process, before any trigger. */
  seed(registry: SessionRegistry, input: { machineId: MachineId }): Promise<void>
  /** What can do the effect. Runs in every process at once; its answer goes back to the test. */
  trigger(registry: SessionRegistry): Promise<unknown>
  /** How many times the effect happened, read from the saved rows. */
  count(registry: SessionRegistry): Promise<number>
}

/** A session with one queued row a person sent, for the inbox's settlement. */
export const EFFECT_ONCE_SESSION: SessionId = asSessionId('effect-once-session')
export const EFFECT_ONCE_ROW = 'effect-once-row'

/** A waiting message whose failed wake raises the attention alarm. */
export const EFFECT_ONCE_ATTENTION_MESSAGE: MessageRow = {
  id: 'effect-once-attention',
  threadId: asThreadId('effect-once-attention'),
  inReplyTo: null,
  fromKind: 'system',
  fromName: 'effect-once-test',
  fromSession: null,
  fromIssue: null,
  toKind: 'session',
  toId: EFFECT_ONCE_SESSION,
  kind: 'message',
  urgency: 'next-turn',
  lifecycle: 'wait',
  body: 'Waiting for a wake',
  expiresAt: null,
  createdAt: '2026-12-04T00:00:00.000Z',
  deliveryStatus: 'dispatched',
  deliveredAt: null,
  deliveredTo: EFFECT_ONCE_SESSION,
  ackedBy: null,
  hop: 0,
  clampedFrom: null,
  remindedAt: null,
}

/** The saved alarms, rather than a process's notifications. */
export async function attentionEvents(store: SessionStore): Promise<number> {
  return (
    await store.events.listEventsSince(0, {
      kinds: ['message.needs_attention'],
      subject: EFFECT_ONCE_ATTENTION_MESSAGE.id,
      limit: 100,
    })
  ).length
}

/** The event rows of a failed or unconfirmed input: the effect the inbox's marks guard. */
export const PROMPT_FAILURE_KINDS = ['session.input_unconfirmed', 'session.initial_prompt_failed']

/** The saved notices of a session's failed input. */
export async function promptFailureEvents(
  store: SessionStore,
  sessionId: SessionId,
): Promise<number> {
  const rows = await store.events.listEventsSince(0, {
    kinds: PROMPT_FAILURE_KINDS,
    subject: sessionId,
    limit: 100,
  })
  return rows.length
}

/** A parked session of `machineId` and one row its owner typed, waiting in its queue. */
export async function seedQueuedFailure(store: SessionStore, machineId: MachineId): Promise<void> {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the effect-once fixture needs an administrator')
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('the effect-once fixture needs the writing composition')
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) =>
      await seedSessionRow(store, scope, {
        id: EFFECT_ONCE_SESSION,
        ownerUserId: asUserId(owner.id),
        agentKind: 'claude-code',
        cwd: '/effect-once',
        issueId: null,
        title: 'Effect once',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'hibernated',
        exitCode: null,
        durableLabel: 'podium-effect-once',
        createdAt: '2026-12-01T00:00:00.000Z',
        finalActivityAt: '2026-12-01T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      }),
  })
  await store.sync.enqueueMessage({
    id: EFFECT_ONCE_ROW,
    sessionId: EFFECT_ONCE_SESSION,
    text: 'typed by a person',
    queuedAt: Date.now(),
    inputOrigin: 'human',
    principalKind: 'user',
    principalRef: owner.id,
    actorKind: 'user',
    actorId: owner.id,
  })
}

export const EFFECT_ONCE_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  ...UPLOAD_MOVE_SCENARIOS,
  ...MESSAGE_DUPLICATE_GUARD_SCENARIOS,
  ...MESSAGE_RETRACT_SCENARIOS,
  ...MESSAGE_HOP_SCENARIOS,
  ...MESSAGE_WAKE_COOLDOWN_SCENARIOS,
  ...QUEUED_WAKE_SCENARIOS,
  /**
   * SETTLED ONCE (POD-7911, design POD-7834 D4): the daemon reports the row failed (never typed)
   * to two processes at once. One claims the row and writes the owner's notice; the other finds
   * no row and settles nothing more.
   */
  'inbox.settle-failed': {
    seed: async (registry, { machineId }) =>
      await seedQueuedFailure(registry.sessionStore, machineId),
    trigger: async (registry) => {
      const sessions = registry.live.sessions
      await sessions.residency.withSession(EFFECT_ONCE_SESSION, 'effectOnce', async () => {
        await sessions.inbox.deliveryOutcome(EFFECT_ONCE_SESSION, {
          rowId: EFFECT_ONCE_ROW,
          outcome: 'failed',
          reason: 'the effect-once test failed it',
        })
      })
    },
    count: async (registry) =>
      await promptFailureEvents(registry.sessionStore, EFFECT_ONCE_SESSION),
  },
  'messages.needs-attention': {
    seed: async (registry, { machineId }) => {
      const store = registry.sessionStore
      await seedQueuedFailure(store, machineId)
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('the attention fixture needs the writing composition')
      await composition.writes.system('boot.reconcile').commit({
        write: async () => await seedMessage(store.messages, EFFECT_ONCE_ATTENTION_MESSAGE),
      })
    },
    trigger: async (registry) =>
      await registry.services.messages.onWakeUnavailable(EFFECT_ONCE_SESSION, 'unreachable'),
    count: async (registry) => await attentionEvents(registry.sessionStore),
  },
  // Spawn claims and the shared daily counter (POD-7915).
  ...SPAWN_BUDGET_SCENARIOS,
  // A client app's write sent twice under one mutation id (POD-8100).
  ...MUTATION_RECEIPT_SCENARIOS,
  // Distinct client writes claiming one dock shell (POD-8110).
  ...DOCK_SHELL_SCENARIOS,
  // The same account reported by a sign-in and inventory (POD-8111).
  ...CREDENTIAL_IDENTITY_SCENARIOS,
  // One ChatGPT renewal call per sign-in (POD-8106).
  ...CHATGPT_RENEW_SCENARIOS,
  // One park per session when two api processes close one issue (POD-8114).
  ...ISSUE_CLOSE_SCENARIOS,
  // A session's lifecycle pass in two machine processes, as a link hand-over leaves (POD-7832).
  ...LIFECYCLE_PASS_SCENARIOS,
  // One issue start under one mutation id on two api processes (POD-7832).
  ...ISSUE_START_SCENARIOS,
  // A credential restart owed at a turn boundary two machine processes hear (POD-7832).
  ...CREDENTIAL_RESTART_SCENARIOS,
  // One chat send under one message id on two machine processes (POD-7832).
  ...SEND_ONCE_SCENARIOS,
}
