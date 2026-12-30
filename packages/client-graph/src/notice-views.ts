import {
  comparePendingInteractions,
  type MessageNotice,
  type PendingInteractionCard,
} from '@podium/client-core/values'
import { companion, lazy } from '@podium/mobx-helpers'
import { deadLetterDeliveryLine, isMessageRecordAttention } from '@podium/model'
import { machinePathBasename } from '@podium/model/browser'
import { omitGone } from './lookup'
import type { MessageModel, PendingInteractionModel } from './message-models'
import { answerSentNote, isAnswerSent, pendingInteractionCard } from './notice-card'
import type { NoticeRows } from './notice-schema'
import type { MobxPool } from './pool'
import { LOADING } from './worklist/rollup'

export class NoticeMessage implements MessageNotice {
  readonly messageId: string
  constructor(
    readonly message: MessageModel,
    private readonly pool: MobxPool,
  ) {
    this.messageId = message.id
  }
  get sessionId() {
    return this.message.sessionId!
  }
  get status() {
    return this.message.status as MessageNotice['status']
  }
  get createdAt() {
    return this.message.createdAt
  }
  @lazy get sessionLabel(): string {
    const session = this.pool.sessionObject(this.sessionId)
    if (!session.known) {
      const row = this.pool.row('session', this.sessionId)
      return typeof row === 'symbol' ? 'Loading session…' : 'a closed session'
    }
    return (
      session.name?.trim() ||
      session.title?.trim() ||
      machinePathBasename(session.cwd ?? '') ||
      session.agentKind ||
      'a closed session'
    )
  }
  @lazy get excerpt(): string {
    const first = this.message.body.trim().split('\n')[0] ?? ''
    return first.length > 80 ? `${first.slice(0, 79)}…` : first
  }
  @lazy get line(): string {
    return this.status === 'unknown'
      ? 'not confirmed — it may or may not have arrived'
      : this.status === 'expired'
        ? 'not delivered · it waited too long'
        : deadLetterDeliveryLine(this.message.reason)
  }
}
export class NoticeInteraction implements PendingInteractionCard {
  readonly id: string
  constructor(
    readonly interaction: PendingInteractionModel,
    private readonly pool?: MobxPool,
  ) {
    this.id = interaction.id
  }
  @lazy private get card() {
    return pendingInteractionCard(this.interaction)
  }
  get sessionId() {
    return this.interaction.sessionId
  }
  get confirmationAt() {
    return this.card.confirmationAt
  }
  get kind() {
    return this.interaction.kind
  }
  @lazy get title() {
    return this.card.title
  }
  @lazy get detail() {
    return this.card.detail
  }
  @lazy get actions() {
    return this.card.actions
  }
  @lazy get inTerminal() {
    return this.card.inTerminal
  }
  @lazy get note() {
    // An answer on its way (POD-8064) waits for the session's machine while that machine is known
    // to be offline; the session is read once it is here.
    if (isAnswerSent(this.interaction) && this.pool !== undefined) {
      const id = this.interaction.sessionId
      if (this.pool.resident('session', id) === 'resident') {
        const session = this.pool.sessionObject(id)
        return answerSentNote(
          session.reconnecting ? (session.machineName ?? 'its machine') : undefined,
        )
      }
    }
    return this.card.note
  }
  @lazy get surface() {
    return this.card.surface
  }
}
class Notices {
  constructor(private readonly pool: MobxPool) {}
  readonly message = companion((message: MessageModel) => new NoticeMessage(message, this.pool))
  readonly interaction = companion(
    (interaction: PendingInteractionModel) => new NoticeInteraction(interaction, this.pool),
  )
}
export function noticeCompanions(pool: MobxPool) {
  return pool.sources.view('notice-companions', () => new Notices(pool))
}

/** All payload and summary reads pass through the pool's one reader. No cold
 * payloads enter the notice indexes; a missing summary returns pending while
 * the pool coalesces its loads. Recovery never consults its target. */
function messageNotice(
  pool: MobxPool,
  id: string,
): { notice?: NoticeMessage; pending: number; labelPending?: boolean } {
  const message = omitGone(pool.model('messageRecord', id))
  if (message === LOADING) return { pending: 1 }
  if (!message || !isMessageRecordAttention(message.status)) return { pending: 0 }
  const notice = noticeCompanions(pool).message(message)
  const labelPending = pool.resident('session', notice.sessionId) === 'loading'
  return { notice, pending: labelPending ? 1 : 0, labelPending }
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
  const notices: NoticeMessage[] = [],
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
  const rows: PendingInteractionModel[] = []
  let pending = index === LOADING ? 1 : 0
  if (index && index !== LOADING)
    for (const id of index.interactions) {
      const row = omitGone(pool.model('pendingInteraction', id))
      if (row === LOADING) pending++
      // An open ask, or an answer on its way to the machine (POD-8064).
      else if (row?.status === 'asked' || (row !== undefined && isAnswerSent(row))) rows.push(row)
    }
  // Keep the existing ID tie-breaker for equal timestamps.
  rows.sort((a, b) => comparePendingInteractions(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const cards: PendingInteractionCard[] = rows.map((row) => noticeCompanions(pool).interaction(row))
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

/** Row-local delivery attention over the existing session index, never the full log.
 * A confirmed failure takes precedence over an uncertain delivery. */
export function noticeSessionDeliveryAttention(
  pool: MobxPool,
  sessionId: string,
): 'failed' | 'unknown' | undefined {
  const index = omitGone(pool.row('noticeSession', sessionId))
  if (!index || index === LOADING) return undefined
  let attention: 'unknown' | undefined
  for (const id of index.messages) {
    const message = omitGone(pool.model('messageRecord', id))
    if (!message || message === LOADING || message.noticeDismissedAt) continue
    if (!isMessageRecordAttention(message.status)) continue
    if (message.status !== 'unknown') return 'failed'
    attention = 'unknown'
  }
  return attention
}
