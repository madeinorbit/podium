/**
 * MAKING A PARKED SESSION RUN AGAIN IS ONE MACHINE COMMAND (POD-7680 part A; ADR 15 D2, D4, D5).
 *
 * The server hands over a `session.run` command: the wish it was created with and the setup it
 * added at the hand-over (every `spawn` field but the secret and the instructions, the
 * credential's name, the work-folder and conversation plans). This daemon runs every step and
 * reports one result:
 *
 *   a. the work folder: the issue's worktree on its branch, or a `resume/<branch>` from the
 *      plan's start points when the branch is gone, made or adopted by the one work-folder
 *      function under the repository's lock (`./work-folder.ts`, POD-8176). A folder that is a
 *      worktree on another branch is `path-in-use` and is never adopted; a failure names its
 *      `reason` in the result. A first start's plan (`wish.firstStart.workFolder`, POD-8068) is
 *      the issue's planned worktree, which the server wrote with the start without touching git;
 *      its branch is made from the plan's start point when the plan says `create`;
 *   b. the conversation, placed where a resume in the credential's home finds it (a failure is
 *      reported and the start goes on, as before: the harness then says what it cannot find);
 *   c. the start material, fetched by one server call: the secret and the instructions, which
 *      never enter a command;
 *   d. the process start, guarded against a second process: a session this daemon holds is not
 *      started again, and the result says `already`;
 *   e. the wait for the session's bind or its end.
 *
 * A FIRST START (POD-7758) is the same command: its setup has no work-folder plan, and a
 * conversation plan only for a session made for a conversation no row held, so it goes straight
 * to the start material and the process start, which adds the wish's first prompt and a sign-in
 * pane's harness.
 *
 * A RESTART (POD-7759, `wish.replace`) runs a stop before step a. A session this daemon holds
 * with a running process whose own agent state says a turn runs ends the command `failed` with
 * `in-turn`, touching nothing: the server waits for the turn's end and asks again. Otherwise the
 * old process is stopped as a park stops it (let go of the held session, so its exit is not
 * reported as the session's end, then end the process); none running is nothing to stop. A
 * switched session's conversation (a plan that names `fromAccount`, POD-8118) must be placed: a
 * failure ends the command. Every result from the stop on says `oldStopped: true`.
 *
 * A CONVERSATION THAT IS GONE (POD-9290): Claude Code deletes a transcript some weeks after its
 * last write. A start or restart that would resume it ends `failed` at `conversation` before
 * anything is done, with the harness's words for a person. A restart then leaves the old process
 * running (`oldStopped: false`): it may be all that still knows the conversation.
 *
 * A cancel before the process start ends the command `cancelled`; after it, the start's outcome
 * is reported (the newer wish acts on the session the start leaves). A restart honours a cancel
 * only before its stop: once the old process is gone the new one is started, and the newer wish
 * acts on it.
 *
 * AFTER A DAEMON RESTART (`{ check }`): a session this daemon holds is being recovered by the
 * daemon's own recovery, and the check waits for that recovery's outcome; one it does not hold
 * runs the command from the top. Never `unknown`. A restart first asks the session's binding
 * whether it has seen this command's start (its transition): if not, the held process is the
 * OLD one and the command runs from the top, stop included.
 */
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createLogger } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import {
  type HeldSessionBind,
  SESSION_RUN_IN_TURN,
  type SessionEnd,
  SessionRunCommandBody,
  type SessionRunCommandResult,
  type SessionRunSetup,
  type SessionRunStep,
  type SessionStartMaterialMessage,
} from '@podium/protocol/daemon'
import type { HeldOutcome } from '../held-sessions'
import type {
  ConversationPrepared,
  ConversationRequest,
  ConversationSession,
} from '../homes/conversation'
import type {
  CommandCheckOutcome,
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import type { SpawnControl } from '../session-observers'
import { ensureWorkFolder, type WorkFolderOutcome, type WorkFolderPlan } from './work-folder'
import { workFolderPlanOf } from './worktree-ensure-command'

const log = createLogger('daemon:session-run')

export interface SessionRunCommandDeps {
  waitForSandboxSetup?(version: number, signal: AbortSignal): Promise<void>
  /** The session's held row, when this daemon holds it. */
  holding(
    sessionId: SessionId,
  ): { readonly state: string; readonly cwd: string; readonly bind?: HeldSessionBind } | undefined
  /**
   * Send the held row's bind again (POD-7956): the run found the session running here, and the
   * server makes a row live only on a bind. Absent in fixtures that need no frame.
   */
  restateBind?(sessionId: SessionId, bind: HeldSessionBind): void
  /**
   * Report the session's agent state again (POD-9448): the server set its copy to `unknown` when it
   * handed the run over, and the run left the process that ran before.
   */
  restateAgentState?(sessionId: SessionId): void
  /** Hear each held session's bind or end. Returns the unsubscribe. */
  onOutcome(listener: (sessionId: SessionId, outcome: HeldOutcome) => void): () => void
  /** Decide whether to retry a missing terminal before reporting a failed recovery. */
  onMissing(sessionId: SessionId, canRetry: (label: string) => Promise<boolean>): () => void
  /** The work-folder function (POD-8176); `ensureWorkFolder` on this machine's git by default. */
  ensureWorkFolder?(plan: WorkFolderPlan): Promise<WorkFolderOutcome>
  /** Place a conversation for a resume in another home. */
  placeConversation(
    request: ConversationRequest & { sessionId: SessionId },
  ): Promise<ConversationPrepared>
  /**
   * Why the session's conversation cannot be continued, in a person's words, when its file is in
   * no home on this machine; undefined when it can, or when the harness is left to say so.
   */
  conversationGone(session: ConversationSession): Promise<string | undefined>
  /** The server call for the start material; answered after a reconnect if the link drops. */
  startMaterial(
    request: { commandId: string; sessionId: SessionId; cwd: string },
    signal: AbortSignal,
  ): Promise<SessionStartMaterialMessage>
  /** The folder a start runs in: `cwd` when it exists, else the first fallback that does, else
   *  the home folder. Defaults to {@link startFolder}. */
  startFolder?(cwd: string, fallbacks: readonly string[]): Promise<string>
  /** Start the session's process: hold it, then launch. */
  start(msg: SpawnControl): void
  /** A restart's turn check: this daemon's own agent state says a turn runs (POD-7759). */
  inTurn(sessionId: SessionId): boolean
  /** Whether a process of the session runs now. */
  alive(sessionId: SessionId, durableLabel?: string): Promise<boolean>
  /** Stop holding the session; nothing is reported for it. */
  release(sessionId: SessionId): void
  /** End the session's process; true once its end is confirmed (`endSessionProcess`). */
  endProcess(sessionId: SessionId, durableLabel: string | undefined): Promise<boolean>
  /** Whether the session's binding has recorded the transition `transitionId`. */
  sawTransition(sessionId: SessionId, transitionId: string): Promise<boolean>
}

type Result = SessionRunCommandResult

const isFolder = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined))?.isDirectory() === true

