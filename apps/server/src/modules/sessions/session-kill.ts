/**
 * KILLING A SESSION (POD-1396; a saved removal since POD-8066).
 *
 * A standalone delete is ROWS ONLY ({@link SessionKill.killSession}): any process may serve it,
 * an `api` process that holds no session object included. In one transaction it cancels the
 * session's commands that wait on the server, fails the messages that waited for it, ends a
 * clone's wait, writes the tombstone and the saved `session.exited`, and stores the machine
 * command `session.remove` that ends the process and retires its binding on the machine
 * (`session-remove-command.ts`, which states the order and the behaviour change: locks and a
 * parent's wake follow the stored delete, not the process's end). The request answers after
 * that commit; it waits for no machine.
 *
 * THE LIVE TEARDOWN is the machine process's: its session follower reads the tombstone and runs
 * {@link SessionKill.tearDownResident} for its resident copy (detach the terminal, drop client
 * attachments, forget the repository's copy). Client apps learn the delete from Sync.
 *
 * Survival table (what survives) lives on session-teardown.ts; kill is the only
 * arm that tombstones the row.
 *
 * Dispose: none.
 */

import type { IssueId, SessionId } from '@podium/model'
import type { WriteScope } from '@podium/sync'
import type { AutoContinueController } from '../../auto-continue'
import type { ClientRegistry } from '../../gateway/client-registry'
import type { SessionStore } from '../../store'
import { endStartWait } from './clone-start'
import type { SessionWriter } from './lifecycle'
import type { SessionRepository } from './repository'
import type { Session } from './session'
import { cancelWaitingSessionCommands, removeSessionRows } from './session-remove-command'
import type { SessionStateService } from './session-state/service'

export interface SessionKillPorts {
  store: SessionStore
  repository: SessionRepository
  state: SessionStateService
  autoContinue: Pick<AutoContinueController, 'onSessionGone'>
  clients: ClientRegistry
  now(): number
  /** Fail every message still waiting for the removed sessions, with each
   *  sender's notice, inside the removal's transaction (POD-4816). */
  failMessagesToRemovedSessions(
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    opts?: { endedIssueId?: IssueId; notifyOwnersPrompt?: boolean },
  ): Promise<void>
}

export class SessionKill {
  constructor(private readonly ports: SessionKillPorts) {}

  /**
   * DROP A DELETED SESSION'S RESIDENT COPY FROM THIS PROCESS: memory only, synchronous. The
   * machine process's session follower calls it when it reads the tombstone (`deleted`).
   */
  tearDownResident(session: Session): void {
    const { sessionId } = session
    this.ports.autoContinue.onSessionGone(sessionId)
    // Detach the terminal, leave the map and forget the repository's copy, when it is the copy.
    this.ports.repository.evictResident(session)
    this.ports.state.removeSession(sessionId)
    for (const c of this.ports.clients.values()) c.attached.delete(sessionId)
  }

  /**
   * Delete a session, written with the writer of whoever asked (POD-6601): rows only, one
   * transaction, answered after its commit ({@link killSessionRows}).
   */
  async killSession(writer: SessionWriter, input: { sessionId: SessionId }): Promise<void> {
    await killSessionRows(this.ports, writer, input)
  }

  /**
   * THE MACHINE RETIRED A SHELL ITSELF (POD-7681; design 10): the daemon's hibernation ended the
   * process and reported `retired`. The row is removed the way {@link killSession} removes it,
   * in the report batch's transaction, rows only, and NO command is stored: its process is
   * already gone and the daemon no longer holds it (POD-8066). The follower tears the resident
   * copy down from the tombstone. A shell never moves.
   */
  async retiredByMachine(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    const { store } = this.ports
    const row = await store.sessions.getSession(sessionId)
    if (!row || row.deletedAt) return
    const deletedAt = new Date(this.ports.now()).toISOString()
    await writer.commit({
      write: async (scope) => {
        await cancelWaitingSessionCommands(store, sessionId)
        await this.ports.failMessagesToRemovedSessions(scope, [sessionId])
        await removeSessionRows(store, scope, {
          sessionIds: [sessionId],
          deletedAt,
          source: 'standalone',
          retire: true,
          noProcess: new Set([sessionId]),
        })
        await store.sync.deleteQueuedMessagesForSession(sessionId)
        // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
        await store.messages.clearTurnHop(sessionId)
      },
    })
  }
}

/** What a standalone delete reads and writes: the rows, the clock and the waiting messages. */
export type SessionKillRowPorts = Pick<
  SessionKillPorts,
  'store' | 'now' | 'failMessagesToRemovedSessions'
>

/**
 * DELETE A SESSION (POD-1396, POD-8066): rows only, one transaction, written with the writer of
 * whoever asked (POD-6601), answered after its commit; any process serves it (POD-8190). A
 * session under an open move ends that move (`session-deleted`, POD-8072) in the same
 * transaction.
 */
export async function killSessionRows(
  ports: SessionKillRowPorts,
  writer: SessionWriter,
  input: { sessionId: SessionId },
): Promise<void> {
  const { store } = ports
  const row = await store.sessions.getSession(input.sessionId)
  if (!row || row.deletedAt) return
  const deletedAt = new Date(ports.now()).toISOString()
  // The remove change commits in the SAME transaction as the tombstone (and
  // the queued-send cleanup — a killed session can never deliver, so its rows
  // would only orphan until the next boot's sweep) #256: the
  // durable change log can never say something the sessions table doesn't.
  // So does the end of every message still waiting for it (POD-4816): the
  // queue it waited in goes here, and nothing else would ever settle it.
  await writer.commit({
    write: async (scope) => {
      // First, while the row stands: the commands that wait on the server end, each with
      // its own end handler (a waiting run puts its issue back).
      await cancelWaitingSessionCommands(store, input.sessionId)
      // Before the tombstone: each sender's notice names the session's issue
      // as the way on, read from the session while it still stands.
      await ports.failMessagesToRemovedSessions(scope, [input.sessionId])
      // A start that waits for its repository's clone (POD-8115): the wait ends
      // with the session, and a clone not handed over yet is cancelled. Such a
      // session never had a run, so no machine holds a process for it.
      const waited = await endStartWait(store, scope, input.sessionId)
      await removeSessionRows(store, scope, {
        sessionIds: [input.sessionId],
        deletedAt,
        source: 'standalone',
        retire: true,
        ...(waited ? { noProcess: new Set([input.sessionId]) } : {}),
      })
      await store.sync.deleteQueuedMessagesForSession(input.sessionId)
      // The session's turn hop goes with its queue (POD-7911, design POD-7834 D6).
      await store.messages.clearTurnHop(input.sessionId)
    },
  })
}
