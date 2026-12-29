/**
 * EVERY ENTRY POINT OF THE SERVER, AS A REQUEST THE SURFACE RUN SENDS (POD-8169; design "API
 * without session objects", POD-8105, task 18, A).
 *
 * The surface run (`api-process-proof.core-process.bun.test.ts`) sends served HTTP requests
 * through the test router to the api processes and a combined reference on a database copy.
 * Relay-only sync registrations use the existing private fixture-agent control and explicitly
 * report agent-control transport. The harness compares answers, written rows and the change
 * log. This file says, for every row, what it sends:
 *
 * - a row of the api-alone harness's driven set: its hand-written cases (`drivenRows`);
 * - any other tRPC procedure: one request whose input is sampled from the procedure's schema,
 *   with stored fixtures for the keys that name one (a query and a write alike). A generated
 *   refusal cannot claim coverage: a case needs application success or an exact declared
 *   negative expectation, regardless of its HTTP status;
 * - any other `sync.submit` registration: a complete envelope containing an input sampled
 *   from the actual composed command registry;
 * - an HTTP route: the request {@link EDGE_REQUESTS} names;
 * - a socket (verdict e): a dial through the router, which sends it to the machine process,
 *   compared with the reference; and the same dial at each api process itself, which must not
 *   open ({@link LiveDials}).
 *
 * A row that cannot be driven on this deployment is in {@link SURFACE_EXCEPTIONS} with its
 * reason and what covers it instead. {@link surfaceRows} throws for a row with neither a case
 * nor an exception: no row is skipped silently.
 *
 * {@link LAST_ENTRIES} run after every other row, in their order: each ends something a later
 * request needs (the sign-in, the vault, a member's access).
 */

import { createHash } from 'node:crypto'
import { SESSION_INTERRUPT_KIND } from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  parseSyncRecord,
  SYNC_WIRE_VERSION_HEADER,
  type SyncRecordLenient,
} from '@podium/protocol'
import { verifyPasswordHash } from '@podium/runtime/auth-store'
import WebSocket from 'ws'
import { API_SURFACE, type SurfaceRow } from '../../api-surface'
import { plainCommands } from '../../modules/plain-command/commands'
import { isWorkflowCommand, WORKFLOW_COMMANDS } from '../../modules/workflows/registry'
import { appRouter } from '../../router'
import {
  API_ALONE_ASSET_TEXT,
  type ApiAloneAnswer,
  type DrivenRow,
  drivenRows,
  sampleOf,
  sendProcedure,
  sendSyncCommand,
} from '../api-alone'
import { type ApiAloneCase, type ApiAloneFixtures, WAIT_RECORDS } from '../api-alone-inputs'
import type { CoreTestRoute } from '../core-test-cluster'
import { liveDial } from '../live-dial'
import { recordSurfaceInput } from './record-inputs'

/** Rows the surface run does not send on this deployment, each with why and what covers it. */
export const SURFACE_EXCEPTIONS: Readonly<Record<string, string>> = {
  'hook:plugin onRequest':
    'a plugin hook, not a route: the deployment loads no plugin. It is given only the request, before the edge, and is covered by the plugin tests (plugins.test.ts)',
  'unix:control socket':
    "a hosted process opens no control socket (`capabilities.controlSocket` is false in hosted mode); the self-hosted install of D uses it (`podium setup` sets the first admin's password through it)",
  'socket:/feed':
    'the Sync process serves it, and this harness runs no Sync process: the many-workspace deployment run (`many-workspaces/run.ts`, step a) opens it through the router on its Sync process for every workspace',
  'trpc:credentials.chatgptSignInStart':
    'a complete ChatGPT browser sign-in needs a real provider account and its one-time return; chatgpt-plan/authorize.test.ts and commands.test.ts cover the local flow with provider doubles',
  'trpc:credentials.chatgptSignInComplete':
    'needs the one-time return from a real ChatGPT sign-in; modules/credentials/chatgpt-plan/commands.test.ts covers completion and refusal with provider doubles',
  'trpc:credentials.signInStart':
    'native provider sign-in needs its interactive vendor CLI and a real provider account; modules/credentials/sign-in.test.ts covers the terminal flow with doubles',
  'trpc:credentials.signInCancel':
    'needs a pending native provider sign-in, which this deployment cannot establish; modules/credentials/sign-in.test.ts covers cancellation with doubles',
  'trpc:credentials.login':
    'native provider login needs its interactive vendor CLI and a real provider account; modules/credentials/native-login.test.ts covers its local protocol with doubles',
}

/**
 * Read inventory before repository-creating cases grow it past the relay's ordinary
 * eight-call workspace cap. The full-corpus busy diagnostics remain in prior evidence;
 * this equality case uses the initial bounded fixture, without changing production limits.
 */
const FIRST_ENTRIES: readonly string[] = [
  'trpc:hosts.reclaimInventory',
  // Preserve the wire's raw order. Snapshot reads precede independent per-world minted
  // workflow ids, whose raw-id ordering is naturally different on the copied worlds.
  'http:GET /sync/bootstrap',
]

/** Rows sent after every other, in this order: each ends something a later request needs. */
export const LAST_ENTRIES: readonly string[] = [
  // The target machine is independent; every reader runs before its uninstall.
  'trpc:machines.uninstall',
  // The sampled kill consumes the primary session used by later query and command rows.
  'trpc:sessions.kill',
  'http:POST /auth/members/disable',
  'http:POST /auth/members/enable',
  'http:POST /auth/members/revoke',
  'http:POST /auth/members/sign-out-everywhere',
  'trpc:credentials.remove',
  'trpc:vault.reset',
  'trpc:auth.setEmail',
  'trpc:auth.setPassword',
  'http:POST /auth/logout',
]

interface ProcedureLike {
  readonly _def: { readonly type: string; readonly inputs?: readonly unknown[] }
}

const procedures = appRouter._def.procedures as unknown as Record<string, ProcedureLike>

