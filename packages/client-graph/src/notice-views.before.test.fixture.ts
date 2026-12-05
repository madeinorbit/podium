import type { MessageNotice, PendingInteractionCard } from '@podium/client-core/values'
import { deadLetterDeliveryLine, isMessageRecordAttention } from '@podium/model'
import { machinePathBasename } from '@podium/model/browser'
import { omitGone } from './lookup'
import { pendingInteractionCard } from './notice-card'
import type { NoticeRows, NoticeSessionSummary } from './notice-schema'
import type { MobxPool } from './pool'
import { LOADING } from './worklist/rollup'

/** All payload and summary reads pass through the pool's one reader. No cold
 * payloads enter the notice indexes; a missing summary returns pending while
 * the pool coalesces its loads. Recovery never consults its target. */
function messageNotice(
  pool: MobxPool,
  id: string,
): { notice?: MessageNotice; pending: number; labelPending?: boolean } {
  const record = omitGone(pool.row('messageRecord', id))
  if (record === LOADING) return { pending: 1 }
  if (!record || !isMessageRecordAttention(record.status)) return { pending: 0 }
  const session = omitGone(pool.row('session', record.sessionId)) as
    | NoticeSessionSummary
    | typeof LOADING
    | undefined
  const label = !session
    ? 'a closed session'
    : session === LOADING
      ? 'Loading session…'
      : session.name?.trim() ||
        session.title?.trim() ||
        machinePathBasename(session.cwd ?? '') ||
        session.agentKind
  const first = record.body.trim().split('\n')[0] ?? ''
  return {
    pending: session === LOADING ? 1 : 0,
    labelPending: session === LOADING,
    notice: {
      messageId: record.id,
      sessionId: record.sessionId,
      sessionLabel: label ?? 'a closed session',
      excerpt: first.length > 80 ? `${first.slice(0, 79)}…` : first,
      status: record.status as MessageNotice['status'],
      createdAt: record.createdAt,
      line:
        record.status === 'unknown'
          ? 'not confirmed — it may or may not have arrived'
          : record.status === 'expired'
            ? 'not delivered · it waited too long'
            : deadLetterDeliveryLine(record.reason),
    },
  }
}

export function noticeMessageCount(pool: MobxPool): number {
  const attention = omitGone(pool.row('noticeAttention', 'attention'))
  return attention && attention !== LOADING ? attention.count : 0
}

export function noticeNewestMessage(pool: MobxPool) {
  const attention = omitGone(pool.row('noticeAttention', 'attention'))
  if (!attention || attention === LOADING)
    return { count: 0, notice: undefined, pending: attention === LOADING ? 1 : 0 }
  const newest = attention.newest
    ? messageNotice(pool, attention.newest)
    : { notice: undefined, pending: 0 }
  return { count: attention.count, notice: newest.notice, pending: newest.pending }
}

/** Newest notices a shipped full-log reader may observe per run. The dialog
 * demand stays O(window): the catalog arrives newest-first, so the slice
 * happens before any payload or label read, and the sort covers the window. */
export const NOTICE_MESSAGE_WINDOW = 100

export function noticeMessages(pool: MobxPool, limit = Number.POSITIVE_INFINITY) {
  const catalog = omitGone(pool.row('noticeMessageCatalog', 'catalog'))
  const notices: MessageNotice[] = [],
    pendingIds: string[] = []
  let pending = catalog === LOADING ? 1 : 0
  if (catalog && catalog !== LOADING)
    for (const id of catalog.messages.slice(0, limit)) {
      const row = messageNotice(pool, id)
      pending += row.pending
      if (row.labelPending) pendingIds.push(id)
      if (row.notice) notices.push(row.notice)
    }
  notices.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { notices, pending, pendingIds }
}

export function noticeInteractions(pool: MobxPool, sessionId: string) {
  const index = omitGone(pool.row('noticeSession', sessionId))
  const rows: NoticeRows['pendingInteraction'][] = []
  let pending = index === LOADING ? 1 : 0
  if (index && index !== LOADING)
    for (const id of index.interactions) {
      const row = omitGone(pool.row('pendingInteraction', id))
      if (row === LOADING) pending++
      else if (row?.status === 'asked') rows.push(row)
    }
  // Notice cards previously started in ID order; keep that timestamp tie rule

  rows.sort((a, b) =>
    a.askedAt < b.askedAt ? -1 : a.askedAt > b.askedAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  const cards: PendingInteractionCard[] = rows.map(pendingInteractionCard)
  return { cards, pending }
}

export function noticeRecovery(pool: MobxPool) {
  const catalog = omitGone(pool.row('noticeRecoveryCatalog', 'catalog'))
  const deadLetters: NoticeRows['outboxDeadLetter'][] = []
  let pending = catalog === LOADING ? 1 : 0
  if (catalog && catalog !== LOADING)
    for (const id of catalog.deadLetters) {
      const row = omitGone(pool.row('outboxDeadLetter', id))
      if (row === LOADING) pending++
      else if (row) deadLetters.push(row)
    }
  return { deadLetters, pending }
}

export function noticeContinuity(pool: MobxPool) {
  const recovery = omitGone(pool.row('noticeRecoveryCatalog', 'catalog'))
  // Unsent writes are a LiveStore condition (POD-5798).
  return {
    outboxSize: pool.live?.outbox.pending ?? 0,
    deadLetters: recovery && recovery !== LOADING ? recovery.deadLetters.length : 0,
    pending: recovery === LOADING ? 1 : 0,
  }
}
