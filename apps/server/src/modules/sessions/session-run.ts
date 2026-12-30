/**
 * MAKING A PARKED SESSION RUN AGAIN, THE SERVER'S HALF (POD-7680 part A; ADR 15 D2, D4, D5).
 *
 * The server says what the session should be, as one `session.run` machine command, and waits
 * for nothing; the daemon runs every step and reports one result, which this module writes.
 *
 * - {@link SessionRun.request}: the one function that asks for a run. It creates the command in
 *   one transaction and returns; an open run of the session is returned instead of a second.
 * - {@link SessionRun.prepare}: at the hand-over (the command module's `prepare`, in the
 *   hand-over's transaction): the checks and writes the old wake made before its `spawn` frame,
 *   without any call to the daemon. Every check comes before the first write. A refusal ends the
 *   command `failed` with a declared reason name.
 * - {@link SessionRun.startMaterial}: the daemon's server call at process start: the secret and
 *   the instructions, never stored in a command.
 * - THE END is `run-end.ts` (POD-8068): the session's columns, the issue's worktree, the
 *   desired state's acknowledgement, written in the transaction that ended the command in
 *   whichever process ended it. {@link SessionRun.followUp} is what follows it in the machine
 *   process only, after that commit: the in-memory follow-ups, never the row's state.
 *
 * A FIRST START (POD-7758) is the same command, created with the new row (`session-start.ts`):
 * its hand-over adds the lease, the label, the geometry and the credential's name, and writes
 * nothing (the row is `starting` from its creation); its start material prepares the
 * instructions of a new session; its failure before the daemon held the session ends the row as a
 * failed start, as a `start-failed` report does.
 *
 * A RESTART (POD-7759 part C) is the same command for a `live` session, asked for by the
 * credential switch and by credential health (a renewal, a plan token's replacement): the wish
 * says `replace`. Its hand-over writes the row `starting` with
 * the former status `live`; the daemon stops the old process and starts the new one on the
 * credential the row names. Its end: `in-turn` puts the row back `live` and asks again at the
 * turn's end; a failure after the old process stopped parks the row `hibernated`; one before
 * puts it back `live`. What follows (a hand-off for a switch) is {@link SessionRunReactions.restartEnded}.
 *
 * A LOGIN SWITCH SAVED ON THE SESSION (POD-8118, `conversation-move.ts`) is read from the row at
 * every hand-over: a wake, or a restart, places the conversation from the account it is still
 * under, with the model provider the new login records. The run's end clears it.
 *
 * Nothing here holds a timer or keeps a run in memory: the command row is the state.
 */
