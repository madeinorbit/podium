/**
 * THE END OF A `session.run`, AS COLUMN STATEMENTS (POD-8068 design A5).
 *
 * Registered at module load by `run-command.ts`, which every role imports through
 * `ledger-composition.ts`, so a run that ends anywhere is settled there: the machine's report in
 * the machine process, a cancel in whichever process cancels it, the machine's removal, the
 * background worker's expiry. It runs in the transaction that ended the command and writes the
 * database only, by `store.sessions.updateColumns` with conditions (POD-8153), for a first start
 * and a resume alike:
 *
 * - A FIRST START that ended before the daemon held the session (`held` not true) and has no
 *   newer run: the row ends as a failed start (`exited`, exit code -1, the sentence in
 *   `spawn_failure`), `WHERE status = 'starting' AND machine_id = <the command's machine>`. One
 *   the daemon held ends through its own `sessionEnded` report. One that succeeded with a work
 *   folder elsewhere than the row says gets that folder as its `cwd`.
 * - A RESUME that succeeded: the process's folder as `cwd`, `WHERE machine_id = <the command's
 *   machine>`. One that failed before the daemon held it, with no newer run: the status it had
 *   before the hand-over (`hibernated` or `exited`), `WHERE status = 'starting'`. A RESTART that
 *   did not succeed: `live` (nothing was touched, and the observer generation taken for the new
 *   process goes back, POD-9264) or `hibernated` (the old process stopped).
 * - The desired state's revision this run served is acknowledged (`observed_revision`, and the
 *   failure when the row is not running), `WHERE revision = <that revision>`.
 * - An issue's planned worktree (`wish.issueWorktree`, a resume's `setup.issueWorktree`): the
 *   table of `issue-worktree-end.ts`.
 * - A run that left the session not running: a closed issue's worktree may be unused now, so
 *   "free if unused" is asked in this transaction.
 * - A LOGIN SWITCH the run placed (POD-8118, `conversation-move.ts`): a succeeded run clears
 *   `pending_conversation_move_json` WHERE it still holds the move that run's conversation plan
 *   carried; a switch saved during the run stays for the next start, moved on to the account
 *   the run placed the conversation for. Every other end keeps it: the next start places it
 *   again.
 * - A first start that failed `missing-branch` on a machine that is not its issue's home, and
 *   did not follow a transfer (`wish.afterTransfer`): the branch transfer of POD-8071 starts and
 *   the row waits on it (`start_waits_on`) instead of failing; its end creates one second run.
 *
 * `absent` and `condition-failed` are outcomes: the row moved on, and is left as it is. Nothing
 * here throws for an expected case (POD-8058 rule 3b).
 *
 * WHAT FOLLOWS IN THE MACHINE PROCESS, KEPT BY NAME ({@link SessionRunFollowUps}): a process that
 * holds the machine's sessions registers follow-ups for its store, run after the commit and only
 * there: a credential switch's hand-off (`restartEnded`), a queued message's drain or its
 * failure, the lifecycle controller's reconcile, and the `session.exited` of a failed first start
 * for the in-process listeners. None of them is the row's state: a process without them (an api
 * process, the background worker) leaves the row right, and client apps read it through Sync.
 */
