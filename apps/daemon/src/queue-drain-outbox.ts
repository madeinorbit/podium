import type { RuntimeQueueDrainAbandonedMessage as QueueDrainMessage } from '@podium/protocol/daemon'
import type { ReportStore } from './db'

/** The `type` of a queue-drain report in the report store. */
export const QUEUE_DRAIN_TYPE = 'runtimeQueueDrainAbandoned'

export type DurableQueueDrainReport = QueueDrainMessage & { reportId: string }

export interface QueueDrainOutbox {
  enqueue(report: DurableQueueDrainReport): void
  acknowledge(reportId: string): boolean
  pending(): readonly DurableQueueDrainReport[]
}

/**
 * The one durable daemon queue whose loss would strand a server receipt.
 *
 * Enqueue is synchronous on purpose: the terminal driver drops its in-memory turn immediately
 * after this call returns, so returning before the report is on disk would merely move the
 * disconnect window one layer down. Since POD-7687 a report is one row of the daemon database's
 * `reports` table, under its `reportId`, in the send order every report shares; the enqueue is one
 * committed insert, durable before it returns, and an acknowledge deletes that one row.
 */
export function createQueueDrainOutbox(store: ReportStore): QueueDrainOutbox {
  return {
    enqueue(report) {
      store.insert({
        deliveryId: report.reportId,
        type: QUEUE_DRAIN_TYPE,
        body: JSON.stringify(report),
      })
    },
    acknowledge(reportId) {
      return store.remove(reportId, QUEUE_DRAIN_TYPE) !== undefined
    },
    pending: () =>
      store
        .list(QUEUE_DRAIN_TYPE)
        .map((report) => JSON.parse(report.body) as DurableQueueDrainReport),
  }
}