/** The input sampled from a procedure's schema, as the api-alone sweep samples a read's. */
function sampledInput(name: string, fixtures: ApiAloneFixtures, forSync = false): unknown {
  const extra = fixtures.surface
  if (name === 'issues.textRevisions') return { id: fixtures.issueId, field: 'description' }
  if (['issues.children', 'issues.comments', 'issues.mailPending'].includes(name))
    return { id: fixtures.issueId }
  if (extra && name === 'messages.records') return { ids: [extra.replyMessageId] }
  if (extra && ['messages.show', 'messages.status'].includes(name))
    return { id: extra.replyMessageId }
  if (extra && name === 'workflows.get') return { id: extra.workflowId }
  if (extra && name === 'workflows.status') return { runId: extra.workflowRuns.adopt }
  if (extra && name === 'agentProfiles.show') return { ref: extra.records.profileId }
  if (extra && name === 'assistantConnections.update')
    return { id: extra.records.assistantConnectionId, repos: [] }
  if (extra && ['assistantConnections.alerts', 'assistantConnections.testAlerts'].includes(name))
    return { id: extra.records.assistantConnectionId }
  if (extra && name === 'assistantConnections.setAlerts')
    return { id: extra.records.assistantConnectionId, url: null }
  if (extra && name === 'assistantConnections.names')
    return { ids: [extra.records.assistantConnectionId] }
  if (extra && name === 'assistantConnections.revoke')
    return { id: extra.records.assistantConnectionId }
  if (extra && name === 'credentials.rename')
    return { credentialId: extra.credentialId, label: 'Surface renamed credential' }
  if (extra && name === 'credentials.share')
    return {
      credentialId: extra.credentialId,
      grantee: { userId: fixtures.granteeId },
      verb: 'use',
      acknowledgeDisclosure: true,
      acknowledgeWarning: true,
    }
  const recordInput = recordSurfaceInput(name, fixtures)
  if (recordInput !== undefined) return recordInput
  if (extra && ['issues.archive', 'issues.close', 'issues.delete'].includes(name)) {
    const command = name.slice('issues.'.length) as keyof typeof extra.destructiveIssueIds
    return { id: extra.destructiveIssueIds[command] }
  }
  if (name === 'credentials.add') {
    return {
      type: 'anthropic.claude-token',
      label: 'API proof token',
      secret: 'sk-ant-oat01-surface_fixture_not_a_real_secret_02',
    }
  }
  if (name === 'credentials.renew' && extra) {
    return {
      credentialId: extra.credentialId,
      secret: 'sk-ant-oat01-surface_fixture_not_a_real_secret_03',
    }
  }
  if (name === 'messages.reply' && extra) return { id: extra.replyMessageId, body: 'surface reply' }
  if (name === 'mail.reply' && extra)
    return { id: extra.syncReplyMessageId, body: 'surface sync reply' }
  if (name === 'issues.mailClaim' && extra) return { messageId: extra.issueMailId }
  if ((name === 'issues.editComment' || name === 'issues.deleteComment') && extra) {
    return {
      id: fixtures.issueId,
      commentId:
        name === 'issues.editComment'
          ? extra.editCommentId
          : forSync
            ? extra.syncDeleteCommentId
            : extra.deleteCommentId,
      ...(name === 'issues.editComment' ? { body: 'Edited surface comment' } : {}),
    }
  }
  if (name === 'issues.restoreTextRevision' && extra) {
    return { id: fixtures.issueId, revisionId: extra.textRevisionId }
  }
  if (name === 'workflows.fork' && extra) {
    return {
      scope: 'global',
      name: forSync ? 'Surface sync workflow fork' : 'Surface workflow fork',
      revisionId: extra.workflowRevisionId,
    }
  }
  if (name === 'workflows.publish' && extra) return { revisionId: extra.workflowRevisionId }
  if (name === 'workflows.revise' && extra) {
    return {
      workflowId: extra.workflowId,
      instructions: 'Revised surface workflow',
      steps: [{ id: 'one', title: 'The fixture step' }],
    }
  }
  if (
    extra &&
    ['adopt', 'assignStep', 'checkpoint', 'retry', 'skip'].some(
      (key) => name === `workflows.${key}`,
    )
  ) {
    const advance = name.slice('workflows.'.length) as keyof typeof extra.workflowRuns
    return {
      runId: extra.workflowRuns[advance],
      stepId: 'one',
      mutationId: `mut_api_proof_${advance}`,
      ...(advance === 'adopt' ? { revisionId: extra.workflowRevisionId } : {}),
      ...(advance === 'assignStep' ? { sessionId: fixtures.mailAgentId } : {}),
      ...(advance === 'checkpoint' ? { status: 'active', summary: 'Surface checkpoint' } : {}),
    }
  }
  if (name === 'sessions.configure') return { sessionId: fixtures.mailAgentId, effort: 'high' }
  if (name === 'hosts.reclaimInventory') return { machineId: fixtures.machineId }
  if (name === 'repos.createFolder' || name === 'repos.createRepo') {
    return {
      machineId: fixtures.machineId,
      parentPath: '/srv/repo',
      name: name === 'repos.createRepo' ? 'proof-repository' : 'proof-folder',
    }
  }
  if (name === 'repos.renameFolder') {
    return {
      machineId: fixtures.machineId,
      parentPath: '/srv/repo',
      currentName: 'proof-folder',
      name: 'proof-renamed-folder',
    }
  }
  if (name === 'issues.mailInbox') return { id: fixtures.issueId }
  if (name === 'sessions.ask' || name === 'mail.ask') {
    // An ask leaves an outstanding delivery. Do not let it consume the later
    // messages.send case's independently running-mail target.
    return {
      sessionId:
        extra?.records.askSessionIds[name === 'mail.ask' ? 'sync' : 'trpc'] ?? fixtures.mailAgentId,
      question: 'Surface question',
      timeoutSeconds: 0,
    }
  }
  if (name === 'mail.send') return { to: fixtures.mailAgentId, body: 'Surface sync message' }
  if (name === 'mail.spawnAgent') {
    return {
      newTitle: 'Surface sync spawned task',
      repo: '/srv/repo',
      harness: 'claude-code',
      prompt: 'Run the isolated API process proof fixture.',
    }
  }
  if (extra && name === 'mail.cancel') return { id: extra.cancelMessageId }
  if (extra && name === 'mail.dismiss') return { id: extra.records.dismissMessageId }
  if (extra && name === 'mail.dismissNotice') return { id: extra.records.noticeMessageId }
  if (name === 'mail.pendingReminders') return {}
  if (extra && name === 'issues.action')
    return { id: extra.records.gitIssueIds.action, kind: 'rebase' }
  if (extra && name === 'issues.cleanup') return { id: extra.records.gitIssueIds.cleanup }
  if (extra && name === 'concertmaster.respond') {
    return {
      sessionId: extra.records.concertmasterSessionId,
      entryId: extra.records.concertmasterAskEntryId,
      response: 'answered',
      text: 'Use the surface fixture option.',
    }
  }
  if (extra && name === 'conversations.setMeta')
    return { id: extra.records.conversationId, name: 'Renamed surface conversation' }
  if (extra && name === 'interactions.answer')
    return { id: extra.records.interactionId, text: 'One' }
  if (name === 'approvals.request') {
    return {
      sessionId: fixtures.mailAgentId,
      machineId: fixtures.machineId,
      op: { kind: 'update' },
    }
  }
  if (name === 'offer.clear') return {}
  if (name === 'offer.set') {
    return {
      message: 'API proof fixture ready',
      actions: [{ label: 'Continue', prompt: 'Continue the fixture' }],
    }
  }
  if (name === 'memory.write') {
    return { text: 'The API proof fixture uses isolated state.', tier: 'log' }
  }
  if (extra && (name === 'memory.correct' || name === 'memory.edit')) {
    const operation = name === 'memory.correct' ? 'correct' : 'edit'
    return {
      factId: extra.memoryFactIds[operation],
      text: `The ${operation} fixture fact now has its revised surface text.`,
    }
  }
  if (extra && name === 'memory.forget') return { target: extra.memoryFactIds.forget }
  if (extra && name === 'memory.pin') return { factId: extra.memoryFactIds.pin, pinned: true }
  if (extra && name === 'memory.remove') return { factId: extra.memoryFactIds.remove }
  if (extra && name === 'memory.undo') {
    return { sessionId: fixtures.concertmasterId, entryId: extra.memoryUndoEntryId }
  }
  if (name === 'effects.create') {
    return {
      id: 'eff_81690000-0000-4000-8000-000000000006',
      kind: SESSION_INTERRUPT_KIND,
      target: { kind: 'session', id: fixtures.mailAgentId },
      input: {},
    }
  }
  // An ended record's cancel is explicitly idempotent; dismiss then retires that record.
  if (name === 'effects.cancel' || name === 'effects.dismiss') return { id: WAIT_RECORDS.ended }
  if (name === 'shells.forWorktree') {
    return { worktreePath: '/srv/repo', machineId: fixtures.machineId }
  }
  if (name === 'logs.forward') {
    return {
      origin: { role: 'web' },
      records: [
        { ts: '2026-12-01T00:00:00.000Z', level: 'info', ns: 'api-proof', msg: 'Surface fixture' },
      ],
    }
  }
  if (name === 'repos.cloneGithub') {
    return {
      machineId: fixtures.machineId,
      repository: 'example/api-proof',
      destination: '/srv/repo/proof-clone',
    }
  }
  if (name === 'automations.setEnabled') return { id: fixtures.automationId, enabled: true }
  if (name === 'automations.update') {
    return { id: fixtures.automationId, patch: { name: 'Surface automation' } }
  }
  if (name === 'machines.pairingCode') return {}
  if (name === 'machines.applyUpdate') return { id: fixtures.machineId }
  if (extra && name === 'machines.uninstall') return { id: extra.targetMachineId }
  if (extra && name === 'sessions.handoff') {
    return { sessionId: extra.records.handoffSessionId, machineId: extra.targetMachineId }
  }
  if (name === 'machines.moveServer') {
    return {
      targetMachineId: fixtures.machineId,
      publicUrl: 'https://podium.example.com',
      bindHost: '127.0.0.1',
      port: 12345,
      confirmation: 'TRANSFER SERVER',
    }
  }
  if (extra && forSync && name === 'sessions.continue') return { sessionId: extra.continueAgentId }
  if (extra && forSync && name === 'issues.attachSession') {
    return {
      sessionId: extra.records.attachSessionId,
      targetId: extra.destructiveIssueIds.attach,
    }
  }
  if (extra && forSync && name === 'issues.duplicate')
    return { id: extra.destructiveIssueIds.duplicate, canonicalId: fixtures.issueId }
  if (extra && forSync && name === 'issues.promote')
    return { id: extra.destructiveIssueIds.promote }
  if (extra && forSync && name === 'issues.supersede')
    return { oldId: extra.destructiveIssueIds.supersede, newId: fixtures.issueId }
  if (name === 'machineQueries.ask') {
    return {
      machineId: fixtures.machineId,
      kind: 'machine.refresh',
      request: { what: ['quota'] },
    }
  }
  if (name === 'desktop.act') {
    return { sessionId: fixtures.concertmasterId, action: { kind: 'stop' } }
  }
  if (name === 'desktop.frame') return { sessionId: fixtures.concertmasterId }
  if (name === 'issues.move' && extra) {
    return { id: extra.moveIssueIds.target, before: extra.moveIssueIds.anchor }
  }
  if (name === 'issues.panelApply') {
    return { id: fixtures.issueId, op: 'todo-add', text: 'Surface review item' }
  }
  if (name === 'issues.setCoordinator') return { id: fixtures.issueId, sessionId: null }
  if (name === 'issues.artifactRead') return { id: fixtures.issueId, index: 1 }
  if (name === 'issues.answerQuestion' && extra) {
    return { id: extra.questionIssueId, answer: 'Continue' }
  }
  if (name === 'files.read' && extra) {
    return { issueId: fixtures.issueId, artifactId: extra.artifactId, path: 'report.md' }
  }
  if (name === 'issues.depAdd' || name === 'issues.depRemove') {
    return { fromId: fixtures.issueId, toId: fixtures.issues.record, type: 'related' }
  }
  if (name === 'issues.defer') return { id: fixtures.issueId, until: '2099-01-01T00:00:00.000Z' }
  if (name === 'issues.reparent') return { id: fixtures.issueId, parentId: null }
  if (name === 'issues.setPlacement') {
    return { id: fixtures.issueId, originId: fixtures.issues.record, placement: 'own' }
  }
  if (name === 'issues.subscriptionAdd') {
    return {
      event: 'issue.updated',
      source: { kind: 'issue', ref: fixtures.issueId },
      subscriber: { kind: 'session', id: fixtures.sessionId },
      deliver: { notify: true },
    }
  }
  if (name === 'issues.share' || name === 'issues.unshare') {
    return { id: fixtures.issueId, grantee: fixtures.granteeId, verb: 'read' }
  }
  if (name === 'auth.setDisplayName') return { displayName: 'API proof person' }
  if (name === 'auth.setEmail') {
    return { email: 'api-proof-person@example.com', current: 'core-test-password' }
  }
  if (name === 'auth.setPassword') {
    return { current: 'core-test-password', next: 'api-proof-password' }
  }
  if (name === 'telemetry.recordGithubStar') return { event: 'shown', surface: 'finished_task' }
  if (name === 'credentials.allowMachine') {
    return {
      credentialId: extra?.credentialId ?? fixtures.sharedCredentialId,
      machineId: fixtures.machineId,
      acknowledgeDisclosure: true,
    }
  }
  if (name === 'credentials.useOnMyMachines') {
    return { harness: 'claude-code', fingerprint: 'api-proof-unused-account', enabled: false }
  }
  if (fixtures.surfaceInputs && name in fixtures.surfaceInputs) return fixtures.surfaceInputs[name]
  const procedure = procedures[name]
  // Plain write adapters deliberately expose an opaque parser so authorization runs before
  // validation. Read their declared schema from the registry; sampling the adapter sends {}.
  const plain = plainCommands().lookup(name)?.registration
  const workflow = name.startsWith('workflows.') ? name.slice('workflows.'.length) : ''
  const declared = plain
    ? 'contract' in plain
      ? plain.contract.input
      : plain.def.input
    : isWorkflowCommand(workflow)
      ? WORKFLOW_COMMANDS[workflow].contract.input
      : undefined
  const inputs = (declared ? [declared] : (procedure?._def.inputs ?? [])) as readonly Parameters<
    typeof sampleOf
  >[0][]
  if (inputs.length === 0) return undefined
  // A schema the sampler cannot read (no `_def`) adds nothing: the procedure answers its refusal.
  // Issue contracts call their target `id`; the session and machine contracts call theirs
  // `sessionId` and `machineId`. Resolve that family-specific key to the same seeded record.
  const known = {
    ...fixtures,
    ...(name.startsWith('issues.') ? { id: fixtures.issueId } : {}),
    credentialId: extra?.credentialId ?? fixtures.sharedCredentialId,
  }
  const samples = inputs.map((schema) =>
    (schema as { _def?: unknown })?._def === undefined ? {} : sampleOf(schema, known),
  )
  const present = samples.filter((sample) => typeof sample !== 'symbol')
  if (present.length === 0) return undefined
  if (present.length === 1) return present[0]
  return Object.assign({}, ...present)
}

