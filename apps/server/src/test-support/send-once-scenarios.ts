/**
 * ONE CHAT SEND UNDER ONE MESSAGE ID, ON TWO MACHINE PROCESSES (POD-7832). The ledger's in-process
 * join of an unfenced delivery is gone: a send's "once" is its message row, stored under the
 * message id (the send's mutation id, POD-4763), through the sync write entry point whose receipt
 * is read in the write transaction. A link hand-over can leave the old and the new machine process
 * each getting the client app's retry: one message row, and both answer.
 */
import { asMutationId, asSessionId, asUserId, type MachineId } from '@podium/model'
import type { SyncSubmitReply } from '@podium/protocol'
import { userCommandPrincipal } from '../command-principal'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { liveSessionRow } from './lifecycle-pass-scenarios'
import { seedSessionRow } from './session-row-seed'

export const SEND_ONCE_SESSION = asSessionId('send-once-session')
export const SEND_ONCE_SCENARIO = 'sessions.send-once'
/** The one message id both deliveries carry, as a client app's retry does. */
const SEND_ONCE_MESSAGE = 'msg_78320000-0000-4000-8000-0000000000cc'

const ownerOf = async (registry: SessionRegistry) => {
  const owner = await registry.sessionStore.users.earliestAdmin()
  if (!owner) throw new Error('the send fixture needs an administrator')
  return asUserId(owner.id)
}

async function seed(registry: SessionRegistry, machineId: MachineId): Promise<void> {
  const composition = composedLedgerOf(registry.sessionStore)
  if (!composition) throw new Error('the send fixture needs the writing registry')
  const owner = await ownerOf(registry)
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) =>
      await seedSessionRow(
        registry.sessionStore,
        scope,
        liveSessionRow(SEND_ONCE_SESSION, machineId, owner, {
          desired: 'running',
          force: false,
          revision: 1,
          observedRevision: 1,
          failure: null,
          byUser: owner,
          byAgent: null,
        }),
      ),
  })
}

/** The person's send, through this process's sync write entry point. */
async function send(registry: SessionRegistry): Promise<string> {
  const store = registry.sessionStore
  const reply: SyncSubmitReply = await registry.services.syncWrite.submit(
    {
      mutationId: asMutationId(SEND_ONCE_MESSAGE),
      command: 'sessions.sendText',
      version: 1,
      input: { sessionId: SEND_ONCE_SESSION, text: 'sent once', mutationId: SEND_ONCE_MESSAGE },
    },
    userCommandPrincipal(store.workspaceId, await ownerOf(registry), 'admin'),
    'trpc',
  )
  if (reply.outcome !== 'applied') throw new Error(`the send was refused: ${JSON.stringify(reply)}`)
  return reply.outcome
}

/** Message rows under the send's id, whatever their delivery: one, or none. */
async function messages(registry: SessionRegistry): Promise<number> {
  return (await registry.sessionStore.messages.getMessage(SEND_ONCE_MESSAGE)) ? 1 : 0
}

export const SEND_ONCE_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  [SEND_ONCE_SCENARIO]: {
    seed: async (registry, { machineId }) => await seed(registry, machineId),
    trigger: send,
    count: messages,
  },
}
