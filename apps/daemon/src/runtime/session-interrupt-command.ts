/**
 * STOPPING AN AGENT'S TURN IS ONE MACHINE COMMAND (POD-7675; ADR 15 D2, D5).
 *
 * The server hands over a `session.interrupt` command naming the session, the turn the person
 * saw (`turn`, the agent state's `turnStartedAt`) and how long to wait (`waitMs`). This daemon
 * owns the turn marker and the agent state, so it judges and waits here, and reports one result:
 *
 * - the named turn is already over: `already`, and nothing is sent to the agent, so a late or
 *   replayed stop never reaches the turn that runs now;
 * - otherwise the driver is asked to stop (`handle.interrupt()`), and the wait runs on this
 *   daemon's own agent state until that turn has ended or the session's process is gone:
 *   `stopped`;
 * - the driver refuses, or no driver holds the session: `refused`, with the driver's reason;
 * - the turn still runs when `waitMs` has passed: `deadline`.
 *
 * A stop that names no turn is for the turn running when it is asked: that turn is the one
 * waited for, so a queued send that starts the next turn does not hold the wait open.
 *
 * A SHELL has no turn and no driver (POD-8016): its stop is its abort key typed into its
 * terminal, which this daemon holds. Typed, the command succeeded (`stopped`); a shell with no
 * terminal here is `refused`. Nothing is waited for.
 *
 * AFTER A DAEMON RESTART the command runs again (`onRestart: repeat`). Asking again is harmless
 * because the turn is named: a named turn that ended meanwhile is `stopped` (the earlier run
 * asked for it), and no stop is sent to a later turn.
 */
import { type AgentSessionHandle, isDriverRefusal } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import { type AgentRuntimeState, asSessionId, hasTurnEnded, type SessionId } from '@podium/model'
import {
  SessionInterruptCommandBody,
  type SessionInterruptCommandResult,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'

const log = createLogger('daemon:session-interrupt')

/** How often the wait checks that the session's process is still there. */
export const SESSION_INTERRUPT_PROCESS_CHECK_MS = 500

export interface SessionInterruptCommandDeps {
  /** The driver handle holding the session; `undefined` once its process is gone. */
  handle(sessionId: SessionId): Pick<AgentSessionHandle, 'interrupt'> | undefined
  /** This daemon's stored agent state of the session. */
  state(sessionId: SessionId): AgentRuntimeState | undefined
  /** Hear every change of a stored agent state. Returns the unsubscribe. */
  onStateChange(listener: (sessionId: SessionId, state: AgentRuntimeState) => void): () => void
  /**
   * A shell's stop: type its abort key into its terminal. `typed`, or `no-terminal` when this
   * daemon holds none for it; `undefined` for a session that is not a shell.
   */
  shellAbort(sessionId: SessionId): Promise<'typed' | 'no-terminal' | undefined>
  processCheckMs?: number
}

const result = (ended: SessionInterruptCommandResult['ended']): SessionInterruptCommandResult => ({
  ended,
})

const ALREADY: CommandRunOutcome = { state: 'succeeded', result: result('already') }
const STOPPED: CommandRunOutcome = { state: 'succeeded', result: result('stopped') }
const refused = (reason: string): CommandRunOutcome => ({
  state: 'failed',
  reason,
  result: result('refused'),
})

/** The driver's own words for a refusal, as the chat composer prints them. */
function refusalReason(error: unknown): string {
  if (isDriverRefusal(error)) {
    const { reason, detail } = error.refusal
    return detail ? `${reason}: ${detail}` : reason
  }
  const message = error instanceof Error ? error.message : String(error)
  return message ? `not_running: ${message}` : 'not_running'
}

/** The turn has ended, by this daemon's state. A session with no state yet cannot say: no. */
const turnEnded = (state: AgentRuntimeState | undefined, turn: string | undefined): boolean =>
  state !== undefined && hasTurnEnded(state, turn)

export function sessionInterruptCommand(
  deps: SessionInterruptCommandDeps,
): CommandKindDefinition<SessionInterruptCommandBody> {
  const processCheckMs = deps.processCheckMs ?? SESSION_INTERRUPT_PROCESS_CHECK_MS

  const run = async (
    body: SessionInterruptCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    const sessionId = asSessionId(body.sessionId)
    const shell = await deps.shellAbort(sessionId)
    if (shell === 'typed') return STOPPED
    if (shell === 'no-terminal') return refused('not_running')
    const before = deps.state(sessionId)
    if (body.turn !== undefined && turnEnded(before, body.turn)) {
      // Over: nothing is sent. A repeat after a restart asked for it before the restart.
      return context.repeated ? STOPPED : ALREADY
    }
    // A stop that names no turn waits for the turn running now.
    const turn =
      body.turn ??
      (before !== undefined && !hasTurnEnded(before, undefined) ? before.turnStartedAt : undefined)
    if (context.repeated && body.turn === undefined && turnEnded(before, undefined)) return STOPPED

    // Listen BEFORE asking, so an end that is stored in between is not missed.
    let wake: () => void = () => undefined
    const off = deps.onStateChange((changed) => {
      if (changed === sessionId) wake()
    })
    try {
      const handle = deps.handle(sessionId)
      if (!handle) return refused('not_running')
      try {
        await handle.interrupt()
      } catch (error) {
        return refused(refusalReason(error))
      }
      return await new Promise<CommandRunOutcome>((resolve) => {
        let done = false
        const finish = (outcome: CommandRunOutcome) => {
          if (done) return
          done = true
          clearInterval(tick)
          clearTimeout(timer)
          context.signal.removeEventListener('abort', onAbort)
          wake = () => undefined
          resolve(outcome)
        }
        const check = () => {
          try {
            if (turnEnded(deps.state(sessionId), turn)) finish(STOPPED)
            else if (!deps.handle(sessionId)) finish(STOPPED)
          } catch (error) {
            // A state read that failed answers nothing; the next check or the deadline will.
            log.warn('could not read whether a stopped turn ended', { sessionId, err: error })
          }
        }
        const onAbort = () => finish({ state: 'cancelled' })
        const tick = setInterval(check, processCheckMs)
        tick.unref?.()
        const timer = setTimeout(() => {
          log.info('a stopped turn did not end within its wait', {
            sessionId,
            waitMs: body.waitMs,
          })
          finish({
            state: 'failed',
            reason: `The agent did not stop within ${Math.round(body.waitMs / 1000)} s.`,
            result: result('deadline'),
          })
        }, body.waitMs)
        timer.unref?.()
        wake = check
        context.signal.addEventListener('abort', onAbort, { once: true })
        if (context.signal.aborted) onAbort()
        check()
      })
    } finally {
      off()
    }
  }

  return { schema: SessionInterruptCommandBody, onRestart: 'repeat', run }
}
