import { randomUUID } from 'node:crypto'
import type { DeliveryJournal, DeliveryOutcome } from '@podium/harness/driver/host'
import { mergeHarnessRefs, type SessionId } from '@podium/model'
import {
  isDurableRuntimeEvent,
  RuntimeEventBody as RuntimeEventBodySchema,
  type RuntimeEventMessage as RuntimeEventFrame,
} from '@podium/protocol/daemon'
import type { ItemPositionStore, ReportStore } from './db'

/** The `type` of a runtime event in the report store. */
export const RUNTIME_EVENT_TYPE = 'runtimeEvent'

export type DurableRuntimeEvent = RuntimeEventFrame & { deliveryId: string }

export interface RuntimeEventOutbox {
  deliveryJournal(sessionId: SessionId): DeliveryJournal
  /** Durable when it returns. A second enqueue of the same delivery and content does nothing. */
  enqueue(event: DurableRuntimeEvent): void
  /**
   * THE VALUE KIND (ADR 15 D6): state that travels as a whole value replacing the last one.
   * Only the newest report with one `key` waits: a waiting report with the same key is removed,
   * and this one goes to the end of the send order under a new delivery id (the event's own when
   * it has one, which must then be new; otherwise a fresh one). A late confirmation of the
   * replaced id finds nothing and returns false, as an unknown id does. Durable when it returns;
   * returns the event as stored, delivery id included, for the caller to send.
   */
  enqueueValue(key: string, event: RuntimeEventFrame): DurableRuntimeEvent
  /** Remove exactly the confirmed delivery; false when it was not waiting. */
  acknowledge(deliveryId: string): boolean
  /** Constant-time count of retained deliveries, without materializing pending(). */
  readonly pendingCount: number
  /** Every waiting runtime event in send order. Reads the whole backlog, which its callers send. */
  pending(): readonly DurableRuntimeEvent[]
  /** Resolves at once: every write is durable or committed before its call returns. */
  settled(): Promise<void>
  /** Nothing to release: the database belongs to the daemon and closes after the last store. */
  close(): void
  /** Drop this link's reports, preserving the delivery journal of running sessions. */
  discard(): void
}

/** Prepare at the host boundary, including the window before transport exists.
 * Explicit ids retain their original delivery contract across upgrades. */
export function prepareRuntimeEventDelivery(
  outbox: RuntimeEventOutbox,
  message: RuntimeEventFrame,
): RuntimeEventFrame {
  if (message.deliveryId === undefined && !isDurableRuntimeEvent(message.event)) return message
  const retained = { ...message, deliveryId: message.deliveryId ?? randomUUID() }
  outbox.enqueue(retained)
  return retained
}

/** What the delivery queue knows about one row it types (`delivery_records`). */
export interface TypingRecord {
  sessionId: SessionId
  rowId: string
  storedAt?: string
  startedAt?: string
  outcome?: DeliveryOutcome
}

export function deliveryBody(value: unknown): DeliveryOutcome {
  const parsed = RuntimeEventBodySchema.parse(value)
  if (parsed.t !== 'delivery') throw new Error('invalid runtime delivery outcome')
  return parsed as DeliveryOutcome
}

/**
 * A row's record after `outcome` arrives, or `undefined` when the record does not change.
 *
 * A contradiction is reported, not a new final status. Accepted reports may also arrive after a
 * final outcome through an asynchronous consumer. Queue receipts and outbound events share these
 * records: the receipt is recorded synchronously even when a family's event stream is consumed
 * asynchronously.
 */
export function mergeOutcome(
  prior: TypingRecord | undefined,
  sessionId: SessionId,
  outcome: DeliveryOutcome,
): TypingRecord | undefined {
  const previous = prior?.outcome
  if (
    previous &&
    (previous.outcome === 'dropped' ||
      (previous.outcome === 'failed' && previous.cause !== 'unconfirmed') ||
      (previous.outcome !== 'accepted' && outcome.outcome === 'accepted') ||
      (previous.outcome === 'delivered' && outcome.outcome !== 'delivered'))
  )
    return undefined
  if (previous?.outcome === 'delivered' && outcome.outcome === 'delivered') {
    const transcriptItem = outcome.transcriptItem ?? previous.transcriptItem
    const harnessRef = mergeHarnessRefs(previous.harnessRef, outcome.harnessRef)
    outcome = {
      ...outcome,
      ...(transcriptItem ? { transcriptItem } : {}),
      ...(harnessRef ? { harnessRef } : {}),
    }
  }
  if (JSON.stringify(previous) === JSON.stringify(outcome)) return undefined
  return { ...prior, sessionId, rowId: outcome.rowId, outcome }
}