import { createLogger, describeError } from '@podium/logger'
import { asIssueId, type IssueId, type SessionId } from '@podium/model'
import { sessionRunStatus } from '@podium/protocol/command-status'
import {
  type IssueWorktreeWrite,
  SESSION_RUN_IN_TURN,
  SessionRunCommandBody,
  SessionRunCommandResult,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { SessionColumnPatch } from '../../store/sessions'
import { NO_LIFECYCLE, type SessionRow } from '../../store/types'
import { scheduleAssistantAlert } from '../assistant-connections/notify-refs'
import {
  applyIssueWorktreeEnd,
  isWorkFolderReason,
  machineNameOf,
  type WorktreeEnd,
  workFolderFailureSentence,
} from '../issues/issue-worktree-end'
import type { CommandEndedContext, MachineCommandView } from '../machine-commands'
import {
  conversationMoveJson,
  credentialOfAccount,
  parseConversationMove,
  planConversationMove,
} from './conversation-move'
import { runFailureText } from './run-failure-text'

const log = createLogger('server:session-run-end')

const SESSION_RUN_KIND = 'session.run' as const

/** What the end of one run did, for the machine process's follow-ups. */
export interface SessionRunEnded {
  readonly command: MachineCommandView
  readonly sessionId: SessionId
  readonly body: SessionRunCommandBody
  readonly result: SessionRunCommandResult
  /** The sentence a person reads, for a run that did not succeed. */
  readonly failure: string | undefined
  /** A first start ended as a failed start here (no daemon held it). */
  readonly startFailed: boolean
}

/**
 * WHAT A PROCESS THAT HOLDS THE MACHINE'S SESSIONS DOES AFTER A RUN ENDED, after the commit and
 * only in that process: in-memory follow-ups, never the row's state.
 */
export interface SessionRunFollowUps {
  ended(ended: SessionRunEnded): Promise<void>
}

const followUps = new WeakMap<SessionStore, SessionRunFollowUps>()

/** The machine process's follow-ups for `store`'s runs. */
export function registerSessionRunFollowUps(store: SessionStore, f: SessionRunFollowUps): void {
  followUps.set(store, f)
}

/** How a run's work-folder step ended, as the issue's table reads it. */
function worktreeEndOf(
  command: MachineCommandView,
  result: SessionRunCommandResult,
  repoPath: string,
): WorktreeEnd {
  if (result.workFolder) {
    return {
      kind: 'made',
      path: result.workFolder.path,
      repoPath,
      ...(result.workFolder.requestedBranch ? { fallbackBranch: result.workFolder.branch } : {}),
    }
  }
  if (command.state === 'unknown') return { kind: 'unknown' }
  if (
    command.state === 'failed' &&
    result.step === 'work-folder' &&
    isWorkFolderReason(result.reason)
  ) {
    return {
      kind: 'folder-failed',
      reason: result.reason,
      ...(result.detail ? { detail: result.detail } : {}),
    }
  }
  return { kind: 'not-reached' }
}

/** The sentence a person reads for a run that did not succeed. */
async function failureOf(
  store: SessionStore,
  command: MachineCommandView,
  result: SessionRunCommandResult,
): Promise<string | undefined> {
  if (command.state === 'succeeded') return undefined
  if (result.step === 'work-folder' && isWorkFolderReason(result.reason)) {
    return workFolderFailureSentence(
      result.reason,
      result.detail,
      await machineNameOf(store, command.machineId),
    )
  }
  return runFailureText(command)
}

/** Whether a newer run of the session is open: it owns the row's state now. */
async function newerRunOpen(store: SessionStore, sessionId: SessionId): Promise<boolean> {
  return (
    (await store.machineCommands.openOfKindInPartition(
      `session:${sessionId}`,
      SESSION_RUN_KIND,
    )) !== undefined
  )
}

/** Whether the issue has an open session besides `sessionId`. */
async function otherOpenSessions(
  store: SessionStore,
  issueId: string,
  sessionId: SessionId,
): Promise<boolean> {
  const rows = await store.sessions.findSessionsByIssueIds([issueId as IssueId])
  return rows.some(
    (row) => row.id !== sessionId && (row.status === 'starting' || row.status === 'live'),
  )
}

/** The row's columns the end writes, and the status they leave. */
async function sessionEnd(
  store: SessionStore,
  input: {
    readonly row: SessionRow
    readonly command: MachineCommandView
    readonly body: SessionRunCommandBody
    readonly result: SessionRunCommandResult
    readonly failure: string | undefined
    readonly now: string
  },
): Promise<{
  readonly columns?: SessionColumnPatch
  readonly status?: SessionRow['status']
  readonly startFailed?: true
}> {
  const { row, command, body, result, failure } = input
  const { wish, setup } = body
  const succeeded = command.state === 'succeeded'
  const held = result.held === true
  if (wish.firstStart) {
    if (succeeded) {
      const path = result.workFolder?.path
      return path && path !== row.cwd ? { columns: { cwd: path } } : {}
    }
    if (held || row.status !== 'starting' || (await newerRunOpen(store, row.id))) return {}
    return {
      status: 'exited',
      startFailed: true,
      columns: {
        status: 'exited',
        exitCode: -1,
        spawnFailure: (failure ?? sessionRunStatus.reasons['start-failed']).slice(0, 2000),
        // What the person reads (acceptance 16): the record shows the lifecycle failure.
        lifecycleFailure: JSON.stringify({
          revision: (row.lifecycle ?? NO_LIFECYCLE).revision,
          reason: failure ?? sessionRunStatus.reasons['start-failed'],
        }),
        selectedDriverId: null,
        boundDriverId: null,
        boundDriverCapabilities: null,
        agentStateJson: null,
        agentStateLive: false,
        stoppedAt: row.stoppedAt ?? input.now,
        stopReason: row.stopReason === 'oom' ? 'exited' : (row.stopReason ?? 'exited'),
      },
    }
  }
  if (succeeded) {
    const cwd = result.cwd
    return cwd && cwd !== row.cwd && !result.already ? { columns: { cwd } } : {}
  }
  if (!setup || setup.attachOnly || held || row.status !== 'starting') return {}
  if (await newerRunOpen(store, row.id)) return {}
  if (wish.replace) {
    if (setup.priorStatus !== 'live') return {}
    const status = result.oldStopped === true ? 'hibernated' : 'live'
    return { status, columns: { status } }
  }
  const prior = setup.priorStatus
  if (prior !== 'hibernated' && prior !== 'exited') return {}
  return { status: prior, columns: { status: prior } }
}

/** The end of a run, in the transaction that ended it. */
export async function endSessionRun(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  now: string = new Date().toISOString(),
): Promise<void> {
  const parsed = SessionRunCommandBody.safeParse(command.body)
  if (!parsed.success) return
  const body = parsed.data
  const sessionId = body.sessionId as SessionId
  const read = SessionRunCommandResult.safeParse(command.result)
  const result = read.success ? read.data : {}
  const { store } = ctx
  const failure = await failureOf(store, command, result)
  const writer = ctx.ledger.writes.system('sessions.lifecycle')
  const startFailed = await asSystemWrite(
    async () =>
      (
        await writer.commit({
          write: async (scope) =>
            await writeEnd(store, scope, { command, body, result, failure, now }),
        })
      ).result,
  )
  const f = followUps.get(store)
  if (!f) return
  afterCommit(async () => {
    try {
      await f.ended({ command, sessionId, body, result, failure, startFailed })
    } catch (error) {
      log.warn('the follow-up of a session run failed', {
        id: command.id,
        err: describeError(error),
      })
    }
  }, 'session-run.followUps')
}

/** The writes of {@link endSessionRun}; true when a first start ended as a failed start. */
async function writeEnd(
  store: SessionStore,
  scope: WriteScope,
  input: {
    readonly command: MachineCommandView
    readonly body: SessionRunCommandBody
    readonly result: SessionRunCommandResult
    readonly failure: string | undefined
    readonly now: string
  },
): Promise<boolean> {
  const { command, body, result, failure, now } = input
  const sessionId = body.sessionId as SessionId
  const row = await store.sessions.getSession(sessionId)
  const issueWrite: IssueWorktreeWrite | undefined =
    body.wish.issueWorktree ?? body.setup?.issueWorktree
  if (issueWrite) {
    const repoPath =
      body.wish.firstStart?.workFolder?.repoPath ?? body.setup?.workFolder?.repoPath ?? ''
    const end = worktreeEndOf(command, result, repoPath)
    await applyIssueWorktreeEnd(store, {
      command,
      write: issueWrite,
      end,
      otherOpenSessions: await otherOpenSessions(store, issueWrite.issueId, sessionId),
      now,
    })
    if (issueWrite.issueStart === true && end.kind !== 'unknown') {
      // The sessions that joined the task while its first start waited for the code (POD-9344).
      const { continueAfterIssueRun } = await import('./clone-start')
      await continueAfterIssueRun(
        store,
        scope,
        {
          id: sessionId,
          issueId: asIssueId(issueWrite.issueId),
          machineId: command.machineId,
        },
        command.id,
        end.kind === 'made'
          ? { worktreePath: end.path, repoPath: end.repoPath }
          : { failed: failure ?? "Couldn't start: the task's worktree was not made" },
        now,
      )
    }
  }
  if (!row || row.deletedAt) return false
  if (command.state === 'succeeded' && result.workFolder) {
    // An agent with a branch of its own (POD-9345): its checkout is where this run made it.
    const { path, branch, commit } = result.workFolder
    const repoPath =
      body.wish.firstStart?.workFolder?.repoPath ?? body.setup?.workFolder?.repoPath ?? ''
    const { agentCheckoutMade } = await import('../cloud/agent-branches')
    await agentCheckoutMade(store, sessionId, {
      machineId: command.machineId,
      repoPath,
      path,
      branch,
      commit,
    })
  }
  await settlePlacedMove(store, scope, row, command, body)
  // The first run of a session kept on a move's target that ends well used the move's binding
  // (POD-8072): the column clears, only for that move (an older run never clears a newer one).
  const adopted = body.wish.adoptedBinding
  if (command.state === 'succeeded' && adopted?.role === 'target' && row.adoptMoveId) {
    if (row.adoptMoveId === adopted.transferId) {
      await store.sessions.updateColumns(
        scope,
        sessionId,
        { adoptMoveId: null },
        { adoptMoveId: adopted.transferId },
      )
    }
  }
  if (
    command.state === 'failed' &&
    result.step === 'work-folder' &&
    result.reason === 'missing-branch' &&
    result.held !== true &&
    row.status === 'starting' &&
    !(await newerRunOpen(store, sessionId))
  ) {
    // THE BRANCH IS ON THE ISSUE'S OTHER MACHINE (POD-8071): one transfer brings it, and its end
    // creates one second run; the row stays `starting` and waits on the transfer. Loaded when
    // first needed: the transfer's module brings the session start's with it.
    const { startResumeTransfer } = await import('../issues/branch-transfer')
    const commit = result.detail?.commit
    if (
      await startResumeTransfer(store, scope, { command, body, row, ...(commit ? { commit } : {}) })
    ) {
      return false
    }
  }
  const end = await sessionEnd(store, { row, command, body, result, failure, now })
  let status = row.status
  if (end.columns) {
    const written = await store.sessions.updateColumns(scope, sessionId, end.columns, {
      machineId: command.machineId,
      ...(end.status !== undefined ? { status: 'starting' as const } : {}),
    })
    if (written.kind === 'updated') status = written.row.status
    const taken = body.setup?.spawn.observationGeneration
    if (written.kind === 'updated' && end.status === 'live' && taken !== undefined) {
      // The restart touched nothing: the old process runs on under the generation before.
      await store.observationCheckpoints.returnGeneration(sessionId, taken)
    }
  }
  if (end.startFailed === true && status === 'exited') {
    // The failed start's exit, as a `start-failed` report records it.
    await store.events.appendEvent({
      ts: now,
      kind: 'session.exited',
      subject: sessionId,
      payload: { code: -1, ...(row.spawnedBy ? { spawnedBy: row.spawnedBy } : {}) },
    })
    // The bot that started the task hears that its agent never ran (POD-9406).
    await scheduleAssistantAlert(store, sessionId, undefined, {
      status: 'exited',
      exitCode: -1,
      stoppedAt: now,
    })
  }
  // A move launches without another lifecycle edit. Once its target actually
  // starts, a settled failure to start on the old machine no longer applies.
  const lifecycle = row.lifecycle
  if (
    adopted?.role === 'target' &&
    command.state === 'succeeded' &&
    lifecycle?.failure &&
    (lifecycle.desired === null || lifecycle.desired === 'running') &&
    lifecycle.observedRevision === lifecycle.revision
  ) {
    await store.sessions.updateColumns(
      scope,
      sessionId,
      { lifecycleFailure: null },
      { machineId: command.machineId, revision: lifecycle.revision },
    )
  } else {
    await acknowledge(store, scope, row, status, failure, body.wish.revision)
  }
  if (status !== 'starting' && status !== 'live') {
    // The run did not leave the session running: a closed issue's worktree it was asked for may
    // be unused again (POD-7674). Asked here, after the row is as the end leaves it.
    // Loaded when first needed: this file is imported at module load by every role
    // (`ledger-composition.ts`), and the free's module brings the issue commands with it.
    const { freeWorktreesAfterSessionGone } = await import('../issues/worktree-free-command')
    await freeWorktreesAfterSessionGone(store, { machineId: command.machineId, cwd: row.cwd })
  }
  return end.startFailed === true && status === 'exited'
}

/**
 * A succeeded run placed the login switch its plan carried (POD-8118). The column, WHERE it
 * still holds what this end read:
 * - the move the run carried: cleared;
 * - a switch saved during the run, from the same account: the conversation is now under the
 *   account the run placed it for, so the switch moves on from there (cleared when that is
 *   where it goes);
 * - anything else (no move, a row moved to another machine): left as it is.
 */
async function settlePlacedMove(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  command: MachineCommandView,
  body: SessionRunCommandBody,
): Promise<void> {
  if (command.state !== 'succeeded') return
  const plan = body.setup?.conversation
  if (plan?.fromAccount === undefined) return
  const stored = row.pendingConversationMoveJson
  const saved = parseConversationMove(stored)
  if (stored === undefined || saved === undefined || saved.fromAccount !== plan.fromAccount) return
  const carried = conversationMoveJson({
    fromAccount: plan.fromAccount,
    toAccount: plan.account,
    ...(plan.modelProvider !== undefined ? { modelProvider: plan.modelProvider } : {}),
  })
  const next =
    stored === carried
      ? null
      : await planConversationMove(
          store,
          plan.agentKind,
          plan.account,
          credentialOfAccount(saved.toAccount),
        )
  await store.sessions.updateColumns(
    scope,
    row.id,
    { pendingConversationMoveJson: next === null ? null : conversationMoveJson(next) },
    { pendingConversationMoveJson: stored, machineId: command.machineId },
  )
}

/**
 * Acknowledge the desired-state revision the run served (`acknowledgeIfPending`): only a
 * `running` wish not yet observed, and only while the row is still at that revision. A failure
 * is recorded when the session is not running.
 *
 * A RUN THE CONTROLLER ASKED FOR SERVES ITS OWN REVISION (`wish.revision`, POD-8667). One that
 * ends after newer wishes (a stop cancelled it, then a resume came while it was still open)
 * acknowledges nothing: the newer `running` wish was not acted on yet, and the controller's pass
 * after this end (`SessionRun.followUp`) acts on it. Other runs (a first start, a queued
 * message's wake) name no revision and serve the row's pending one.
 */
async function acknowledge(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  status: SessionRow['status'],
  failure: string | undefined,
  served: number | undefined,
): Promise<void> {
  const lifecycle = row.lifecycle
  if (lifecycle?.desired !== 'running') return
  if (lifecycle.revision <= lifecycle.observedRevision) return
  if (served !== undefined && served !== lifecycle.revision) return
  const reason = status === 'live' ? undefined : failure
  await store.sessions.updateColumns(
    scope,
    row.id,
    {
      observedRevision: lifecycle.revision,
      lifecycleFailure:
        reason === undefined ? null : JSON.stringify({ revision: lifecycle.revision, reason }),
    },
    { revision: lifecycle.revision },
  )
}

/** Whether a failed restart was refused because a turn was running. */
export const isInTurnRefusal = (command: MachineCommandView): boolean =>
  command.state === 'failed' && command.reason === SESSION_RUN_IN_TURN
