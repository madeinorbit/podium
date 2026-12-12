/**
 * A DELETED SESSION'S END ON ITS MACHINE: THE `session.remove` MACHINE COMMAND, THE SERVER'S HALF
 * (POD-8066; design POD-8058).
 *
 * A session is deleted in ONE transaction that reads and writes rows only, so any process may
 * serve the delete, an `api` process that holds no session object included
 * ({@link removeSessionRows}). In that transaction, in this order:
 *
 *  1. THE SESSION'S WAITING COMMANDS ARE CANCELLED ({@link cancelWaitingSessionCommands}): every
 *     command of its partition that was never handed over (a run, a park, a delivery, a
 *     withdraw, a model change, a compact). Each cancel runs its kind's end handler here, while
 *     the row still stands: a waiting run puts its issue back, a waiting delivery keeps its row
 *     queued. A command already on the machine runs first; the removal, later in the same
 *     partition, then ends what it started.
 *  2. THE TOMBSTONE. A session under an open move (`handoff_target_machine_id`, POD-8072) is
 *     deleted all the same: the move ends `session-deleted` first (`onSessionDeleting`, which
 *     undoes each side's claim that may exist and, past the source's commit, removes the session
 *     from both machines) and the mark is cleared.
 *  3. THE SAVED `session.exited` ROW, and the sign-in and native-login attempts of a terminal that
 *     had not exited. The session's locks and open questions are released by the saved reactions
 *     on its row (`locks.release-for-ended-session`, `interactions.close-for-ended-session`), a
 *     parent is woken from the saved row (the steward), and the machine process's own state
 *     (parking facts, auto-continue, client attachments) follows the tombstone through its
 *     session follower (`live/session-column-reactions.ts`, `deleted`).
 *  4. THE `session.remove` COMMAND ({@link orderSessionRemoval}) for the session's machine.
 *
 * A BEHAVIOUR CHANGE (POD-8066 point 5): the locks are released and a parent is woken when the
 * delete is STORED, while the process may still run for a moment on an online machine, or until
 * an offline machine reconnects. The other order would hold a deleted session's locks for as
 * long as its machine is away.
 *
 * THE COMMAND waits for its machine with no latest start (nobody sees the session any more), is
 * never refused for a full backlog, checks no one at hand-over (a removal only undoes) and has
 * no status record (the session is gone). Its id carries the tombstone's time and the machine, so
 * a delete after a restore is a new command, and one session can be removed on two machines.
 * A machine that refuses commands (unknown or revoked) gets none: the delete stands and the
 * refusal is logged. Its end is database only and never throws ({@link onSessionRemoveEnded}).
 *
 * AN ISSUE'S RESTORE cancels a removal that waits on the server ({@link cancelWaitingRemovals});
 * one handed over runs, and the session then reads exited like after any lost process.
 */
