/** The wake guard's own scenarios; no shared effect-once helper state. */
import { asIssueId, asSessionId, asThreadId, asUserId, type MachineId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { DeliveryBrakes } from '../modules/messages/brakes'
import type { SendDisposition } from '../modules/messages/service'
import type { MessageWriter } from '../modules/messages/writer'
import type { SessionRegistry } from '../relay'
import type { MessageRow, SessionStore } from '../store'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { issueRowFixture } from './issue-row'

export const WAKE_ISSUE = asIssueId('wake-cooldown-issue')
export const WAKE_TARGET = asSessionId('wake-cooldown-target')
const VISIBLE_TARGET = asSessionId('wake-visible-target')
const WAKE_SENDER = asSessionId('wake-cooldown-sender')
const VISIBLE_SENDER = asSessionId('wake-visible-sender')
const VISIBLE_MESSAGE = 'wake-visible-next'
const wakeKey = (sender = WAKE_SENDER) => `agent:${sender}|${WAKE_ISSUE}`

const brakesOf = (registry: SessionRegistry) =>
  (registry.modules.messages as unknown as { brakes: DeliveryBrakes }).brakes

function writerOf(store: SessionStore) {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('wake fixture needs the writing composition')
  return composition.writes.system('boot.reconcile')
}

function message(id: string): MessageRow {
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'agent',
    fromSession: WAKE_SENDER,
    fromIssue: WAKE_ISSUE,
    toKind: 'session',
    toId: WAKE_TARGET,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wake',
    body: 'Please continue',
    expiresAt: null,
    createdAt: new Date().toISOString(),
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
  }
}

async function seed(registry: SessionRegistry, { machineId }: { machineId: MachineId }) {
  // The test fires each delivery itself. Background eligibility passes must not
  // take the seeded rows before the two-process helper releases its triggers.
  registry.modules.messages.dispose()
  const store = registry.sessionStore
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('wake fixture needs an administrator')
  await store.repos.addRepo('/wake-cooldown', machineId)
  await writerOf(store).commit({
    write: async (scope) => {
      await store.issues.upsertIssue(
        scope,
        issueRowFixture({
          id: WAKE_ISSUE,
          seq: 1,
          repoPath: '/wake-cooldown',
          repoId: undefined,
          machineId,
          ownerUserId: owner.id,
          createdByActor: owner.id,
          createdByOnBehalfOf: owner.id,
          parentId: null,
          blockedBy: [],
          worktreePath: '/wake-cooldown',
          deletedAt: null,
        }),
      )
      for (const id of [WAKE_TARGET, VISIBLE_TARGET, WAKE_SENDER, VISIBLE_SENDER]) {
        await store.sessions.upsertSession(scope, {
          id,
          ownerUserId: asUserId(owner.id),
          agentKind: 'claude-code',
          cwd: '/wake-cooldown',
          issueId: WAKE_ISSUE,
          title: id,
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: 'claude-session',
          resumeValue: `native-${id}`,
          status: 'hibernated',
          exitCode: null,
          durableLabel: `podium-${id}`,
          createdAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId,
        })
      }
    },
  })
}

/** Count from saved input rows: each distinct message can enqueue its own row. */
const count = async (registry: SessionRegistry) => {
  registry.modules.messages.dispose()
  return (await registry.sessionStore.sync.listQueuedMessages(WAKE_TARGET)).length
}

const unusedSeed = async () => {
  throw new Error('seed messages.wake-cooldown first')
}

export const MESSAGE_WAKE_COOLDOWN_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'messages.wake-cooldown': {
    seed,
    trigger: async (registry) => {
      const store = registry.sessionStore
      // Different stored messages, the SAME sender and target issue. Both skip
      // send's preflight so the race reaches the final guarded write itself.
      const row = message(`wake-race-${process.pid}`)
      const writer = writerOf(store)
      await writer.commit({ write: async (scope) => await store.messages.addMessage(scope, row) })
      const service = registry.modules.messages as unknown as {
        attemptDelivery(
          writer: MessageWriter,
          message: MessageRow,
        ): Promise<{ disposition: SendDisposition; reason?: string }>
      }
      const result = await service.attemptDelivery(writer, row)
      const saved = await store.messages.getMessage(row.id)
      if (saved?.deliveryStatus === 'stored') {
        if (result.disposition !== 'held' || result.reason !== 'wake cooldown')
          throw new Error(`the losing wake was not held by its cooldown: ${JSON.stringify(result)}`)
      } else if (saved?.deliveryStatus !== 'dispatched') {
        throw new Error(`the winning wake was not handed on: ${JSON.stringify(result)}`)
      }
    },
    count,
  },
  'messages.wake-cooldown-held': {
    seed: unusedSeed,
    trigger: async () => {},
    count: async (registry) =>
      (await registry.sessionStore.messages.listLedger({ sessionId: WAKE_TARGET })).filter(
        (row) => row.id.startsWith('wake-race-') && row.deliveryStatus === 'stored',
      ).length,
  },
  'messages.wake-visible-cold': {
    seed: unusedSeed,
    trigger: async (registry) => {
      if (await brakesOf(registry).isWakeHot(wakeKey(VISIBLE_SENDER)))
        throw new Error('the visibility key should be cold before process 0 wakes')
    },
    count: async () => 0,
  },
  'messages.wake-visible-first': {
    seed: unusedSeed,
    trigger: async (registry) => {
      const sent = await registry.modules.messages.send(
        writerOf(registry.sessionStore),
        { kind: 'agent', sessionId: VISIBLE_SENDER, issueId: WAKE_ISSUE },
        {
          messageId: 'wake-visible-first',
          to: { kind: 'session', id: VISIBLE_TARGET },
          body: 'A new sender wakes',
          lifecycle: 'wake',
        },
      )
      if (sent.message.lifecycle !== 'wake' || sent.message.deliveryStatus !== 'dispatched')
        throw new Error(`process 0 did not wake: ${JSON.stringify(sent)}`)
    },
    count,
  },
  'messages.wake-visible-next': {
    seed: unusedSeed,
    trigger: async (registry) => {
      const sent = await registry.modules.messages.send(
        writerOf(registry.sessionStore),
        { kind: 'agent', sessionId: VISIBLE_SENDER, issueId: WAKE_ISSUE },
        {
          messageId: VISIBLE_MESSAGE,
          to: { kind: 'session', id: VISIBLE_TARGET },
          body: 'The other process must wait',
          lifecycle: 'wake',
        },
      )
      if (sent.message.lifecycle !== 'wait' || !sent.message.clampedFrom?.includes('wake cooldown'))
        throw new Error(`process 1 did not see process 0's wake: ${JSON.stringify(sent)}`)
    },
    count: async (registry) =>
      Number(
        (await registry.sessionStore.messages.getMessage(VISIBLE_MESSAGE))?.lifecycle === 'wait',
      ),
  },
}