const fromSchema = (name: string): ApiAloneCase => ({
  name: 'from the input schema',
  input: (fixtures) => sampledInput(name, fixtures),
  ...(name === 'sessions.interrupt'
    ? {
        name: 'the simulated driver acknowledges the interrupt before the route wait expires',
        expect: ({ answer, added }) => {
          const commands = (added.machine_commands ?? []).map((row) => JSON.parse(row))
          return answer.status === 200 &&
            commands.some(
              (row) =>
                row.kind === 'session.interrupt' &&
                row.state === 'succeeded' &&
                (typeof row.result_json === 'string'
                  ? JSON.parse(row.result_json)
                  : row.result_json
                )?.ended === 'stopped',
            )
            ? []
            : [`the simulated interrupt was not acknowledged: ${JSON.stringify(answer)}`]
        },
      }
    : {}),
  ...(name === 'machines.applyUpdate'
    ? {
        name: 'the source checkout receives its exact updater outcome',
        expect: ({ answer, added }) => {
          const value = (answer.body as { result?: { data?: { outcome?: { result?: string } } } })
            ?.result?.data
          const effects = (added.effects ?? []).map((row) => JSON.parse(row))
          return answer.status === 200 &&
            value?.outcome?.result === 'source-checkout' &&
            effects.some((row) => row.kind === 'machine.update' && row.status === 'succeeded')
            ? []
            : [
                `the source checkout update was not recorded and answered: ${JSON.stringify(answer)}`,
              ]
        },
      }
    : {}),
  ...(name === 'machines.uninstall'
    ? {
        name: 'a dedicated paired machine acknowledges simulated uninstall',
        expect: ({ answer, added, tables }) => {
          const value = (answer.body as { result?: { data?: { removesState?: boolean } } })?.result
            ?.data
          const commands = (added.machine_commands ?? []).map((row) => JSON.parse(row))
          const jobs = (tables.jobs ?? []).map((row) => JSON.parse(row))
          return answer.status === 200 &&
            value?.removesState === true &&
            commands.some((row) => row.kind === 'machine.uninstall' && row.state === 'succeeded') &&
            jobs.some((row) => row.kind === 'machine.revoke-after-uninstall')
            ? []
            : [
                `the simulated uninstall did not acknowledge and schedule revoke: ${JSON.stringify(answer)}`,
              ]
        },
      }
    : {}),
  ...(name === 'sessions.handoff'
    ? {
        name: 'all five handoff legs and the target PTY complete on a second machine',
        starts: 1,
        expect: ({ answer, added }) => {
          const value = (answer.body as { result?: { data?: { ok?: boolean; newCwd?: string } } })
            ?.result?.data
          const moves = (added.machine_moves ?? []).map((row) => JSON.parse(row))
          const commands = (added.machine_commands ?? []).map((row) => JSON.parse(row))
          const kinds = commands.filter((row) => row.state === 'succeeded').map((row) => row.kind)
          return answer.status === 200 &&
            value?.ok === true &&
            value.newCwd === '/srv/api-proof-handoff-target/.worktrees/proof' &&
            moves.some((row) => row.outcome === 'done') &&
            ['handoff.prepare', 'handoff.export', 'handoff.import'].every((kind) =>
              kinds.includes(kind),
            ) &&
            kinds.filter((kind) => kind === 'handoff.commit').length === 2
            ? []
            : [`the simulated handoff did not complete its five legs: ${JSON.stringify(answer)}`]
        },
      }
    : {}),
  ...(name === 'quota.refresh'
    ? {
        name: 'the custodian receives both paired machines quota refresh answers',
        expect: ({ answer }) => {
          const value = (
            answer.body as {
              result?: { data?: { machineId?: string; changed?: boolean }[] }
            }
          )?.result?.data
          return answer.status === 200 &&
            value?.length === 2 &&
            new Set(value.map((row) => row.machineId)).size === 2 &&
            value.every((row) => typeof row.machineId === 'string' && row.changed === true)
            ? []
            : [`the machine did not answer the quota refresh: ${JSON.stringify(answer)}`]
        },
      }
    : {}),
  ...(name === 'sessions.configure'
    ? {
        expect: ({ answer }) => {
          const value = (
            answer.body as { result?: { data?: { ok?: boolean; effective?: string } } }
          )?.result?.data
          return answer.status === 200 && value?.ok === true && value.effective === 'next-turn'
            ? []
            : [`the simulated driver did not grant configuration: ${JSON.stringify(answer)}`]
        },
      }
    : {}),
  ...(name === 'auth.setPassword'
    ? {
        name: 'the new password verifies against each stored salted hash',
        expect: async ({ added }) => {
          const rows = [...(added.account ?? []), ...(added.identity_account ?? [])].map((row) =>
            JSON.parse(row),
          ) as {
            provider_id: string
            password: string | null
          }[]
          const passwords = rows.filter((row) => row.provider_id === 'credential')
          if (passwords.length !== 1)
            return [`expected one changed credential account, found ${passwords.length}`]
          return passwords[0]?.password &&
            (await verifyPasswordHash('api-proof-password', passwords[0].password))
            ? []
            : ['the newly saved login hash does not verify the requested password']
        },
      }
    : {}),
})

