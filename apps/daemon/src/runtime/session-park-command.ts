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
 * - A START WAITS FOR AN OPEN PARK: the server's wake cancels the park, but the cancel travels
 *   behind the wake's start, and a park the daemon already runs cannot be taken back. A `spawn`
 *   or `reattach` frame for the same session waits until every park of it received here has
 *   ended, run or cancelled ({@link OpenSessionParks}), so a park never ends the woken process. TEMPORARY: once the wake is a `session.run` command in the session's partition
 *   (POD-7680), the runner orders the two and this goes.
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
  /** Where a start of the same session finds this park while it runs. */
  readonly running?: OpenSessionParks
}

/** How often a waiting start looks again for a park that is received but not yet running. */
const OPEN_PARK_POLL_MS = 50

/**
 * The server's parks of each session that have not ended on this daemon: the one running now,
 * and any received and not yet started (`openReceived`, read from the command store). A start of
 * the same session waits for all of them to end ({@link afterOpenParks}).
 */
export class OpenSessionParks {
  private readonly running = new Map<SessionId, Promise<unknown>>()

  constructor(private readonly openReceived: (sessionId: SessionId) => boolean = () => false) {}

  /** Run `work` as the session's running park until it settles. */
  track<T>(sessionId: SessionId, work: () => Promise<T>): Promise<T> {
    const run = work()
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.running.set(sessionId, settled)
    void settled.then(() => {
      if (this.running.get(sessionId) === settled) this.running.delete(sessionId)
    })
    return run
  }

  /** Whether a park of the session has not ended: running now, or received and waiting. */
  has(sessionId: SessionId): boolean {
    return this.running.has(sessionId) || this.openReceived(sessionId)
  }

  /** Settles once no park of the session is open. Every open park ends: it runs or is cancelled. */
  async ended(sessionId: SessionId): Promise<void> {
    while (this.has(sessionId)) {
      await (this.running.get(sessionId) ??
        new Promise((resolve) => setTimeout(resolve, OPEN_PARK_POLL_MS)))
    }
  }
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
    return deps.running
      ? await deps.running.track(sessionId, () => park(sessionId, body, context))
      : await park(sessionId, body, context)
  }

  const park = async (
    sessionId: SessionId,
    body: SessionParkCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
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
