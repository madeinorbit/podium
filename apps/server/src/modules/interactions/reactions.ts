import { asSessionId } from '@podium/model'
import { sessions } from '../../migrations/schema'
import { defineReaction } from '../reactions/define'
import { closeInteractionsOfSession } from './session-ended'

export const interactionsCloseForEndedSession = defineReaction({
  id: 'interactions.close-for-ended-session',
  description: 'Close the open questions of a session once it has ended.',
  on: {
    kind: 'session',
    sources: [{ table: sessions, ops: ['u', 'd'], columns: [sessions.status] }],
  },
  key: 'record',
  maxItems: 1,
  run: async (ctx) => {
    const store = ctx.store
    if (store === undefined) throw new Error('session follow-ups require a workspace')
    return await ctx.commit(async () => {
      const session = await store.sessions.getSession(ctx.recordId)
      if (session !== undefined && session.status !== 'exited') return
      await closeInteractionsOfSession(store, asSessionId(ctx.recordId))
    }, 'done')
  },
})
