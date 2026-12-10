/**
 * THE QUEUED INPUT RETRY AS A JOB: THE HANDLER (POD-7916; design POD-7834 D10; POD-8062). Why it
 * exists and who schedules it: `queued-input-retry.ts`.
 *
 * One run reads the running sessions that hold a queued row no delivery has taken and have no
 * open `session.deliver` (one read of at most `maxItems` sessions) and calls
 * `ensureDeliverCommands` for each, in ONE short transaction that also finishes the job: due
 * again in a minute when any session was found, done when none was. The read runs before that
 * transaction, so the transaction holds only the writes (POD-7704: a second writer on SQLite waits
 * for it). A session whose rows may not go yet (stopped, held, under a move, refused by the
 * machine a moment ago) gets no command, so five runs over it write no command row.
 *
 * MORE THAN `maxItems` SESSIONS. The kind has no payload to carry a cursor in, so a full batch is
 * handled in its own transaction and the run reads on by keyset, after the last session of the
 * batch (never an offset); the batch that is not full is handled in the transaction that finishes
 * the job.
 *
 * THE WHOLE RUN STAYS INSIDE ITS HOLD. The kind is `held`: the runner renews the hold at a
 * third of `holdMs` while the run reads on. When a renewal finds the row taken over, or the
 * process stops, `ctx.signal` fires and the run stops after its current batch: the row is the
 * other runner's now, or due again at once (`more`), and every command already created stands.
 *
 * A run needs only the store: it runs in the background worker, never in a serving process. It
 * never asks for a wake: a parked session's rows wait for its run.
 */
import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKind, type JobKinds, type JobOutcome, jobKinds } from '../jobs/kinds'
import { ensureDeliverCommands } from './deliver-command'
import { QUEUED_INPUT_JOB, QUEUED_INPUT_RETRY_MS } from './queued-input-retry'

/** Sessions one read returns at most. */
export const QUEUED_INPUT_BATCH = 200

/** Ask for the next delivery of every session in `sessions`, in the current transaction. */
async function ensureAll(store: SessionStore, sessions: readonly SessionId[]): Promise<void> {
  for (const sessionId of sessions) await ensureDeliverCommands(store, sessionId, { retry: true })
}

/** Declare the kind with `registry`; tests pass their own registry and a smaller batch. */
export function defineQueuedInputJob(
  registry: JobKinds,
  options: { readonly maxItems?: number; readonly holdMs?: number } = {},
): JobKind<undefined> {
  return registry.define({
    ...QUEUED_INPUT_JOB,
    maxItems: options.maxItems ?? QUEUED_INPUT_BATCH,
    held: true,
    ...(options.holdMs !== undefined ? { holdMs: options.holdMs } : {}),
    run: async (ctx) => {
      const store = ctx.store
      if (store === undefined) throw new Error(`${ctx.kind} is a workspace's job`)
      let after: SessionId | '' = ''
      let found = false
      for (;;) {
        const batch = await store.queuedInput.sessionsAwaitingDelivery(after, ctx.maxItems)
        found ||= batch.length > 0
        if (batch.length < ctx.maxItems) {
          const outcome: JobOutcome = found ? { again: { delayMs: QUEUED_INPUT_RETRY_MS } } : 'done'
          return await ctx.commit(() => ensureAll(store, batch), outcome)
        }
        await store.transact(() => ensureAll(store, batch))
        if (ctx.signal.aborted) return 'more'
        after = batch[batch.length - 1] as SessionId
      }
    },
  })
}

/** The server's kind. */
export const QUEUED_INPUT_JOB_KIND = defineQueuedInputJob(jobKinds)
