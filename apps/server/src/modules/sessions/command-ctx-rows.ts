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
import type { AgentKind, Capability, SessionId, SessionMeta } from '@podium/model'
import type { ApiServices } from '../../api-services'
import type { SessionRow, SessionStore } from '../../store'
import { autoContinueSender } from '../../system-notices'
import type { MessageWriter } from '../messages/writer'
import { SessionCommandCtx, type SessionCommandDeps, type WakeTarget } from './command-plane'
import type { SessionWriter } from './lifecycle'
import { lifecycleEditsFor, rowLifecycleEditParts } from './lifecycle-edits'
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
 * `sessions.continue` from the row (POD-8161): only an agent that is running and whose turn
 * errored is continued, and its continue is a message, one per errored turn, delivered like any
 * other send. A shell has no driver and no errored turn: nothing to continue.
 */
export async function continueOnRows(
  deps: {
    readonly store: Pick<SessionStore, 'sessions' | 'events'>
    readonly messages: ApiServices['messages']
  },
  writer: MessageWriter,
  sessionId: SessionId,
): Promise<{ ok: boolean; reason?: string }> {
  const row = await liveSessionRow(deps.store, sessionId)
  if (row === undefined || row.agentKind === 'shell') return { ok: false }
  if (row.status !== 'live' && row.status !== 'starting') return { ok: false }
  const state = row.agentState
  if (state?.phase !== 'errored') return { ok: false }
  // The errored turn: the runtime gate's turn epoch when the session has one, else the moment
  // it entered the errored phase.
  const checkpoint = await deps.store.events.runtimeEventCheckpoint(sessionId)
  const erroredTurn = checkpoint ? `epoch:${checkpoint.turnEpoch}` : `since:${state.since}`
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
): Promise<SessionCommandCtx> {
  const { store, services } = parts
  const principal = await services.sessionPrincipals.principalFor(capability)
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
        await issues.crud.panelArtifactUpload(writerFor('attachDraftArtifacts'), issueId, artifact)
      }
    },
    discardUnlaunchedDraft: async (issueId) =>
      await issues.attention.discardUnlaunchedDraft(issueId),
    holdUpload: async (input) => await services.pendingUploads.put(input),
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