const TASK_SHARING_REFUSAL =
  'tasks are visible to all members; there is nothing to share or unshare'
const SELF_HOSTED_ONLY =
  'Server updates and server moves run only on a self-hosted server. This installation is updated by its deployment.'
const HOST_SETUP_ONLY =
  "Configuring the server's own installation is not available on a hosted server."
const DECLARED_REFUSALS: Readonly<Record<string, { status: number; message: string }>> = {
  'trpc:issues.share': { status: 409, message: TASK_SHARING_REFUSAL },
  'trpc:issues.unshare': { status: 409, message: TASK_SHARING_REFUSAL },
  'trpc:updates.fleet': { status: 412, message: SELF_HOSTED_ONLY },
  'trpc:updates.checkNow': { status: 412, message: SELF_HOSTED_ONLY },
  'trpc:updates.repairPayload': { status: 412, message: SELF_HOSTED_ONLY },
  'trpc:updates.checkSpace': { status: 412, message: SELF_HOSTED_ONLY },
  'trpc:updates.approveProposal': {
    status: 412,
    message: 'This server does not publish development releases.',
  },
  'trpc:updates.repairCompatibility': {
    status: 412,
    message: 'This Podium installation cannot rebuild its web app automatically.',
  },
  'trpc:setup.activate': { status: 412, message: HOST_SETUP_ONLY },
  'trpc:setup.join': { status: 412, message: HOST_SETUP_ONLY },
  'trpc:setup.connect': { status: 412, message: HOST_SETUP_ONLY },
  'trpc:machines.moveServer': {
    status: 404,
    message: 'not available: server transfer is disabled',
  },
}

