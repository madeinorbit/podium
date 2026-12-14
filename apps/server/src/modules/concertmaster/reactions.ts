import { parseConcertmasterEntryRowId, parseMessageRecordRowId } from '@podium/model'
import { serverFeatureFacts } from '../../features'
import { concertmasterEntries, messages } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'
import { reconcileAskNotice } from './ask-attention'
import { recordDeliveredMessage } from './delivered'

export const concertmasterRecordDelivered = defineReaction({
  id: 'concertmaster.record-delivered',
  description: "Add a person's confirmed message to the Concertmaster conversation once.",
  on: {
    kind: 'message',
    sources: [{ table: messages, ops: ['i', 'u'], columns: [messages.deliveryStatus] }],
  },
  key: 'record',
  maxItems: 1,
  run: async (ctx) => {
    const store = ctx.store
    if (store === undefined) throw new Error('recording a delivered message requires a workspace')
    const { messageId } = parseMessageRecordRowId(ctx.recordId)
    const facts = serverFeatureFacts()
    return await ctx.commit(
      async () => await recordDeliveredMessage(store, messageId, facts),
      'done',
    )
  },
})

export const concertmasterAskAttention = defineReaction({
  id: 'concertmaster.ask-attention',
  description: "Keep a Concertmaster ask's inbox notice open while the ask is.",
  on: {
    kind: 'concertmasterEntry',
    sources: [
      {
        table: concertmasterEntries,
        ops: ['i', 'u', 'd'],
        columns: [concertmasterEntries.status],
      },
    ],
  },
  // An ask only: a say, an ack or a person's message schedules nothing. A removal carries no
  // built record, and the run reads the row itself.
  when: (change) => {
    const value = change.value as { kind?: unknown } | undefined
    return value === undefined || value.kind === 'ask'
  },
  key: 'record',
  maxItems: 1,
  run: async (ctx) => {
    const store = ctx.store
    if (store === undefined) throw new Error('an ask notice requires a workspace')
    // The record id is the feed id: the session, then the entry.
    const { entryId } = parseConcertmasterEntryRowId(ctx.recordId)
    const facts = serverFeatureFacts()
    return await ctx.commit(async () => await reconcileAskNotice(store, entryId, facts), 'done')
  },
})
