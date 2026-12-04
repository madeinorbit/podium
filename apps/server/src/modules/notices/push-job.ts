import { asUserId, type NoticeKind, type NoticePushPreferences, parseNoticeRowId } from '@podium/model'
import { pushTelegramText } from '../../notify'
import { NotificationDelivery, type NotificationPushers } from '../notify/delivery'
import { DEFAULT_NOTIFICATION_PUSHERS } from '../notify/service'
import type { ReactionRunContext } from '../reactions/define'

/** A kind without a switch is inbox-only. Preferences are read by the worker. */
const PUSH_SWITCH: Readonly<Record<NoticeKind, keyof NoticePushPreferences | null>> = {
  mention: 'mention',
  'credential-attention': 'credentialAttention',
  'credential-shared': 'credentialShared',
  'harness-install-failing': 'harnessInstalls',
  'harness-ledger-rebuilt': 'harnessInstalls',
  'projector-lagging': 'serverHealth',
  'runtime-event-set-aside': null,
}

/** One recipient per notice, no sockets or machine links, at most one duplicate per route. */
export async function runNoticePush(
  ctx: Pick<ReactionRunContext, 'store' | 'attempt' | 'signal' | 'recordId'>,
  pushers: NotificationPushers = DEFAULT_NOTIFICATION_PUSHERS,
): Promise<'done'> {
      if (!ctx.store) throw new Error('a notice push requires a workspace')
      // Repeated crashes must not produce an unbounded sequence of irreversible sends.
      if (ctx.attempt > 2 || ctx.signal.aborted) return 'done'
      const store = ctx.store
      const { userId, noticeId } = parseNoticeRowId(ctx.recordId)
      const [notice] = await store.notices.openByIds([noticeId])
      if (!notice || notice.recipientUserId !== userId) return 'done'
      const toggle = PUSH_SWITCH[notice.kind as NoticeKind]
      if (toggle == null) return 'done'
      const recipient = asUserId(notice.recipientUserId)
      const settings = await store.settings.getSettingsFor(recipient)
      if (!settings.notifications.notices[toggle]) return 'done'
      // Resolve all routes before the first send. Only the two bounded external sends
      // and the runner's guarded global finish remain in the crash window.
      const botToken = await store.secrets.getOrEmpty('notifications.telegramBotToken')
      const bindings = botToken.trim() ? await store.telegramBindings.listForUser(recipient) : []
      const chatId = bindings.length === 1 ? bindings[0]?.chatId : undefined
      const delivery = new NotificationDelivery(
        {
          getSettings: () => settings,
          telegramBotToken: () => botToken,
          telegramRouteAvailable: () => chatId !== undefined,
          requestTelegram: async (input) => {
            if (chatId) await pushTelegramText({ botToken, chatId }, input.text)
          },
        },
        pushers,
      )
      await delivery.notifyExternal(
        { title: notice.title, body: notice.body ?? '' },
        recipient,
        undefined,
        async () => ctx.signal.aborted,
      )
      // No model writes or workspace lock after a send, as for attention pushes.
      return 'done'
}
