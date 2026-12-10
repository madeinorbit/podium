/**
 * THE `session.run` MACHINE COMMAND, ITS DECLARATION (POD-7680 part A; ADR 15 D2, D4, D5).
 *
 * Making a parked session run again is one machine command: the server says what the session
 * should be and the daemon runs every step (`apps/daemon/src/runtime/session-run-command.ts`).
 * This file declares the kind and the ids; what the server does with it is `session-run.ts`.
 *
 * - `recheck`: the command's on-behalf-of person must still be allowed to use the machine at
 *   the hand-over; when not, the command ends `failed` with `access-ended` and is not sent.
 * - `prepare`: at the hand-over the server adds the setup (the row's data of that moment) and
 *   writes the row `starting`, in the hand-over's transaction. It is done by the handlers the
 *   serving process registers for its store ({@link registerSessionRunHandlers}): the hand-over
 *   happens only in a process that holds the machine's socket, and that process serves.
 * - The end: a handler runs in the transaction that ended the command and schedules the
 *   session's settle after the commit. A process that holds no handlers for the store (a
 *   background worker) settles nothing: the lifecycle controller's next pass for the session
 *   settles it from the stored command.
 *
 * No latest start time: a run for an offline machine waits until the machine connects.
 *
 * A first start (POD-7758) is the same kind: the new row and its run are written in one
 * transaction (`session-start.ts`), and the wish says it is a first start.
 */
import { createLogger, describeError } from '@podium/logger'
import type { SessionId } from '@podium/model'
import { SessionRunCommandBody } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import { defineCommandKind, type MachineCommandView, onCommandEnded } from '../machine-commands'

const log = createLogger('server:session-run')

export const SESSION_RUN_KIND = 'session.run' as const

/** A session's partition, spelled as `session.interrupt` spells it. */
export const sessionPartition = (sessionId: SessionId | string): string => `session:${sessionId}`

/**
 * The id of a run, derived from the thing it serves so that two server processes create one
 * command: the session and the desired-state revision for the controller, the transfer's
 * transition for a handoff, otherwise a fresh id.
 */
export const runCommandId = {
  forRevision: (sessionId: SessionId, revision: number): string =>
    `session-run:${sessionId}:revision:${revision}`,
  forTransition: (sessionId: SessionId, transitionId: string): string =>
    `session-run:${sessionId}:transition:${transitionId}`,
  fresh: (sessionId: SessionId, nonce: string): string => `session-run:${sessionId}:${nonce}`,
  /** A session's first start (POD-7758): one per session, so a second attempt creates none. */
  forFirstStart: (sessionId: SessionId): string => `session-run:${sessionId}:first-start`,
}

/** What the serving process does with a store's `session.run` commands. */
export interface SessionRunHandlers {
  /** Build the body to send: the wish and the setup. A `PrepareRefusal` ends it `failed`. */
  handOver(command: MachineCommandView): Promise<unknown>
  /** Settle the session after the command ended, after the commit. Idempotent. */
  settle(command: MachineCommandView): Promise<void>
}

const handlers = new WeakMap<SessionStore, SessionRunHandlers>()

/** The serving process's handlers for `store`'s runs. */
export function registerSessionRunHandlers(store: SessionStore, h: SessionRunHandlers): void {
  handlers.set(store, h)
}

defineCommandKind<SessionRunCommandBody>({
  kind: SESSION_RUN_KIND,
  schema: SessionRunCommandBody,
  // The person the start is for must still be allowed to use the machine at the hand-over
  // (this replaces the lifecycle controller's own re-check).
  recheck: true,
  // The hand-over writes the session's row (`starting`) through the session repository.
  writeTurns: (body) => {
    const sessionId = (body as { sessionId?: unknown } | null)?.sessionId
    return typeof sessionId === 'string' ? [sessionId] : []
  },
  prepare: async (command, store) => {
    const h = handlers.get(store)
    if (!h) throw new Error('this process holds no session.run handlers for the workspace')
    return await h.handOver(command)
  },
})

// The session is settled after the commit that ended its command, where it ended.
onCommandEnded(SESSION_RUN_KIND, async (command, { store }) => {
  const h = handlers.get(store)
  if (!h) return
  afterCommit(async () => {
    try {
      await h.settle(command)
    } catch (error) {
      // The lifecycle controller's next pass settles it from the stored command.
      log.warn('a session run could not be settled', { id: command.id, err: describeError(error) })
    }
  }, 'session-run.settle')
})