/** Where a start runs (POD-8837): its folder, else the first fallback that exists, else home. */
export async function startFolder(cwd: string, fallbacks: readonly string[]): Promise<string> {
  if (await isFolder(cwd)) return cwd
  for (const folder of fallbacks) if (await isFolder(folder)) return folder
  return homedir()
}

const failedAt = (
  step: SessionRunStep,
  reason: string,
  result: Result = {},
): CommandRunOutcome => ({
  state: 'failed',
  reason: reason.slice(0, 2000) || `the ${step} step failed`,
  result: { ...result, step },
})

const cancelled = (step: SessionRunStep): CommandRunOutcome => ({
  state: 'cancelled',
  reason: `cancelled before the ${step} step`,
})

type WorkFolder = NonNullable<SessionRunSetup['workFolder']>
type WorkFolderStepOutcome =
  | { ok: true; folder: NonNullable<Result['workFolder']> }
  | Extract<WorkFolderOutcome, { ok: false }>

/**
 * Step a: the issue's worktree, made or adopted on this machine without asking the server, by
 * the one work-folder function (POD-8176). A folder that is a worktree on another branch is
 * `path-in-use`, never adopted. THE BRANCH IS GONE: a `resume/<branch>` from the first of the
 * plan's start points that exists (a branch of that name an earlier attempt left is attached).
 */
