/**
 * THE SESSION COMMAND CONTEXT OF A REQUEST, ON ROWS (POD-8161).
 *
 * What `sessions.create`, `resume`, `continue`, `switchCredential`, `uploadImage`,
 * `answerAskUserQuestion`, `interrupt`, `configure` and `kill` run on in a request: the plane's
 * gate read from rows (`session-gate-rows.ts`), machine `use` from the stored machines and
 * grants, and every write a row or a record on the api services. It holds no session object and
 * no daemon link, so any process serves it; the machine process runs what it writes. The
 * machine process's own context (`command-ctx.ts`, a `session.launch` run and the relay arm)
 * adds the session services.
 */

import type { TransportTag } from '@podium/commands'
import type {
  AgentKind,
  AssistantConnectionId,
  Capability,
  SessionId,
  SessionMeta,
} from '@podium/model'
import type { ApiServices } from '../../api-services'
import { autoContinueMessageId } from '../../message-ids'
import type { SessionRow, SessionStore } from '../../store'
import { autoContinueSender } from '../../system-notices'
import { sessionNowOf } from '../live-readings/session-now'
import { sendHandler } from '../messages/handlers/send'
import { commitMessages, type MessageWriter } from '../messages/writer'
import { SessionCommandCtx, type SessionCommandDeps, type WakeTarget } from './command-plane'
import { ensureDeliverCommands } from './deliver-command'
import type { SessionWriter } from './lifecycle'
import { lifecycleEditsFor, rowLifecycleEditParts } from './lifecycle-edits'
import { enqueueWithRetry } from './queued-input-retry'
import {
  liveSessionRow,
  rowSessionAccess,
  storedMachineOwnership,
  targetRowOf,
} from './session-gate-rows'
import { explicitWakeSelectionOnRows } from './session-revival'

/** What a request's context is built on: the workspace's rows and its api services. */
export interface SessionCommandRowParts {
  readonly store: SessionStore
  readonly services: ApiServices
}

/**
 * `sessions.continue` from the row: only a running session whose turn errored is continued.
 * Agents receive a message; a plain shell receives the raw retry through `session.deliver`,
 * whose daemon owns the PTY. Neither path needs a session object in the requesting process.
 */
export async function continueOnRows(
  deps: {
    readonly store: SessionStore
    readonly messages: ApiServices['messages']
  },
  writer: MessageWriter,
  sessionId: SessionId,
): Promise<{ ok: boolean; reason?: string }> {
  const row = await liveSessionRow(deps.store, sessionId)
  if (row === undefined) return { ok: false }
  if (row.status !== 'live' && row.status !== 'starting') return { ok: false }
  const state = (await sessionNowOf(deps.store, sessionId))?.state
  if (state?.state !== 'error') return { ok: false }
  // The errored turn: the runtime gate's turn epoch when the session has one, else the moment
  // it began to stand on the error.
  const checkpoint = await deps.store.events.runtimeEventCheckpoint(sessionId)
  const erroredTurn = checkpoint ? `epoch:${checkpoint.turnEpoch}` : `since:${state.since}`
  if (row.agentKind === 'shell') {
    await commitMessages(writer, async () => {
      await enqueueWithRetry(deps.store, {
        id: autoContinueMessageId(sessionId, erroredTurn),
        sessionId,
        text: 'continue',
        queuedAt: Date.now(),
        inputOrigin: 'auto_continue',
        principalKind: 'system',
        principalRef: 'server',
        delegationRef: null,
        actorKind: 'system',
        actorId: 'auto-continue',
        onBehalfOf: null,
        sourceMessageId: null,
        delivery: 'when-ready',
        attachmentsJson: null,
      })
      await ensureDeliverCommands(deps.store, sessionId)
    })
    return { ok: true }
  }
  return await autoContinueSender(deps.messages)(writer, { sessionId, erroredTurn })
}

/** What a wake record names of a parked session, from its row; none without a conversation. */
export function wakeTargetOf(row: SessionRow | undefined): WakeTarget | undefined {
  if (row === undefined || !row.resumeKind || !row.resumeValue) return undefined
  return {
    sessionId: row.id,
    agentKind: row.agentKind as AgentKind,
    cwd: row.cwd,
    resume: { kind: row.resumeKind, value: row.resumeValue },
    ...(row.machineId ? { machineId: row.machineId } : {}),
  }
}

