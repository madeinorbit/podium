import { timingSafeEqual } from 'node:crypto'
import { asUserId, type UserId } from '@podium/model'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AttentionNotice } from '../../notify'
import type { SessionStore } from '../../store'
import { NOTICE_BODY_MAX } from '../notices/emit'

export interface NoticeMailPort {
  /** Browser links use the app origin, unsubscribe uses the API origin. */
  workspaceUrl(workspaceId: string): Promise<string | undefined>
  apiOrigin: string
  send(message: {
    to: string
    subject: string
    text: string
    headers: { 'List-Unsubscribe': string }
  }): Promise<void>
}

export interface WorkerMail {
  port: NoticeMailPort
  address(member: UserId): Promise<string | undefined>
}

export const mailKind = z.enum([
  'mention',
  'concertmaster-ask',
  'credential-attention',
  'agent-attention',
])
export type MailKind = z.infer<typeof mailKind>
const claims = z.tuple([z.string(), z.string(), mailKind, z.number().int()])
const path = '/notifications/unsubscribe'

/** Only workspace identity, member, kind and issuance time. No account data. */
export async function unsubscribeUrl(
  store: SessionStore,
  apiOrigin: string,
  user: UserId,
  kind: MailKind,
) {
  const payload = Buffer.from(JSON.stringify([store.workspaceId, user, kind, Date.now()])).toString(
    'base64url',
  )
  const mac = await store.vault.unsubscribeMac(payload, true)
  if (!mac) throw new Error('No notification signing key')
  const url = new URL(path, apiOrigin)
  url.searchParams.set('t', payload + '.' + mac.toString('base64url'))
  url.searchParams.set('workspace', store.workspaceId)
  return url.href
}

async function verified(store: SessionStore, token: string) {
  if (token.length > 2048 || !/^[\w-]+\.[\w-]{43}$/.test(token)) return
  const payload = token.slice(0, -44)
  const mac = await store.vault.unsubscribeMac(payload, false)
  if (
    !mac ||
    !timingSafeEqual(Buffer.from(mac.toString('base64url')), Buffer.from(token.slice(-43)))
  )
    return
  const [workspace, user, kind] = claims.parse(
    JSON.parse(Buffer.from(payload, 'base64url').toString()),
  )
  if (workspace === store.workspaceId) return { user: asUserId(user), kind }
}

export function registerUnsubscribe(app: Hono, storeOf: (req: Request) => SessionStore) {
  app.get(path, async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    if (c.req.method !== 'GET') return c.body(null, 405)
    const store = storeOf(c.req.raw)
    const target = await verified(store, c.req.query('t') ?? '')
    if (!target) return c.text('Invalid unsubscribe link.', 400)
    const { user, kind } = target
    await store.transact(async () => {
      const muted = (await store.settings.getSettingsFor(user)).notifications.emailMuted ?? []
      if (!muted.includes(kind))
        await store.settings.applyPreferencePatch(
          user,
          { 'notifications.emailMuted': [...muted, kind] },
          new Date().toISOString(),
        )
    })
    return c.text(
      'You have unsubscribed from this type of email in this workspace. You can resubscribe in Settings → Notifications.',
    )
  })
}

export function noticeMessage(
  to: string,
  notice: AttentionNotice,
  workspace: string,
  unsubscribe: string,
  count: number,
) {
  const extra = count > 1 ? ' (and ' + (count - 1) + ' more)' : ''
  return {
    to,
    subject: notice.title.replace(/[\r\n]+/g, ' ').slice(0, 200) + extra,
    text: [
      notice.body.slice(0, NOTICE_BODY_MAX),
      'Open Podium: ' + workspace,
      'Unsubscribe: ' + unsubscribe,
    ].join('\n\n'),
    headers: { 'List-Unsubscribe': '<' + unsubscribe + '>' },
  }
}
