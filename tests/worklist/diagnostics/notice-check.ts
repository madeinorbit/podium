/** Fixture and private-replay comparison. Values stay in memory;
 * reports contain only counts and positions. Recovery compares parked author input. */
import type { OutboxCondition } from '@podium/client-core/live'
import { messageNotices, pendingInteractionCards } from '@podium/client-core/values'
import {
  noticeContinuity,
  noticeInteractions,
  noticeMessages,
  noticeRecovery,
} from '@podium/client-graph/notice-views'
import type { MobxPool } from '@podium/client-graph/pool'
import type { ReferenceState as Store } from './reference-state'
import { type CheckSection, compareSidebarSnapshots } from './sidebar-check'

export function checkNotices(
  pool: MobxPool,
  state: Pick<Store, 'messageRecords' | 'sessions' | 'pendingInteractions'> & {
    /** The LiveStore's outbox condition the pool should agree with (POD-5798). */
    readonly outbox: OutboxCondition
  },
  sessionIds: readonly string[],
) {
  const messages = noticeMessages(pool),
    recovery = noticeRecovery(pool),
    continuity = noticeContinuity(pool)
  const expected: CheckSection[] = [
    {
      key: 'messages',
      fields: {},
      rows: messageNotices(state.messageRecords ?? [], state.sessions ?? []).map((row) => ({
        id: row.messageId,
        fields: { ...row },
      })),
    },
  ]
  const actual: CheckSection[] = [
    {
      key: 'messages',
      fields: {},
      rows: messages.notices.map((row) => ({
        id: row.messageId,
        pending: messages.pendingIds.includes(row.messageId),
        fields: {
          messageId: row.messageId,
          sessionId: row.sessionId,
          sessionLabel: row.sessionLabel,
          excerpt: row.excerpt,
          status: row.status,
          createdAt: row.createdAt,
          line: row.line,
        },
      })),
    },
  ]
  let pending = messages.pending + recovery.pending
  for (const sessionId of sessionIds) {
    const asks = noticeInteractions(pool, sessionId)
    pending += asks.pending
    expected.push({
      key: `asks:${sessionId}`,
      fields: {},
      rows: pendingInteractionCards(state.pendingInteractions ?? [], sessionId).map((row) => ({
        id: row.id,
        fields: { ...row },
      })),
    })
    actual.push({
      key: `asks:${sessionId}`,
      fields: {},
      rows: asks.cards.map((row) => ({
        id: row.id,
        fields: {
          id: row.id,
          sessionId: row.sessionId,
          kind: row.kind,
          title: row.title,
          detail: row.detail,
          actions: row.actions,
          surface: row.surface,
          ...(row.note !== undefined ? { note: row.note } : {}),
          ...(row.inTerminal ? { inTerminal: row.inTerminal } : {}),
        },
      })),
    })
  }
  expected.push({
    key: 'recovery',
    fields: { outboxSize: state.outbox.pending },
    rows: state.outbox.deadLetters.map((row) => ({ id: row.entry.mutationId, fields: { ...row } })),
  })
  actual.push({
    key: 'recovery',
    fields: { outboxSize: continuity.outboxSize },
    rows: recovery.deadLetters.map((row) => ({ id: row.entry.mutationId, fields: { ...row } })),
  })
  const result = compareSidebarSnapshots(
    { sections: expected, pending: 0 },
    { sections: actual, pending },
  )
  return {
    differences: result.differences,
    pending: result.pending,
    positions: result.rows,
    first: result.first
      ? {
          sectionIndex: result.first.sectionIndex,
          rowIndex: result.first.rowIndex,
          field: result.first.field,
        }
      : null,
  }
}
