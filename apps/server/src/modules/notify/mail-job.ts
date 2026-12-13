import { asSessionId, asUserId, type UserId } from '@podium/model'
import type { PodiumSettings } from '@podium/runtime'
import { z } from 'zod'
import { attentionNotice } from '../../notify'
import type { SessionStore } from '../../store'
import { type JobRunContext, jobKinds } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import { NotificationDelivery } from './delivery'
import { type MailKind, mailKind, noticeMessage, unsubscribeUrl } from './mail'
import { DEFAULT_NOTIFICATION_PUSHERS } from './service'

const WINDOW_MS = 10 * 60_000
type Routes = PodiumSettings['notifications']
function enabled(routes: Routes, kind: MailKind) {
  if (routes.email === false || routes.emailMuted?.includes(kind)) return false
  switch (kind) {
    case 'mention':
      return routes.notices.mention
    case 'concertmaster-ask':
      return routes.notices.concertmasterAsk
    case 'credential-attention':
      return routes.notices.credentialAttention
    case 'agent-attention':
      return true
  }
}

/** Count one eligible notice row or waiting transition in the push's guarded finish.
 * A pending mail job coalesces the whole window without replaying phone pushes. */
export async function queueNoticeMail(
  ctx: Pick<JobRunContext<unknown>, 'signal' | 'commit' | 'mail'>,
  store: SessionStore,
  user: UserId,
  kind: MailKind,
  source: string,
  event: string,
  routes: Routes,
) {
  if (!ctx.mail || !enabled(routes, kind) || ctx.signal.aborted) return 'done' as const
  return await ctx.commit(async () => {
    if (await store.database.memberWindowPresence.isVisible(store.workspaceId, user)) return
    const { state } = await store.settings.noticeMailState(user, kind)
    if (state.source === source && state.event === event) return
    await store.settings.saveNoticeMailState(user, kind, {
      ...state,
      source,
      event,
      pending: state.pending + 1,
    })
    await scheduleJob(store.database, noticeMailJob, {
      workspaceId: store.workspaceId,
      key: kind + ':' + user,
      payload: { user, kind },
      ...(state.lastSentAt ? { due: { at: state.lastSentAt + WINDOW_MS } } : {}),
    })
  }, 'done')
}

async function currentNotice(
  store: SessionStore,
  user: UserId,
  kind: MailKind,
  source: string,
  event: string,
) {
  if (kind === 'agent-attention') {
    const session = await store.sessions.getSession(asSessionId(source))
    if (
      session?.ownerUserId !== user ||
      !session.agentStateLive ||
      !session.agentState ||
      session.agentState.since !== event ||
      session.agentState.phase === 'errored' ||
      (session.status !== 'live' && session.status !== 'starting')
    )
      return
    // A session name can be a machine path. Only the existing waiting summary goes in email.
    return attentionNotice('An agent', undefined, session.agentState)
  }
  const [notice] = await store.notices.openByIds([source])
  if (notice?.kind === kind && notice.recipientUserId === user)
    return { title: notice.title, body: notice.body ?? '' }
}

export const noticeMailJob = jobKinds.define({
  kind: 'notify.email',
  payload: z.object({ user: z.string(), kind: mailKind }),
  maxItems: 1,
  retry: { limit: 2 },
  atLimit: 'drop',
  keepHoldAtStop: true,
  run: async (ctx) => {
    const { store, mail } = ctx
    if (!store || !mail || ctx.signal.aborted || ctx.attempt > 2) return 'done'
    const { kind } = ctx.payload
    const user = asUserId(ctx.payload.user)
    // Resolve the workspace's identity and public links outside its write lock.
    const address = await mail.address(user)
    const url = address && (await mail.port.workspaceUrl(store.workspaceId))
    const link = url && (await unsubscribeUrl(store, mail.port.apiOrigin, user, kind))
    // Reserve BEFORE delivery. A crash here can lose one mail, but a takeover
    // after a provider accepted it can never send the same batch again.
    const result = await ctx.checkpoint(async () => {
      const { state, now } = await store.settings.noticeMailState(user, kind)
      if (!state.pending) return
      const at = state.lastSentAt + WINDOW_MS
      if (at > now) return { again: { at } }
      const settings = await store.settings.getSettingsFor(user)
      const notice =
        link &&
        enabled(settings.notifications, kind) &&
        (await currentNotice(store, user, kind, state.source, state.event))
      const send =
        notice && !(await ctx.database.memberWindowPresence.isVisible(store.workspaceId, user))
      await store.settings.saveNoticeMailState(user, kind, {
        ...state,
        pending: 0,
        lastSentAt: send ? now : state.lastSentAt,
      })
      if (notice && send) return { notice, settings, count: state.pending }
    })
    if (!result) return 'done'
    if (result.again) return { again: result.again }
    if (!address || !url || !link || ctx.signal.aborted) return 'done'
    const delivery = new NotificationDelivery(
      { getSettings: () => result.settings },
      {
        ...DEFAULT_NOTIFICATION_PUSHERS,
        email: async (to, notice) =>
          await mail.port.send(noticeMessage(to, notice, url, link, result.count)),
      },
    )
    await delivery.notifyEmail(address, result.notice)
    return 'done'
  },
})
