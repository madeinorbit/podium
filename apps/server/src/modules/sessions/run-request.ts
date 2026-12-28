/**
 * CREATING A `session.run` COMMAND, ROWS ONLY (POD-7680, POD-8118).
 *
 * The one transaction every run request makes: a park still waiting on the server is cancelled,
 * a closed issue's worktree free in the session's folder is cancelled, an open run of the session
 * is answered instead of a second, and otherwise the command is created. It reads and writes
 * rows only, so any process can call it: the machine process's {@link SessionRun.request} and an
 * api process's credential switch (a restart) alike.
 */
import type { MachineId, SessionId, UserId } from '@podium/model'
import {
  handoffTransitionId,
  SESSION_RUN_IN_TURN,
  SessionRunCommandBody,
  type SessionRunWish,
} from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import { wakeOnUse } from '../cloud/power'
import { cancelIssueWorktreeFrees, cancelWorktreeFrees } from '../issues/worktree-free-command'
import { createMachineCommand, type MachineCommandView, viewOfRow } from '../machine-commands'
import { WishMovedError, wishStillPending } from './lifecycle-wish'
import { cancelOpenParks } from './park-command'
import { SESSION_RUN_KIND, sessionPartition } from './run-command'

/** What a person reads when a session under an open move is asked to do something (POD-8072). */
export const HANDOFF_OPEN_TEXT =
  'handoff-open: The session is moving to another machine; try again when it is there'

/** Whether a stored run body is a restart's (POD-7759). */
export const isRestartBody = (body: unknown): boolean => {
  const parsed = SessionRunCommandBody.safeParse(body)
  return parsed.success && parsed.data.wish.replace === true
}

/**
 * Whether a restart is owed at the session's turn boundary (POD-7832): its newest run is a
 * restart its daemon ended `in-turn`, touching nothing. Read from the rows, so any machine
 * process that hears the boundary may run it; the session's next run command is its newest,
 * so asking for the restart pays the debt in that command's own transaction.
 */
export async function restartOwed(store: SessionStore, sessionId: SessionId): Promise<boolean> {
  const newest = await store.machineCommands.newestOfKindInPartition(
    sessionPartition(sessionId),
    SESSION_RUN_KIND,
  )
  if (!newest) return false
  const view = viewOfRow(newest)
  return view.state === 'failed' && view.reason === SESSION_RUN_IN_TURN && isRestartBody(view.body)
}

export interface RunCommandInput {
  readonly id: string
  readonly sessionId: SessionId
  readonly machineId: MachineId
  /** The session's folder: a closed issue's worktree free there is cancelled. */
  readonly cwd: string
  readonly wish: SessionRunWish
  /** The person the run is for; the hand-over re-checks their use of the machine. */
  readonly onBehalfOf?: UserId
}

/**
 * Create the run in one transaction (the caller's, or one of its own). An open run of the
 * session is answered with `created: false`; a restart joins only an open restart. A refusal of
 * the command module (`MachineCommandRefusedError`) is thrown to the caller.
 */
export async function createRunCommand(
  store: SessionStore,
  input: RunCommandInput,
): Promise<{ command: MachineCommandView; created: boolean }> {
  const restart = input.wish.replace === true
  return await store.transact(async () => {
    // THE CONTROLLER'S RUN SERVES ONE REVISION (POD-7832): asked for by a pass that read an older
    // row (in this or another machine process), it creates nothing and cancels nothing.
    if (input.wish.revision !== undefined) {
      const current = await store.sessions.getSession(input.sessionId)
      if (!current || !wishStillPending(current, input.wish.revision)) throw new WishMovedError()
    }
    const open = await store.machineCommands.openOfKindInPartition(
      sessionPartition(input.sessionId),
      SESSION_RUN_KIND,
    )
    // A WAKE CANCELS THE PARK (POD-7756): a park still waiting on the server is never sent
    // after the run is asked for.
    await cancelOpenParks(store, { sessionId: input.sessionId, machineId: input.machineId })
    // A WAKE CANCELS THE FREE of a closed issue's worktree it runs in (POD-7674), in the same
    // transaction: one still waiting on the server is never sent after the run is asked for,
    // and one the machine holds skips while this run has not ended there.
    await cancelWorktreeFrees(store, input.machineId, input.cwd)
    // A previous cleanup may already have removed the folder and be waiting only to delete
    // its branch. Its repository partition has no folder, so cancel it by the session's issue.
    const row = await store.sessions.getSession(input.sessionId)
    // NOTHING STARTS UNDER AN OPEN MOVE (POD-8072): the move's own launches are created after it
    // cleared the mark, in the same transaction.
    if (row?.handoffTargetMachineId) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: HANDOFF_OPEN_TEXT })
    }
    if (row?.issueId) await cancelIssueWorktreeFrees(store, row.issueId)
    // A restart joins only an open restart: another open run (one only reporting the live
    // process) runs first in the session's partition, and the restart after it.
    if (open && open.id !== input.id && (!restart || isRestartBody(viewOfRow(open).body))) {
      // A prepared cloud resume is already first in line. Joining it is
      // itself a use, including a request without a queued message.
      if (open.id.startsWith(`session-run:${input.sessionId}:sleep:`)) {
        await wakeOnUse(store, input.machineId)
      }
      return { command: viewOfRow(open), created: false }
    }
    // A SESSION KEPT ON A MOVE'S TARGET (POD-8072, END `target-kept`) resumes with that move's
    // adopted binding, carried in the body; the run's successful end clears the column.
    const wish = await withAdoptedMove(store, row, input)
    return await createMachineCommand(store, {
      id: input.id,
      machineId: input.machineId,
      kind: SESSION_RUN_KIND,
      partition: sessionPartition(input.sessionId),
      body: { sessionId: input.sessionId, wish } satisfies SessionRunCommandBody,
      // The person who asked, whose use of the machine the hand-over checks again. A run with
      // no person behind it (a queued message, a handoff, the server's own) checks nobody's.
      ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
    })
  })
}

/** The wish, with the binding of the move the session was kept on when it names one. */
async function withAdoptedMove(
  store: SessionStore,
  row: { readonly adoptMoveId?: string | null; readonly machineId: MachineId } | undefined,
  input: RunCommandInput,
): Promise<SessionRunWish> {
  if (!row?.adoptMoveId || input.wish.adoptedBinding || row.machineId !== input.machineId) {
    return input.wish
  }
  const move = await store.machineMoves.get(row.adoptMoveId)
  if (!move || move.targetMachineId !== input.machineId) return input.wish
  return {
    ...input.wish,
    adoptedBinding: {
      transitionId: handoffTransitionId(move.id, 'target', 'launch'),
      machineAccess: 'allowed',
      transferId: move.id,
      role: 'target',
      fromMachineId: move.sourceMachineId,
      toMachineId: move.targetMachineId,
    },
  }
}
