import { timingSafeEqual } from 'node:crypto'
import { asUserId, type UserId } from '@podium/model'
import type { Hono } from 'hono'
import { html } from 'hono/html'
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
    headers: { 'List-Unsubscribe': string; 'List-Unsubscribe-Post': string }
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
const claims = z.tuple([z.string(), z.string(), mailKind, z.number().int().nonnegative()])
const path = '/notifications/unsubscribe'
const MAX_LINK_AGE_MS = 60 * 24 * 60 * 60_000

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
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(payload, 'base64url').toString())
  } catch {
    return
  }
  const parsed = claims.safeParse(value)
  if (!parsed.success) return
  const [workspace, user, kind, issuedAt] = parsed.data
  const age = Date.now() - issuedAt
  if (workspace === store.workspaceId && age >= 0 && age <= MAX_LINK_AGE_MS)
    return { user: asUserId(user), kind }
}

export function registerUnsubscribe(app: Hono, storeOf: (req: Request) => SessionStore) {
  app.on(['GET', 'POST'], path, async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    )
    if (c.req.method !== 'GET' && c.req.method !== 'POST') return c.body(null, 405)
    const store = storeOf(c.req.raw)
    const token = c.req.query('t') ?? ''
    const target = await verified(store, token)
    if (!target) return c.text('Invalid unsubscribe link.', 400)
    if (c.req.method === 'GET') {
      const action = path + '?' + new URLSearchParams({ t: token, workspace: store.workspaceId })
      return c.html(html`<!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1" />
            <title>Unsubscribe | Podium</title>
          </head>
          <body>
            <main>
              <h1>Unsubscribe from this type of email?</h1>
              <p>This applies to this workspace. You can resubscribe in Settings → Notifications.</p>
              <form method="post" action="${action}">
                <input type="hidden" name="List-Unsubscribe" value="One-Click" />
                <button type="submit">Unsubscribe</button>
              </form>
            </main>
          </body>
        </html>`)
    }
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
    headers: {
      'List-Unsubscribe': '<' + unsubscribe + '>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  }
}
