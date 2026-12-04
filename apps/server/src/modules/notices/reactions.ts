import { notices } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'
import { runNoticePush } from './push-job'

export const noticePushReaction = defineReaction({
  id: 'notices.push',
  description: 'Send a new inbox notice through its recipient’s enabled push channels.',
  on: { kind: 'inboxNotice', sources: [{ table: notices, ops: ['i'] }] },
  maxItems: 1,
  holdMs: 60_000,
  retry: { limit: 2 },
  atLimit: 'drop',
  run: async (ctx) => await runNoticePush(ctx),
})
