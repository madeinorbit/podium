import { asSessionId, asUserId, machinePathBasename } from '@podium/model'
import { attentionNotice, pushTelegramText } from '../../notify'
import type { SessionStore } from '../../store'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { ATTENTION_PUSH } from './attention-push'
import {
  NotificationDelivery,
  type NotificationDeliveryDeps,
  type NotificationPushers,
} from './delivery'
import { DEFAULT_NOTIFICATION_PUSHERS } from './service'

/** One session, no sockets or machine links. Network work is outside every transaction. */
export function defineAttentionPushJob(
  registry: JobKinds,
  pushers: NotificationPushers = DEFAULT_NOTIFICATION_PUSHERS,
  telegramRequest?: (
    store: SessionStore,
    input: Parameters<NonNullable<NotificationDeliveryDeps['requestTelegram']>>[0],
  ) => Promise<void>,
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
        (session.status !== 'starting' && session.status !== 'live') ||
        !session.agentState ||
        !session.agentStateLive
      )
        return 'done'
      const name = session.name || session.title || machinePathBasename(session.cwd) || 'agent'
      const notice = attentionNotice(name, undefined, session.agentState)
      if (!notice || ctx.signal.aborted) return 'done'
      // A repeated crash cannot produce an unbounded sequence of irreversible sends.
      if (ctx.attempt > 2) return 'done'
      // Resolve every route before the first send. Once a send starts, only the other
      // bounded send and the job's finish remain in the crash window.
      const settings = await store.settings.getSettingsFor(ownerUserId)
      const botToken = await store.secrets.getOrEmpty('notifications.telegramBotToken')
      const bindings = botToken.trim() ? await store.telegramBindings.listForUser(ownerUserId) : []
      const chatId = bindings.length === 1 ? bindings[0]?.chatId : undefined
      const topic =
        chatId && session.issueId
          ? await store.messagingTopics.getByIssue(chatId, session.issueId)
          : undefined
      const delivery = new NotificationDelivery(
        {
          getSettings: () => settings,
          telegramBotToken: () => botToken,
          telegramRouteAvailable: () => chatId !== undefined,
          requestTelegram: async (input) => {
            if (telegramRequest) await telegramRequest(store, input)
            else if (chatId)
              await pushTelegramText({ botToken, chatId }, input.text, {
                ...(topic?.threadRef ? { threadRef: topic.threadRef } : {}),
              })
          },
        },
        pushers,
      )
      await delivery.notifyExternal(
        notice,
        ownerUserId,
        sessionId,
        async () =>
          ctx.signal.aborted ||
          (await ctx.database.memberWindowPresence.isVisible(store.workspaceId, ownerUserId)),
      )
      // No model writes: the runner's very next statement is the guarded global finish,
      // which avoids waiting for this workspace's record-write lock after a send.
      return 'done'
    },
  })
}

export const attentionPushJob = defineAttentionPushJob(jobKinds)
