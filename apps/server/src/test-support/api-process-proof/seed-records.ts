/** Stored targets made before the reference copy; no API process holds these objects live. */
import { actorUser, asMachineId, asSessionId, asUserId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import { senderFromPrincipal } from '../../modules/messages/service'
import { snapshotOf } from '../../modules/sessions/lifecycle-wish'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../agent-session-rows'
import type { AgentCall } from '../core-test-api-alone'

export interface StoredSurfaceRecords {
  readonly profileId: string
  readonly assistantConnectionId: string
  readonly conversationId: string
  readonly interactionId: string
  readonly approval: { readonly id: string; readonly revision: number }
  readonly concertmasterAskEntryId: string
  readonly concertmasterSessionId: string
  readonly dismissMessageId: string
  readonly noticeMessageId: string
  readonly removeSessionId: string
  readonly removeSessionRevision: number
  readonly gitIssueIds: Readonly<Record<'action' | 'cleanup', string>>
  readonly attachSessionId: string
  readonly handoffSessionId: string
  readonly askSessionIds: Readonly<Record<'trpc' | 'sync', string>>
}

export async function seedStoredSurfaceRecords(
  store: SessionStore,
  services: ApiServices,
  options: {
    sessionId: string
    concertmasterId: string
    machineId: string
    targetMachineId: string
  },
  asAgent: (sessionId: string, call: AgentCall) => Promise<unknown>,
): Promise<StoredSurfaceRecords> {
  const sessionId = asSessionId(options.sessionId)
  const machineId = asMachineId(options.machineId)
  const owner = (await store.sessions.getSession(sessionId))?.ownerUserId
  if (!owner) throw new Error('the stored surface session has no owner')
  const user = asUserId(owner)
  const writer = services.issues.reports.store.serverWriter
  const profile = await services.agentProfiles.createRecord(
    { userId: user, actorSessionId: null },
    writer,
    'agp_81690000-0000-4000-8000-000000000007',
    { name: 'api-proof-read-profile' },
  )
  const handoffSessionId = asSessionId('sess-api-proof-handoff-8169')
  // Both checkouts represent the same origin. Git, binding and PTY outcomes are
  // simulated by the opt-in daemon; the server still runs every handoff leg.
  await writer.commit({
    write: async (scope) => {
      const source = '/srv/api-proof-handoff'
      const target = '/srv/api-proof-handoff-target'
      const origin = 'https://example.com/api-proof/handoff.git'
      await store.repos.addRepo(source, machineId, origin)
      await store.repos.addRepo(target, asMachineId(options.targetMachineId), origin)
      await seedAgentSessions(store, [handoffSessionId], user, { machineId })
      await store.sessions.updateColumns(scope, handoffSessionId, {
        status: 'live',
        cwd: `${source}/.worktrees/proof`,
        resumeKind: 'claude-session',
        resumeValue: 'api-proof-handoff-conversation',
      })
      // This fixture represents a source checkout, whose updater must refuse a package grant.
      await store.machines.setMachineBuild(
        machineId,
        { installKind: 'source' },
        [],
        new Date().toISOString(),
      )
    },
  })
  // An open question blocks ordinary message delivery. Keep its agent separate from
  // the existing running-mail fixture whose rows assert immediate delivery commands.
  const interactionSessionId = asSessionId('sess-api-proof-interaction-8169')
  const attachSessionId = asSessionId('sess-api-proof-attach-8169')
  const askSessionIds = {
    trpc: asSessionId('sess-api-proof-ask-8169'),
    sync: asSessionId('sess-api-proof-sync-ask-8169'),
  }
  await writer.commit({
    write: async (scope) => {
      const liveSessions = [interactionSessionId, attachSessionId, ...Object.values(askSessionIds)]
      await seedAgentSessions(store, liveSessions, user, { machineId })
      for (const id of liveSessions)
        await store.sessions.updateColumns(scope, id, { status: 'live' })
    },
  })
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
      sessionId: interactionSessionId,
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
      source: 'protocol',
      answerable: 'structured',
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
  const conversationSessionId = asSessionId('sess-api-proof-conversation-8169')
  await writer.commit({
    write: async (scope) => {
      await seedAgentSessions(
        store,
        [noticeSessionId, removeSessionId, conversationSessionId],
        user,
        {
          machineId,
        },
      )
      await store.sessions.updateColumns(scope, noticeSessionId, { archived: true })
      await store.sessions.updateColumns(scope, conversationSessionId, { conversationId })
    },
  })
  const removal = snapshotOf(await store.sessions.getSession(removeSessionId))
  if (!removal) throw new Error('the surface session removal target is absent')
  const failedMail = await services.messages.send(
    writer,
    { kind: 'operator', attribution: { actor: actorUser(user), onBehalfOf: user } },
    { to: { kind: 'session', id: noticeSessionId }, body: 'Surface failed notice target' },
  )
  if (failedMail.message.deliveryStatus !== 'failed')
    throw new Error('the archived surface target did not produce a failed message')
  const gitIssueIds = {} as Record<'action' | 'cleanup', string>
  for (const kind of ['action', 'cleanup'] as const) {
    const created = await services.issues.crud.create(writer, {
      repoPath: '/srv/repo',
      machineId,
      title: `Surface git ${kind} target`,
      startNow: false,
      ownerUserId: user,
    })
    const row = await store.issues.getIssue(created.id)
    if (!row) throw new Error(`the surface git ${kind} target was not stored`)
    // Represent a started worktree and a closed clean-up target. The opt-in daemon
    // utility below simulates the git/filesystem result; no real checkout is claimed.
    await writer.commit({
      write: async (scope) =>
        await store.issues.upsertIssue(scope, {
          ...row,
          branch: `issue/api-proof-${kind}`,
          worktreePath: `/srv/repo/.worktrees/api-proof-${kind}`,
          worktreePendingSince: null,
          stage: kind === 'cleanup' ? 'done' : 'in_progress',
          ...(kind === 'cleanup' ? { closedAt: new Date().toISOString() } : {}),
        }),
    })
    gitIssueIds[kind] = created.id
  }
  const assistant = await services.assistantConnections.connect(user, {
    clientId: 'api-proof-assistant-client',
    clientName: 'Surface assistant',
  })
  if (!assistant.ok) throw new Error(`the surface assistant: ${assistant.message}`)
  return {
    profileId: profile.id,
    assistantConnectionId: assistant.connection.id,
    conversationId,
    interactionId: ask.row.id,
    approval: { id: approval.id, revision: approval.revision },
    concertmasterAskEntryId: concertmasterAsk.entryId,
    concertmasterSessionId: options.concertmasterId,
    dismissMessageId: personMail.message.id,
    noticeMessageId: failedMail.message.id,
    removeSessionId,
    removeSessionRevision: removal.lifecycle.revision,
    gitIssueIds,
    attachSessionId,
    handoffSessionId,
    askSessionIds,
  }
}
