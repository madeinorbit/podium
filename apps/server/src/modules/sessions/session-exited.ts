/**
 * A SESSION'S PROCESS DIED, AS ITS MACHINE REPORTED IT (POD-904; moved out of the kill by
 * POD-8066): the in-process bus event of the machine process that heard it (parking facts, the
 * working-agent count) AND a saved `session.exited` row for the steward's parent wake. What a
 * saved exit sets off in any process (a sign-in attempt, a session's locks) is a reaction on the
 * session's status (`modules/reactions/server-reactions.ts`). A delete writes its own saved row in its transaction
 * (`session-remove-command.ts`) and emits nothing.
 *
 * `turnHadEnded` is the daemon's flag on its end report (POD-7757): the turn had ended and
 * nothing was typed after it, so the steward does not tell the parent its child exited
 * (`terminalFenceReported`). An exit that does not come from an end report (a failed start or
 * recovery, a retirement) has none. The saved row is best-effort: a store throw must not undo
 * the exit's effects already applied.
 */
import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { EventBus } from '../bus'

export interface SessionExitedPorts {
  readonly bus: EventBus
  readonly store: SessionStore
  now(): number
}

export async function emitSessionExited(
  ports: SessionExitedPorts,
  sessionId: SessionId,
  code: number,
  spawnedBy?: string | null,
  turnHadEnded?: boolean,
): Promise<void> {
  const terminalFenceReported = turnHadEnded === true
  ports.bus.emit('session.exited', { sessionId, code })
  try {
    await ports.store.events.appendEvent({
      ts: new Date(ports.now()).toISOString(),
      kind: 'session.exited',
      subject: sessionId,
      payload: {
        code,
        ...(terminalFenceReported ? { terminalFenceReported: true } : {}),
        ...(spawnedBy ? { spawnedBy } : {}),
      },
    })
  } catch {
    // Durable log is best-effort; bus subscribers already ran.
  }
}
