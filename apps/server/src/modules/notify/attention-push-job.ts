import { asSessionId, asUserId, machinePathBasename } from '@podium/model'
import { attentionNotice } from '../../notify'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { sessionNowOf } from '../live-readings/session-now'
import { ATTENTION_PUSH } from './attention-push'
import { NotificationDelivery, type NotificationPushers } from './delivery'
import { queueNoticeMail } from './mail-job'
import { DEFAULT_NOTIFICATION_PUSHERS } from './service'

/** One session, no sockets or machine links. Network work is outside every transaction. */
export function defineAttentionPushJob(
  registry: JobKinds,
  pushers: NotificationPushers = DEFAULT_NOTIFICATION_PUSHERS,
) {
  return registry.define({
    ...ATTENTION_PUSH,
    maxItems: 1,
    holdMs: 60_000,
    retry: { limit: 2 },
    atLimit: 'drop',
    run: async (ctx) => {
      if (!ctx.store) throw new Error('an attention push requires a workspace')
      const store = ctx.store
      const sessionId = asSessionId(ctx.key)
      // Always re-read: the state that created this job may already have been undone.
      const session = await store.sessions.getSession(sessionId)
      const ownerUserId = asUserId(ctx.payload.ownerUserId)
      if (
        !session ||
        session.ownerUserId !== ownerUserId ||
        (session.status !== 'starting' && session.status !== 'live')
      )
        return 'done'
      const state = (await sessionNowOf(store, sessionId))?.state
      const name = session.name || session.title || machinePathBasename(session.cwd) || 'agent'
      const notice = state && attentionNotice(name, state)
      if (!notice || ctx.signal.aborted) return 'done'
      // A repeated crash cannot produce an unbounded sequence of irreversible sends.
      if (ctx.attempt > 2) return 'done'
      // Resolve the route before sending. Only the job's finish remains in the crash window.
      const settings = await store.settings.getSettingsFor(ownerUserId)
      const delivery = new NotificationDelivery(
        {
          getSettings: () => settings,
        },
        pushers,
      )
      await delivery.notifyExternal(
        notice,
        ownerUserId,
        async () =>
          ctx.signal.aborted ||
          (await ctx.database.memberWindowPresence.isVisible(store.workspaceId, ownerUserId)),
      )
      if (ctx.mail && state.state === 'blocked')
        return await queueNoticeMail(
          ctx,
          store,
          ownerUserId,
          'agent-attention',
          sessionId,
          state.since,
          settings.notifications,
        )
      return 'done'
    },
  })
}

export const attentionPushJob = defineAttentionPushJob(jobKinds)
