/**
 * THE MESSAGE DELIVERY JOB: THE HANDLER (POD-7917; design POD-7834 D9). Why it exists and who
 * schedules it: `delivery-job-schedule.ts`.
 *
 * One row per target (a session or an issue). One run walks the target's waiting rows a page
 * (`maxItems`) at a time and runs the message service's delivery pass over each page, unchanged
 * (`MessageDeliveryService.deliverTarget`). It is done when no row of the target waits for a
 * time, and is due again otherwise, at the earliest of:
 * - the end of the wake cooldown that holds a row (the exact time);
 * - the start of the next UTC day, when today's spawn budget held a row (the exact time);
 * - {@link DELIVERY_RECHECK_MS} (30 minutes) for a row that failed for no known reason: a live
 *   session's hand-on that failed or threw, a machine call that failed without an error, and
 *   gaps not yet found.
 *
 * A ROW THAT WAITS FOR ITS RECIPIENT SETS NO TIME (POD-7974): an issue with no session (or only
 * other people's), a parked session or coordinator and mail that waits for its next run. Only a
 * record change ends such a hold, and every such change is a trigger (a session starts or binds,
 * an issue changes, a task-mail subscription is added), so the run ends `done` and its row
 * leaves: a recipient with nothing to try costs nothing until then. Before POD-7974 each one ran
 * every 30 minutes for nothing (174 targets on one install, ~270 ms of serving loop a run).
 *
 * A run that throws is retried by the job system's backoff; at the retry limit the row is parked,
 * so a target that keeps failing shows in the job diagnostics. A run that dies in the middle is
 * run again: every effect of a hand-on is safe to repeat.
 *
 * EXCEPTION, temporary (`needsMachineLink`, removed by POD-7344): the pass is the message
 * service's, and only a serving process builds it (`ctx.machine.services.messages`), so the kind runs on
 * lane `machine-link`. It does NOT need this process to hold the target's machine: a row it
 * queues for a session on another machine changes that session's record, and the process that
 * holds the machine forwards it at once (POD-7852); a wake is a saved `session.run` machine
 * command (POD-7680). So any serving process of the workspace may run it.
 *
 * HELD, so it does not stall the lane. Lane `machine-link` runs its ordinary kinds one at a time;
 * a pass that waits on a machine's answer (up to 12 s a row) or on a spawn would hold every other
 * flagged kind behind it. A held kind runs in the held pool beside them, and the runner renews its
 * hold while it walks; `ctx.signal` stops the walk between pages when the hold is lost.
 */
import type { JobKind, JobKinds, JobRunContext } from '../jobs/kinds'
import { jobKinds } from '../jobs/kinds'
import { DELIVERY_RECHECK_MS, MESSAGE_DELIVERY_JOB } from './delivery-job-schedule'
import type { MessageDeliveryService } from './service'
import { DELIVERY_TARGET_PAGE_LIMIT, type DeliveryTarget } from './targets'

export { DELIVERY_RECHECK_MS }

/** The message service a run uses; the server's is the process's (`ctx.machine`). */
export type DeliveryServiceOf = (
  ctx: JobRunContext<DeliveryTarget>,
) => Pick<MessageDeliveryService, 'deliverTarget'> | undefined

/** Declare the kind with `registry`; tests pass their own registry, service, hold and page. */
export function defineMessageDeliveryJob(
  registry: JobKinds,
  options: {
    readonly serviceOf?: DeliveryServiceOf
    readonly holdMs?: number
    readonly maxItems?: number
  } = {},
): JobKind<DeliveryTarget> {
  const serviceOf: DeliveryServiceOf =
    options.serviceOf ?? ((ctx) => ctx.machine?.services.messages)
  return registry.define({
    ...MESSAGE_DELIVERY_JOB,
    maxItems: options.maxItems ?? DELIVERY_TARGET_PAGE_LIMIT,
    held: true,
    atLimit: 'park',
    needsMachineLink: { removedBy: 'POD-7344' },
    ...(options.holdMs !== undefined ? { holdMs: options.holdMs } : {}),
    run: async (ctx) => {
      const service = serviceOf(ctx)
      if (!service) throw new Error(`${ctx.kind} runs where the message service is`)
      return await service.deliverTarget(ctx.payload, {
        pageSize: ctx.maxItems,
        signal: ctx.signal,
      })
    },
  })
}

/** The server's kind. */
export const MESSAGE_DELIVERY_JOB_KIND = defineMessageDeliveryJob(jobKinds)
