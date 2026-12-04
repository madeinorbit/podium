/**
 * A PARK THE SERVER STORED IS ONE MACHINE COMMAND (POD-7756; ADR 15 D4, D5).
 *
 * When the server parks a session (an archive, a person's click, a stop, a closed issue, a freed
 * worktree) it writes the row and stores one `session.park` command naming the session and its
 * durable label. The command waits for an offline machine. Here the daemon does what the `kill`
 * frame did: it stops holding the session, so nothing is reported for it, and ends its process
 * with the routine its own hibernation uses (`hibernation/end-process.ts`, POD-7681). The result
 * says whether a process was running when the command started.
 *
 * - A session with no process and no held row is a success: there is nothing to end.
 * - An end that is not confirmed fails the command with a reason; the server logs it. Nothing on
 *   either side retries on a timer.
 * - A cancel (the server woke the session before the command started) stops it before anything
 *   is ended. Once the end has begun it runs to its end.
 *
 * AN ACCESS STOP (POD-7880) is a park whose body has a `stop` part: the person the session runs
 * for left, or its credential was withdrawn. Without `afterTurn` it runs as above, its turn cut.
 * With `afterTurn` this daemon, which owns the turn marker, names the turn running when the
 * command starts and waits on its own agent state until that turn has ended, the session's
 * process is gone, or `afterTurn.by` has passed, whichever is first; then it ends the process as
 * above. A queued send that starts a later turn does not hold the wait open: the named turn's end
 * ends it. A cancel while it waits (the person was enabled again) ends it `cancelled` and leaves
 * the process alone.
 *
 * AFTER A DAEMON RESTART the command runs again (`onRestart: repeat`): releasing a row that is
 * gone changes nothing, and ending a process that is gone succeeds. A repeated access stop judges
 * the turn again from the state of that moment, and one past `by` ends the process at once.
 */
import { createLogger } from '@podium/logger'
import { type AgentRuntimeState, asSessionId, type SessionId } from '@podium/model'
import {
  SessionParkCommandBody,
  type SessionParkCommandResult,
  type SessionStopWait,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'

const log = createLogger('daemon:session-park')

export interface SessionParkCommandDeps {
  /** The daemon holds a row for the session (`HeldSessions`). */
  holds(sessionId: SessionId): boolean
  /** Stop holding the session; nothing is reported for it. */
  release(sessionId: SessionId): void
  /** Whether a process of the session runs now. */
  alive(sessionId: SessionId): Promise<boolean>
  /** End the session's process; true once its end is confirmed (`endSessionProcess`). */
  endProcess(sessionId: SessionId, durableLabel: string): Promise<boolean>
  /** This daemon's stored agent state of the session (an access stop's turn). */
  state?(sessionId: SessionId): AgentRuntimeState | undefined
  /** Hear every change of a stored agent state. Returns the unsubscribe. */
  onStateChange?(listener: (sessionId: SessionId, state: AgentRuntimeState) => void): () => void
  /** How often a wait checks that the process is still there. */
  processCheckMs?: number
  now?(): number
}

/** How often an access stop's wait checks that the session's process is still there. */
export const SESSION_STOP_PROCESS_CHECK_MS = 1_000

const result = (wasRunning: boolean, waited?: SessionStopWait): SessionParkCommandResult => ({
  wasRunning,
  ...(waited ? { waited } : {}),
})

/**
 * The turn has ended, by this daemon's state: the agent is not working or compacting (waiting on
 * a person counts as between turns, as the server's stop always judged it), or a later turn
 * than `turn` began. A session with no state has no turn to wait for.
 */
const turnEnded = (state: AgentRuntimeState | undefined, turn: string | undefined): boolean => {
  if (state === undefined) return true
  if (state.phase !== 'working' && state.phase !== 'compacting') return true
  return turn !== undefined && state.turnStartedAt !== undefined && state.turnStartedAt !== turn
}

export function sessionParkCommand(
  deps: SessionParkCommandDeps,
): CommandKindDefinition<SessionParkCommandBody> {
  const run = async (
    body: SessionParkCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const sessionId = asSessionId(body.sessionId)
    const afterTurn = body.stop?.afterTurn
    let waited: SessionStopWait | undefined
    if (afterTurn) {
      const wait = await waitForTurnEnd(sessionId, afterTurn.by, context)
      if (wait === 'cancelled') return { state: 'cancelled' }
      waited = wait
    }
    const held = deps.holds(sessionId)
    const wasRunning = await deps.alive(sessionId).catch(() => false)
    if (context.signal.aborted) return { state: 'cancelled' }
    deps.release(sessionId)
    const ended = await deps.endProcess(sessionId, body.durableLabel).catch((err: unknown) => {
      log.warn('could not end the process of a parked session', { sessionId, err })
      return false
    })
    if (ended || (!wasRunning && !held)) {
      return { state: 'succeeded', result: result(wasRunning, waited) }
    }
    return {
      state: 'failed',
      reason: 'the session’s process did not confirm its end',
      result: result(wasRunning, waited),
    }
  }

  /**
   * Wait for the turn running now to end, or until `by`: `undefined` when no turn ran, so nothing
   * was waited for. The wait ends early when the process is gone (`turn-end`: nothing runs).
   */
  const waitForTurnEnd = async (
    sessionId: SessionId,
    by: string,
    context: CommandRunContext,
  ): Promise<SessionStopWait | 'cancelled' | undefined> => {
    const state = deps.state
    if (!state) return undefined
    const before = state(sessionId)
    if (turnEnded(before, undefined)) return undefined
    const turn = before?.turnStartedAt
    const now = deps.now ?? Date.now
    const deadline = Date.parse(by)
    const leftMs = Number.isFinite(deadline) ? deadline - now() : 0
    if (leftMs <= 0) return 'deadline'
    return await new Promise<SessionStopWait | 'cancelled'>((resolve) => {
      let done = false
      const finish = (outcome: SessionStopWait | 'cancelled') => {
        if (done) return
        done = true
        off()
        clearInterval(tick)
        clearTimeout(timer)
        context.signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const check = () => {
        try {
          if (turnEnded(state(sessionId), turn)) finish('turn-end')
        } catch (err) {
          // A read that failed answers nothing; the next check or the deadline will.
          log.warn('could not read whether a stopping session’s turn ended', { sessionId, err })
        }
      }
      const checkProcess = () => {
        check()
        if (done) return
        void deps.alive(sessionId).then(
          (alive) => {
            if (!alive) finish('turn-end')
          },
          () => undefined,
        )
      }
      // Listen before the first check, so an end stored in between is not missed.
      const off =
        deps.onStateChange?.((changed) => {
          if (changed === sessionId) check()
        }) ?? (() => undefined)
      const onAbort = () => finish('cancelled')
      const tick = setInterval(checkProcess, deps.processCheckMs ?? SESSION_STOP_PROCESS_CHECK_MS)
      tick.unref?.()
      const timer = setTimeout(() => {
        log.info('a stopping session’s turn ran past its deadline; the turn is cut', { sessionId })
        finish('deadline')
      }, leftMs)
      timer.unref?.()
      context.signal.addEventListener('abort', onAbort, { once: true })
      if (context.signal.aborted) onAbort()
      check()
    })
  }

  return { schema: SessionParkCommandBody, onRestart: 'repeat', run }
}
