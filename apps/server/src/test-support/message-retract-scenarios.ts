/** Crash-window probes through the request-side message service, with no resident session. */
import { actorUser, asSessionId, asUserId, type MachineId } from '@podium/model'
import type { ApiServices } from '../api-services'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionStore } from '../store'
import { afterCommit } from '../store/executor/executor'
import { saveAgentState } from './agent-state-body'
import type { EffectOnceDataContext, EffectOnceScenario } from './effect-once-scenarios'
import { seedSessionRow } from './session-row-seed'

export const RETRACT_SESSION = asSessionId('retract-crash-session')
export const RETRACT_MESSAGE = 'msg_retract_crash'
export const RETRACT_COMMITTED = 'retract-crash-committed'
const AT = '2026-12-15T00:00:00.000Z'

function writer(store: SessionStore) {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('the retract fixture needs its writing composition')
  return composition.writes.system('boot.reconcile')
}

async function seed(store: SessionStore, machineId: MachineId): Promise<void> {
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the retract fixture needs an administrator')
  await writer(store).commit({
    write: async (scope) =>
      await seedSessionRow(store, scope, {
        id: RETRACT_SESSION,
        ownerUserId: asUserId(owner.id),
        agentKind: 'claude-code',
        cwd: '/retract-crash',
        issueId: null,
        title: 'Retract recovery',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: 'podium-retract-crash',
        createdAt: AT,
        finalActivityAt: AT,
        lastResumedAt: null,
        archived: false,
        workState: null,
        machineId,
      }),
  })
  await saveAgentState(store, RETRACT_SESSION, { state: 'working', since: AT })
}

type Step = (
  store: SessionStore,
  services: ApiServices,
  context: EffectOnceDataContext,
) => Promise<unknown>

function scenario(step: Step): EffectOnceScenario {
  return {
    data: {
      seed: async (store, { machineId }) => await seed(store, machineId),
      trigger: async (store, context) => {
        const { services } = context
        if (!services) throw new Error('the retract fixture needs data services')
        return await step(store, services, context)
      },
      count: async () => 0,
    },
    seed: async (registry, { machineId }) => await seed(registry.sessionStore, machineId),
    trigger: async (registry) => await step(registry.sessionStore, registry.services, {}),
    count: async () => 0,
  }
}

export const MESSAGE_RETRACT_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'messages.retract-send': scenario(async (store, services) => {
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('the retract fixture needs a sender')
    const user = asUserId(owner.id)
    const sent = await services.messages.send(
      writer(store),
      { kind: 'operator', attribution: { actor: actorUser(user), onBehalfOf: user } },
      {
        messageId: RETRACT_MESSAGE,
        to: { kind: 'session', id: RETRACT_SESSION },
        body: 'Withdraw before typing',
        urgency: 'next-turn',
      },
    )
    return { ok: sent.ok, status: sent.message.deliveryStatus }
  }),
  'messages.retract-crash': scenario(async (store, _services, context) => {
    if (!context.request) throw new Error('the retract crash needs an API process')
    const requestRetract = store.messages.requestRetract.bind(store.messages)
    store.messages.requestRetract = async (...args) => {
      const result = await requestRetract(...args)
      if (args[1] === RETRACT_MESSAGE) {
        // The real RPC has stamped the row. Stop after its commit, ahead of the old
        // cancellation callback, and let the parent kill the API process at that boundary.
        afterCommit(() => {
          console.log(RETRACT_COMMITTED)
          process.kill(process.pid, 'SIGSTOP')
        }, 'test-retract-committed')
      }
      return result
    }
    try {
      const response = await fetch(`${context.request.url}/trpc/messages.cancel`, {
        method: 'POST',
        headers: { ...context.request.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ id: RETRACT_MESSAGE }),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`messages.cancel answered ${response.status}: ${text}`)
      return text
    } finally {
      store.messages.requestRetract = requestRetract
    }
  }),
  'messages.retract-rollback': scenario(async (store, services) => {
    await writer(store).commit({
      write: async () => {
        await services.messages.cancel(writer(store), RETRACT_MESSAGE)
        throw new Error('roll back the retract')
      },
    })
  }),
  'messages.retract-cancel': scenario(
    async (store, services) => await services.messages.cancel(writer(store), RETRACT_MESSAGE),
  ),
  'messages.retract-state': scenario(async (store) => ({
    message: await store.messages
      .getMessage(RETRACT_MESSAGE)
      .then((row) =>
        row
          ? { deliveryStatus: row.deliveryStatus, retractRequestedAt: row.retractRequestedAt }
          : null,
      ),
    queued: (await store.sync.listQueuedMessages(RETRACT_SESSION)).map((row) => row.id),
    deliveries: (
      await store.machineCommands.ofKindInPartitionWithIdPrefix(
        `session:${RETRACT_SESSION}`,
        'session.deliver',
        `deliver:${RETRACT_MESSAGE}:`,
      )
    ).map((row) => ({ id: row.id, state: row.state })),
    retracts: (
      await store.machineCommands.ofKindInPartitionWithIdPrefix(
        `session:${RETRACT_SESSION}`,
        'session.retract',
        `retract:${RETRACT_MESSAGE}:`,
      )
    ).map((row) => ({ id: row.id, state: row.state })),
    cancellations: (
      await store.events.listEventsSince(0, {
        kinds: ['message.cancelled'],
        subject: RETRACT_MESSAGE,
      })
    ).length,
  })),
}
