import { parseMessageRecordRowId } from '@podium/model'
import { serverFeatureFacts } from '../../features'
import { messages } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'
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
