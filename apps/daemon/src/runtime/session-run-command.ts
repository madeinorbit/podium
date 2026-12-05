/**
 * MAKING A PARKED SESSION RUN AGAIN IS ONE MACHINE COMMAND (POD-7680 part A; ADR 15 D2, D4, D5).
 *
 * The server hands over a `session.run` command: the wish it was created with and the setup it
 * added at the hand-over (every `spawn` field but the secret and the instructions, the
 * credential's name, the work-folder and conversation plans). This daemon runs every step and
 * reports one result:
 *
 *   a. the work folder: the issue's worktree on its branch, or a `resume/<branch>` from the
 *      plan's start points when the branch is gone;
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
 * switch's conversation (`wish.move`) must be placed: a failure ends the command. Every result
 * from the stop on says `oldStopped: true`.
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
import { createLogger } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import type { RepoOp } from '@podium/protocol'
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
import type { ConversationPrepared, ConversationPrepareRequest } from '../homes/conversation'
import type {
  CommandCheckOutcome,
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import type { SpawnControl } from '../session-observers'

const log = createLogger('daemon:session-run')

export interface SessionRunCommandDeps {
  /** The session's held row, when this daemon holds it. */
  holding(
    sessionId: SessionId,
  ): { readonly state: string; readonly cwd: string; readonly bind?: HeldSessionBind } | undefined
  /**
   * Send the held row's bind again (POD-7956): the run found the session running here, and the
   * server makes a row live only on a bind. Absent in fixtures that need no frame.
   */
  restateBind?(sessionId: SessionId, bind: HeldSessionBind): void
  /** Hear each held session's bind or end. Returns the unsubscribe. */
  onOutcome(listener: (sessionId: SessionId, outcome: HeldOutcome) => void): () => void
  /** One Git operation on this machine. */
  repoOp(
    op: RepoOp,
    cwd: string,
    args?: Record<string, string>,
  ): Promise<{ ok: boolean; output: string }>
  /** Place a conversation for a resume in another home. */
  placeConversation(
    request: ConversationPrepareRequest & { sessionId: SessionId },
  ): Promise<ConversationPrepared>
  /** The server call for the start material; answered after a reconnect if the link drops. */
  startMaterial(
    request: { commandId: string; sessionId: SessionId; cwd: string },
    signal: AbortSignal,
  ): Promise<SessionStartMaterialMessage>
  /** Start the session's process: hold it, then launch. */
  start(msg: SpawnControl): void
  /** A restart's turn check: this daemon's own agent state says a turn runs (POD-7759). */
  inTurn(sessionId: SessionId): boolean
  /** Whether a process of the session runs now. */
  alive(sessionId: SessionId): Promise<boolean>
  /** Stop holding the session; nothing is reported for it. */
  release(sessionId: SessionId): void
  /** End the session's process; true once its end is confirmed (`endSessionProcess`). */
  endProcess(sessionId: SessionId, durableLabel: string | undefined): Promise<boolean>
  /** Whether the session's binding has recorded the transition `transitionId`. */
  sawTransition(sessionId: SessionId, transitionId: string): Promise<boolean>
}

type Result = SessionRunCommandResult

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