import { randomUUID } from 'node:crypto'
import { createLogger, describeError } from '@podium/logger'
import {
  ACCESS_REFUSAL_MESSAGES,
  type CredentialId,
  type IssueId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { SessionBindingAdoptLaunchInstruction } from '@podium/protocol'
import { HOME_HARNESSES } from '@podium/protocol'
import { sessionRunStatus } from '@podium/protocol/command-status'
import {
  type ControlMessage,
  isMachineCommandEnded,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  ProjectHookBody,
  SESSION_RUN_IN_TURN,
  SessionRunCommandBody,
  type SessionRunCommandResult,
  type SessionRunOrigin,
  type SessionRunSetup,
  type SessionRunWish,
  type SessionStartMaterialMessage,
  type SessionStartMaterialRequestMessage,
} from '@podium/protocol/daemon'
import { spawnPromptMessageId } from '../../message-ids'
import type { ResolvedLaunchSelection } from '../../model-validation'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { chatIsLost } from '../cloud/continued-chat'
import { wakeForRead } from '../cloud/power'
import { projectEnvironment, setupNotice } from '../cloud/project-environment'
import { isReturnWait } from '../cloud/return-refs'
import { resolveSessionAccess } from '../credentials/access'
import { readIssue } from '../issues/issue-reader'
import { issueWorktreeColumnsOf } from '../issues/issue-worktree-end'
import { sessionNowOf } from '../live-readings/session-now'
import { type MachineCommandView, PrepareRefusal, viewOfRow } from '../machine-commands'
import { loginWaitOf } from '../machines/sandbox-login-refs'
import { sandboxSetupForRun } from '../machines/sandbox-setup'
import type { MachinesService } from '../machines/service'
import { parseConversationMove } from './conversation-move'
import { inboxActorColumns, SYSTEM_INBOX_PRINCIPAL } from './inbox'
import type { PreparedSessionInstructions } from './instructions'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { SessionLaunchConfig } from './launch-config'
import { WishMovedError } from './lifecycle-wish'
import { holdRunForLogin } from './login-start'
import type { SessionObserverIdentity } from './observer-identity'
import { PlannedRestartRefused, restartablePlan, restartPlannedStart } from './planned-restart'
import { enqueueWithRetry } from './queued-input-retry'
import type { SessionRepository } from './repository'
import { runCommandId, SESSION_RUN_KIND, sessionPartition } from './run-command'
import { createRunCommand } from './run-request'
import type { Session } from './session'
import { canStartFresh } from './session-gate-rows'
import type { SessionWriter } from './session-lifecycle-types'
import { homeIdOfDelivery } from './switch-credential'
import type { SessionWorkspace } from './workspace'

const log = createLogger('server:session-run')

/** The account name of the harness's own login on the wire (as the credential switch says it). */
const NO_CREDENTIAL = 'none'

/** An explicit wake asked of a session that is running, or already being woken. */
export const EXPLICIT_WAKE_ON_LIVE =
  '--model/--effort apply only when the session is woken; this session is already running or being woken and will not respawn with these flags.'

/** The answer of a resume or a wake to whoever asked for it. */
export type RunAnswer = {
  readonly ok: boolean
  readonly reason?: string
  /** A run command exists for the session (created now, or already open). */
  readonly requested?: true
  readonly commandId?: string
  /** The session's machine has no daemon connected: the command waits for it. */
  readonly offline?: true
  /** The pair applied to this wake, echoed so an older server cannot ignore flags silently. */
  readonly wakeSelection?: { model: string; effort: string }
  /** The controller's revision is no longer pending (POD-7832): nothing was created. */
  readonly moved?: true
}

export interface RunRequest {
  readonly sessionId: SessionId
  readonly origin: SessionRunOrigin
  /** The desired-state revision the run serves (the lifecycle controller's). */
  readonly revision?: number
  readonly adoptedBinding?: SessionBindingAdoptLaunchInstruction
  readonly model?: string
  readonly effort?: string
  readonly forceUnknownModel?: boolean
  /** The person the start is for; the hand-over re-checks their use of the machine. */
  readonly onBehalfOf?: UserId
  /**
   * A session that is not parked: `nothing` answers that there is nothing to do (a wake, a
   * resume); `run` creates the command anyway and the daemon reports the process it holds (the
   * controller, whose wish is only met by a live process).
   */
  readonly whenNotParked?: 'nothing' | 'run'
  /**
   * A RESTART (POD-7759): the session is `live`; the daemon stops its process and starts it again
   * on the credential its row names. Joins only an open restart, never another run.
   */
  readonly replace?: true
}

export interface SessionRunPorts {
  store: SessionStore
  repository: SessionRepository
  /** The writes of a run are the server's (`sessions.lifecycle`). */
  writer: SessionWriter
  observerIdentity: SessionObserverIdentity
  launchConfig: SessionLaunchConfig
  workspace: SessionWorkspace
  sessions: Map<SessionId, Session>
  withSession?<T>(
    sessionId: SessionId,
    reason: string,
    fn: (session: Session | undefined) => Promise<T>,
  ): Promise<T>
  machines: Pick<MachinesService, 'linkedHere'>
  /** Awaited for a frame that carries a secret: its link is judged at the send. */
  toMachine(machineId: MachineId, message: ControlMessage): void | Promise<void>
  broadcastSessions(): void
  instructionsForStart(input: {
    sessionId: SessionId
    cwd: string
    agentKind: Session['agentKind']
    issueId?: IssueId
    workflowRevisionId?: string
    agentProfileId?: string
    existingOnly?: boolean
    ownerUserId?: UserId
  }): Promise<PreparedSessionInstructions>
  /** The selection an explicit wake resolves to; throws `ModelValidationError` for a bad one. */
  explicitSelectionFor(
    session: Session,
    wake: { model?: string; effort?: string; forceUnknownModel?: boolean },
  ): Promise<ResolvedLaunchSelection>
}

/** What a run's end is followed by in the machine process, after its commit. Bound by the relay. */
export interface SessionRunReactions {
  /** Read the desired state again (the controller's pass). */
  reconcile(sessionId: SessionId): void
  /** A wake a queued message asked for did not happen. */
  wakeUnavailable(sessionId: SessionId, reason: string): Promise<void>
  /** A wake a queued message asked for happened: drain the queued rows. */
  woke(sessionId: SessionId): Promise<void>
  /** Whether the agent that wrote a `running` wish may still have the machine used. */
  delegationAllows(sessionId: SessionId, machineId: MachineId): Promise<boolean>
  /**
   * A first start ended before its process ran (POD-7758), and its end wrote the row as a failed
   * start (POD-8068): the in-process listeners of a session's exit are told.
   */
  startEnded(sessionId: SessionId): Promise<void>
  /** A new session's first run was handed over (POD-8068), after the hand-over's commit. */
  startHandedOver(input: {
    readonly sessionId: SessionId
    readonly agentKind: Session['agentKind']
    readonly issueId: IssueId | undefined
    readonly machineId: MachineId
    readonly ownerUserId: UserId
  }): void
  /**
   * A RESTART ENDED (POD-7759), after the row was written: the credential switch's follow-up
   * (`CredentialSwitcher.restartEnded`): ask again at the turn's end, hand off, or log.
   */
  restartEnded(ended: RestartEnd): Promise<void>
}

/** How a restart ended, as its end handler read it (POD-7759). */
export interface RestartEnd {
  readonly sessionId: SessionId
  readonly command: MachineCommandView
  /**
   * A switched session's restart (POD-8118): the account its conversation left, as the run's
   * conversation plan carried it from the row. Undefined for a renewal.
   */
  readonly movedFrom: string | undefined
  readonly result: SessionRunCommandResult
  /** The daemon found a turn running and touched nothing. */
  readonly inTurn: boolean
  /** The old process was stopped (or none ran). */
  readonly oldStopped: boolean
  /** Why it failed, for a person; `undefined` when it succeeded. */
  readonly failure: string | undefined
}

/** The request-owned columns a hand-over decides on, read from the row in its transaction. */
interface RowColumns {
  readonly machineId: MachineId
  readonly issueId: IssueId | undefined
  readonly cwd: string
  readonly credentialId: CredentialId | null
}

const parked = (status: Session['status']): boolean =>
  status === 'hibernated' || status === 'exited'

import type { SessionRunEnded } from './run-end'

export { runFailureText } from './run-failure-text'

export class SessionRun {
  private issues: SessionIssueWorkflowPort | undefined
  private reactions: SessionRunReactions | undefined

  constructor(private readonly ports: SessionRunPorts) {}

  /** The issue workflow the work-folder plan and its outcome use. Bound by the relay. */
  bindIssues(issues: SessionIssueWorkflowPort): void {
    this.issues = issues
  }

  /** What follows a run's end in this process. Bound by the relay. */
  bindReactions(reactions: SessionRunReactions): void {
    this.reactions = reactions
  }

  private async withSession<T>(
    sessionId: SessionId,
    reason: string,
    fn: (session: Session | undefined) => Promise<T>,
  ): Promise<T> {
    if (!this.ports.withSession) return await fn(this.ports.sessions.get(sessionId))
    return await this.ports.withSession(sessionId, reason, fn)
  }

  /** The session's open run, if any. */
  async openRun(sessionId: SessionId): Promise<MachineCommandView | undefined> {
    const row = await this.ports.store.machineCommands.openOfKindInPartition(
      sessionPartition(sessionId),
      SESSION_RUN_KIND,
    )
    return row ? viewOfRow(row) : undefined
  }

  /** The session's newest run, whatever its state. */
  async newestRun(sessionId: SessionId): Promise<MachineCommandView | undefined> {
    const row = await this.ports.store.machineCommands.newestOfKindInPartition(
      sessionPartition(sessionId),
      SESSION_RUN_KIND,
    )
    return row ? viewOfRow(row) : undefined
  }

  // ---- asking for a run ------------------------------------------------------------------------

  /**
   * ASK FOR A RUN, for a session the caller holds resident. Refusals are today's: unknown,
   * archived, no resume reference, an explicit model for a session that is not parked. The
   * command is created in one transaction; an open run of the session is answered instead.
   */
  async request(input: RunRequest): Promise<RunAnswer> {
    // A parked session need not be in this process's memory: the lease restores it from its row.
    return await this.withSession(input.sessionId, 'session-run.request', async (session) => {
      if (!session) return { ok: false, reason: 'unknown session' }
      return await this.requestFor(session, input)
    })
  }

  private async requestFor(session: Session, input: RunRequest): Promise<RunAnswer> {
    // ROW, NOT FOLLOWER (POD-8319, rule 15): a row-only stop, an archive, a move or a credential
    // switch writes its columns from any process, and the resident copy learns them only at the
    // follower's next pass. So the run is decided on the row's status, archive mark, machine,
    // folder and credential, read here; the resident copy answers only what the machine process
    // writes itself (the resume reference, the binding).
    const row = await this.ports.store.sessions.getSession(session.sessionId)
    if (!row || row.deletedAt) return { ok: false, reason: 'unknown session' }
    if (row.archived) return { ok: false, reason: sessionRunStatus.reasons['session-archived'] }
    const status = row.status as Session['status']
    // Its first start never ran and can be asked for again (POD-9344): with its sandbox
    // (`cloud.retry`) or on another machine (a move), never as a resume of what never was.
    // One that failed in a sandbox that runs (its login did not come, POD-9336) starts there again.
    if (parked(status) && restartablePlan(row) !== undefined) {
      if (await this.ports.store.machines.awaitsEnrollment(row.machineId)) {
        return { ok: false, reason: row.spawnFailure ?? 'its first start never ran' }
      }
      try {
        await this.ports.writer.commit({
          write: async (scope) => {
            const refused = await restartPlannedStart(this.ports.store, scope, row, row.machineId)
            // Thrown, so nothing of a start that cannot be repeated is written.
            if (refused) throw new PlannedRestartRefused(refused.refused)
          },
        })
      } catch (error) {
        if (error instanceof PlannedRestartRefused) return { ok: false, reason: error.message }
        throw error
      }
      return { ok: true, requested: true }
    }
    const explicitWake =
      input.model !== undefined || input.effort !== undefined || input.forceUnknownModel === true
    const restart = input.replace === true
    if (restart) {
      // A RESTART is of a running process; a parked session's next start already uses its row.
      if (status !== 'live') return { ok: false, reason: `the session is ${status}` }
      if (session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
        return { ok: false, reason: 'no resume ref' }
      }
    } else if (!parked(status)) {
      if (explicitWake) return { ok: false, reason: EXPLICIT_WAKE_ON_LIVE }
      if (input.whenNotParked !== 'run') {
        // A stale banner may ask again for a session that is already starting or live:
        // nothing else to start. Republish the row so the device converges.
        afterCommit(() => this.ports.broadcastSessions(), 'session-run.already-running')
        return { ok: true }
      }
    } else if (session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
      // An agent's conversation is lost without its resume reference, unless it provably never
      // had one (POD-2392).
      return { ok: false, reason: 'no resume ref' }
    }
    if (parked(status) && (loginWaitOf(row.startWaitsOn) || isReturnWait(row.startWaitsOn))) {
      // It waits already, and its sandbox may have gone to sleep since.
      await wakeForRead(this.ports.store, row.machineId)
      return { ok: true, requested: true }
    }
    if (parked(status) || restart) {
      const resolved = await this.credentialFor(
        session,
        (row.credentialId ?? null) as CredentialId | null,
        // A sandbox whose copy did not come yet: the run below waits for it (POD-9336).
        { loginMayArrive: true },
      )
      if (!resolved.ok) return { ok: false, reason: resolved.reason }
    }
    let selection: ResolvedLaunchSelection | undefined
    if (explicitWake) {
      // An invalid choice throws its `ModelValidationError` to the caller, as before.
      selection = await this.ports.explicitSelectionFor(session, {
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.forceUnknownModel ? { forceUnknownModel: true } : {}),
      })
    }
    const wish: SessionRunWish = {
      origin: input.origin,
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(input.adoptedBinding ? { adoptedBinding: input.adoptedBinding } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.forceUnknownModel ? { forceUnknownModel: true } : {}),
      ...(restart ? { replace: true as const } : {}),
    }
    const id =
      input.revision !== undefined
        ? runCommandId.forRevision(session.sessionId, input.revision)
        : input.adoptedBinding
          ? runCommandId.forTransition(session.sessionId, input.adoptedBinding.transitionId)
          : runCommandId.fresh(session.sessionId, randomUUID())
    if (parked(status)) {
      // A SANDBOX THAT IS GONE comes back with its work first (POD-9333).
      // A SANDBOX'S LOGIN MAY HAVE ENDED WHILE IT SLEPT (POD-9336): the run waits for the next one.
      const { result: hold } = await this.ports.writer.commit({
        write: async (scope) => await holdRunForLogin(this.ports.store, scope, row, { id, wish }),
      })
      if (hold === 'held') return { ok: true, requested: true }
      if (hold) return { ok: false, reason: hold.refused }
    }
    let outcome: Awaited<ReturnType<typeof createRunCommand>>
    try {
      outcome = await createRunCommand(this.ports.store, {
        id,
        sessionId: session.sessionId,
        machineId: row.machineId,
        cwd: row.cwd,
        wish,
        ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
      })
    } catch (error) {
      if (error instanceof WishMovedError) return { ok: false, reason: error.message, moved: true }
      throw error
    }
    if (!outcome.created && explicitWake) return { ok: false, reason: EXPLICIT_WAKE_ON_LIVE }
    afterCommit(() => this.ports.broadcastSessions(), 'session-run.requested')
    return {
      ok: true,
      requested: true,
      commandId: outcome.command.id,
      ...(this.ports.machines.linkedHere(row.machineId) ? {} : { offline: true as const }),
      ...(selection ? { wakeSelection: { model: selection.model, effort: selection.effort } } : {}),
    }
  }

  /**
   * The credential STORED ON THE SESSION, never today's default (credential management §9), by
   * name: the secret is read only at process start. Asked at the request, for the caller's
   * answer, and again at the hand-over, which decides.
   */
  private async credentialFor(
    session: Session,
    credentialId: CredentialId | null = session.credentialId ?? null,
    options: { readonly loginMayArrive?: true } = {},
  ): Promise<
    | {
        ok: true
        credential: SessionRunSetup['credential']
        /** The credential the session's record names (an old account id resolved). */
        storedCredentialId: CredentialId | null
      }
    | { ok: false; reason: string }
  > {
    const stored = await this.ports.launchConfig.storedCredential({
      harness: session.agentKind,
      credentialId: credentialId ?? undefined,
      accountId: session.accountId,
      ownerUserId: session.ownerUserId,
      machineId: session.machineId,
      sessionId: session.sessionId,
    })
    if (!stored.ok) return { ok: false, reason: stored.message }
    let credential: SessionRunSetup['credential'] = { credentialId: null }
    if (session.agentKind !== 'shell') {
      const named = await resolveSessionAccess(this.ports.store, {
        harness: session.agentKind,
        ...(session.lifecycleDriverRequest() ? { driverId: session.lifecycleDriverRequest() } : {}),
        credentialId: stored.credentialId,
        actingUserId: session.ownerUserId,
        machineId: session.machineId,
        sessionId: session.sessionId,
        ...options,
      })
      if (!named.ok) return { ok: false, reason: named.message }
      credential = {
        credentialId: named.credentialId,
        delivery: named.delivery.kind,
        homeId: homeIdOfDelivery(
          named.delivery.kind === 'home'
            ? { kind: 'home', homeId: named.delivery.homeId }
            : { kind: 'env' },
        ),
      }
    }
    return { ok: true, credential, storedCredentialId: stored.credentialId }
  }

  // ---- the hand-over ---------------------------------------------------------------------------

  /**
   * THE SETUP, at the hand-over, from the data of that moment. Every check comes before the
   * first write; a refusal ends the command with a declared reason name. A row that is not
   * parked is not written and nothing is fenced: the daemon reports the process it holds.
   */
  async handOver(command: MachineCommandView): Promise<SessionRunCommandBody> {
    const parsed = SessionRunCommandBody.safeParse(command.body)
    if (!parsed.success) throw new PrepareRefusal('invalid-body')
    const { sessionId, wish } = parsed.data
    // ROW, NOT FOLLOWER (POD-8068, rule 15): the command's nudge can arrive before the change
    // log's wake-up, so the request-owned columns the hand-over decides on (the machine, the
    // archive flag, the credential, the folder, the issue) are read from the row in this
    // transaction, never from a resident copy alone. A first start's session is built from this
    // row here: nothing holds it before its hand-over.
    const row = await this.ports.store.sessions.getSession(sessionId)
    if (!row || row.deletedAt) throw new PrepareRefusal('unknown-session')
    const fresh: RowColumns = {
      machineId: row.machineId,
      issueId: row.issueId ?? undefined,
      cwd: row.cwd,
      credentialId: (row.credentialId ?? null) as CredentialId | null,
    }
    // A LOGIN SWITCH SAVED ON THE SESSION (POD-8118), as the row holds it now: a switch made
    // after the run was asked for is placed by it too.
    const move = parseConversationMove(row.pendingConversationMoveJson)
    return await this.withSession(sessionId, 'session-run.hand-over', async (session) => {
      if (!session) throw new PrepareRefusal('unknown-session')
      if (fresh.machineId !== command.machineId) {
        throw new PrepareRefusal('session-moved')
      }
      if (row.archived) throw new PrepareRefusal('session-archived')
      // A run in flight across its owner's leaving (POD-7594, security review F6): nothing is
      // sent for someone who is no longer a member.
      if (!(await this.ports.store.users.get(session.ownerUserId))) {
        throw new PrepareRefusal('not-allowed')
      }
      // The agent that wrote the wish narrows its writer's `use` (the writer's own `use` is the
      // kind's `recheck`).
      if (
        wish.origin === 'desired-state' &&
        this.reactions &&
        !(await this.reactions.delegationAllows(sessionId, session.machineId))
      ) {
        throw new PrepareRefusal('access-ended')
      }
      if (wish.firstStart) {
        return await this.prepareFirstStart(session, wish, wish.firstStart, fresh)
      }
      // ROW, NOT FOLLOWER (POD-8667, as `requestFor`): a stop parks the row by a row statement
      // (`stop-rows.ts`), and the resident copy learns it only at the follower's next pass. A
      // copy still `live` would hand a parked session over as an attach to a process the stop
      // ended, with no `starting` write, so its bind would leave the row parked. The status this
      // run starts from is the row's, read above in this transaction, and the stop's columns are
      // installed into the copy first, so the write below is cut against the row.
      const status = row.status as Session['status']
      if (parked(status) && !parked(session.status)) {
        this.ports.repository.installStoppedRow(session, row)
      }
      // A sandbox's wake can outrun the park report. Give the daemon a
      // complete start in that case. If sleep was vetoed it only restates
      // the bind of the process it still holds.
      const freshStart = session.agentKind !== 'shell' && session.neverBound && canStartFresh(row)
      const freshWake = freshStart && command.id.startsWith(`session-run:${sessionId}:sleep:`)
      if (wish.replace) {
        // A restart is of a running process. A row parked or starting since it was asked for
        // starts on the credential it names at its next start; nothing is stopped here.
        if (status !== 'live') {
          throw new PrepareRefusal('not-running')
        }
      } else if (!parked(status) && !wish.adoptedBinding && !freshWake) {
        // A handoff can retain the source's live status after stopping its process. Its
        // adopted binding starts a process on this side; there is nothing here to attach to.
        return {
          sessionId,
          wish,
          setup: this.attachOnlySetup(session, status),
        }
      }
      if (session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
        throw new PrepareRefusal('no-resume-ref')
      }
      const resolved = await this.credentialFor(session, fresh.credentialId)
      if (!resolved.ok) throw new PrepareRefusal('not-allowed')
      const credential = resolved.credential
      let selection: ResolvedLaunchSelection | undefined
      if (wish.model !== undefined || wish.effort !== undefined || wish.forceUnknownModel) {
        try {
          selection = await this.ports.explicitSelectionFor(session, {
            ...(wish.model !== undefined ? { model: wish.model } : {}),
            ...(wish.effort !== undefined ? { effort: wish.effort } : {}),
            ...(wish.forceUnknownModel ? { forceUnknownModel: true } : {}),
          })
        } catch {
          throw new PrepareRefusal('invalid-selection')
        }
      }
      const { subagentModel, seedCliTheme } = await this.ports.launchConfig.modelDefaults(
        session.agentKind,
        session.ownerUserId,
      )
      // THE WORK FOLDER: a handoff's adopted binding brings its own; an issue session's
      // worktree is planned from stored data and made by the daemon. A restart's process runs in
      // its folder now: it starts there again.
      let cwd = fresh.cwd
      let workFolder: SessionRunSetup['workFolder']
      let ownBranch = false
      if (!wish.adoptedBinding && !wish.replace) {
        if (!this.issues) throw new Error('the session run has no issue workflow bound')
        const where = await this.ports.workspace.resumeWorkFolder(
          { sessionId, ...fresh },
          this.issues,
        )
        if (!where.ok) throw new PrepareRefusal('work-folder-unavailable')
        cwd = where.cwd
        workFolder = where.plan
        ownBranch = where.ownBranch === true
      }
      // A FOLDER THAT MAY BE GONE (POD-8837): where the daemon starts the session instead.
      const fallbackFolders = wish.adoptedBinding
        ? []
        : (await this.ports.workspace.fallbackFolders(fresh)).filter((folder) => folder !== cwd)
      // The issue as it is now (POD-8068): the run's end writes its worktree columns from this,
      // each only while it still holds what it holds now.
      // An agent's own checkout is never the issue's (POD-9345).
      let issueWorktree: SessionRunSetup['issueWorktree']
      if (workFolder && !ownBranch) {
        const issue = await readIssue(this.ports.store.issues, workFolder.issueId)
        if (issue) {
          const columns = issueWorktreeColumnsOf(issue)
          issueWorktree = { issueId: issue.id, before: columns, wrote: columns }
        }
      }
      // THE CONVERSATION WHERE THIS RESUME LOOKS (credential management §9): a session wakes
      // in its credential's home. A login switch saved on the row (POD-8118) adds the account
      // the conversation is still under and the provider the new login records, for a wake and
      // a restart alike; a restart without one (a renewal) leaves the conversation where it is.
      const conversation: SessionRunSetup['conversation'] =
        session.resume &&
        (HOME_HARNESSES as readonly string[]).includes(session.agentKind) &&
        (!wish.replace || move)
          ? {
              sessionId,
              agentKind: session.agentKind,
              resume: session.resume,
              toHomeId: credential.homeId ?? homeIdOfDelivery(undefined),
              ...(credential.delivery ? { toDelivery: credential.delivery } : {}),
              account: credential.credentialId ?? NO_CREDENTIAL,
              ...(move ? { fromAccount: move.fromAccount } : {}),
              ...(move?.modelProvider ? { modelProvider: move.modelProvider } : {}),
            }
          : undefined
      // Its own conversation went with a sandbox (POD-9333): it goes on in a new one.
      const resume = (await chatIsLost(this.ports.store, row)) ? undefined : session.resume
      const observationLease = await this.ports.observerIdentity.fence(session)
      // A file-backed adapter without an observation lease (Pi) also resumes
      // on a blank machine after a sandbox return. Its runtime head survives.
      const unleasedHead =
        resume && !observationLease
          ? await this.ports.store.events.runtimeEventCheckpoint(sessionId)
          : null
      const model = selection?.model ?? (freshStart ? (row.requestedModel ?? row.model) : undefined)
      const effort =
        selection?.effort ?? (freshStart ? (row.requestedEffort ?? row.effort) : undefined)
      const setup: SessionRunSetup = {
        ...(await sandboxSetupForRun(this.ports.store, fresh.machineId, session.ownerUserId)),
        spawn: {
          sessionId,
          durableLabel: session.durableLabel,
          agentKind: session.agentKind,
          cwd,
          ...(wish.adoptedBinding
            ? { adoptedBinding: wish.adoptedBinding }
            : {
                // A RELAUNCH spawn instruction: it re-launches the process under the binding
                // this session already has, and mints it for a session born before the store
                // existed. The generation makes each attempt its own transition while a
                // redelivered command stays idempotent.
                binding: {
                  ...(session.delegation ? { delegation: session.delegation } : {}),
                  // A restart's start is its command's own transition, so the daemon can tell
                  // the new process from the old one after its own restart (POD-7759).
                  transitionId: wish.replace
                    ? `restart:${command.id}`
                    : `relaunch:${sessionId}:${observationLease?.observationGeneration ?? 0}`,
                  machineAccess: 'allowed' as const,
                  principal: { kind: 'user' as const, userId: session.ownerUserId },
                  ...(session.issueId ? { issueId: session.issueId } : {}),
                  relaunch: true,
                },
              }),
          ...(observationLease
            ? {
                observationGeneration: observationLease.observationGeneration,
                observationBindingVersion: observationLease.bindingVersion,
                observationProviderSessionId: observationLease.providerSessionId,
              }
            : unleasedHead
              ? { observationGeneration: unleasedHead.observerGeneration + 1 }
              : {}),
          ...(await this.workingTimeOf(sessionId)),
          ...(resume ? { resume } : {}),
          ...(session.lifecycleDriverRequest()
            ? { requestedDriverId: session.lifecycleDriverRequest() }
            : {}),
          geometry: session.terminal.geometry,
          ...(subagentModel !== undefined ? { subagentModel } : {}),
          ...(seedCliTheme !== undefined ? { seedCliTheme } : {}),
          // Only a fresh start needs its original selection. A native resume
          // keeps the harness's choice unless the wake requested a change.
          ...(model && model !== 'auto' ? { model } : {}),
          ...(effort && effort !== 'auto' ? { effort } : {}),
        },
        credential,
        ...(workFolder ? { workFolder } : {}),
        ...(fallbackFolders.length ? { fallbackFolders } : {}),
        ...(issueWorktree ? { issueWorktree } : {}),
        ...(conversation && resume ? { conversation } : {}),
        priorStatus: status,
        ...(selection?.forced ? { forcedModel: selection.model } : {}),
      }
      const body: SessionRunCommandBody = { sessionId, wish, setup }
      if (jsonByteLength(body) > MACHINE_COMMAND_JSON_MAX_BYTES) {
        throw new PrepareRefusal('body-too-large')
      }
      // THE ONE WRITE: the row is `starting` from the hand-over on. The folder is written when
      // the result names it.
      const credentialId = resolved.storedCredentialId
      await this.ports.repository.write(this.ports.writer, session, (draft) => {
        draft.status = 'starting'
        draft.exitCode = undefined
        // A session from before credentials revives on the credential its old account reads
        // as now; the row names it from here on (POD-7594, F5).
        if (!draft.credentialId && credentialId) draft.credentialId = credentialId
        if (selection) session.setRequestedModel(selection, draft)
        // Waking resets the hibernation idle timer.
        session.markResumed(draft)
      })
      if (
        freshStart &&
        !wish.replace &&
        !wish.adoptedBinding &&
        (freshWake || (parked(status) && (await this.ports.store.cloudMachines.get(row.machineId))))
      ) {
        await this.restoreFirstPrompt(sessionId)
      }
      // A wake on a model the catalogue does not know leaves its event, as before.
      if (selection?.forced) await this.recordForcedModel(session, selection.model, command)
      // Publish the row once the hand-over's transaction committed.
      afterCommit(() => this.ports.broadcastSessions(), 'session-run.prepared')
      return body
    })
  }

  /**
   * THE SETUP OF A FIRST START (POD-7758), at the hand-over: the observation lease, the label,
   * the geometry, the working time total and the credential's name, from the row of that moment.
   * No work-folder plan of its own (an issue's planned worktree rides the wish, written with the
   * row, POD-8068), a conversation plan only
   * for a session made for a conversation no row held, and no write: the row is `starting` from
   * its creation, so there is no former status to keep.
   */
  private async prepareFirstStart(
    session: Session,
    wish: SessionRunWish,
    first: NonNullable<SessionRunWish['firstStart']>,
    fresh: RowColumns,
  ): Promise<SessionRunCommandBody> {
    const sessionId = session.sessionId
    // Bound already (a start that reached the daemon by another way): report the process.
    if (session.status === 'live') return { sessionId, wish, setup: this.attachOnlySetup(session) }
    if (session.status !== 'starting') {
      throw new PrepareRefusal('session-ended')
    }
    const resolved = await this.credentialFor(session, fresh.credentialId)
    if (!resolved.ok) throw new PrepareRefusal('not-allowed')
    const credential = resolved.credential
    const reactions = this.reactions
    if (reactions) {
      afterCommit(() => {
        reactions.startHandedOver({
          sessionId,
          agentKind: session.agentKind,
          issueId: fresh.issueId,
          machineId: fresh.machineId,
          ownerUserId: session.ownerUserId,
        })
      }, 'session-run.start-handed-over')
    }
    const conversation: SessionRunSetup['conversation'] =
      first.resume && (HOME_HARNESSES as readonly string[]).includes(session.agentKind)
        ? {
            sessionId,
            agentKind: session.agentKind,
            resume: first.resume,
            toHomeId: credential.homeId ?? homeIdOfDelivery(undefined),
            ...(credential.delivery ? { toDelivery: credential.delivery } : {}),
            account: credential.credentialId ?? NO_CREDENTIAL,
          }
        : undefined
    // The lease the daemon observes under: allocated now, when the command goes out.
    const observationLease = await this.ports.observerIdentity.fence(session)
    const setup: SessionRunSetup = {
      ...(await sandboxSetupForRun(this.ports.store, fresh.machineId, session.ownerUserId)),
      spawn: {
        sessionId,
        durableLabel: session.durableLabel,
        agentKind: session.agentKind,
        cwd: fresh.cwd,
        binding: first.binding,
        ...(observationLease
          ? {
              observationGeneration: observationLease.observationGeneration,
              observationBindingVersion: observationLease.bindingVersion,
              observationProviderSessionId: observationLease.providerSessionId,
            }
          : {}),
        ...(first.resume ? { resume: first.resume } : {}),
        // The working time total the daemon reported last (POD-7682).
        ...(await this.workingTimeOf(sessionId)),
        geometry: session.terminal.geometry,
        ...(first.model ? { model: first.model } : {}),
        ...(first.effort ? { effort: first.effort } : {}),
        ...(first.subagentModel !== undefined ? { subagentModel: first.subagentModel } : {}),
        ...(first.seedCliTheme !== undefined ? { seedCliTheme: first.seedCliTheme } : {}),
        ...(first.requestedDriverId !== undefined
          ? { requestedDriverId: first.requestedDriverId }
          : {}),
      },
      credential,
      ...(conversation ? { conversation } : {}),
    }
    const body: SessionRunCommandBody = { sessionId, wish, setup }
    if (jsonByteLength(body) > MACHINE_COMMAND_JSON_MAX_BYTES) {
      throw new PrepareRefusal('body-too-large')
    }
    return body
  }

  /** The working time total its daemon reported last (POD-7682): a daemon that holds no state for
   *  the session starts its own from it. */
  private async workingTimeOf(sessionId: SessionId): Promise<{ workingMsTotal?: number }> {
    const total = (await sessionNowOf(this.ports.store, sessionId))?.state.workingMsTotal
    return total === undefined ? {} : { workingMsTotal: total }
  }

  // Only for a new sandbox process that never obtained a conversation.
  // Keep the original ledger id, sender, attachments and FIFO position.
  // A queued prompt is already durable and must keep its custody history.
  private async restoreFirstPrompt(sessionId: SessionId): Promise<void> {
    const { store } = this.ports
    const id = spawnPromptMessageId(sessionId)
    const prompt = await store.messages.getMessage(id)
    if (
      prompt?.deliveryStatus !== 'unknown' ||
      prompt.deliveredTo !== sessionId ||
      prompt.retractRequestedAt ||
      prompt.held ||
      prompt.transcriptItem ||
      prompt.harnessRef?.length
    )
      return
    const principal = SYSTEM_INBOX_PRINCIPAL
    await enqueueWithRetry(store, {
      id,
      sessionId,
      sourceMessageId: id,
      text: prompt.body,
      queuedAt: Date.parse(prompt.createdAt),
      inputOrigin: prompt.fromKind === 'agent' ? 'mail' : 'controller',
      delivery: 'when-ready',
      principalKind: principal.kind,
      principalRef: principal.principalRef,
      delegationRef: principal.delegation,
      ...inboxActorColumns(principal.attribution.actor),
      onBehalfOf: principal.attribution.onBehalfOf,
      attachmentsJson: prompt.attachments?.length ? JSON.stringify(prompt.attachments) : null,
    })
  }

  /** The setup of a run for a row that is not parked: nothing is written or fenced. */
  private attachOnlySetup(
    session: Session,
    status: Session['status'] = session.status,
  ): SessionRunSetup {
    return {
      spawn: {
        sessionId: session.sessionId,
        durableLabel: session.durableLabel,
        agentKind: session.agentKind,
        cwd: session.cwd,
        geometry: session.terminal.geometry,
        ...(session.resume ? { resume: session.resume } : {}),
      },
      credential: { credentialId: session.credentialId ?? null },
      priorStatus: status,
      attachOnly: true,
    }
  }

  // ---- the start material ------------------------------------------------------------------------

  /**
   * THE DAEMON'S SERVER CALL at process start. Answered only for an open hook or `session.run` command
   * of the asking machine that names this session; the secret is resolved and attached as the
   * old wake did (every refusal `attachAccess` has, a link that is not encrypted included), and
   * the instructions are committed once the answer was sent.
   */
  async startMaterial(
    machineId: MachineId,
    msg: SessionStartMaterialRequestMessage,
  ): Promise<void> {
    const answer = async (message: SessionStartMaterialMessage): Promise<void> => {
      try {
        await this.ports.toMachine(machineId, message)
      } catch (error) {
        // Refused at the send (the link changed): the daemon asks again after its reconnect.
        log.warn('the start material was not sent', { machineId, err: describeError(error) })
        throw error
      }
    }
    const refuse = async (reason: string): Promise<void> => {
      await answer({ type: 'sessionStartMaterial', requestId: msg.requestId, ok: false, reason })
    }
    const row = await this.ports.store.machineCommands.get(msg.commandId)
    const command = row ? viewOfRow(row) : undefined
    if (!command) return await refuse('no such run command')
    if (command.machineId !== machineId)
      return await refuse('the run command is not this machine’s')
    if (isMachineCommandEnded(command.state)) return await refuse('the run command has ended')
    if (command.kind === 'cloud.projectSetup' || command.kind === 'cloud.projectResume') {
      const body = ProjectHookBody.parse(command.body)
      if (
        !command.handedOver ||
        !command.onBehalfOf ||
        body.sessionId !== msg.sessionId ||
        body.path !== msg.cwd
      )
        return await refuse('invalid sandbox command')
      const projectEnv = await projectEnvironment(
        this.ports.store,
        machineId,
        command.onBehalfOf,
        body.path,
        body.repoId,
      ).catch(() => undefined)
      if (!projectEnv) return await refuse('sandbox environment unavailable')
      return await answer({
        type: 'sessionStartMaterial',
        requestId: msg.requestId,
        ok: true,
        projectEnv,
      })
    }
    if (command.kind !== SESSION_RUN_KIND) return await refuse('no such run command')
    const parsed = SessionRunCommandBody.safeParse(command.body)
    if (!parsed.success || parsed.data.sessionId !== msg.sessionId) {
      return await refuse('the run command does not name this session')
    }
    // A provider can interrupt a launch even before its run reaches the guest.
    // Wait here, before issuing credentials, so older runs can never block delivery
    // of the resume command behind them in the machine's numbered stream.
    if (
      (await this.ports.store.machineCommands.openOfKind(machineId, 'cloud.projectResume')).length
    )
      return await answer({
        type: 'sessionStartMaterial',
        requestId: msg.requestId,
        ok: false,
        projectResumePending: true,
      })
    const sessionId = parsed.data.sessionId
    const first = parsed.data.wish.firstStart
    let committed: PreparedSessionInstructions | undefined
    await this.withSession(sessionId, 'session-run.start-material', async (session) => {
      if (!session) return await refuse('unknown session')
      if (session.archived) return await refuse(sessionRunStatus.reasons['session-archived'])
      if (!(await this.ports.store.users.get(session.ownerUserId))) {
        return await refuse(ACCESS_REFUSAL_MESSAGES['not-yours'])
      }
      const stored = await this.ports.launchConfig.storedCredential({
        harness: session.agentKind,
        credentialId: session.credentialId,
        accountId: session.accountId,
        ownerUserId: session.ownerUserId,
        machineId,
        sessionId,
      })
      if (!stored.ok) return await refuse(stored.message)
      await this.ports.launchConfig.access(
        {
          harness: session.agentKind,
          ...(session.lifecycleDriverRequest()
            ? { driverId: session.lifecycleDriverRequest() }
            : {}),
          credentialId: stored.credentialId,
          owner: session.ownerUserId,
          machineId,
          sessionId,
        },
        async (access) => {
          if (!access.ok) return await refuse(access.message)
          // A NEW SESSION'S INSTRUCTIONS (POD-7758) are prepared as a start prepared them, with the
          // defaults of this moment; a resume only rehydrates the ones it already had.
          const prepared = await this.ports.instructionsForStart({
            sessionId,
            cwd: msg.cwd,
            agentKind: session.agentKind,
            ...(session.issueId ? { issueId: session.issueId } : {}),
            ...(first?.workflowRevisionId ? { workflowRevisionId: first.workflowRevisionId } : {}),
            ...(session.agentProfileId ? { agentProfileId: session.agentProfileId } : {}),
            ...(first ? {} : { existingOnly: true }),
            ownerUserId: session.ownerUserId,
          })
          // A sign-in pane names the home its login goes into; nothing secret.
          const delivered = first?.loginHome
            ? {
                credentialId: first.loginHome.credentialId,
                delivery: { kind: 'home' as const, homeId: first.loginHome.homeId },
              }
            : access.access
          // Bind values to the stored launch folder, never a path chosen by the daemon.
          const projectEnv =
            session.machineId === machineId
              ? await projectEnvironment(
                  this.ports.store,
                  machineId,
                  session.ownerUserId,
                  session.cwd,
                ).catch(() => undefined)
              : undefined
          const notice =
            first?.initialPrompt && session.agentKind !== 'shell'
              ? await setupNotice(this.ports.store, machineId, session.cwd)
              : undefined
          await answer({
            type: 'sessionStartMaterial',
            requestId: msg.requestId,
            ok: true,
            ...(projectEnv && Object.keys(projectEnv).length ? { projectEnv } : {}),
            ...(notice ? { setupNotice: notice } : {}),
            ...(delivered ? { access: delivered } : {}),
            ...(prepared.instructions.length ? { instructions: prepared.instructions } : {}),
            // Built again for this process start (POD-7776): never stored, never replayed.
            ...(prepared.toolMounts?.length ? { toolMounts: prepared.toolMounts } : {}),
          })
          committed = prepared
        },
      )
    })
    await committed?.commit()
  }

  // ---- the end ---------------------------------------------------------------------------------

  /**
   * WHAT FOLLOWS A RUN'S END IN THE MACHINE PROCESS (POD-8068), after the commit of the
   * transaction that wrote its columns (`run-end.ts`), and only here: the resident copy follows
   * the row, a failed first start tells the in-process listeners, a restart's follow-up, a queued
   * message's drain or its failure, the controller's reconcile and the publish. None of it is the
   * row's state.
   */
  async followUp(ended: SessionRunEnded): Promise<void> {
    const { sessionId, body, command, result, failure } = ended
    const { wish } = body
    // The resident copy follows the end's columns by the session follower, from the change log
    // like any other row change (rule 15); nothing here waits for it. An explicit catch-up here
    // took the session's write turn while a reconnect's work was in flight and held the store.
    const reactions = this.reactions
    if (!reactions) return
    if (ended.startFailed) await reactions.startEnded(sessionId)
    if (wish.replace) {
      // The switch's follow-up (a hand-off reads the machine and starts a session): its failure
      // is logged and does not keep the rest from running.
      await reactions
        .restartEnded({
          sessionId,
          command,
          movedFrom: body.setup?.conversation?.fromAccount,
          result,
          inTurn: command.state === 'failed' && command.reason === SESSION_RUN_IN_TURN,
          oldStopped: result.oldStopped === true,
          failure,
        })
        .catch((error: unknown) => {
          log.warn('the follow-up of a restart failed', { sessionId, err: describeError(error) })
        })
    }
    if (wish.origin === 'queued-message') {
      if (failure !== undefined) await reactions.wakeUnavailable(sessionId, failure)
      else await reactions.woke(sessionId)
    }
    this.ports.broadcastSessions()
    reactions.reconcile(sessionId)
  }

  /** The event a wake with a forced model leaves (`agent.model_forced`, as before). */
  private async recordForcedModel(
    session: Session,
    model: string,
    command: MachineCommandView,
  ): Promise<void> {
    const subject = session.sessionId
    await this.ports.store.events.appendEvent({
      ts: new Date().toISOString(),
      kind: 'agent.model_forced',
      subject,
      payload: {
        sessionId: subject,
        harness: session.agentKind,
        model,
        commandId: command.id,
        ...(session.issueId ? { issueId: session.issueId } : {}),
      },
    })
  }
}
