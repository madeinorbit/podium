/** The message guard regression steps, run through each Core's real services (POD-7808). */
import { asSessionId, asUserId, type MachineId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { MessageDeliveryService } from '../modules/messages/service'
import type { SessionStore } from '../store'
import { saveAgentState } from './agent-state-body'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { seedSessionRow } from './session-row-seed'

export const DUPLICATE_SESSION = asSessionId('duplicate-guard-session')
export const DUPLICATE_MESSAGE = 'msg_duplicate_guard'
export const RETRACT_MESSAGE = 'msg_duplicate_retract'
const AT = '2026-12-12T00:00:00.000Z'

function writer(store: SessionStore) {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('the message guard fixture needs its writing composition')
  return composition.writes.system('boot.reconcile')
}

async function seed(store: SessionStore, machineId: MachineId): Promise<void> {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the message guard fixture needs an administrator')
  await writer(store).commit({
    write: async (scope) =>
      await seedSessionRow(store, scope, {
        id: DUPLICATE_SESSION,
        ownerUserId: asUserId(owner.id),
        agentKind: 'claude-code',
        cwd: '/message-guards',
        issueId: null,
        title: 'Message guards',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: 'podium-message-guards',
        createdAt: AT,
        finalActivityAt: AT,
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      }),
  })
  await saveAgentState(store, DUPLICATE_SESSION, { state: 'working', since: AT })
}

async function admissionEvents(store: SessionStore): Promise<number> {
  return (
    await store.events.listEventsSince(0, {
      kinds: ['session.inbox.send'],
      subject: DUPLICATE_SESSION,
      limit: 100,
    })
  ).length
}

type Step = (store: SessionStore, messages: MessageDeliveryService) => Promise<unknown>

/** Use the data services even on an api-only process: no resident session is needed. */
function scenario(step: Step): EffectOnceScenario {
  return {
    data: {
      seed: async (store, { machineId }) => await seed(store, machineId),
      trigger: async (store, { services }) => {
        if (!services) throw new Error('the message guard fixture needs data services')
        return await step(store, services.messages)
      },
      count: async (store) => await admissionEvents(store),
    },
    seed: async (registry, { machineId }) => await seed(registry.sessionStore, machineId),
    trigger: async (registry) => await step(registry.sessionStore, registry.services.messages),
    count: async (registry) => await admissionEvents(registry.sessionStore),
  }
}

export const MESSAGE_DUPLICATE_GUARD_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'messages.duplicate-send': scenario(async (store, messages) => {
    const sent = await messages.send(
      writer(store),
      { kind: 'system', name: 'message-guard-test' },
      {
        messageId: DUPLICATE_MESSAGE,
        to: { kind: 'session', id: DUPLICATE_SESSION },
        urgency: 'next-turn',
        body: 'Admit this message once',
      },
    )
    return { id: sent.message.id, ok: sent.ok }
  }),
  'messages.duplicate-state': scenario(async (store, messages) => ({
    send: await messages.handOnOf(DUPLICATE_MESSAGE),
    retract: await messages.retractOf(RETRACT_MESSAGE),
    queued: (await store.sync.listQueuedMessages(DUPLICATE_SESSION)).map((row) => row.id),
    admissions: await admissionEvents(store),
    queuedEvents: (
      await store.events.listEventsSince(0, {
        kinds: ['message.queued'],
        subject: DUPLICATE_MESSAGE,
        limit: 100,
      })
    ).length,
    cancellations: (
      await store.events.listEventsSince(0, {
        kinds: ['message.cancelled'],
        subject: RETRACT_MESSAGE,
        limit: 100,
      })
    ).length,
    deliveries: (
      await store.machineCommands.ofKindInPartitionWithIdPrefix(
        `session:${DUPLICATE_SESSION}`,
        'session.deliver',
        `deliver:${DUPLICATE_MESSAGE}:`,
      )
    ).map((row) => row.id),
  })),
  'messages.duplicate-confirm': scenario(async (_store, messages) => {
    await messages.onQueuedInputApplied(DUPLICATE_MESSAGE, DUPLICATE_SESSION)
    return await messages.handOnOf(DUPLICATE_MESSAGE)
  }),
  'messages.admission-rollback': scenario(async (store, messages) => {
    const id = 'msg_rolled_back_admission'
    const append = store.events.appendEvent
    store.events.appendEvent = async (event) => {
      const written = await append.call(store.events, event)
      if (event.kind === 'session.inbox.send' && event.subject === DUPLICATE_SESSION)
        throw new Error('message admission fault')
      return written
    }
    try {
      await messages.send(
        writer(store),
        { kind: 'system', name: 'message-guard-test' },
        {
          messageId: id,
          to: { kind: 'session', id: DUPLICATE_SESSION },
          urgency: 'next-turn',
          body: 'Roll back its admission',
        },
      )
      throw new Error('the admission fault was not reached')
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'message admission fault') throw error
    } finally {
      store.events.appendEvent = append
    }
    return {
      status: (await store.messages.getMessage(id))?.deliveryStatus,
      queued: (await store.sync.listQueuedMessages(DUPLICATE_SESSION)).map((row) => row.id),
      admissions: await admissionEvents(store),
      injected: (
        await store.events.listEventsSince(0, { kinds: ['message.injected'], subject: id })
      ).length,
    }
  }),
  'messages.duplicate-retract-request': scenario(async (store, messages) => {
    await messages.send(
      writer(store),
      { kind: 'system', name: 'message-guard-test' },
      { messageId: RETRACT_MESSAGE, to: { kind: 'operator' }, body: 'Take this back' },
    )
    await writer(store).commit({
      write: async (scope) => await store.messages.requestRetract(scope, RETRACT_MESSAGE, AT),
    })
    return await messages.retractOf(RETRACT_MESSAGE)
  }),
  'messages.duplicate-retract-finish': scenario(
    async (store, messages) => await messages.cancel(writer(store), RETRACT_MESSAGE),
  ),
}