async function answerOf(response: Response): Promise<ApiAloneAnswer> {
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // Not JSON: compared as text.
  }
  return { status: response.status, body }
}

/** One HTTP request of an edge row. */
interface EdgeRequest {
  readonly method: 'GET' | 'POST'
  /** The path and query; built from the fixtures. */
  readonly path: (fixtures: ApiAloneFixtures) => string
  readonly body?: (fixtures: ApiAloneFixtures) => unknown
  /** Sent without the person's sign-in. */
  readonly anonymous?: true
  /** Check that the generated link carries this invitation's token, then compare its path/token. */
  readonly invitationLink?: true
  /** Validate and compare the ordered bootstrap records rather than opaque NDJSON text. */
  readonly bootstrapStream?: true
  /**
   * The answer is the answering process's own (`/version`, the operator's routes): its status
   * is compared, its body is not, and the reason is printed with the row.
   */
  readonly perProcess?: string
}

const get = (path: string, extra: Partial<EdgeRequest> = {}): EdgeRequest => ({
  method: 'GET',
  path: () => path,
  ...extra,
})
const post = (path: string, body: (fixtures: ApiAloneFixtures) => unknown): EdgeRequest => ({
  method: 'POST',
  path: () => path,
  body,
})

/** The request of each HTTP route (`http:` rows of `API_SURFACE`), by entry. */
export const EDGE_REQUESTS: Readonly<Record<string, EdgeRequest>> = {
  'http:GET /health': get('/health'),
  'http:GET /.well-known/podium': get('/.well-known/podium'),
  'http:GET /': get('/'),
  'http:GET /workspace': get('/workspace'),
  'http:GET /desktop': get('/desktop'),
  'http:GET /mobile/*': get('/mobile/index.html'),
  'http:GET /locate-proof': get('/locate-proof?nonce=api-process-proof'),
  'http:GET /updates/*': get('/updates/latest.json'),
  'http:ALL /platform/*': get('/platform/api-process-proof'),
  'http:GET /version': get('/version', {
    perProcess: 'its public build and pairing identity are the answering process’s',
  }),
  'http:GET /readiness': get('/readiness'),
  'http:GET /setup/config': get('/setup/config'),
  'http:GET /setup/mobile': get('/setup/mobile'),
  'http:GET /auth/status': get('/auth/status'),
  'http:POST /auth/logout': post('/auth/logout', () => ({})),
  'http:POST /auth/login': {
    method: 'POST',
    path: () => '/auth/login',
    body: () => ({ email: 'nobody@example.com', password: 'not-the-password' }),
    anonymous: true,
  },
  'http:POST /auth/members/inspect': post('/auth/members/inspect', () => ({
    token: 'api-process-proof-no-such-invitation',
  })),
  'http:POST /auth/members/complete': post('/auth/members/complete', () => ({
    token: 'api-process-proof-no-such-invitation',
    account: { kind: 'new', name: 'Nobody', email: 'nobody@example.com', password: 'x' },
  })),
  'http:GET /auth/members/list': get('/auth/members/list'),
  'http:GET /auth/members/directory': get('/auth/members/directory'),
  'http:POST /auth/members/invite': {
    ...post('/auth/members/invite', () => ({ email: 'invitee@example.com', role: 'member' })),
    invitationLink: true,
  },
  'http:POST /auth/members/role': post('/auth/members/role', (fixtures) => ({
    id: fixtures.granteeId,
    current: 'core-test-password',
    role: 'member',
  })),
  'http:POST /auth/members/recovery': {
    ...post('/auth/members/recovery', (fixtures) => ({
      id: fixtures.granteeId,
      current: 'core-test-password',
    })),
    invitationLink: true,
  },
  'http:POST /auth/members/revoke': post('/auth/members/revoke', (fixtures) => ({
    id: fixtures.granteeId,
  })),
  'http:POST /auth/members/disable': post('/auth/members/disable', (fixtures) => ({
    id: fixtures.granteeId,
    current: 'core-test-password',
  })),
  'http:POST /auth/members/enable': post('/auth/members/enable', (fixtures) => ({
    id: fixtures.granteeId,
    current: 'core-test-password',
  })),
  'http:POST /auth/members/sign-out-everywhere': post(
    '/auth/members/sign-out-everywhere',
    (fixtures) => ({ id: fixtures.granteeId }),
  ),
  'http:GET /auth/admin/viewer': get('/auth/admin/viewer'),
  'http:POST /auth/admin/setup/finish': post('/auth/admin/setup/finish', () => ({})),
  'http:GET /auth/admin/access': get('/auth/admin/access'),
  'http:GET /auth/admin/audit': get('/auth/admin/audit'),
  'http:GET /auth/admin/sign-ins': get('/auth/admin/sign-ins'),
  'http:POST /auth/admin/sign-ins/revoke': post('/auth/admin/sign-ins/revoke', () => ({
    id: 'api-process-proof-no-such-sign-in',
  })),
  'http:GET /auth/client-sessions': get('/auth/client-sessions'),
  'http:POST /auth/client-sessions/revoke': post('/auth/client-sessions/revoke', () => ({
    id: 'api-process-proof-no-such-sign-in',
  })),
  'http:POST /auth/mobile-pair/start': post('/auth/mobile-pair/start', () => ({})),
  'http:POST /auth/mobile-pair/approve': post('/auth/mobile-pair/approve', () => ({
    code: 'api-process-proof-no-such-code',
  })),
  'http:POST /auth/mobile-pair/deny': post('/auth/mobile-pair/deny', () => ({
    code: 'api-process-proof-no-such-code',
  })),
  'http:POST /auth/mobile-pair/claim': post('/auth/mobile-pair/claim', () => ({
    code: 'api-process-proof-no-such-code',
  })),
  'http:POST /auth/mobile-pair/status': post('/auth/mobile-pair/status', () => ({
    code: 'api-process-proof-no-such-code',
  })),
  'http:POST /auth/mobile-pair/complete': post('/auth/mobile-pair/complete', () => ({
    code: 'api-process-proof-no-such-code',
  })),
  'http:GET /auth/server-transfer-claim': get('/auth/server-transfer-claim'),
  'http:POST /auth/server-transfer-claim': post('/auth/server-transfer-claim', () => ({
    code: 'api-process-proof-no-such-claim',
  })),
  'http:GET /sync/bootstrap': get('/sync/bootstrap', { bootstrapStream: true }),
  'http:GET /sync/delta': get('/sync/delta?after=0'),
  'http:POST /sync/collections': post('/sync/collections', () => ({ collections: [] })),
  // The tRPC mount: every `trpc:` row is sent through it; this is its answer to no procedure.
  'http:POST /trpc/*': post('/trpc/apiProcessProof.noSuchProcedure', () => null),
  'http:GET /files/asset': {
    method: 'GET',
    path: (fixtures) =>
      `/files/asset?sessionId=${encodeURIComponent(fixtures.mailShellId)}&path=README.md`,
  },
  'http:GET /files/artifact/:issueId/:artifactId/*': {
    method: 'GET',
    path: (fixtures) =>
      `/files/artifact/${encodeURIComponent(fixtures.issueId)}/${encodeURIComponent(fixtures.surface?.artifactId ?? '1')}/report.md`,
  },
  'http:GET /files/artifact/workspace/:workspace/:issueId/:artifactId/*': {
    method: 'GET',
    path: (fixtures) =>
      `/files/artifact/workspace/${encodeURIComponent(fixtures.workspaceId)}/${encodeURIComponent(fixtures.issueId)}/${encodeURIComponent(fixtures.surface?.artifactId ?? '1')}/report.md`,
  },
  'http:POST /mcp': post('/mcp', () => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  })),
  'http:GET /mcp': get('/mcp'),
  'http:GET /operator/workspaces': get('/operator/workspaces', {
    perProcess: 'the operator route reports the answering process’s own accounting',
  }),
  'http:POST /operator/workspaces/:id/drain': {
    method: 'POST',
    path: (fixtures) => `/operator/workspaces/${encodeURIComponent(fixtures.workspaceId)}/drain`,
    body: () => ({}),
  },
  // The machine process's live routes (verdict e): see `LIVE_PATHS`.
  'http:GET /desktop-stream/*': get('/desktop-stream/api-process-proof'),
  'http:GET /desktop-stream/view/*': get('/desktop-stream/view/api-process-proof'),
}

