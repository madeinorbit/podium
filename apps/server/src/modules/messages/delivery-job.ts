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
 * ON THE BACKGROUND WORKER, FOR EVERY WORKSPACE (POD-8471): lane `worker`, whether or not a
 * machine of the workspace is connected. The pass is the workspace's api services' message
 * service (`ctx.services`), which reads and writes rows and machine commands only: a turn for a
 * session is its queued row and the `session.deliver` that hands it to the session's machine
 * (POD-8372), a parked session's wake is a saved `session.run` (POD-8383), a spawn is a
 * `session.launch` record (POD-8388), and the wake's placement reads the machine link rows. The
 * process that holds the machine forwards each command; a machine that is off gets it when it
 * connects. Nothing here holds a session object or a daemon link.
 *
 * HELD, so it does not stall the worker. A long walk (pages of a target's rows) runs in the held
 * pool, beside the worker's ordinary runs, and the runner renews its hold while it walks;
 * `ctx.signal` stops the walk between pages when the hold is lost.
 */
import type { JobKind, JobKinds, JobRunContext } from '../jobs/kinds'
import { jobKinds } from '../jobs/kinds'
import { DELIVERY_RECHECK_MS, MESSAGE_DELIVERY_JOB } from './delivery-job-schedule'
import type { MessageDeliveryService } from './service'
import { DELIVERY_TARGET_PAGE_LIMIT, type DeliveryTarget } from './targets'

export { DELIVERY_RECHECK_MS }

/** The message service a run uses: the server's is its workspace's api services' (`ctx.services`). */
export type DeliveryServiceOf = (
  ctx: JobRunContext<DeliveryTarget>,
) =>
  | Pick<MessageDeliveryService, 'deliverTarget'>
  | undefined
  | Promise<Pick<MessageDeliveryService, 'deliverTarget'> | undefined>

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
    options.serviceOf ?? (async (ctx) => (await ctx.services?.())?.messages)
  return registry.define({
    ...MESSAGE_DELIVERY_JOB,
    maxItems: options.maxItems ?? DELIVERY_TARGET_PAGE_LIMIT,
    held: true,
    atLimit: 'park',
    ...(options.holdMs !== undefined ? { holdMs: options.holdMs } : {}),
    run: async (ctx) => {
      const service = await serviceOf(ctx)
      if (!service) throw new Error(`${ctx.kind} runs where a workspace's api services are`)
      return await service.deliverTarget(ctx.payload, {
        pageSize: ctx.maxItems,
        signal: ctx.signal,
      })
    },
  })
}

/** The server's kind. */
export const MESSAGE_DELIVERY_JOB_KIND = defineMessageDeliveryJob(jobKinds)
