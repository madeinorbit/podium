import {
  asUserId,
  type NoticeKind,
  type NoticePushPreferences,
  parseNoticeRowId,
} from '@podium/model'
import { NotificationDelivery, type NotificationPushers } from '../notify/delivery'
import { queueNoticeMail } from '../notify/mail-job'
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
  'concertmaster-ask': 'concertmasterAsk',
}

/**
 * Kinds that call for the person now, pushed like an agent's attention: only while no Podium
 * window of theirs is visible, since a visible window shows them already (POD-8422).
 */
const WHILE_AWAY: ReadonlySet<NoticeKind> = new Set(['concertmaster-ask'])

/** One recipient per notice, no sockets or machine links, at most one duplicate per route. */
export async function runNoticePush(
  ctx: Pick<
    ReactionRunContext,
    'store' | 'database' | 'attempt' | 'signal' | 'recordId' | 'mail' | 'commit'
  >,
  pushers: NotificationPushers = DEFAULT_NOTIFICATION_PUSHERS,
): Promise<'done' | undefined> {
  if (!ctx.store) throw new Error('a notice push requires a workspace')
  // Repeated crashes must not produce an unbounded sequence of irreversible sends.
  if (ctx.attempt > 2 || ctx.signal.aborted) return 'done'
  const store = ctx.store
  const { userId, noticeId } = parseNoticeRowId(ctx.recordId)
  const [notice] = await store.notices.openByIds([noticeId])
  if (!notice || notice.recipientUserId !== userId) return 'done'
  const kind = notice.kind as NoticeKind
  const toggle = PUSH_SWITCH[kind]
  if (toggle == null) return 'done'
  const recipient = asUserId(notice.recipientUserId)
  const settings = await store.settings.getSettingsFor(recipient)
  if (!settings.notifications.notices[toggle]) return 'done'
  // Resolve the route before sending; the runner's guarded finish follows it.
  const delivery = new NotificationDelivery(
    {
      getSettings: () => settings,
    },
    pushers,
  )
  await delivery.notifyExternal(
    { title: notice.title, body: notice.body ?? '' },
    recipient,
    async () =>
      ctx.signal.aborted ||
      (WHILE_AWAY.has(kind) &&
        (await ctx.database.memberWindowPresence.isVisible(store.workspaceId, recipient))),
  )
  if (
    ctx.mail &&
    (kind === 'mention' || kind === 'concertmaster-ask' || kind === 'credential-attention')
  )
    return await queueNoticeMail(
      ctx,
      store,
      recipient,
      kind,
      noticeId,
      noticeId,
      settings.notifications,
    )
  return 'done'
}
