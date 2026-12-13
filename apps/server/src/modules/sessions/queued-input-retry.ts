/**
 * QUEUED INPUT IS TRIED AGAIN BY A JOB (POD-7916; design POD-7834 D10; POD-8062).
 *
 * Text waiting for a session (`queued_messages`) is handed to its machine by one
 * `session.deliver` command at a time (`deliver-command.ts`), created by `ensureDeliverCommands`
 * in the transaction that queues a row, that ends the previous delivery, or that changes what
 * holds the session's input. What is left for a retry is a row that waits for something no
 * transaction announces: a machine that refused it a moment ago, a full partition, an idle agent
 * whose session changes no more.
 *
 * That retry is one background job per workspace, `sessions.queued-input` (key `''`, no payload),
 * a saved due time and never a timer. It is scheduled {@link QUEUED_INPUT_RETRY_MS} ahead by the
 * transaction that queues a row and by a delivery's end that leaves its row waiting, and due now
 * when the local refresh lost track of the change log. One run calls `ensureDeliverCommands` for
 * every running session that holds a row no delivery has taken and has no open
 * `session.deliver`. The job is due again while the read finds any session, and ends when it
 * finds none: rows of a session that is not running keep no job alive, because its run creates
 * their delivery.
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
 * already accepted). Not shorter: a row its machine cannot take yet (a session mid-start, a
 * machine refusing) is better left to the next change of its session.
 */
export const QUEUED_INPUT_RETRY_MS = 60_000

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
