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
 * AFTER A DAEMON RESTART the command runs again (`onRestart: repeat`): releasing a row that is
 * gone changes nothing, and ending a process that is gone succeeds.
 */
import { createLogger } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import { SessionParkCommandBody, type SessionParkCommandResult } from '@podium/protocol/daemon'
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
}

const result = (wasRunning: boolean): SessionParkCommandResult => ({ wasRunning })

export function sessionParkCommand(
  deps: SessionParkCommandDeps,
): CommandKindDefinition<SessionParkCommandBody> {
  const run = async (
    body: SessionParkCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const sessionId = asSessionId(body.sessionId)
    const held = deps.holds(sessionId)
    const wasRunning = await deps.alive(sessionId).catch(() => false)
    if (context.signal.aborted) return { state: 'cancelled' }
    deps.release(sessionId)
    const ended = await deps.endProcess(sessionId, body.durableLabel).catch((err: unknown) => {
      log.warn('could not end the process of a parked session', { sessionId, err })
      return false
    })
    if (ended || (!wasRunning && !held)) return { state: 'succeeded', result: result(wasRunning) }
    return {
      state: 'failed',
      reason: 'the session’s process did not confirm its end',
      result: result(wasRunning),
    }
  }

  return { schema: SessionParkCommandBody, onRestart: 'repeat', run }
}