export async function makeWorkFolder(
  deps: Pick<SessionRunCommandDeps, 'ensureWorkFolder'>,
  plan: WorkFolder,
): Promise<WorkFolderStepOutcome> {
  const ensure = deps.ensureWorkFolder ?? ((p: WorkFolderPlan) => ensureWorkFolder(p))
  const asked = await ensure({
    issueId: plan.issueId,
    repoPath: plan.repoPath,
    path: plan.path,
    branch: plan.branch,
    mustExist: 'branch',
  })
  if (asked.ok) {
    return {
      ok: true,
      folder: {
        path: asked.workFolder,
        branch: asked.branch,
        created: asked.created,
        ...(asked.commit ? { commit: asked.commit } : {}),
      },
    }
  }
  if (asked.reason !== 'missing-branch') return asked
  const { fallback } = plan
  let last: Extract<WorkFolderOutcome, { ok: false }> | undefined
  for (const startPoint of fallback.startPoints) {
    const made = await ensure({
      issueId: plan.issueId,
      repoPath: plan.repoPath,
      path: fallback.path,
      branch: fallback.branch,
      create: { startPoint },
    })
    if (made.ok) {
      return {
        ok: true,
        folder: {
          path: made.workFolder,
          branch: made.branch,
          created: made.created,
          requestedBranch: plan.branch,
          fallbackReason: `Branch '${plan.branch}' was unavailable`,
        },
      }
    }
    if (made.reason !== 'missing-parent-branch') return made
    last = made
  }
  return {
    ok: false,
    reason: 'missing-parent-branch',
    message: `The branch ${plan.branch} does not exist, and none of its start points does`,
    detail: { ...last?.detail, branch: plan.branch, startPoints: [...fallback.startPoints] },
  }
}

