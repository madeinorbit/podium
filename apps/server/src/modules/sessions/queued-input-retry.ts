/**
 * QUEUED INPUT IS TRIED AGAIN BY A JOB AND A MACHINE NUDGE (POD-7916; design POD-7834 D10).
 *
 * Text waiting for a session (`queued_messages`) is handed to its machine by the forward pass
 * (`SessionInbox.drain`) in the process that holds the machine. A queued row changes its
 * session's record, so the local refresh of that process runs the pass at once, and a daemon
 * bind and every later change of the session's record run it again. What is left for a retry
 * is a running session (`starting` or `live`) whose pass ended early while nothing about the
 * session changes afterwards: an idle agent.
 *
 * That retry is one background job per workspace, `sessions.queued-input` (key `''`, no
 * payload). It is scheduled {@link QUEUED_INPUT_RETRY_MS} ahead by the transaction that queues
 * a row, by the holder's local-refresh pass that ended early on a running session, and due now
 * when the local refresh lost track of the change log. One run reads the machines that have a
 * running session holding a row and raises a machine nudge of topic {@link QUEUED_INPUT_NUDGE}
 * for each; the process that holds that machine runs the pass for its waiting sessions. The job
 * is due again while the read finds any machine, and ends when it finds none: rows of a session
 * that is not running keep no job alive, because its bind forwards them.
 *
 * This module is the scheduling half and imports no handler (`queued-input-job.ts` is the
 * kind), so the session wiring can schedule without an import cycle.
 */
import type { SessionStore } from '../../store'
import { inChangeLogTransaction } from '../../store/change-log-commit'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

export const QUEUED_INPUT_JOB: JobKindRef<undefined> = Object.freeze({
  kind: 'sessions.queued-input',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

/**
 * How long a row waits for its retry (design D10: it heals a person waiting on input that was
 * already accepted). Not shorter: a row the pass genuinely cannot hand over yet (a session
 * mid-start, a machine refusing) is better left to the next change of its session.
 */
export const QUEUED_INPUT_RETRY_MS = 60_000

/** The machine nudge topic: the holder runs the forward pass of the machine's waiting sessions. */
export const QUEUED_INPUT_NUDGE = 'session-input'

/**
 * Schedule the retry, in the caller's transaction when one is open. An upsert that keeps the
 * earlier due time, so a burst of rows is one job row. Default: {@link QUEUED_INPUT_RETRY_MS}
 * from now.
 */
export async function scheduleQueuedInputRetry(
  store: SessionStore,
  delayMs: number = QUEUED_INPUT_RETRY_MS,
): Promise<void> {
  await scheduleJob(store.database, QUEUED_INPUT_JOB, {
    workspaceId: store.workspaceId,
    payload: undefined,
    due: { delayMs },
  })
}

/**
 * Queue a row and schedule its retry in ONE transaction: the change-log commit that inserts
 * the row (the session's record changes with it) also upserts the job, one statement more. An
 * id already queued inserts nothing and schedules nothing. Answers whether the row was new.
 */
export async function enqueueWithRetry(
  store: SessionStore,
  row: Parameters<SessionStore['sync']['enqueueMessage']>[0],
): Promise<boolean> {
  return await inChangeLogTransaction(
    store.sync.sessionRecordWrite,
    (fn) => store.transact(fn),
    async () => {
      const inserted = await store.sync.enqueueMessage(row)
      if (inserted) await scheduleQueuedInputRetry(store)
      return inserted
    },
  )
}