/**
 * The plane's context for `capability` in a request, on rows: the same arguments as the machine
 * process's `sessionCommandCtx`, and the principal resolved the same way, from rows.
 */
export async function sessionCommandCtxOnRows(
  parts: SessionCommandRowParts,
  capability: Capability,
  overrideScope?: boolean,
  /** Which transport asks: the mail port's exposure check reads it (default-closed, ADR 3 D3). */
  transport: TransportTag = 'relay',
  /** The command's own writer, for what it writes in its unit (a claimed upload, a wake). */
  writer?: SessionWriter,
  /**
   * The assistant connection that takes the member's path for them (`memberVia`, POD-9317). A
   * capability does not carry it, so it is handed on: what the send stores names it, and every
   * delivery checks the connection again.
   */
  via?: AssistantConnectionId,
): Promise<SessionCommandCtx> {
  const { store, services } = parts
  const resolved = await services.sessionPrincipals.principalFor(capability)
  const principal = via !== undefined && resolved.kind === 'user' ? { ...resolved, via } : resolved
  const writerFor = (what: string): SessionWriter => {
    if (writer === undefined) throw new Error(`${what}: this command context has no writer`)
    return writer
  }
  const issues = services.issues
  const deps: SessionCommandDeps = {
    sessionRow: async (sessionId) => {
      const row = await liveSessionRow(store, sessionId)
      return row === undefined
        ? undefined
        : ({ ...targetRowOf(row), machineId: row.machineId } as SessionMeta)
    },
    mailSend: async (input) => {
      if (via !== undefined) {
        const mail = await services.messageGate.handlerContext(
          principal,
          overrideScope === true,
          false,
          writer,
        )
        return await sendHandler(mail, input as Parameters<typeof sendHandler>[1])
      }
      const result = await services.messageGate.dispatch(
        capability,
        overrideScope,
        'send',
        input,
        transport,
        writer,
      )
      if (result === undefined) throw new Error(`mail.send is not exposed on ${transport}`)
      return result
    },
    createDraftIssue: async (repoPath, agentKind, issueId, ownership) =>
      await issues.attention.createDraftFor(
        writerFor('createDraftIssue'),
        repoPath,
        agentKind,
        issueId,
        ownership,
      ),
    attachDraftArtifacts: async (issueId, artifacts) => {
      for (const artifact of artifacts) {
        await issues.crud.panelArtifactUpload(
          writerFor('attachDraftArtifacts'),
          issueId,
          artifact,
          principal.kind === 'user',
        )
      }
    },
    discardUnlaunchedDraft: async (issueId) =>
      await issues.attention.discardUnlaunchedDraft(issueId),
    holdUpload: async (input) =>
      await services.pendingUploads.put({ ...input, memberStarted: principal.kind === 'user' }),
    claimUploads: async (issueId, input) =>
      await issues.crud.panelChatUploadsClaim(writerFor('claimUploads'), issueId, input),
    uploadsAtRest: async (issueId, input) =>
      await issues.crud.panelChatUploadsAtRest(issueId, input),
    // From the row (POD-8068): a session waiting for its first hand-over is an agent session too.
    isAgentDriven: async (sessionId) => {
      const row = await liveSessionRow(store, sessionId)
      return row !== undefined && row.agentKind !== 'shell'
    },
    placeShellImage: async (input) => await services.shellImageUploads.place(principal, input),
    explicitWakeSelection: async (sessionId, wake) =>
      await explicitWakeSelectionOnRows(store, sessionId, wake),
    wakeTarget: async (sessionId) => wakeTargetOf(await liveSessionRow(store, sessionId)),
    continueSession: async ({ sessionId }) =>
      await continueOnRows(
        { store, messages: services.messages },
        writerFor('sessions.continue'),
        sessionId,
      ),
    access: rowSessionAccess(store),
    credentialSwitch: services.credentialSwitch,
    ownership: await storedMachineOwnership(store),
    mutations: services.mutations,
    lifecycleEdits: lifecycleEditsFor(
      rowLifecycleEditParts(store, services),
      principal,
      overrideScope,
      writer,
    ),
  }
  return new SessionCommandCtx(deps, principal, overrideScope)
}
