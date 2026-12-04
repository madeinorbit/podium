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
 *   command `failed` with the refusal's own text.
 * - {@link SessionRun.startMaterial}: the daemon's server call at process start: the secret and
 *   the instructions, never stored in a command.
 * - {@link SessionRun.settle}: after the command ended: the session's folder, the issue's
 *   worktree, the status the row had when the run failed before the daemon held the session,
 *   and the desired state's acknowledgement. Idempotent: the lifecycle controller settles a run
 *   again when the process that ended it died before this ran.
 *
 * A FIRST START (POD-7758) is the same command, created with the new row (`session-start.ts`):
 * its hand-over adds the lease, the label, the geometry and the credential's name, and writes
 * nothing (the row is `starting` from its creation); its start material prepares the
 * instructions of a new session; its failure before the daemon held the session ends the row as a
 * failed start, as a `start-failed` report does.
 *
 * A RESTART (POD-7759 part C) is the same command for a `live` session, asked for by the
 * credential switch and by credential health (a renewal, a plan token's replacement): the wish
 * says `replace`, and for a switch carries the move. Its hand-over writes the row `starting` with
 * the former status `live`; the daemon stops the old process and starts the new one on the
 * credential the row names. Its end: `in-turn` puts the row back `live` and asks again at the
 * turn's end; a failure after the old process stopped parks the row `hibernated`; one before
 * puts it back `live`. What follows (a hand-off for a switch) is {@link SessionRunReactions.restartEnded}.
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
import {
  type ControlMessage,
  isMachineCommandEnded,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  SESSION_RUN_IN_TURN,
  SessionRunCommandBody,
  SessionRunCommandResult,
  type SessionRunMove,
  type SessionRunOrigin,
  type SessionRunSetup,
  type SessionRunWish,
  type SessionStartMaterialMessage,
  type SessionStartMaterialRequestMessage,
} from '@podium/protocol/daemon'
import type { ResolvedLaunchSelection } from '../../model-validation'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { resolveSessionAccess } from '../credentials/access'
import { cancelWorktreeFrees, freeAfterSessionGone } from '../issues/worktree-free-command'
import {
  createMachineCommand,
  type MachineCommandView,
  PrepareRefusal,
  viewOfRow,
} from '../machine-commands'
import type { MachinesService } from '../machines/service'
import type { PreparedSessionInstructions } from './instructions'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { SessionLaunchConfig } from './launch-config'
import { NO_LONGER_ALLOWED } from './lifecycle-controller'
import type { SessionObserverIdentity } from './observer-identity'
import { cancelOpenParks } from './park-command'
import type { SessionRepository } from './repository'
import { runCommandId, SESSION_RUN_KIND, sessionPartition } from './run-command'
import type { Session } from './session'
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
  /** A restart for a credential switch: the conversation's move (it must be placed). */
  readonly move?: SessionRunMove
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
  machines: Pick<MachinesService, 'hasDaemon'>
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

/** What a settle does in the server process besides its writes. Bound by the relay. */
export interface SessionRunReactions {
  /** Read the desired state again (the controller's pass). */
  reconcile(sessionId: SessionId): void
  /** A wake a queued message asked for did not happen. */
  wakeUnavailable(sessionId: SessionId, reason: string): Promise<void>
  /** A wake a queued message asked for happened: drain the queued rows. */
  woke(sessionId: SessionId): Promise<void>
  /** Read the desired state and set its observed revision (`acknowledgeDesiredState`). */
  acknowledgeIfPending(sessionId: SessionId, failure: string | undefined): Promise<void>
  /** Whether the agent that wrote a `running` wish may still have the machine used. */
  delegationAllows(sessionId: SessionId, machineId: MachineId): Promise<boolean>
  /**
   * A first start ended before its process ran (POD-7758): the row ends as a failed start, by
   * the function a `start-failed` report uses, which also settles a queued first prompt.
   */
  startFailed(sessionId: SessionId, reason: string): Promise<void>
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
  readonly move: SessionRunMove | undefined
  readonly result: SessionRunCommandResult
  /** The daemon found a turn running and touched nothing. */
  readonly inTurn: boolean
  /** The old process was stopped (or none ran). */
  readonly oldStopped: boolean
  /** Why it failed, for a person; `undefined` when it succeeded. */
  readonly failure: string | undefined
}

const parked = (status: Session['status']): boolean =>
  status === 'hibernated' || status === 'exited'

/** Whether a stored run body is a restart's (POD-7759). */
const isRestart = (body: unknown): boolean => {
  const parsed = SessionRunCommandBody.safeParse(body)
  return parsed.success && parsed.data.wish.replace === true
}

/** Why a run failed, for a person. */
export function runFailureText(command: Pick<MachineCommandView, 'state' | 'reason'>): string {
  const reason = command.reason ?? undefined
  switch (command.state) {
    case 'cancelled':
      return reason && reason !== 'cancel-requested'
        ? `the start was cancelled (${reason})`
        : 'the start was cancelled'
    case 'unknown':
      return `the machine lost the start (${reason ?? 'unknown'})`
    case 'expired':
      return 'the machine could not be reached'
    default:
      if (reason === 'access-ended') return NO_LONGER_ALLOWED
      return reason ?? 'the session could not be started'
  }
}

export class SessionRun {
  private issues: SessionIssueWorkflowPort | undefined
  private reactions: SessionRunReactions | undefined

  constructor(private readonly ports: SessionRunPorts) {}

  /** The issue workflow the work-folder plan and its outcome use. Bound by the relay. */
  bindIssues(issues: SessionIssueWorkflowPort): void {
    this.issues = issues
  }

  /** The reactions of a settle in this process. Bound by the relay. */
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
    if (session.archived) return { ok: false, reason: 'session is archived' }
    const explicitWake =
      input.model !== undefined || input.effort !== undefined || input.forceUnknownModel === true
    const restart = input.replace === true
    if (restart) {
      // A RESTART is of a running process; a parked session's next start already uses its row.
      if (session.status !== 'live')
        return { ok: false, reason: `the session is ${session.status}` }
      if (session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
        return { ok: false, reason: 'no resume ref' }
      }
    } else if (!parked(session.status)) {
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
    if (parked(session.status) || restart) {
      const resolved = await this.credentialFor(session)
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
      ...(restart && input.move ? { move: input.move } : {}),
    }
    const id =
      input.revision !== undefined
        ? runCommandId.forRevision(session.sessionId, input.revision)
        : input.adoptedBinding
          ? runCommandId.forTransition(session.sessionId, input.adoptedBinding.transitionId)
          : runCommandId.fresh(session.sessionId, randomUUID())
    const store = this.ports.store
    const outcome = await store.transact(async () => {
      const open = await store.machineCommands.openOfKindInPartition(
        sessionPartition(session.sessionId),
        SESSION_RUN_KIND,
      )
      // A WAKE CANCELS THE PARK (POD-7756): a park still waiting on the server is never sent
      // after the run is asked for.
      await cancelOpenParks(store, { sessionId: session.sessionId, machineId: session.machineId })
      // A WAKE CANCELS THE FREE of a closed issue's worktree it runs in (POD-7674), in the same
      // transaction: one still waiting on the server is never sent after the run is asked for,
      // and one the machine holds skips while this run has not ended there.
      await cancelWorktreeFrees(store, session.machineId, session.cwd)
      // A restart joins only an open restart: another open run (one only reporting the live
      // process) runs first in the session's partition, and the restart after it.
      if (open && open.id !== id && (!restart || isRestart(viewOfRow(open).body))) {
        return { command: viewOfRow(open), created: false }
      }
      return await createMachineCommand(store, {
        id,
        machineId: session.machineId,
        kind: SESSION_RUN_KIND,
        partition: sessionPartition(session.sessionId),
        body: { sessionId: session.sessionId, wish } satisfies SessionRunCommandBody,
        // The person who asked, whose use of the machine the hand-over checks again. A wake
        // with no person behind it (a queued message, a handoff, the server's own) checks
        // nobody's, as before.
        ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
      })
    })
    if (!outcome.created && explicitWake) return { ok: false, reason: EXPLICIT_WAKE_ON_LIVE }
    afterCommit(() => this.ports.broadcastSessions(), 'session-run.requested')
    return {
      ok: true,
      requested: true,
      commandId: outcome.command.id,
      ...(this.ports.machines.hasDaemon(session.machineId) ? {} : { offline: true as const }),
      ...(selection ? { wakeSelection: { model: selection.model, effort: selection.effort } } : {}),
    }
  }

  /**
   * The credential STORED ON THE SESSION, never today's default (credential management §9), by
   * name: the secret is read only at process start. Asked at the request, for the caller's
   * answer, and again at the hand-over, which decides.
   */
  private async credentialFor(session: Session): Promise<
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
      credentialId: session.credentialId,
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
   * first write; a refusal ends the command with its own text. A row that is not parked is not
   * written and nothing is fenced: the daemon reports the process it holds.
   */
  async handOver(command: MachineCommandView): Promise<SessionRunCommandBody> {
    const parsed = SessionRunCommandBody.safeParse(command.body)
    if (!parsed.success) throw new PrepareRefusal('the run command has no valid body')
    const { sessionId, wish } = parsed.data
    return await this.withSession(sessionId, 'session-run.hand-over', async (session) => {
      if (!session) throw new PrepareRefusal('unknown session')
      if (session.machineId !== command.machineId) {
        throw new PrepareRefusal('the session moved to another machine')
      }
      if (session.archived) throw new PrepareRefusal('session is archived')
      // A run in flight across its owner's leaving (POD-7594, security review F6): nothing is
      // sent for someone who is no longer a member.
      if (!(await this.ports.store.users.get(session.ownerUserId))) {
        throw new PrepareRefusal(ACCESS_REFUSAL_MESSAGES['not-yours'])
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
      if (wish.firstStart) return await this.prepareFirstStart(session, wish, wish.firstStart)
      if (wish.replace) {
        // A restart is of a running process. A row parked or starting since it was asked for
        // starts on the credential it names at its next start; nothing is stopped here.
        if (session.status !== 'live') {
          throw new PrepareRefusal(`the session is ${session.status}; nothing to restart`)
        }
      } else if (!parked(session.status)) {
        return {
          sessionId,
          wish,
          setup: this.attachOnlySetup(session),
        }
      }
      if (session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
        throw new PrepareRefusal('no resume ref')
      }
      const resolved = await this.credentialFor(session)
      if (!resolved.ok) throw new PrepareRefusal(resolved.reason)
      const credential = resolved.credential
      let selection: ResolvedLaunchSelection | undefined
      if (wish.model !== undefined || wish.effort !== undefined || wish.forceUnknownModel) {
        try {
          selection = await this.ports.explicitSelectionFor(session, {
            ...(wish.model !== undefined ? { model: wish.model } : {}),
            ...(wish.effort !== undefined ? { effort: wish.effort } : {}),
            ...(wish.forceUnknownModel ? { forceUnknownModel: true } : {}),
          })
        } catch (error) {
          throw new PrepareRefusal(error instanceof Error ? error.message : String(error))
        }
      }
      const { subagentModel, seedCliTheme } = await this.ports.launchConfig.modelDefaults(
        session.agentKind,
        session.ownerUserId,
      )
      // THE WORK FOLDER: a handoff's adopted binding brings its own; an issue session's
      // worktree is planned from stored data and made by the daemon. A restart's process runs in
      // its folder now: it starts there again.
      let cwd = session.cwd
      let workFolder: SessionRunSetup['workFolder']
      if (!wish.adoptedBinding && !wish.replace) {
        if (!this.issues) throw new Error('the session run has no issue workflow bound')
        const where = await this.ports.workspace.resumeWorkFolder(session, this.issues)
        if (!where.ok) throw new PrepareRefusal(where.reason)
        cwd = where.cwd
        workFolder = where.plan
      }
      // THE CONVERSATION WHERE THIS RESUME LOOKS (credential management §9): a session
      // switched while it was stopped wakes in its new credential's home. A restart moves it only
      // for a switch (its move: the account it leaves, the provider to record); a renewal's
      // conversation stays where it is.
      const conversation: SessionRunSetup['conversation'] =
        session.resume &&
        (HOME_HARNESSES as readonly string[]).includes(session.agentKind) &&
        (!wish.replace || wish.move)
          ? {
              sessionId,
              agentKind: session.agentKind,
              resume: session.resume,
              toHomeId: credential.homeId ?? homeIdOfDelivery(undefined),
              ...(credential.delivery ? { toDelivery: credential.delivery } : {}),
              account: credential.credentialId ?? NO_CREDENTIAL,
              ...(wish.move ? { fromAccount: wish.move.fromAccount } : {}),
              ...(wish.move?.modelProvider ? { modelProvider: wish.move.modelProvider } : {}),
            }
          : undefined
      const observationLease = await this.ports.observerIdentity.fence(session)
      const setup: SessionRunSetup = {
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
            : {}),
          ...(session.workingMsTotal !== undefined
            ? { workingMsTotal: session.workingMsTotal }
            : {}),
          ...(session.resume ? { resume: session.resume } : {}),
          ...(session.lifecycleDriverRequest()
            ? { requestedDriverId: session.lifecycleDriverRequest() }
            : {}),
          geometry: session.terminal.geometry,
          ...(subagentModel !== undefined ? { subagentModel } : {}),
          ...(seedCliTheme !== undefined ? { seedCliTheme } : {}),
          // The harness owns resume behaviour: only a selection made for this wake sets model
          // or effort.
          ...(selection && selection.model !== 'auto' ? { model: selection.model } : {}),
          ...(selection && selection.effort !== 'auto' ? { effort: selection.effort } : {}),
        },
        credential,
        ...(workFolder ? { workFolder } : {}),
        ...(conversation ? { conversation } : {}),
        priorStatus: session.status,
        ...(selection?.forced ? { forcedModel: selection.model } : {}),
      }
      const body: SessionRunCommandBody = { sessionId, wish, setup }
      if (jsonByteLength(body) > MACHINE_COMMAND_JSON_MAX_BYTES) {
        throw new PrepareRefusal('the start does not fit in one machine command')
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
   * No work-folder plan (the place was decided before the row existed), a conversation plan only
   * for a session made for a conversation no row held, and no write: the row is `starting` from
   * its creation, so there is no former status to keep.
   */
  private async prepareFirstStart(
    session: Session,
    wish: SessionRunWish,
    first: NonNullable<SessionRunWish['firstStart']>,
  ): Promise<SessionRunCommandBody> {
    const sessionId = session.sessionId
    // Bound already (a start that reached the daemon by another way): report the process.
    if (session.status === 'live') return { sessionId, wish, setup: this.attachOnlySetup(session) }
    if (session.status !== 'starting') {
      throw new PrepareRefusal('the session ended before its start reached the machine')
    }
    const resolved = await this.credentialFor(session)
    if (!resolved.ok) throw new PrepareRefusal(resolved.reason)
    const credential = resolved.credential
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
      spawn: {
        sessionId,
        durableLabel: session.durableLabel,
        agentKind: session.agentKind,
        cwd: session.cwd,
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
        ...(session.workingMsTotal !== undefined ? { workingMsTotal: session.workingMsTotal } : {}),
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
      throw new PrepareRefusal('the start does not fit in one machine command')
    }
    return body
  }

  /** The setup of a run for a row that is not parked: nothing is written or fenced. */
  private attachOnlySetup(session: Session): SessionRunSetup {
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
      priorStatus: session.status,
      attachOnly: true,
    }
  }

  // ---- the start material ------------------------------------------------------------------------

  /**
   * THE DAEMON'S SERVER CALL at process start. Answered only for an open `session.run` command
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
    if (!command || command.kind !== SESSION_RUN_KIND) return await refuse('no such run command')
    if (command.machineId !== machineId)
      return await refuse('the run command is not this machine’s')
    if (isMachineCommandEnded(command.state)) return await refuse('the run command has ended')
    const parsed = SessionRunCommandBody.safeParse(command.body)
    if (!parsed.success || parsed.data.sessionId !== msg.sessionId) {
      return await refuse('the run command does not name this session')
    }
    const sessionId = parsed.data.sessionId
    const first = parsed.data.wish.firstStart
    let committed: PreparedSessionInstructions | undefined
    await this.withSession(sessionId, 'session-run.start-material', async (session) => {
      if (!session) return await refuse('unknown session')
      if (session.archived) return await refuse('session is archived')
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
      const access = await this.ports.launchConfig.access({
        harness: session.agentKind,
        ...(session.lifecycleDriverRequest() ? { driverId: session.lifecycleDriverRequest() } : {}),
        credentialId: stored.credentialId,
        owner: session.ownerUserId,
        machineId,
        sessionId,
      })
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
      await answer({
        type: 'sessionStartMaterial',
        requestId: msg.requestId,
        ok: true,
        ...(delivered ? { access: delivered } : {}),
        ...(prepared.instructions.length ? { instructions: prepared.instructions } : {}),
        // Built again for this process start (POD-7776): never stored, never replayed.
        ...(prepared.toolMounts?.length ? { toolMounts: prepared.toolMounts } : {}),
      })
      committed = prepared
    })
    await committed?.commit()
  }

  // ---- the end ---------------------------------------------------------------------------------

  /**
   * SETTLE A RUN THAT ENDED. Writes through the session's and the issue's own write functions;
   * idempotent, so the controller can run it again from the stored command.
   */
  async settle(command: MachineCommandView): Promise<void> {
    if (command.kind !== SESSION_RUN_KIND || !isMachineCommandEnded(command.state)) return
    const parsed = SessionRunCommandBody.safeParse(command.body)
    if (!parsed.success) return
    const { sessionId, wish, setup } = parsed.data
    const read = SessionRunCommandResult.safeParse(command.result)
    const result = read.success ? read.data : {}
    const succeeded = command.state === 'succeeded'
    await this.withSession(sessionId, 'session-run.settle', async (session) => {
      if (!session) return
      if (wish.firstStart) {
        // A FIRST START (POD-7758): a bound process made the row live (`bind`), and a start the
        // daemon held ends through its own `sessionEnded` report. One that ended before the
        // daemon held it ends the row here, as a failed start.
        if (
          !succeeded &&
          result.held !== true &&
          session.status === 'starting' &&
          (await this.openRun(sessionId)) === undefined &&
          this.reactions
        ) {
          await this.reactions.startFailed(sessionId, runFailureText(command))
        }
        return
      }
      if (succeeded) {
        const cwd = result.cwd
        if (cwd && cwd !== session.cwd && !result.already) {
          await this.ports.repository.write(this.ports.writer, session, (draft) => {
            draft.cwd = cwd
          })
        }
        const plan = setup?.workFolder
        if (plan && result.workFolder && this.issues) {
          await this.issues.settleResumeWorktree(plan.issueId, {
            machineId: command.machineId,
            repoPath: plan.repoPath,
            path: result.workFolder.path,
            branch: result.workFolder.branch,
            ...(result.workFolder.requestedBranch
              ? { requestedBranch: result.workFolder.requestedBranch }
              : {}),
          })
        }
        return
      }
      if (wish.replace) {
        await this.settleRestart(session, setup, result)
        return
      }
      // A run that failed before the daemon held the session leaves the row as it was.
      const held = result.held === true
      if (
        setup &&
        !setup.attachOnly &&
        !held &&
        session.status === 'starting' &&
        (setup.priorStatus === 'hibernated' || setup.priorStatus === 'exited') &&
        (await this.openRun(sessionId)) === undefined
      ) {
        const prior = setup.priorStatus
        await this.ports.repository.write(this.ports.writer, session, (draft) => {
          draft.status = prior
        })
      }
      // The run did not start the session: a closed issue's worktree it was asked for may be
      // unused again (POD-7674). Asked here, after the row is as the failure leaves it.
      freeAfterSessionGone(this.ports.store, { machineId: command.machineId, cwd: session.cwd })
    })
    const reactions = this.reactions
    if (!reactions) return
    const failure = succeeded ? undefined : runFailureText(command)
    if (wish.replace) {
      // The switch's follow-up (a hand-off reads the machine and starts a session): its failure
      // is logged and does not keep the rest of the settle from running.
      await reactions
        .restartEnded({
          sessionId,
          command,
          move: wish.move,
          result,
          inTurn: command.state === 'failed' && command.reason === SESSION_RUN_IN_TURN,
          oldStopped: result.oldStopped === true,
          failure,
        })
        .catch((error: unknown) => {
          log.warn('the follow-up of a restart failed', { sessionId, err: describeError(error) })
        })
    }
    await reactions.acknowledgeIfPending(sessionId, failure)
    if (wish.origin === 'queued-message') {
      if (failure !== undefined) await reactions.wakeUnavailable(sessionId, failure)
      else await reactions.woke(sessionId)
    }
    this.ports.broadcastSessions()
    reactions.reconcile(sessionId)
  }

  /**
   * THE ROW AFTER A RESTART THAT DID NOT SUCCEED (POD-7759), while it is still the hand-over's
   * `starting` and no newer run is open. Nothing touched (`in-turn`, a refusal, a cancel before
   * the stop): `live` again, the old process runs. The old process stopped and no new one held:
   * `hibernated`, as the old park left it. A new process held: its own `sessionEnded` report ends
   * the row.
   */
  private async settleRestart(
    session: Session,
    setup: SessionRunSetup | undefined,
    result: SessionRunCommandResult,
  ): Promise<void> {
    if (setup?.priorStatus !== 'live' || session.status !== 'starting') return
    if (result.held === true) return
    if ((await this.openRun(session.sessionId)) !== undefined) return
    const status = result.oldStopped === true ? 'hibernated' : 'live'
    await this.ports.repository.write(this.ports.writer, session, (draft) => {
      draft.status = status
    })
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