import { createLogger } from '@podium/logger'
import type { IssueId, MachineId, SessionId } from '@podium/model'
import { SessionRemoveCommandBody } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import type { SessionStore } from '../../store'
import type { SessionDeletionSource, SessionRow } from '../../store/types'
import { outsideWriteProvenance } from '../../write-provenance'
import {
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { sessionPartition } from './park-command'

const log = createLogger('server:session-remove')

/** The kinds of a session move's legs (`handoff/move.ts`, which imports this module). */
const MOVE_KIND_PREFIX = 'handoff.'

/** The kind's name, in one place for the reads below. */
export const SESSION_REMOVE_KIND = 'session.remove' as const

// A removal is the server's own decision about a row it already tombstoned: nobody is checked at
// the hand-over and the body is complete when it is stored. It is never refused for a full
// backlog: the delete is stored in the same write, and a delete without its command would leave
// the process running. Its number is bounded by the deletes (one per tombstone and machine).
defineCommandKind({
  kind: SESSION_REMOVE_KIND,
  schema: SessionRemoveCommandBody,
  neverRefusedForBacklog: true,
})

/** One run of the removal: the session, the tombstone's time in ms and the machine (rule 3c). */
export const sessionRemoveCommandId = (
  sessionId: SessionId,
  deletedAtMs: number,
  machineId: MachineId,
): string => `remove:${sessionId}:${deletedAtMs}:${machineId}`

/** What one removal names. */
export interface SessionRemovalTarget {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  /** The tombstone's time (an ISO string), written in the same transaction. */
  readonly deletedAt: string
  readonly durableLabel?: string
  /** A standalone delete retires the binding; an issue's delete (restorable) does not. */
  readonly retire?: { readonly retiredAt: string }
}

/**
 * STORE THE `session.remove` OF A DELETED SESSION, in the caller's transaction (the delete's).
 * Exported for the handoff (POD-8072), which removes a session from both of its machines. A
 * refused creation (an unknown or revoked machine, a body too large) is an outcome: the delete
 * stands, the refusal is logged, and nothing is answered. An existing ENDED command under the
 * same id is a broken invariant (the id names one tombstone): it throws.
 */
export async function orderSessionRemoval(
  store: SessionStore,
  target: SessionRemovalTarget,
  opts: { readonly now?: number } = {},
): Promise<MachineCommandView | undefined> {
  const body: SessionRemoveCommandBody = {
    sessionId: target.sessionId,
    ...(target.durableLabel ? { durableLabel: target.durableLabel } : {}),
    ...(target.retire ? { retire: { retiredAt: target.retire.retiredAt } } : {}),
  }
  const id = sessionRemoveCommandId(
    target.sessionId,
    Date.parse(target.deletedAt),
    target.machineId,
  )
  try {
    const { command, created } = await createMachineCommand(
      store,
      {
        id,
        machineId: target.machineId,
        kind: SESSION_REMOVE_KIND,
        partition: sessionPartition(target.sessionId),
        body,
      },
      opts.now !== undefined ? { now: opts.now } : {},
    )
    if (!created && command.endedAt !== null)
      throw new Error(`the removal ${id} already ended: one tombstone, one removal`)
    return command
  } catch (err) {
    if (!(err instanceof MachineCommandRefusedError)) throw err
    log.warn('a deleted session was stored without a removal for its machine', {
      sessionId: target.sessionId,
      machineId: target.machineId,
      refusal: err.refusal,
    })
    return undefined
  }
}

/**
 * Cancel every command of the session's partition that waits on the server and was never handed
 * over, oldest first, in the caller's transaction (step 1). Each cancel runs its kind's end
 * handler in that transaction. A waiting removal is not one of them: only a restore cancels it.
 * Nor is a leg of the session's move (`handoff.*`, POD-8072): cancelled here, its end would end
 * the move as a failed leg (or keep the session on the target) before the delete reaches it; the
 * delete ends the move `session-deleted` itself (`onSessionDeleting`, step 2), which cancels the
 * legs that wait and leaves the commits and aborts to undo or finish their side (POD-8326).
 *
 * The end handlers write on the server's own account (a cancelled first start writes its exit
 * with `sessions.lifecycle`), also when a person's delete (a sync command) is the transaction:
 * they run outside its write provenance, in the same transaction.
 */
export async function cancelWaitingSessionCommands(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  await outsideWriteProvenance(async () => {
    for (const { id, kind } of await store.machineCommands.unsentInPartition(
      sessionPartition(sessionId),
    )) {
      if (kind === SESSION_REMOVE_KIND || kind.startsWith(MOVE_KIND_PREFIX)) continue
      await cancelMachineCommand(store, id)
    }
  })
}

/** What {@link removeSessionRows} deletes. */
export interface SessionRowsRemoval {
  readonly sessionIds: readonly SessionId[]
  readonly deletedAt: string
  readonly source: SessionDeletionSource
  readonly deletedByIssueId?: IssueId
  /** A standalone delete retires the binding (no restore undoes it). */
  readonly retire: boolean
  /**
   * Sessions whose delete stores no removal: one that only waited for its repository's clone
   * never had a run, so no machine holds a process of it (POD-8115).
   */
  readonly noProcess?: ReadonlySet<SessionId>
}

/**
 * STEPS 2 TO 4 OF A DELETE, in the caller's transaction (its commit's scope), after
 * {@link cancelWaitingSessionCommands} and the caller's own writes that need the row (the
 * messages that waited for it, a clone's wait): read the rows, tombstone them, write the saved
 * exit of each session that had not exited, and store each one's removal. Rows only.
 *
 * A session under an open move ends that move first, in this transaction. Answers the sessions
 * tombstoned.
 */
export async function removeSessionRows(
  store: SessionStore,
  scope: WriteScope,
  removal: SessionRowsRemoval,
): Promise<SessionId[]> {
  const rows: SessionRow[] = []
  for (const sessionId of removal.sessionIds) {
    const row = await store.sessions.getSession(sessionId)
    if (row && !row.deletedAt) rows.push(row)
  }
  if (rows.length === 0) return []
  const now = Date.parse(removal.deletedAt)
  for (const row of rows) {
    if (!row.handoffTargetMachineId) continue
    // Loaded when first needed: the move's module brings the run's and the command module's.
    const { onSessionDeleting } = await import('./handoff/move')
    const { commandEndedContext } = await import('../machine-commands')
    await onSessionDeleting(commandEndedContext(store), scope, row.id, removal.deletedAt, now)
    await store.sessions.updateColumns(
      scope,
      row.id,
      { handoffTargetMachineId: null },
      { handoffTargetMachineId: row.handoffTargetMachineId },
    )
  }
  const ids = rows.map((row) => row.id)
  const tombstoned = await store.sessions.softDeleteSessions(
    scope,
    ids,
    removal.deletedAt,
    removal.source,
    removal.deletedByIssueId ?? null,
  )
  const standing = ids.filter((id) => !tombstoned.includes(id))
  if (standing.length > 0) throw new Error(`the delete left ${standing.join(', ')} standing`)
  for (const row of rows) {
    if (row.status !== 'exited') await writeSessionExited(store, row, removal.deletedAt, now)
    if (removal.noProcess?.has(row.id)) continue
    await orderSessionRemoval(store, {
      sessionId: row.id,
      machineId: row.machineId,
      deletedAt: removal.deletedAt,
      durableLabel: row.durableLabel,
      ...(removal.retire ? { retire: { retiredAt: removal.deletedAt } } : {}),
    })
  }
  return tombstoned
}

/**
 * THE SAVED EXIT OF A DELETED SESSION (step 3), for a row that had not exited (a run that ended
 * a waiting start already wrote its own): the `session.exited` row the steward wakes a parent
 * from, and the end of a sign-in or native login whose terminal this was (code -1: it did not
 * finish). The bus event of one process is gone: every listener of it is a row or follows one.
 */
async function writeSessionExited(
  store: SessionStore,
  row: SessionRow,
  at: string,
  now: number,
): Promise<void> {
  const code = row.exitCode ?? -1
  await store.events.appendEvent({
    ts: at,
    kind: 'session.exited',
    subject: row.id,
    payload: { code, ...(row.spawnedBy ? { spawnedBy: row.spawnedBy } : {}) },
  })
  // Loaded when first needed: the sign-in attempts end their terminal through this module.
  const { signInTerminalExited } = await import('../credentials/sign-in-attempts')
  const { nativeLoginTerminalExited } = await import('../credentials/native-login')
  const { commandEndedContext } = await import('../machine-commands')
  // The server's own moves on the exit, as the reaction `credentials.terminal-exited` makes them
  // for a saved exit (a removal is no status change): outside the provenance of a person's
  // delete, in its transaction.
  await outsideWriteProvenance(async () => {
    await signInTerminalExited(commandEndedContext(store), row.id, code, now)
    await nativeLoginTerminalExited(store, row.id, code, now)
  })
}

/**
 * AN ISSUE'S RESTORE (POD-8066 point 8), in its transaction: cancel each removal of the session
 * that waits on the server. One handed over is left to run: the session then reads exited, as
 * after any lost process, and its next resume starts it again.
 */
export async function cancelWaitingRemovals(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  for (const { id } of await store.machineCommands.openAllOfKindInPartition(
    sessionPartition(sessionId),
    SESSION_REMOVE_KIND,
  )) {
    const command = await getMachineCommand(store, id)
    if (command && command.endedAt === null && !command.handedOver)
      await cancelMachineCommand(store, id)
  }
}

/**
 * HOW A REMOVAL ENDED (database only; the session row is a tombstone or gone; never throws).
 * `succeeded`, `cancelled` (a restore asked for it), `machine-deleted`: nothing. `failed`,
 * `unknown`: the machine may still run the deleted session's process, logged with its name the
 * way a failed park is (`onParkEnded`): the machine's status for it is POD-8018's, not landed.
 * There is no follow-up command: a worktree's removal is POD-8069's.
 */
export async function onSessionRemoveEnded(
  command: MachineCommandView,
  ctx: { readonly store: SessionStore },
): Promise<void> {
  if (command.state !== 'failed' && command.state !== 'unknown') return
  if (command.reason === 'machine-deleted') return
  const parsed = SessionRemoveCommandBody.safeParse(command.body)
  const machine = (await ctx.store.machines.getMachine(command.machineId))?.name ?? 'its machine'
  log.warn(`A deleted session's process may still run on ${machine}`, {
    sessionId: parsed.success ? parsed.data.sessionId : undefined,
    machineId: command.machineId,
    commandId: command.id,
    state: command.state,
    reason: command.reason,
  })
}

onCommandEnded(SESSION_REMOVE_KIND, onSessionRemoveEnded)
