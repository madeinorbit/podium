/**
 * WHEN A WAITING MESSAGE IS TRIED IS A BACKGROUND JOB (POD-7917; design POD-7834 D9).
 *
 * A waiting message is a `messages` row still `stored` (never handed on) that has a target: the
 * session or the issue it is addressed to. Each target with one that can be tried has ONE job
 * row of kind `messages.deliver` (key: the target's key, payload: the target); a target whose
 * mail waits for its recipient (no session takes it now) has none until a trigger below finds
 * the recipient changed (POD-7974). The row lives in the database,
 * so a restart loses no pending attempt; its key makes a burst of triggers one row, and its hold
 * lets one process at a time work on a target. A workspace with no waiting message has no row and
 * costs no statement.
 *
 * WHO SCHEDULES IT
 * - The transaction that inserts a row with a target, {@link DELIVERY_SAFETY_NET_MS} ahead: the
 *   send's own attempt runs after the commit, and the job finishes a send whose process died
 *   between the two (installed on the message store by {@link messageDeliveryJobs}).
 * - A trigger that may have made mail deliverable (a saved session or issue change, heard by the
 *   local refresh in every serving process): {@link requestMessageDelivery}, due now, only for
 *   targets that have a waiting row. No waiting row: one read, no write.
 * - The local refresh that lost track of the change log and the reaction
 *   `messages.recheck-after-move`: every target with a waiting row, due now
 *   (`MessagesRepository.scheduleEveryWaitingTarget`).
 * - A run that leaves rows waiting for a time schedules itself again (`delivery-job.ts`); one
 *   whose rows wait for their recipient ends its row.
 * - A subscription to a task's mail, for mail held from other people's sessions (POD-7974).
 *
 * Rows an older version kept for mail that waits for its recipient are dropped at boot, in one
 * statement (`MessagesRepository.dropIdleDeliveryJobs`).
 *
 * This module is the scheduling half and imports no handler, so the store and the service can
 * schedule without an import cycle. The handler is `delivery-job.ts`.
 */
import type { WorkspaceId } from '@podium/model'
import { z } from 'zod'
import type { StoreDatabase } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type {
  MessageDeliveryDue,
  MessageDeliveryJobs,
  MessageDeliveryTarget,
  MessagesRepository,
} from '../../store/messages'
import { DELIVERY_SAFETY_NET_DELAY_MS } from '../../store/messages'
import type { JobKindRef } from '../jobs/kinds'
import { type DeliveryTarget, deliveryTargetKey } from './targets'

const DeliveryTargetPayload = z
  .object({ kind: z.enum(['session', 'issue']), id: z.string().min(1) })
  .strict()

/** The kind's name, lane and payload: what scheduling needs (the kind is `delivery-job.ts`). */
export const MESSAGE_DELIVERY_JOB: JobKindRef<DeliveryTarget> = Object.freeze({
  kind: 'messages.deliver',
  // EXCEPTION, temporary: the pass runs in the message service, which only a serving process
  // builds (POD-7344 removes the flag).
  lane: 'machine-link',
  payload: DeliveryTargetPayload,
})

/** How far ahead a new row schedules its target's job (design 8); see the store's constant. */
export const DELIVERY_SAFETY_NET_MS = DELIVERY_SAFETY_NET_DELAY_MS

/**
 * When a run that leaves rows waiting, for no reason with a known end, is due again (design D9):
 * the blind re-run for what no record change announces (see `delivery-job.ts`). Never for a row
 * that waits for its recipient (POD-7974).
 */
export const DELIVERY_RECHECK_MS = 30 * 60_000

/** The job rows of `targets`, distinct by key, due as given. */
function jobRows(
  workspaceId: WorkspaceId,
  targets: readonly DeliveryTarget[],
  due: MessageDeliveryDue,
) {
  const byKey = new Map<string, DeliveryTarget>()
  for (const target of targets) byKey.set(deliveryTargetKey(target), target)
  return [...byKey].map(([key, target]) => ({
    workspace: workspaceId,
    kind: MESSAGE_DELIVERY_JOB.kind,
    key,
    lane: MESSAGE_DELIVERY_JOB.lane,
    ...('at' in due ? { dueAt: due.at } : { delayMs: due.delayMs }),
    payloadJson: JSON.stringify({ kind: target.kind, id: target.id }),
  }))
}

/**
 * The message store's delivery job scheduling for one workspace (installed by the store). Both
 * join the caller's transaction when one is open. A job due now wakes the runners after the
 * commit; one due later is found by their poll, so a send costs no wake-up.
 */
export function messageDeliveryJobs(
  database: StoreDatabase,
  workspaceId: WorkspaceId,
): MessageDeliveryJobs {
  const schedule = async (
    targets: readonly MessageDeliveryTarget[],
    due: MessageDeliveryDue,
  ): Promise<void> => {
    const rows = jobRows(workspaceId, targets, due)
    if (rows.length === 0) return
    if (rows.length === 1) await database.jobs.schedule(rows[0]!)
    else await database.jobs.scheduleMany(rows)
    const now = 'delayMs' in due ? due.delayMs <= 0 : due.at <= Date.now()
    if (now) {
      afterCommit(
        () => database.wakeUps.publishJob(workspaceId),
        `job wake-up ${MESSAGE_DELIVERY_JOB.kind}`,
      )
    }
  }
  return {
    inserted: async (target) => await schedule([target], { delayMs: DELIVERY_SAFETY_NET_MS }),
    schedule,
  }
}

/**
 * TRY THESE TARGETS NOW, IF ANY HAS A WAITING ROW (design 7). One read (which of them have a
 * `stored` row) and one write for those that do; nothing to try writes nothing. Called by the
 * local refresh in every serving process: the job key makes the result one row per target.
 */
export async function requestMessageDelivery(
  messages: Pick<MessagesRepository, 'waitingTargets' | 'scheduleDelivery'>,
  targets: readonly DeliveryTarget[],
): Promise<void> {
  const byKey = new Map<string, DeliveryTarget>()
  for (const target of targets) byKey.set(deliveryTargetKey(target), target)
  const unique = [...byKey.values()]
  if (unique.length === 0) return
  const waiting = await messages.waitingTargets(unique)
  await messages.scheduleDelivery(
    unique.filter((_, index) => waiting[index]),
    { delayMs: 0 },
  )
}
