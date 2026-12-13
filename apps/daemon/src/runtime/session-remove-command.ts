/**
 * A DELETED SESSION'S END ON THIS MACHINE IS ONE MACHINE COMMAND (POD-8066).
 *
 * When the server deletes a session it writes the tombstone and stores one `session.remove`
 * command for the session's machine, in the same transaction. The command waits for an offline
 * machine. Here the daemon does every step itself and reports one result:
 *
 * - WITH `retire` (a standalone delete, which no restore undoes): what the binding-retire frame
 *   that this kind replaces did. It stops holding the session, ends its process, retires its
 *   binding and reaps the rest (`retireDeletedSession`).
 * - WITHOUT (an issue's delete, which a restore undoes): what the `kill` frame does. It stops
 *   holding the session and ends its process the way a park does; the binding stays, so a
 *   restored session can resume.
 *
 * A session with no process and no held row is a success: nothing was running (the park's
 * guard). An end that is not confirmed fails the command `process-not-ended`; one that does not
 * come within {@link SESSION_REMOVE_LIMIT_MS} fails it `still-running`. The server records the
 * failure; nothing retries on a timer.
 *
 * AFTER A DAEMON RESTART the command runs again (`onRestart: repeat`): ending a process that is
 * gone, releasing a row that is gone and retiring a retired binding change nothing, so a second
 * run, or a second delivery, ends the process at most once.
 */
import { createLogger } from '@podium/logger'
import { asSessionId, type SessionId } from '@podium/model'
import {
  SESSION_REMOVE_LIMIT_MS,
  SessionRemoveCommandBody,
  type SessionRemoveCommandResult,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'

const log = createLogger('daemon:session-remove')

export interface SessionRemoveCommandDeps {
  /** The daemon holds a row for the session (`HeldSessions`). */
  holds(sessionId: SessionId): boolean
  /** Stop holding the session; nothing is reported for it. */
  release(sessionId: SessionId): void
  /** Whether a process of the session runs now. */
  alive(sessionId: SessionId): Promise<boolean>
  /** End the session's process, keeping its binding; true once its end is confirmed. */
  endProcess(sessionId: SessionId, durableLabel: string | undefined): Promise<boolean>
  /** End the session's process and retire its binding (`retireDeletedSession`). */
  retire(
    sessionId: SessionId,
    durableLabel: string | undefined,
    retiredAt: string,
  ): Promise<{ ended: boolean; retired: boolean }>
  /** The wait for the process's end, in ms; {@link SESSION_REMOVE_LIMIT_MS} unless a test says. */
  limitMs?: number
}

/** The reasons a `session.remove` fails with. */
export const SESSION_REMOVE_FAILURES = ['process-not-ended', 'still-running'] as const

export function sessionRemoveCommand(
  deps: SessionRemoveCommandDeps,
): CommandKindDefinition<SessionRemoveCommandBody> {
  const run = async (
    body: SessionRemoveCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const sessionId = asSessionId(body.sessionId)
    const held = deps.holds(sessionId)
    const wasRunning = await deps.alive(sessionId).catch(() => false)
    if (context.signal.aborted) return { state: 'cancelled' }
    deps.release(sessionId)
    const ending = (async () => {
      if (body.retire) return await deps.retire(sessionId, body.durableLabel, body.retire.retiredAt)
      return { ended: await deps.endProcess(sessionId, body.durableLabel), retired: false }
    })().catch((err: unknown) => {
      log.warn('could not end the process of a deleted session', { sessionId, err })
      return { ended: false, retired: false }
    })
    const outcome = await withinLimit(ending, deps.limitMs ?? SESSION_REMOVE_LIMIT_MS)
    const result: SessionRemoveCommandResult = {
      wasRunning,
      retired: outcome === 'timed-out' ? false : outcome.retired,
    }
    if (outcome === 'timed-out') {
      log.warn('a deleted session’s process did not end in time', { sessionId })
      return { state: 'failed', reason: 'still-running', result }
    }
    if (outcome.ended || (!wasRunning && !held)) return { state: 'succeeded', result }
    return { state: 'failed', reason: 'process-not-ended', result }
  }

  return { schema: SessionRemoveCommandBody, onRestart: 'repeat', run }
}

/** `work`'s value, or `timed-out` once `ms` passed first. */
async function withinLimit<T>(work: Promise<T>, ms: number): Promise<T | 'timed-out'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, limit])
  } finally {
    clearTimeout(timer)
  }
}