/**
 * Whether the server's confirmation of `event` settles its row, so the record can go. An
 * accepted hold is not settled. A final confirmation retires its fence even if an earlier
 * accepted report is still waiting for its own.
 */
export function confirmationSettles(
  saved: TypingRecord | undefined,
  event: Extract<RuntimeEventFrame['event'], { t: 'delivery' }>,
): boolean {
  return (
    event.outcome !== 'accepted' &&
    (!saved?.outcome || JSON.stringify(saved.outcome) === JSON.stringify(deliveryBody(event)))
  )
}

/**
 * THE DURABLE OUTBOX FOR RUNTIME EVENTS, ON THE DAEMON DATABASE (POD-7687; before it POD-4261).
 *
 * ---------------------------------------------------------------------------
 * WHAT WENT WRONG ONCE, AND MUST NOT AGAIN
 * ---------------------------------------------------------------------------
 *
 * This store used to persist by serialising the ENTIRE pending set — pretty-printed — then
 * writeFileSync + fsync + rename + a second fsync on the directory, on EVERY enqueue AND every
 * acknowledge. Every driven session mirrors its observations, transcript deltas, exits, cwd,
 * drafts and context into durable events; on a box with ~134 live sessions that converted the
 * daemon's whole frame volume into whole-file fsyncs on the main thread.
 *
 * And it did not merely get slow, it spiralled, because entries are retired only on
 * acknowledge: the main thread blocks in fsync, the link cannot be serviced and drops, no
 * acknowledgements arrive, the pending set GROWS, every subsequent write serialises a bigger set,
 * and the reconnect replays the whole backlog at once. O(n^2) with positive feedback, observed as
 * 26 link losses in 17 minutes with the daemon pinned.
 *
 * POD-4261 replaced that with an append-only journal (one record and one fsync per event) and
 * POD-7438 moved acknowledgement fsyncs off the daemon thread. POD-7687 moved the store into the
 * daemon database (`db/reports.ts`), keeping the shape that cannot spiral:
 *
 * - ONE ENQUEUE IS ONE INSERTED ROW AND ONE COMMIT. Every enqueue, typing fence and delivery
 *   outcome is on disk before the call returns, so a reopen right after an enqueue still sees the
 *   event: the daemon's at-least-once delivery rests on that, and it is not traded for throughput.
 * - ONE ACKNOWLEDGE IS ONE DELETED ROW, committed without waiting for the disk. Losing one in a
 *   crash costs one idempotent replay of an event the server already deduplicates by delivery
 *   id; it never loses an event. A process kill loses nothing.
 * - NOTHING ON THOSE PATHS READS, REWRITES OR SERIALISES THE BACKLOG: not enqueue, not
 *   acknowledge, not pendingCount. Their cost does not depend on how many events wait
 *   (`runtime-event-outbox.cost.integration.test.ts` holds it to that).
 * - Writes that belong together are one transaction: a delivery event and the record it updates,
 *   a confirmation and the record it retires, a replaced value and its successor.
 *
 * Only pending() reads the backlog, because its callers send all of it (a reconnect replay, a
 * retry tick).
 */
