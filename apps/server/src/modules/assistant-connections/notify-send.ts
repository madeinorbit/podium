/**
 * ONE POST TO A STRANGER'S SERVER (POD-9406): where an alert may go, and what came of it.
 *
 * WHERE. `https` only, no Podium address, and no private, loopback, link-local, metadata or
 * carrier-NAT address: the name is resolved now and the connection goes to the very address that
 * was checked (`workspaceFetch`), so a name that changes its mind reaches nothing inside. That
 * holds for self-hosted servers too. A redirect is a failure, and the answer's body is not read.
 *
 * WHAT CAME OF IT. Only what surely did not arrive is tried again: no connection, 429, 503. A
 * routine that Claude started twice runs twice, so a timeout is never repeated.
 *
 * NOTHING HERE LOGS, and no result carries the key or the address.
 */

import { createHmac } from 'node:crypto'
import { workspaceFetch } from '../../workspace-fetch'
import type { PluginAssistantAlerts } from './notify-parts'

const TIMEOUT_MS = 10_000
const RETRY_AFTER_MAX_MS = 60 * 60_000
export const ALERT_URL_MAX = 2_000
export const ALERT_KEY_MAX = 4_000

/** Why an alert cannot go to `address`, or its normal form. */
export function alertAddress(
  address: string,
  ownHosts: readonly string[],
): { readonly url: string } | { readonly refusal: string } {
  let url: URL
  try {
    url = new URL(address.trim())
  } catch {
    return { refusal: 'That is not a web address. It starts with https://.' }
  }
  if (url.protocol !== 'https:') return { refusal: 'The address must start with https://.' }
  if (url.username || url.password)
    return { refusal: 'Put the key in its own field, not into the address.' }
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (ownHosts.some((own) => host === own || host.endsWith(`.${own}`)))
    return { refusal: 'That is Podium’s own address. Use the address your assistant gave you.' }
  if (!host.includes('.') && !host.startsWith('['))
    return { refusal: 'The address must be reachable from the internet.' }
  url.hash = ''
  return url.href.length > ALERT_URL_MAX
    ? { refusal: 'The address is too long.' }
    : { url: url.href }
}

/** The key as people paste it: bare, or with the header it goes into. `null`: not usable. */
export function alertKey(pasted: string): string | null {
  const key = pasted
    .trim()
    .replace(/^authorization:\s*/i, '')
    .replace(/^bearer\s+/i, '')
  return /^[\x21-\x7e]+$/.test(key) && key.length <= ALERT_KEY_MAX ? key : null
}

/**
 * The headers of one alert. A key that starts with `whsec_` is a Standard Webhooks signing secret:
 * it signs the body and is not sent. Any other key goes out as `Authorization: Bearer`.
 */
export function alertHeaders(input: {
  readonly url: string
  readonly key: string | undefined
  readonly id: string
  readonly body: string
  readonly now: number
}): Record<string, string> {
  const { key, id, body } = input
  const timestamp = String(Math.floor(input.now / 1000))
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'Podium-Alerts/1',
    'webhook-id': id,
    'webhook-timestamp': timestamp,
  }
  if (key?.startsWith('whsec_')) {
    const secret = Buffer.from(key.slice('whsec_'.length), 'base64')
    const signature = createHmac('sha256', secret)
      .update(`${id}.${timestamp}.${body}`)
      .digest('base64')
    headers['webhook-signature'] = `v1,${signature}`
  } else if (key !== undefined) headers.authorization = `Bearer ${key}`
  // A routine of Claude Code refuses a call without it; every version from this one on is alike.
  if (new URL(input.url).hostname === 'api.anthropic.com')
    headers['anthropic-version'] = '2023-06-01'
  return headers
}

export type SendOutcome =
  | { readonly kind: 'delivered'; readonly result: string }
  /** It surely did not arrive: try again, not before `afterMs` when the receiver said so. */
  | { readonly kind: 'not-arrived'; readonly result: string; readonly afterMs?: number }
  /** Not to be repeated. `gone`: the receiver asked for no more (410). */
  | { readonly kind: 'failed'; readonly result: string; readonly gone?: true }

const REFUSED = new Set(['ConnectionRefused', 'ECONNREFUSED'])
const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '')

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : new Date(header).getTime() - now
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, RETRY_AFTER_MAX_MS) : undefined
}

export async function sendAlert(
  input: {
    readonly url: string
    readonly key: string | undefined
    readonly id: string
    readonly body: Record<string, unknown>
    readonly signal: AbortSignal
  },
  parts: Pick<PluginAssistantAlerts, 'ownHosts'> & {
    readonly send?: Parameters<typeof workspaceFetch>[1]
    readonly resolve?: Parameters<typeof workspaceFetch>[2]
  },
): Promise<SendOutcome> {
  const allowed = alertAddress(input.url, parts.ownHosts)
  if ('refusal' in allowed) return { kind: 'failed', result: allowed.refusal }
  const body = JSON.stringify(input.body)
  let started = false
  const send = parts.send ?? ((url, init) => fetch(url, init))
  const guarded = workspaceFetch(
    'hosted',
    async (url, init) => {
      started = true
      return await send(url, init)
    },
    parts.resolve,
  )
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  let response: Response
  try {
    response = await guarded(allowed.url, {
      method: 'POST',
      headers: alertHeaders({ ...input, url: allowed.url, body, now: Date.now() }),
      body,
      signal: AbortSignal.any([timeout, input.signal]),
    })
  } catch (error) {
    if (!started)
      return codeOf(error) === ''
        ? { kind: 'failed', result: 'The address does not lead to a public server.' }
        : { kind: 'not-arrived', result: 'The address could not be found.' }
    if (REFUSED.has(codeOf(error)))
      return { kind: 'not-arrived', result: 'The server refused the connection.' }
    return {
      kind: 'failed',
      result: timeout.aborted
        ? 'No answer within 10 seconds. It may have arrived.'
        : 'The connection failed. It may have arrived.',
    }
  }
  // Closed unread: what a stranger answers is of no use here.
  await response.body?.cancel().catch(() => undefined)
  const { status } = response
  if (response.ok) return { kind: 'delivered', result: 'Delivered.' }
  if (status === 429 || status === 503) {
    const afterMs = retryAfterMs(response.headers.get('retry-after'), Date.now())
    return {
      kind: 'not-arrived',
      result: `The server was busy (${status}).`,
      ...(afterMs === undefined ? {} : { afterMs }),
    }
  }
  if (status === 410)
    return { kind: 'failed', result: 'The address no longer exists (410).', gone: true }
  return {
    kind: 'failed',
    result:
      status === 401 || status === 403
        ? `The server refused the key (${status}).`
        : `The server answered with an error (${status}).`,
  }
}
