/** Stored targets made before the reference copy; no API process holds these objects live. */
import { actorUser, asMachineId, asSessionId, asUserId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import { senderFromPrincipal } from '../../modules/messages/service'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../agent-session-rows'
import type { AgentCall } from '../core-test-api-alone'

export interface StoredSurfaceRecords {
  readonly conversationId: string
  readonly interactionId: string
  readonly approval: { readonly id: string; readonly revision: number }
  readonly concertmasterAskEntryId: string
  readonly dismissMessageId: string
  readonly noticeMessageId: string
  readonly removeSessionId: string
}

export async function seedStoredSurfaceRecords(
  store: SessionStore,
  services: ApiServices,
  options: { sessionId: string; concertmasterId: string; machineId: string },
  asAgent: (sessionId: string, call: AgentCall) => Promise<unknown>,
): Promise<StoredSurfaceRecords> {
  const sessionId = asSessionId(options.sessionId)
  const machineId = asMachineId(options.machineId)
  const owner = (await store.sessions.getSession(sessionId))?.ownerUserId
  if (!owner) throw new Error('the stored surface session has no owner')
  const user = asUserId(owner)
  const writer = services.issues.reports.store.serverWriter
  const conversationId = 'api-proof-conversation-8169'
  await writer.commit({
    write: async (scope) =>
      await store.conversations.index.upsert(scope, [
        {
          id: conversationId,
          agentKind: 'claude-code',
          providerId: 'claude-code-jsonl',
          machineId,
          projectPath: '/srv/repo',
          title: 'Surface indexed conversation',
        },
      ]),
  })
  const ask = await services.interactions.ask({
    interaction: {
      id: 'api-proof-question-8169',
      sessionId,
      kind: 'question',
      payload: {
        v: 1,
        questions: [
          {
            question: 'Pick the proof option',
            multiSelect: false,
            previewLayout: false,
            options: [{ label: 'One' }, { label: 'Two' }],
          },
        ],
      },
      source: 'screen-classifier',
      answerable: 'keystroke-emulated',
    },
  })
  if (!ask) throw new Error('the surface question was not stored')
  const submit = async <T>(actor: string, command: string, input: unknown): Promise<T> => {
    const reply = (await asAgent(actor, {
      kind: 'sync',
      command,
      mutationId: `mut_api_proof_stored_${command}`,
      input,
    })) as { ok?: { outcome?: string; result?: T } }
    if (reply.ok?.outcome !== 'applied' || !reply.ok.result)
      throw new Error(`surface ${command}: ${JSON.stringify(reply)}`)
    return reply.ok.result
  }
  const requested = await submit<{ id: string }>(options.sessionId, 'approvals.request', {
    sessionId,
    machineId,
    op: { kind: 'update' },
  })
  const approval = await store.effects.get(requested.id)
  if (!approval) throw new Error('the surface approval was not stored')
  const concertmasterAsk = await submit<{ entryId: string }>(
    options.concertmasterId,
    'concertmaster.ask',
    { title: 'Surface response target' },
  )
  const capability = await services.sessionPrincipals.capabilityForSession(sessionId)
  const agent = await services.sessionPrincipals.principalFor(capability)
  const personMail = await services.messages.send(writer, senderFromPrincipal(agent), {
    to: { kind: 'operator' },
    body: 'Surface person mailbox dismissal target',
  })
  const noticeSessionId = asSessionId('sess-api-proof-notice-8169')
  const removeSessionId = asSessionId('sess-api-proof-remove-8169')
  await writer.commit({
    write: async (scope) => {
      await seedAgentSessions(store, [noticeSessionId, removeSessionId], user, { machineId })
      await store.sessions.updateColumns(scope, noticeSessionId, { archived: true })
    },
  })
  const failedMail = await services.messages.send(
    writer,
    { kind: 'operator', attribution: { actor: actorUser(user), onBehalfOf: user } },
    { to: { kind: 'session', id: noticeSessionId }, body: 'Surface failed notice target' },
  )
  if (failedMail.message.deliveryStatus !== 'failed')
    throw new Error('the archived surface target did not produce a failed message')
  return {
    conversationId,
    interactionId: ask.row.id,
    approval: { id: approval.id, revision: approval.revision },
    concertmasterAskEntryId: concertmasterAsk.entryId,
    dismissMessageId: personMail.message.id,
    noticeMessageId: failedMail.message.id,
    removeSessionId,
  }
}