export function createRuntimeEventOutbox(
  store: ReportStore,
  options: {
    /** The daemon database's `database_id`, which the delivery journal reports as its id. */
    readonly journalId?: string
    /**
     * Each session's last finished item (POD-9055): a live finished item moves it in the
     * transaction that stores the item's row.
     */
    readonly itemPositions?: Pick<ItemPositionStore, 'advance'>
  } = {},
): RuntimeEventOutbox {
  let discarded = false
  const load = (sessionId: SessionId, rowId: string): TypingRecord | undefined => {
    const row = store.readDeliveryRecord(sessionId, rowId)
    if (!row) return undefined
    return {
      sessionId,
      rowId,
      ...(row.storedAt ? { storedAt: row.storedAt } : {}),
      ...(row.startedAt ? { startedAt: row.startedAt } : {}),
      ...(row.outcome ? { outcome: JSON.parse(row.outcome) as DeliveryOutcome } : {}),
    }
  }
  const save = (record: TypingRecord): void =>
    store.writeDeliveryRecord({
      sessionId: record.sessionId,
      rowId: record.rowId,
      ...(record.storedAt ? { storedAt: record.storedAt } : {}),
      ...(record.startedAt ? { startedAt: record.startedAt } : {}),
      ...(record.outcome ? { outcome: JSON.stringify(record.outcome) } : {}),
    })
  const retainOutcome = (sessionId: SessionId, outcome: DeliveryOutcome): void => {
    const next = mergeOutcome(load(sessionId, outcome.rowId), sessionId, outcome)
    if (next) save(next)
  }
  /**
   * A stored delivery event updates its row's record, and a live finished item its session's
   * position, in the transaction that stores it.
   */
  const track = (event: DurableRuntimeEvent): void => {
    const body = event.event
    if (body.t === 'item' && body.item.kind === 'complete' && body.provenance === 'live') {
      options.itemPositions?.advance(event.sessionId, body.item.item)
      return
    }
    if (body.t !== 'delivery') return
    retainOutcome(event.sessionId, deliveryBody(body))
  }
  const storeEvent = (event: DurableRuntimeEvent, valueKey?: string): void => {
    if (discarded) return
    store.transaction(() => {
      const { stored } = store.insert({
        deliveryId: event.deliveryId,
        type: RUNTIME_EVENT_TYPE,
        body: JSON.stringify(event),
        ...(valueKey !== undefined ? { valueKey } : {}),
      })
      if (stored) track(event)
    })
  }

  return {
    deliveryJournal(sessionId) {
      return {
        ...(options.journalId !== undefined ? { id: options.journalId } : {}),
        read(rowId) {
          const saved = load(sessionId, rowId)
          const event = saved?.outcome
          if (event?.t === 'delivery') {
            const { t, outcome, held, reason, cause, transcriptItem, harnessRef } = event
            return {
              typingStarted: true,
              outcome: {
                t,
                rowId,
                outcome,
                ...(held ? { held } : {}),
                ...(reason ? { reason } : {}),
                ...(cause ? { cause } : {}),
                ...(transcriptItem ? { transcriptItem } : {}),
                ...(harnessRef ? { harnessRef } : {}),
              },
            }
          }
          return saved ? { typingStarted: saved.startedAt !== undefined } : undefined
        },
        store(rowId) {
          store.transaction(() => {
            if (load(sessionId, rowId)) return
            save({ sessionId, rowId, storedAt: new Date().toISOString() })
          })
        },
        start(rowId) {
          store.transaction(() => {
            const saved = load(sessionId, rowId)
            if (saved?.startedAt) return
            save({ ...saved, sessionId, rowId, startedAt: new Date().toISOString() })
          })
        },
        clear(rowId) {
          store.transaction(() => {
            const saved = load(sessionId, rowId)
            if (!saved?.startedAt) return
            if (saved.outcome || saved.storedAt) {
              const { startedAt: _started, ...untyped } = saved
              save(untyped)
            } else store.deleteDeliveryRecord(sessionId, rowId)
          })
        },
        record(outcome) {
          // A failed write throws before anything is published: the queue observes the error.
          store.transaction(() => retainOutcome(sessionId, outcome))
        },
        forget(rowId) {
          store.transaction(() => store.deleteDeliveryRecord(sessionId, rowId))
        },
      }
    },
    enqueue(event) {
      storeEvent(event)
    },
    enqueueValue(key, frame) {
      const event = { ...frame, deliveryId: frame.deliveryId ?? randomUUID() }
      storeEvent(event, key)
      return event
    },
    acknowledge(deliveryId) {
      return store.relaxedTransaction(() => {
        const removed = store.remove(deliveryId, RUNTIME_EVENT_TYPE)
        if (!removed) return false
        const event = JSON.parse(removed.body) as DurableRuntimeEvent
        if (event.event.t === 'delivery') {
          const saved = load(event.sessionId, event.event.rowId)
          if (confirmationSettles(saved, event.event))
            store.deleteDeliveryRecord(event.sessionId, event.event.rowId)
        }
        return true
      })
    },
    get pendingCount() {
      return store.count(RUNTIME_EVENT_TYPE)
    },
    pending: () =>
      store
        .list(RUNTIME_EVENT_TYPE)
        .map((report) => JSON.parse(report.body) as DurableRuntimeEvent),
    settled: () => Promise.resolve(),
    close() {},
    discard() {
      discarded = true
      store.transaction(() => {
        for (const report of store.list(RUNTIME_EVENT_TYPE))
          store.remove(report.deliveryId, RUNTIME_EVENT_TYPE)
      })
    },
  }
}
