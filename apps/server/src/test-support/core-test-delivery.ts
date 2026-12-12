/**
 * THE MESSAGE DELIVERY JOB INSIDE A CORE (POD-7917): save waiting rows without an attempt (as a
 * send whose process died after its commit leaves them), save a change to sessions through the
 * ordinary write path (every serving process hears it through its local refresh), and read what
 * this process's delivery job runs did, the rows, their job rows and the queued input.
 */
import { asSessionId, asThreadId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import { MESSAGE_DELIVERY_JOB } from '../modules/messages/delivery-job-schedule'
import type { MessageRow } from '../store'
import { seedMessage } from './seed-message'
import { seedSessionRow } from './session-row-seed'

export type CoreDeliveryOp =
  /** Save stored rows to these sessions or issues, with no attempt. */
  | {
      action: 'seed'
      messages: readonly { id: string; toKind: 'session' | 'issue'; toId: string }[]
    }
  /** Save a change to each session (its last activity), as an ordinary write. */
  | { action: 'touch'; sessionIds: readonly string[] }
  /** This process's delivery job runs since it started. */
  | { action: 'runs' }
  /** The rows' statuses, the `messages.deliver` rows and each session's queued input. */
  | { action: 'state'; ids: readonly string[]; sessionIds: readonly string[] }

/** One run of the delivery job in a process: its target key and its span. */
export interface CoreDeliveryRun {
  readonly key: string
  readonly pid: number
  readonly start: number
  readonly end: number
}

/** Filled by the Core's wrapper of the service's `deliverTarget`. */
export const coreDeliveryRuns: CoreDeliveryRun[] = []

function stored(id: string, toKind: 'session' | 'issue', toId: string): MessageRow {
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'system',
    fromName: 'core-delivery-test',
    fromSession: null,
    fromIssue: null,
    toKind,
    toId,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: `delivery job ${id}`,
    expiresAt: null,
    createdAt: new Date().toISOString(),
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
  }
}

export function coreTestDelivery(registry: SessionRegistry) {
  const store = registry.sessionStore
  return async (op: CoreDeliveryOp): Promise<unknown> => {
    if (op.action === 'seed') {
      for (const message of op.messages)
        await seedMessage(store.messages, stored(message.id, message.toKind, message.toId))
      return null
    }
    if (op.action === 'touch') {
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('the delivery fixture needs the writing composition')
      await composition.writes.system('boot.reconcile').commit({
        write: async (scope) => {
          for (const id of op.sessionIds) {
            const row = await store.sessions.getSession(asSessionId(id))
            if (!row) throw new Error(`no session ${id}`)
            await seedSessionRow(store, scope, {
              ...row,
              lastActiveAt: new Date().toISOString(),
            })
          }
        },
      })
      return null
    }
    if (op.action === 'runs') return [...coreDeliveryRuns]
    return {
      messages: (await store.messages.getMessages(op.ids)).map((row) => ({
        id: row.id,
        deliveryStatus: row.deliveryStatus,
        deliveredTo: row.deliveredTo,
      })),
      jobs: (await store.database.jobs.ofKind(store.workspaceId, MESSAGE_DELIVERY_JOB.kind)).map(
        (row) => ({ key: row.key, dueAt: row.dueAt, holder: row.holder }),
      ),
      queued: Object.fromEntries(
        await Promise.all(
          op.sessionIds.map(async (id) => [
            id,
            (await store.sync.listQueuedMessages(asSessionId(id))).map(
              (row) => (row as { id?: string }).id ?? null,
            ),
          ]),
        ),
      ),
      now: Date.now(),
    }
  }
}