/** `git status --porcelain=v1 -b` opens with `## <branch>` (…`...<upstream>` when set). */
const statusBranch = (output: string): string | undefined =>
  output.split('\n')[0]?.match(/^## ([^.\s]\S*?)(?:\.\.\..*)?$/)?.[1]

const missingReference = (output: string, ref: string): boolean =>
  output.split(/\r?\n/u).includes(`fatal: invalid reference: ${ref}`)

const missingFolder = (output: string): boolean =>
  /cannot change to .*: no such file or directory/i.test(output) || /ENOENT/.test(output)

type WorkFolder = NonNullable<SessionRunSetup['workFolder']>
type WorkFolderOutcome =
  | { ok: true; folder: NonNullable<Result['workFolder']> }
  | { ok: false; reason: string }

/** Step a: the issue's worktree, made on this machine without asking the server. */
export async function makeWorkFolder(
  deps: Pick<SessionRunCommandDeps, 'repoOp'>,
  plan: WorkFolder,
): Promise<WorkFolderOutcome> {
  // A checkout already there is used as it is (as the old wake's `ensureWorktree` did).
  const st = await deps.repoOp('status', plan.path)
  if (st.ok) {
    return {
      ok: true,
      folder: { path: plan.path, branch: statusBranch(st.output) ?? plan.branch, created: false },
    }
  }
  if (!missingFolder(st.output))
    return { ok: false, reason: `cannot inspect worktree: ${st.output}` }
  const adopt = async (
    res: { ok: boolean; output: string },
    path: string,
    branch: string,
  ): Promise<boolean> => {
    // `already exists` is not a failure when what exists is this worktree on this branch.
    if (res.ok || !/already exists/i.test(res.output)) return false
    const there = await deps.repoOp('status', path)
    return there.ok && statusBranch(there.output) === branch
  }
  const attached = await deps.repoOp('worktreeAddExisting', plan.repoPath, {
    path: plan.path,
    branch: plan.branch,
  })
  if (attached.ok || (await adopt(attached, plan.path, plan.branch))) {
    return { ok: true, folder: { path: plan.path, branch: plan.branch, created: attached.ok } }
  }
  if (!missingReference(attached.output, plan.branch)) {
    return { ok: false, reason: `worktree recreate failed: ${attached.output}` }
  }
  // THE BRANCH IS GONE: a new branch from the first start point that exists. A branch of that
  // name left by an earlier attempt is attached instead.
  const { fallback } = plan
  let last = attached
  for (const startPoint of fallback.startPoints) {
    let res = await deps.repoOp('worktreeAdd', plan.repoPath, {
      path: fallback.path,
      branch: fallback.branch,
      startPoint,
    })
    if (!res.ok && res.output.includes(`a branch named '${fallback.branch}' already exists`)) {
      res = await deps.repoOp('worktreeAddExisting', plan.repoPath, {
        path: fallback.path,
        branch: fallback.branch,
      })
    }
    if (res.ok || (await adopt(res, fallback.path, fallback.branch))) {
      return {
        ok: true,
        folder: {
          path: fallback.path,
          branch: fallback.branch,
          created: res.ok,
          requestedBranch: plan.branch,
          fallbackReason: `Branch '${plan.branch}' was unavailable`,
        },
      }
    }
    last = res
    if (!missingReference(res.output, startPoint)) break
  }
  return {
    ok: false,
    reason: `worktree recreate failed: ${attached.output}\nCould not use ${fallback.branch}: ${last.output}`,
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
  if (restart) {
    const refused = await stopOld(deps, sessionId, setup.spawn.durableLabel, context)
    if (refused) return refused
    result.oldStopped = true
  } else {
    const held = deps.holding(sessionId)
    if (held) return await alreadyHeld(deps, sessionId, held)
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
    if (!made.ok) return failedAt('work-folder', made.reason, result)
    result.workFolder = made.folder
    cwd = made.folder.path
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
    } else if (body.wish.move) {
      // A SWITCH'S CONVERSATION MUST BE PLACED (POD-7759): the server hands off instead.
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
    material = await deps.startMaterial({ commandId: context.commandId, sessionId, cwd }, signal)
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
    ...(first?.initialPrompt ? { initialPrompt: first.initialPrompt } : {}),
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
  return {
    schema: SessionRunCommandBody,
    run: async (body, context) => await runSessionRun(deps, body, context),
    onRestart: {
      check: async (body, context): Promise<CommandCheckOutcome> => {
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
        // The daemon's own recovery picks a held session up: its outcome is the run's.
        if (held) return await alreadyHeld(deps, sessionId, held)
        return await runSessionRun(deps, body, context)
      },
    },
  }
}