/** The dial of each socket row (verdict e, and `/feed`), by entry: its path and query. */
const SOCKET_PATHS: Readonly<Record<string, string>> = {
  'socket:/client': `/client?cap=${encodeURIComponent(CAP_SYNC_HTTP_V1)}`,
  'socket:/daemon': '/daemon',
  'socket:/machine': '/machine',
  'socket:/desktop-stream/': '/desktop-stream/api-process-proof',
  'socket:/desktop-stream/attach': '/desktop-stream/attach',
  'socket:/desktop-stream/view/': '/desktop-stream/view/api-process-proof',
}

/** A socket dial's answer: `101 open`, or the HTTP refusal (status and body), or `0` and why. */
async function dial(url: string, headers: Record<string, string>): Promise<ApiAloneAnswer> {
  return await new Promise<ApiAloneAnswer>((resolve) => {
    const socket = new WebSocket(liveDial(url), { headers, perMessageDeflate: false })
    const timer = setTimeout(() => {
      socket.terminate()
      resolve({ status: 0, body: 'no answer within 10 s' })
    }, 10_000)
    socket.on('error', () => {})
    socket.once('open', () => {
      clearTimeout(timer)
      socket.close()
      resolve({ status: 101, body: 'open' })
    })
    socket.once('unexpected-response', (_request, response) => {
      let text = ''
      response.on('data', (chunk: Buffer) => {
        text += chunk.toString()
      })
      response.on('end', () => {
        clearTimeout(timer)
        let body: unknown = text
        try {
          body = JSON.parse(text)
        } catch {
          // Not JSON.
        }
        resolve({ status: response.statusCode ?? 0, body })
      })
    })
    socket.once('close', (code, reason) => {
      clearTimeout(timer)
      resolve({ status: 0, body: `closed ${code} ${reason.toString()}` })
    })
  })
}

const wsBase = (route: CoreTestRoute) => route.httpUrl.replace(/^http/, 'ws')

/** What each live path answered when dialled at an api process itself, by entry and process. */
export type LiveDials = Map<string, Record<string, ApiAloneAnswer>>

/**
 * THE ROWS THE SURFACE RUN SENDS, in order (the driven set, the sampled rows, the edge rows, then
 * {@link LAST_ENTRIES}), and every row's place: driven, sampled, edge or excepted.
 *
 * `apiRoutes` are the api processes' own addresses: a live row's dial is also sent to each of
 * them, and what they answered goes into `liveDials`.
 */
export function surfaceRows(
  apiRoutes: () => Readonly<Record<string, CoreTestRoute>>,
  liveDials: LiveDials,
): { readonly rows: DrivenRow[]; readonly how: ReadonlyMap<string, RowSource> } {
  const how = new Map<string, RowSource>()
  const driven = new Map(drivenRows().map((row) => [row.entry, row]))
  const rows: DrivenRow[] = []
  const first: DrivenRow[] = []
  const last: DrivenRow[] = []
  const missing: string[] = []
  for (const surface of API_SURFACE) {
    const row = rowOf(surface, driven, apiRoutes, liveDials)
    if (row === undefined) {
      if (surface.entry in SURFACE_EXCEPTIONS) how.set(surface.entry, 'excepted')
      else missing.push(surface.entry)
      continue
    }
    if (surface.entry in SURFACE_EXCEPTIONS) {
      throw new Error(`${surface.entry} has a case and an exception: one of them is wrong`)
    }
    how.set(surface.entry, row.source)
    if (FIRST_ENTRIES.includes(surface.entry)) first.push(row.row)
    else if (LAST_ENTRIES.includes(surface.entry)) last.push(row.row)
    else rows.push(row.row)
  }
  if (missing.length > 0) {
    throw new Error(
      `rows with neither a case nor an exception (add one in surface-rows.ts): ${missing.join(', ')}`,
    )
  }
  for (const entry of Object.keys(SURFACE_EXCEPTIONS)) {
    if (!API_SURFACE.some((row) => row.entry === entry)) {
      throw new Error(`${entry} is excepted but is no row of API_SURFACE`)
    }
  }
  last.sort((x, y) => LAST_ENTRIES.indexOf(x.entry) - LAST_ENTRIES.indexOf(y.entry))
  return { rows: [...first, ...rows, ...last], how }
}

export type RowSource =
  | 'driven'
  | 'sampled'
  | 'agent-control'
  | 'refusal'
  | 'edge'
  | 'socket'
  | 'excepted'

/** Preserve inherited negative cases, and require a successful read/edit of an owned record. */
const POSITIVE_DRIVEN_ROWS = [
  'messages.records',
  'messages.show',
  'messages.status',
  'issues.children',
  'issues.comments',
  'issues.mailPending',
  'issues.textRevisions',
  'workflows.get',
  'workflows.status',
  'automations.update',
  'automations.setEnabled',
  'credentials.rename',
  'credentials.share',
  'agentProfiles.show',
]