/** Wait for a held session's bind or end; `undefined` when `signal` ends the wait first. */
function nextOutcome(
  deps: Pick<SessionRunCommandDeps, 'onOutcome' | 'holding'>,
  sessionId: SessionId,
  /** The session is held now: read its row once subscribed, in case it settled meanwhile. */
  heldNow: boolean,
  signal?: AbortSignal,
): Promise<HeldOutcome | undefined> {
  return new Promise((resolve) => {
    let done = false
    const finish = (outcome: HeldOutcome | undefined): void => {
      if (done) return
      done = true
      unsubscribe()
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = (): void => finish(undefined)
    const unsubscribe = deps.onOutcome((id, outcome) => {
      if (id === sessionId) finish(outcome)
    })
    signal?.addEventListener('abort', onAbort)
    if (!heldNow) return
    // Already settled between the caller's read and the subscription.
    const row = deps.holding(sessionId)
    if (!row) finish({ kind: 'released' })
    else if (row.state === 'running') finish({ kind: 'bound', cwd: row.cwd })
  })
}

/** What an outcome of a held session means for the run. */
function outcomeOf(outcome: HeldOutcome, result: Result): CommandRunOutcome {
  switch (outcome.kind) {
    case 'bound':
      return { state: 'succeeded', result: { ...result, cwd: outcome.cwd } }
    case 'released':
      return failedAt('bound', 'the session was stopped while it started', {
        ...result,
        held: true,
      })
    case 'ended': {
      const end = outcome.end
      return failedAt('bound', endReason(end), { ...result, held: true })
    }
  }
}

/** Why a held start ended before it was ready, in words for the result. */
function endReason(end: SessionEnd): string {
  switch (end.kind) {
    case 'exited':
      return `the session's process exited with code ${end.code} before it was ready`
    case 'start-failed':
      return end.message
    case 'recovery-failed':
      return end.reason
    case 'parked':
      return `the session was parked before it was ready (${end.because})`
    case 'retired':
      return `the session was retired before it was ready (${end.because})`
  }
}

/** The session already runs here, or is being started or recovered: report that one. */
async function alreadyHeld(
  deps: SessionRunCommandDeps,
  sessionId: SessionId,
  held: { readonly state: string; readonly cwd: string; readonly bind?: HeldSessionBind },
  extra: Result = {},
): Promise<CommandRunOutcome> {
  const result: Result = { ...extra, already: true }
  if (held.state === 'running') {
    // A WAKE THAT FINDS THE PROCESS RUNNING (POD-7956): the park it overtook was cancelled before
    // it ended anything, so the server's row reads `starting` over a process that runs. Nothing
    // binds again by itself; the held bind, restated, is what makes the row live.
    if (held.bind) deps.restateBind?.(sessionId, held.bind)
    return { state: 'succeeded', result: { ...result, cwd: held.cwd } }
  }
  const outcome = await nextOutcome(deps, sessionId, true)
  return outcomeOf(outcome ?? { kind: 'released' }, result)
}

/**
 * A held session whose terminal this daemon still looks for: what its recovery found, or `lost`
 * when there is provably none, neither a terminal nor a process.
 */
async function recovered(
  deps: SessionRunCommandDeps,
  sessionId: SessionId,
  firstStart?: { transitionId: string | undefined },
): Promise<CommandRunOutcome | 'lost'> {
  const unsubscribe = deps.onMissing(sessionId, async (label) => {
    if (await deps.alive(sessionId, label).catch(() => true)) return false
    // A first start the binding already saw may have delivered its prompt.
    if (!firstStart) return true
    return (
      firstStart.transitionId !== undefined &&
      !(await deps.sawTransition(sessionId, firstStart.transitionId).catch(() => true))
    )
  })
  try {
    const outcome = await nextOutcome(deps, sessionId, true)
    if (outcome?.kind === 'released' && outcome.retry) return 'lost'
    return outcomeOf(outcome ?? { kind: 'released' }, { already: true })
  } finally {
    unsubscribe()
  }
}

/**
 * A RESTART'S STOP (POD-7759): refuse while a turn runs, else stop the old process the way a park
 * does. `undefined`: the old process is gone (or none ran) and the run goes on.
 */
async function stopOld(
  deps: SessionRunCommandDeps,
  sessionId: SessionId,
  durableLabel: string | undefined,
  context: CommandRunContext,
): Promise<CommandRunOutcome | undefined> {
  if (context.signal.aborted) return cancelled('stop')
  const held = deps.holding(sessionId)
  if (held?.state === 'running' && deps.inTurn(sessionId)) {
    return failedAt('stop', SESSION_RUN_IN_TURN, { oldStopped: false })
  }
  const alive = await deps.alive(sessionId).catch(() => false)
  if (!held && !alive) return undefined
  if (context.signal.aborted) return cancelled('stop')
  // From here on the old process is let go of: every result says so.
  deps.release(sessionId)
  const ended = await deps.endProcess(sessionId, durableLabel).catch((err: unknown) => {
    log.warn('could not end the old process of a restarted session', { sessionId, err })
    return false
  })
  if (ended) return undefined
  return failedAt('stop', 'the old process did not confirm its end', { oldStopped: true })
}

export async function runSessionRun(
  deps: SessionRunCommandDeps,
  body: SessionRunCommandBody,
  context: CommandRunContext,
): Promise<CommandRunOutcome> {
  const sessionId = asSessionId(body.sessionId)
  const setup = body.setup
  if (!setup) return failedAt('start', 'the run command carries no setup')
  const restart = body.wish.replace === true && !setup.attachOnly
  const result: Result = {}
  if (!restart) {
    const held = deps.holding(sessionId)
    if (
      held?.state === 'recovering' &&
      !setup.attachOnly &&
      !setup.spawn.resume &&
      !body.wish.firstStart
    ) {
      // A wake can meet the daemon still looking for a terminal lost in
      // sleep. Continue only on a full, fresh launch and proven process loss.
      const found = await recovered(deps, sessionId)
      if (found !== 'lost') return found
    } else if (held) return await alreadyHeld(deps, sessionId, held)
  }
  const { agentKind, resume } = setup.spawn
  if (resume && !setup.attachOnly) {
    // A look that failed proves nothing: the start goes on, and the harness says what it finds.
    const gone = await deps
      .conversationGone({ sessionId, agentKind, cwd: setup.spawn.cwd, resume })
      .catch((err: unknown) => {
        log.warn('could not look for the conversation of a start', { sessionId, err })
        return undefined
      })
    if (gone !== undefined) {
      log.warn('not starting a session: its conversation is gone', { sessionId, restart })
      if (!restart) return failedAt('conversation', gone)
      // What the server makes of it depends on whether a process is left to protect.
      const runs =
        deps.holding(sessionId) !== undefined || (await deps.alive(sessionId).catch(() => true))
      return failedAt('conversation', gone, { oldStopped: !runs })
    }
  }
  if (restart) {
    const refused = await stopOld(deps, sessionId, setup.spawn.durableLabel, context)
    if (refused) return refused
    result.oldStopped = true
  }
  if (setup.attachOnly) {
    return failedAt('start', 'this machine does not run the session')
  }
  // A restart's old process is gone: a cancel from here on no longer stops the start.
  const aborted = (): boolean => !restart && context.signal.aborted
  const signal = restart ? new AbortController().signal : context.signal
  // a. THE WORK FOLDER
  let cwd = setup.spawn.cwd
  if (setup.workFolder) {
    if (aborted()) return cancelled('work-folder')
    const made = await makeWorkFolder(deps, setup.workFolder)
    if (!made.ok) {
      return failedAt('work-folder', made.message, {
        ...result,
        reason: made.reason,
        detail: made.detail,
      })
    }
    result.workFolder = made.folder
    cwd = made.folder.path
  } else if (body.wish.firstStart?.workFolder) {
    // A FIRST START IN AN ISSUE'S PLANNED WORKTREE (POD-8068): the server wrote the plan with the
    // start and never touched git; the folder is made or adopted here, the first step of the run.
    if (aborted()) return cancelled('work-folder')
    const ensure = deps.ensureWorkFolder ?? ((p: WorkFolderPlan) => ensureWorkFolder(p))
    const made = await ensure(workFolderPlanOf(body.wish.firstStart.workFolder))
    if (!made.ok) {
      return failedAt('work-folder', made.message, {
        ...result,
        reason: made.reason,
        detail: made.detail,
      })
    }
    result.workFolder = {
      path: made.workFolder,
      branch: made.branch,
      created: made.created,
      ...(made.commit ? { commit: made.commit } : {}),
    }
    cwd = made.workFolder
  }
  // A FOLDER THAT IS GONE (POD-8837): a session always runs again, in the first fallback that
  // exists, else in the home folder. The run's `cwd` names it, and the row keeps it.
  const folder = await (deps.startFolder ?? startFolder)(cwd, setup.fallbackFolders ?? [])
  if (folder !== cwd) {
    log.warn('the session folder is gone; starting it elsewhere', { sessionId, gone: cwd, folder })
    cwd = folder
  }
  // b. THE CONVERSATION
  if (setup.conversation) {
    if (aborted()) return cancelled('conversation')
    const placed = await deps.placeConversation({ ...setup.conversation, sessionId, cwd }).catch(
      (error: unknown): ConversationPrepared => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    if (placed.ok) {
      result.conversation = { placed: placed.placed, droppedReasoning: placed.droppedReasoning }
    } else if (body.wish.replace && setup.conversation.fromAccount !== undefined) {
      // A SWITCHED SESSION'S RESTART MUST PLACE ITS CONVERSATION (POD-7759, POD-8118): the server
      // hands off instead. A wake goes on, as a plain resume does.
      result.conversation = { error: placed.error.slice(0, 500) }
      return failedAt(
        'conversation',
        `its conversation could not be placed: ${placed.error}`,
        result,
      )
    } else {
      log.warn('the conversation was not placed before a resume', {
        sessionId,
        error: placed.error,
      })
      result.conversation = { error: placed.error.slice(0, 500) }
    }
  }
  // c. THE START MATERIAL
  if (aborted()) return cancelled('start-material')
  let material: SessionStartMaterialMessage
  try {
    if (setup.sandboxSetupVersion)
      await deps.waitForSandboxSetup?.(setup.sandboxSetupVersion, signal)
    // Resume runs in a separate partition, including when a provider stopped
    // the machine in the middle of this run. Re-request only while it is open.
    do {
      material = await deps.startMaterial({ commandId: context.commandId, sessionId, cwd }, signal)
      if (material.projectResumePending) await delay(350, undefined, { signal })
    } while (material.projectResumePending)
  } catch (error) {
    if (aborted()) return cancelled('start-material')
    return failedAt(
      'start-material',
      error instanceof Error ? error.message : String(error),
      result,
    )
  }
  if (!material.ok) {
    return failedAt('start-material', material.reason ?? 'the server refused the start', result)
  }
  if (aborted()) return cancelled('start')
  // d. THE PROCESS START, once: a session held meanwhile is the one reported.
  const again = deps.holding(sessionId)
  if (again) return await alreadyHeld(deps, sessionId, again, result)
  const outcome = nextOutcome(deps, sessionId, false)
  const first = body.wish.firstStart
  deps.start({
    type: 'spawn',
    ...setup.spawn,
    cwd,
    ...(first?.loginHarness ? { loginHarness: first.loginHarness } : {}),
    ...(first?.initialPrompt
      ? { initialPrompt: [material.setupNotice, first.initialPrompt].filter(Boolean).join('\n') }
      : {}),
    ...(material.projectEnv ? { env: material.projectEnv } : {}),
    ...(material.access ? { access: material.access } : {}),
    ...(material.instructions?.length ? { instructions: material.instructions } : {}),
    // Built by the server for this start (POD-7776); never stored here, never replayed.
    ...(material.toolMounts?.length ? { toolMounts: material.toolMounts } : {}),
  })
  // e. BOUND OR FAILED
  return outcomeOf((await outcome) ?? { kind: 'released' }, result)
}

/** The kind, over this daemon's sessions. */
export function sessionRunCommand(
  deps: SessionRunCommandDeps,
): CommandKindDefinition<SessionRunCommandBody> {
  const check = async (
    body: SessionRunCommandBody,
    context: CommandRunContext,
  ): Promise<CommandCheckOutcome> => {
    const sessionId = asSessionId(body.sessionId)
    // A RESTART (POD-7759): the held process is the new one only once the binding has seen
    // this command's start; before that it is the old one, and the command runs from the
    // top (a stop of nothing is nothing).
    const transitionId = body.setup?.spawn.binding?.transitionId
    if (body.wish.replace && body.setup && !body.setup.attachOnly) {
      const started =
        transitionId !== undefined &&
        (await deps.sawTransition(sessionId, transitionId).catch(() => false))
      if (!started) return await runSessionRun(deps, body, context)
      const held = deps.holding(sessionId)
      if (held) return await alreadyHeld(deps, sessionId, held, { oldStopped: true })
      return await runSessionRun(deps, body, context)
    }
    const held = deps.holding(sessionId)
    // startDaemon starts the command runner before recoverAll marks the previous
    // daemon's rows recovering. A row still marked starting is about to be recovered
    // too. Subscribe now so we see both a surviving terminal and a failed lookup.
    if (
      (held?.state === 'starting' || held?.state === 'recovering') &&
      body.setup &&
      !body.setup.attachOnly
    ) {
      const found = await recovered(
        deps,
        sessionId,
        body.wish.firstStart && (!body.setup.spawn.resume || body.wish.firstStart.initialPrompt)
          ? { transitionId }
          : undefined,
      )
      if (found !== 'lost') return found
      return await runSessionRun(deps, body, context)
    }
    if (held) return await alreadyHeld(deps, sessionId, held)
    return await runSessionRun(deps, body, context)
  }
  /** The end of a run: the session may still run in the process it had before. */
  const ended = <T extends CommandCheckOutcome>(body: SessionRunCommandBody, outcome: T): T => {
    const result = (outcome as { result?: Result }).result
    const sessionId = asSessionId(body.sessionId)
    if (
      (result?.already === true || result?.oldStopped === false) &&
      deps.holding(sessionId)?.state === 'running'
    )
      deps.restateAgentState?.(sessionId)
    return outcome
  }
  return {
    schema: SessionRunCommandBody,
    run: async (body, context) => ended(body, await runSessionRun(deps, body, context)),
    onRestart: { check: async (body, context) => ended(body, await check(body, context)) },
  }
}
