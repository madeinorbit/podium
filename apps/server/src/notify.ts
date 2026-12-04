import { createLogger } from '@podium/logger'
import type { AgentRuntimeState } from '@podium/model'

const log = createLogger('server:notify')

/**
 * Notification triage for agent-state transitions. High-signal by design: only
 * states where the human is genuinely the blocker fire, and only on the
 * *transition* into them — a re-broadcast of the same blocked state stays quiet.
 */
export interface AttentionNotice {
  title: string
  body: string
}

function wantsHuman(state: AgentRuntimeState): boolean {
  if (state.phase === 'needs_user' || state.phase === 'errored') return true
  if (state.phase === 'idle') {
    const kind = state.idle?.kind
    return kind === 'question' || kind === 'approval'
  }
  return false
}

export function attentionNotice(
  sessionName: string,
  prev: AgentRuntimeState | undefined,
  next: AgentRuntimeState,
): AttentionNotice | null {
  if (!wantsHuman(next)) return null
  // Same blocked condition re-reported (e.g. another hook echo) — no re-ping.
  if (prev && wantsHuman(prev) && prev.phase === next.phase) return null
  if (next.phase === 'needs_user') {
    return {
      title: `${sessionName} needs you`,
      body:
        next.need?.summary ??
        (next.need?.kind === 'question' ? 'Asked you a question.' : 'Waiting for permission.'),
    }
  }
  if (next.phase === 'errored') {
    const cls = next.error?.class ?? 'unknown'
    return {
      title: `${sessionName} hit an error`,
      body: next.error?.retryable ? `${cls} — a retry may work.` : `${cls} — needs a look.`,
    }
  }
  // idle question/approval
  return {
    title:
      next.idle?.kind === 'approval' ? `${sessionName}: plan ready` : `${sessionName} asked you`,
    body: next.idle?.summary ?? 'Ended its turn waiting on you.',
  }
}

/** Best-effort mobile push via ntfy.sh; resolves after the bounded send attempt. */
export async function pushNtfy(topic: string, notice: AttentionNotice): Promise<void> {
  // Publish as a JSON body, NOT via the X-Title header: titles carry the session
  // name, and Claude sets non-ASCII spinner titles (e.g. '✳ …'). undici rejects
  // any header value > U+00FF ('Cannot convert … to a ByteString'), which threw
  // synchronously and dropped the push for exactly the events this exists for.
  // The JSON body is UTF-8 and has no such restriction.
  await fetch('https://ntfy.sh', {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      topic,
      title: notice.title,
      message: notice.body,
      priority: 4, // "high" in ntfy's 1–5 scale
      tags: ['robot'],
    }),
  }).catch((err) => {
    log.warn('ntfy push failed', { err })
  })
}

export interface TelegramConfig {
  botToken: string
  chatId: string
}

type PushTelegramFetch = (
  input: string,
  init: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>

interface PushTelegramOptions {
  fetch?: PushTelegramFetch
  threadRef?: string
}

type TelegramResponseBody = {
  ok?: boolean
  description?: string
}

async function telegramDescription(res: Pick<Response, 'json'>): Promise<string | undefined> {
  try {
    const body = (await res.json()) as TelegramResponseBody
    return typeof body.description === 'string' ? body.description : undefined
  } catch {
    return undefined
  }
}

/** Fire-and-forget Telegram push (bare sendMessage). Failures are logged, never thrown. */
export async function pushTelegramText(
  config: TelegramConfig,
  text: string,
  opts: PushTelegramOptions = {},
): Promise<void> {
  const botToken = config.botToken.trim()
  const chatId = config.chatId.trim()
  if (!botToken || !chatId) return

  const send = opts.fetch ?? fetch
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`
  await send(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      ...(opts.threadRef ? { message_thread_id: Number(opts.threadRef) } : {}),
    }),
  })
    .then(async (res) => {
      if (res.ok) return
      const description = await telegramDescription(res)
      log.warn('Telegram push failed', {
        status: res.status,
        ...(description ? { description } : {}),
      })
    })
    .catch((err) => {
      log.warn('Telegram push failed', { err })
    })
}

/** Best-effort Telegram push; resolves after the bounded send attempt. */
export async function pushTelegram(
  config: TelegramConfig,
  notice: AttentionNotice,
  opts: PushTelegramOptions = {},
): Promise<void> {
  await pushTelegramText(config, `${notice.title}\n\n${notice.body}`, opts)
}