function rowOf(
  surface: SurfaceRow,
  driven: ReadonlyMap<string, DrivenRow>,
  apiRoutes: () => Readonly<Record<string, CoreTestRoute>>,
  liveDials: LiveDials,
): { row: DrivenRow; source: RowSource } | undefined {
  const named = driven.get(surface.entry)
  const name = surface.entry.slice(surface.entry.indexOf(':') + 1)
  if (named && surface.kind === 'trpc' && POSITIVE_DRIVEN_ROWS.includes(name))
    return {
      source: 'driven',
      row: {
        ...named,
        cases: [
          ...named.cases,
          {
            name: 'an existing owned surface record succeeds',
            input: (fixtures) => sampledInput(name, fixtures),
            expect: ({ answer }) => {
              const data = (answer.body as { result?: { data?: unknown } })?.result?.data
              const outcome = data as { ok?: boolean; outcome?: string; records?: unknown[] } | null
              return answer.status === 200 &&
                data !== undefined &&
                data !== null &&
                outcome?.ok !== false &&
                outcome?.outcome !== 'rejected' &&
                (name !== 'messages.records' || (outcome?.records?.length ?? 0) > 0)
                ? []
                : [`expected the owned record's successful answer: ${JSON.stringify(answer)}`]
            },
          },
        ],
      },
    }
  if (named !== undefined) return { row: named, source: 'driven' }
  if (surface.entry in SURFACE_EXCEPTIONS) return undefined
  switch (surface.kind) {
    case 'trpc': {
      const procedure = procedures[name]
      if (!procedure) throw new Error(`${surface.entry}: no such procedure`)
      const type = procedure._def.type === 'query' ? 'query' : 'mutation'
      if (name === 'connect.check') {
        return {
          source: 'refusal',
          row: {
            entry: surface.entry,
            cases: [
              {
                ...fromSchema(name),
                name: 'Connect refuses the fixture without a registered installation',
                expect: ({ answer }) => {
                  const data = (
                    answer.body as {
                      result?: { data?: { ok?: boolean; error?: string; detail?: string } }
                    }
                  )?.result?.data
                  return answer.status === 200 &&
                    data?.ok === false &&
                    data.error === 'CONNECT_UNAVAILABLE' &&
                    data.detail === 'UNKNOWN_INSTALLATION'
                    ? []
                    : [`the unknown installation was not refused: ${JSON.stringify(answer)}`]
                },
              },
            ],
            send: (to, input) => sendProcedure(to, name, type, input),
          },
        }
      }
      const refusal = DECLARED_REFUSALS[surface.entry]
      if (refusal) {
        return {
          source: 'refusal',
          row: {
            entry: surface.entry,
            cases: [
              {
                ...fromSchema(name),
                name: 'the declared refusal on this deployment',
                expect: ({ answer }) =>
                  answer.status === refusal.status &&
                  (answer.body as { error?: { message?: string } } | null)?.error?.message ===
                    refusal.message
                    ? []
                    : [
                        `expected ${refusal.status} ${refusal.message}; received ${JSON.stringify(answer)}`,
                      ],
              },
            ],
            send: (to, input) => sendProcedure(to, name, type, input),
          },
        }
      }
      // The mount itself receives a valid command as well as the per-registration rows below.
      if (name === 'sync.submit') {
        return {
          source: 'sampled',
          row: {
            entry: surface.entry,
            cases: [
              {
                name: 'an existing session rename through the sync mount',
                input: (fixtures) => ({
                  mutationId: 'mut_api_surface_submit_mount',
                  command: 'sessions.rename',
                  version: 1,
                  input: { sessionId: fixtures.columnSessionId, name: 'Surface sync mount' },
                }),
              },
            ],
            send: (to, input) => sendProcedure(to, 'sync.submit', 'mutation', input),
          },
        }
      }
      return {
        source: 'sampled',
        row: {
          entry: surface.entry,
          cases: [
            {
              ...fromSchema(name),
              ...(name === 'vault.status'
                ? { name: 'vault state (the key file path belongs to each copied state folder)' }
                : {}),
            },
          ],
          send: async (to, input) => {
            const answer = await sendProcedure(to, name, type, input)
            if (name === 'machines.pairingCode' && answer.status === 200) {
              const body = answer.body as {
                result: { data: { code: string; joinCommand: string | null } }
              }
              const data = body.result.data
              const checked = (await to.op({ op: 'pairingCheck', code: data.code })) as {
                valid: boolean
                ownerIsFixtureAdmin: boolean
                podiumManaged: boolean
              }
              if (!checked.valid || !checked.ownerIsFixtureAdmin || !checked.podiumManaged)
                throw new Error('the pairing code did not name the live owned managed grant')
              const code = '<fresh verified pairing code>'
              return {
                ...answer,
                body: {
                  ...body,
                  result: {
                    ...body.result,
                    data: {
                      ...data,
                      code,
                      joinCommand: data.joinCommand?.replaceAll(data.code, code) ?? null,
                    },
                  },
                },
              }
            }
            if (name === 'hosts.reclaimInventory' && answer.status === 200) {
              const body = answer.body as { result: { data: { diagnostics: unknown[] } } }
              if (!Array.isArray(body.result.data.diagnostics))
                throw new Error('the reclaim inventory has no diagnostics array')
              // Diagnostics have no priority/order contract. Retain every value and duplicate;
              // the two copied databases may enumerate their repository rows in another order.
              return {
                ...answer,
                body: {
                  ...body,
                  result: {
                    ...body.result,
                    data: {
                      ...body.result.data,
                      diagnostics: [...body.result.data.diagnostics].sort((a, b) =>
                        JSON.stringify(a).localeCompare(JSON.stringify(b)),
                      ),
                    },
                  },
                },
              }
            }
            if (
              (name === 'credentials.add' || name === 'credentials.renew') &&
              answer.status === 200
            ) {
              const sent = input as { credentialId?: string; secret: string }
              const credentialId =
                name === 'credentials.add'
                  ? (answer.body as { result: { data: { credentialId: string } } }).result.data
                      .credentialId
                  : sent.credentialId
              if (!credentialId) throw new Error('the credential write named no credential')
              const digest = await to.op({ op: 'credentialDigest', credentialId })
              if (digest !== createHash('sha256').update(sent.secret).digest('hex'))
                throw new Error('the stored synthetic credential differs from the requested bytes')
            }
            if (name !== 'vault.status' || answer.status !== 200) return answer
            const body = answer.body as { result: { data: { keyPath: string | null } } }
            const data = body.result.data
            if (data.keyPath !== null && !data.keyPath.endsWith('/vault.key'))
              throw new Error(`unexpected vault key path: ${data.keyPath}`)
            return {
              ...answer,
              body: {
                ...body,
                result: {
                  ...body.result,
                  data: {
                    ...data,
                    keyPath: data.keyPath === null ? null : '<state folder>/vault.key',
                  },
                },
              },
            }
          },
        },
      }
    }
    case 'sync': {
      const taskSharingRefusal = name === 'issues.share' || name === 'issues.unshare'
      // These registrations expose only the relay. The existing private agent control
      // resolves its principal from the stored session; it does not pretend to be HTTP.
      const agent = [
        'approvals.request',
        'memory.write',
        'memory.forget',
        'mail.pendingReminders',
        'offer.clear',
        'offer.set',
      ].includes(name)
        ? (fixtures: ApiAloneFixtures) =>
            name.startsWith('offer.') ? fixtures.columnSessionId : fixtures.mailAgentId
        : undefined
      return {
        source: taskSharingRefusal ? 'refusal' : agent ? 'agent-control' : 'sampled',
        row: {
          entry: surface.entry,
          cases: [
            {
              name: 'declared command input (the harness adds its sync envelope)',
              input: (fixtures) => sampledInput(name, fixtures, true) ?? {},
              ...(name === 'mail.spawnAgent' ? { starts: 1 } : {}),
              ...(taskSharingRefusal
                ? {
                    name: 'tasks are visible to all members',
                    expect: ({ answer }: { answer: ApiAloneAnswer }) => {
                      const reply = (
                        answer.body as {
                          result?: {
                            data?: {
                              outcome?: string
                              refusal?: { kind?: string; message?: string }
                            }
                          }
                        }
                      )?.result?.data
                      return answer.status === 200 &&
                        reply?.outcome === 'rejected' &&
                        reply.refusal?.kind === 'conflict' &&
                        reply.refusal.message === TASK_SHARING_REFUSAL
                        ? []
                        : [`expected the declared shared-task refusal: ${JSON.stringify(answer)}`]
                    },
                  }
                : {}),
              ...(agent
                ? {
                    agent,
                    name: 'the fixture agent on the relay path through private test IPC',
                    expect: ({ answer }: { answer: ApiAloneAnswer }) => {
                      const reply = (
                        answer.body as { ok?: { outcome?: string; result?: { ok?: boolean } } }
                      )?.ok
                      return reply?.outcome === 'applied' && reply.result?.ok !== false
                        ? []
                        : [`the private agent call did not apply: ${JSON.stringify(answer)}`]
                    },
                  }
                : {}),
            },
          ],
          send: async (to, input) => {
            return await sendSyncCommand(
              to,
              name,
              input as { mutationId: string; input: unknown; agent?: string },
            )
          },
        },
      }
    }
    case 'http': {
      const request = EDGE_REQUESTS[surface.entry]
      if (request === undefined) return undefined
      const live = surface.verdict === 'e'
      return {
        source: 'edge',
        row: {
          entry: surface.entry,
          cases: [
            {
              name: request.perProcess
                ? `${request.method} (its body is per process: ${request.perProcess})`
                : request.invitationLink
                  ? `${request.method} (link origin belongs to the answering server; token must match)`
                  : request.method,
              ...(surface.entry === 'http:GET /files/asset'
                ? {
                    expect: ({ answer }: { answer: ApiAloneAnswer }) =>
                      answer.status === 200 && answer.body === API_ALONE_ASSET_TEXT
                        ? []
                        : [`expected the simulated file's actual bytes: ${JSON.stringify(answer)}`],
                  }
                : {}),
              input: (fixtures) => ({
                path: request.path(fixtures),
                body: request.body?.(fixtures),
              }),
            },
          ],
          send: async (to, input) => {
            const sent = input as { path: string; body: unknown }
            const headers: Record<string, string> = { ...to.route.clientHeaders }
            // The test router supplies this loopback caller for A. Give C the same trusted
            // proxy fact so failed pairing attempts write the same per-peer budget.
            headers['x-forwarded-for'] = '127.0.0.1'
            if (sent.path.startsWith('/sync/'))
              headers[SYNC_WIRE_VERSION_HEADER] = String(CLIENT_WIRE_VERSION)
            if (request.anonymous) delete headers.cookie
            if (sent.body !== undefined) headers['content-type'] = 'application/json'
            const send = async (base: string) =>
              await answerOf(
                await fetch(`${base}${sent.path}`, {
                  method: request.method,
                  headers,
                  ...(sent.body === undefined ? {} : { body: JSON.stringify(sent.body) }),
                  redirect: 'manual',
                  signal: AbortSignal.timeout(20_000),
                }),
              )
            if (live && to.name === 'A') {
              const direct: Record<string, ApiAloneAnswer> = {}
              for (const [api, route] of Object.entries(apiRoutes())) {
                direct[api] = await send(route.httpUrl)
              }
              liveDials.set(surface.entry, direct)
            }
            const answer = await send(to.route.httpUrl)
            if (request.bootstrapStream && answer.status === 200) {
              if (typeof answer.body !== 'string') throw new Error('bootstrap is not NDJSON')
              const records = answer.body
                .trim()
                .split('\n')
                .map((line) => {
                  const raw = JSON.parse(line) as unknown
                  const parsed = parseSyncRecord(line)
                  if (parsed.kind !== 'record')
                    throw new Error(`invalid bootstrap record: ${JSON.stringify(parsed)}`)
                  // Keep all original fields; validation must not drop an unexpected value.
                  return raw as SyncRecordLenient
                })
              const meta = records[0]
              const complete = records.at(-1)
              if (
                meta?.type !== 'syncMeta' ||
                meta.mode !== 'snapshot' ||
                complete?.type !== 'syncComplete' ||
                meta.transferId !== complete.transferId ||
                meta.seq !== complete.seq ||
                records.some((record) => record.type === 'syncError')
              )
                throw new Error('the bootstrap transfer did not complete its snapshot')
              return { ...answer, body: records }
            }
            if (request.invitationLink && answer.status === 200) {
              const body = answer.body as { url: string; invite: { id: string; token: string } }
              const url = new URL(body.url)
              if (!body.invite.token || url.hash !== `#invite=${body.invite.token}`)
                throw new Error('the invitation link does not carry its invitation token')
              const checked = (await to.op({
                op: 'linkTokenCheck',
                recordId: body.invite.id,
                token: body.invite.token,
                kind: sent.path.endsWith('/recovery') ? 'password-reset' : 'invitation',
              })) as { valid: boolean }
              if (!checked.valid)
                throw new Error('the link token does not match its stored unused live grant')
              return {
                ...answer,
                body: { ...body, url: { pathname: url.pathname, token: body.invite.token } },
              }
            }
            return request.perProcess ? { status: answer.status, body: '<per-process>' } : answer
          },
        },
      }
    }
    case 'socket': {
      const path = SOCKET_PATHS[surface.entry]
      if (path === undefined) return undefined
      return {
        source: 'socket',
        row: {
          entry: surface.entry,
          cases: [
            {
              name: `a dial of ${path}`,
              input: () => path,
              ...(surface.entry === 'socket:/client'
                ? {
                    expect: ({ answer }: { answer: ApiAloneAnswer }) =>
                      answer.status === 101
                        ? []
                        : [`expected the capable client socket to open: ${JSON.stringify(answer)}`],
                  }
                : {}),
            },
          ],
          send: async (to, input) => {
            const target = String(input)
            const headers = { ...to.route.clientHeaders }
            if (to.name === 'A') {
              const direct: Record<string, ApiAloneAnswer> = {}
              for (const [api, route] of Object.entries(apiRoutes())) {
                direct[api] = await dial(`${wsBase(route)}${target}`, headers)
              }
              liveDials.set(surface.entry, direct)
            }
            return await dial(`${wsBase(to.route)}${target}`, headers)
          },
        },
      }
    }
    default:
      return undefined
  }
}

/**
 * Whether an api process refused a live path it was dialled at: it did not open, and it did not
 * serve the route's content (a 2xx). A refusal of any other kind (404, 503 `machine_role_required`)
 * is the claim of verdict e.
 */
export function refusedLive(answer: ApiAloneAnswer): boolean {
  return answer.status > 0 && answer.status !== 101 && (answer.status < 200 || answer.status >= 300)
}
