/**
 * THE QUEUED INPUT RETRY AS A JOB: THE HANDLER (POD-7916; design POD-7834 D10). Why it exists
 * and who schedules it: `queued-input-retry.ts`.
 *
 * One run reads the machines that have a running session holding a queued row (one read of
 * at most `maxItems` machines) and raises a machine nudge of topic `session-input` for each,
 * in ONE short transaction that also finishes the job: due again in a minute when any machine
 * was found, done when none was. The read runs before that transaction, so the transaction
 * holds only the writes (POD-7704: a second writer on SQLite waits for it).
 *
 * MORE THAN `maxItems` MACHINES. The kind has no payload to carry a cursor in, so a full batch
 * is nudged in its own transaction and the run reads on by keyset, after the last machine of
 * the batch (never an offset); the batch that is not full is nudged in the transaction that
 * finishes the job. A run is therefore one read and one transaction for every `maxItems`
 * machines.
 *
 * THE WHOLE RUN STAYS INSIDE ITS HOLD. The kind is `held`: the runner renews the hold at a
 * third of `holdMs` while the run reads on, so a run longer than one hold keeps its row and its
 * cursor, and a run shorter than a third of the hold costs no renewal. When a renewal finds the
 * row taken over, or the process stops, `ctx.signal` fires and the run stops after its current
 * batch: the row is the other runner's now, or due again at once (`more`), and every nudge
 * already written stands.
 *
 * A run needs only the store: it runs in the background worker, never in a serving process.
 * It never asks for a wake: a parked session's rows wait for its bind.
 */
import type { MachineId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKind, type JobKinds, type JobOutcome, jobKinds } from '../jobs/kinds'
import { nudgeMachine } from '../machine-nudges'
import { QUEUED_INPUT_JOB, QUEUED_INPUT_NUDGE, QUEUED_INPUT_RETRY_MS } from './queued-input-retry'

/** Machines one read returns at most: their nudges are one transaction well inside 25 ms. */
export const QUEUED_INPUT_BATCH = 200

/** Nudge the holder of every machine in `machines`, in the current transaction. */
async function nudgeAll(store: SessionStore, machines: readonly MachineId[]): Promise<void> {
  for (const machineId of machines) await nudgeMachine(store, machineId, QUEUED_INPUT_NUDGE)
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
      let after: MachineId | '' = ''
      let found = false
      for (;;) {
        const batch = await store.queuedInput.machinesWaiting(after, ctx.maxItems)
        found ||= batch.length > 0
        if (batch.length < ctx.maxItems) {
          const outcome: JobOutcome = found ? { again: { delayMs: QUEUED_INPUT_RETRY_MS } } : 'done'
          return await ctx.commit(() => nudgeAll(store, batch), outcome)
        }
        await store.transact(() => nudgeAll(store, batch))
        if (ctx.signal.aborted) return 'more'
        after = batch[batch.length - 1] as MachineId
      }
    },
  })
}

/** The server's kind. */
export const QUEUED_INPUT_JOB_KIND = defineQueuedInputJob(jobKinds)
