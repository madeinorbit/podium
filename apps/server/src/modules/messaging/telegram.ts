import { AsyncLocalStorage } from 'node:async_hooks'
import type { TelegramConfig } from '../../notify'
import type { TelegramReply } from '../../store/telegram-poll'
import {
  escapeChunkCounterSuffix,
  formatTelegramMarkdown,
  isTelegramMarkdownParseError,
  stripTelegramMarkdownV2,
} from './telegram-markdown'
import type { ChannelAdapter, ConversationRef, InboundChatMessage, SendOptions } from './types'

/** Telegram caps sendMessage at 4096 UTF-16 code units; split below it so the
 *  " (n/m)" counter never overflows a chunk. JS string.length IS UTF-16 code
 *  units, so plain length math is the correct measure here. */
const SPLIT_THRESHOLD = 4000

export interface TelegramUpdateMessage {
  updateId: number
  chatId: string
  threadRef?: string
  text: string
  senderLabel?: string
}

/** Parse a raw getUpdates result into the inbound messages we bridge: plain
 *  text messages only (media/edits/reactions are follow-up work). Exported for
 *  tests. */
export interface TelegramCallbackUpdate {
  updateId: number
  chatId: string
  threadRef?: string
  callbackQueryId: string
  data: string
  senderLabel?: string
}

export function parseTelegramUpdates(result: unknown): {
  messages: TelegramUpdateMessage[]
  callbacks: TelegramCallbackUpdate[]
  lastUpdateId?: number
} {
  if (!Array.isArray(result)) return { messages: [], callbacks: [] }
  const messages: TelegramUpdateMessage[] = []
  const callbacks: TelegramCallbackUpdate[] = []
  let lastUpdateId: number | undefined
  for (const raw of result) {
    if (!raw || typeof raw !== 'object') continue
    const update = raw as { update_id?: unknown; message?: unknown; callback_query?: unknown }
    if (typeof update.update_id !== 'number') continue
    lastUpdateId = Math.max(lastUpdateId ?? 0, update.update_id)
    const cb = update.callback_query as
      | {
          id?: unknown
          data?: unknown
          from?: { first_name?: unknown; username?: unknown; is_bot?: unknown }
          message?: {
            chat?: { id?: unknown }
            message_thread_id?: unknown
          }
        }
      | undefined
    if (cb && typeof cb.id === 'string' && typeof cb.data === 'string' && cb.data !== '') {
      const chatId = cb.message?.chat?.id
      if (typeof chatId === 'number' || typeof chatId === 'string') {
        const senderLabel =
          typeof cb.from?.username === 'string'
            ? `@${cb.from.username}`
            : typeof cb.from?.first_name === 'string'
              ? cb.from.first_name
              : undefined
        callbacks.push({
          updateId: update.update_id,
          chatId: String(chatId),
          ...(typeof cb.message?.message_thread_id === 'number'
            ? { threadRef: String(cb.message.message_thread_id) }
            : {}),
          callbackQueryId: cb.id,
          data: cb.data,
          ...(senderLabel ? { senderLabel } : {}),
        })
      }
      continue
    }
    const msg = update.message as
      | {
          text?: unknown
          message_thread_id?: unknown
          chat?: { id?: unknown }
          from?: { first_name?: unknown; username?: unknown; is_bot?: unknown }
        }
      | undefined
    if (!msg || typeof msg.text !== 'string' || msg.text === '') continue
    const chatId = msg.chat?.id
    if (typeof chatId !== 'number' && typeof chatId !== 'string') continue
    if (msg.from?.is_bot === true) continue
    const senderLabel =
      typeof msg.from?.username === 'string'
        ? `@${msg.from.username}`
        : typeof msg.from?.first_name === 'string'
          ? msg.from.first_name
          : undefined
    messages.push({
      updateId: update.update_id,
      chatId: String(chatId),
      ...(typeof msg.message_thread_id === 'number'
        ? { threadRef: String(msg.message_thread_id) }
        : {}),
      text: msg.text,
      ...(senderLabel ? { senderLabel } : {}),
    })
  }
  return {
    messages,
    callbacks,
    ...(lastUpdateId !== undefined ? { lastUpdateId } : {}),
  }
}

function inlineKeyboardMarkup(opts?: SendOptions) {
  const rows = opts?.replyMarkup?.inlineKeyboard
  if (!rows?.length) return undefined
  return {
    inline_keyboard: rows.map((row) =>
      row.map((btn) => ({ text: btn.label, callback_data: btn.data })),
    ),
  }
}

/** Split at the platform cap, preferring newline then space boundaries so a
 *  chunk never bisects a word (or a surrogate pair). Exported for tests. */
export function chunkTelegramText(text: string, limit = SPLIT_THRESHOLD): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf('\n')
    if (cut < limit / 2) cut = window.lastIndexOf(' ')
    if (cut < limit / 2) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^[\n ]/, '')
  }
  if (rest) chunks.push(rest)
  return chunks
}

type TelegramApiBody = {
  ok?: boolean
  description?: string
  result?: unknown
  parameters?: unknown
}

const dispatchReplies = new AsyncLocalStorage<{ replies: TelegramReply[]; active: boolean }>()

/** A dispatch builds its outbox outside a write transaction. No reply leaves before commit. */
export async function collectTelegramReplies(work: () => Promise<void>): Promise<TelegramReply[]> {
  const replies: TelegramReply[] = []
  const scope = { replies, active: true }
  try {
    await dispatchReplies.run(scope, work)
  } finally {
    scope.active = false
  }
  return replies
}

export async function callTelegram(
  botToken: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<TelegramApiBody> {
  const res = await fetch(`https://api.telegram.org/bot${botToken.trim()}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    ...(signal ? { signal } : {}),
  })
  const parsed = (await res.json().catch(() => ({}))) as TelegramApiBody
  if (res.ok && parsed.ok === true) return parsed
  const description =
    typeof parsed.description === 'string' ? parsed.description : `HTTP ${res.status}`
  const err = new Error(description) as Error & { status?: number; retryAfter?: number }
  err.status = res.status
  const params = parsed.parameters as { retry_after?: unknown } | undefined
  if (typeof params?.retry_after === 'number') err.retryAfter = params.retry_after
  throw err
}

/**
 * Telegram outbound transport. Inbound authorization belongs to MessagingService.
 * Outbound replies convert superagent markdown
 * to MarkdownV2 (Hermes pattern: try MDV2, strip+resend plain on parse error),
 * chunked to the platform cap, with one inline retry on flood control.
 */
export class TelegramChannel implements ChannelAdapter {
  readonly channel = 'telegram'
  constructor(private readonly config: TelegramConfig) {}

  /** Receiving belongs only to telegram.poll, never to an adapter on a serving process. */
  start(_onMessage: (msg: InboundChatMessage) => void): void {}
  stop(): void {}

  private async call(
    method: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<TelegramApiBody> {
    const scope = dispatchReplies.getStore()
    const replies = scope?.active ? scope.replies : undefined
    if (replies && (method === 'sendMessage' || method === 'answerCallbackQuery')) {
      replies.push({ method, body: body ?? {} })
      return { ok: true }
    }
    if (replies && method === 'sendChatAction') return { ok: true }
    return await callTelegram(this.config.botToken, method, body, signal)
  }

  async send(target: ConversationRef, text: string, opts?: SendOptions): Promise<void> {
    const formatted = formatTelegramMarkdown(text)
    let chunks = chunkTelegramText(formatted)
    if (chunks.length > 1) {
      chunks = chunks.map((chunk, i) => {
        const suffix = ` (${i + 1}/${chunks.length})`
        return escapeChunkCounterSuffix(chunk + suffix)
      })
    }
    const replyMarkup = inlineKeyboardMarkup(opts)
    for (let i = 0; i < chunks.length; i++) {
      await this.sendChunk(target, chunks[i]!, {
        ...(i === chunks.length - 1 && replyMarkup ? { replyMarkup } : {}),
      })
    }
  }

  async answerCallback(callbackQueryId: string, text?: string): Promise<void> {
    await this.call('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
    })
  }

  async createForumTopic(chatId: string, name: string): Promise<{ threadRef: string }> {
    const body = await this.call('createForumTopic', {
      chat_id: chatId,
      name: name.slice(0, 128),
    })
    const threadId = (body.result as { message_thread_id?: unknown } | undefined)?.message_thread_id
    if (typeof threadId !== 'number')
      throw new Error('createForumTopic returned no message_thread_id')
    return { threadRef: String(threadId) }
  }

  private async sendChunk(
    target: ConversationRef,
    text: string,
    opts: {
      floodRetried?: boolean
      plainFallback?: boolean
      replyMarkup?: ReturnType<typeof inlineKeyboardMarkup>
    } = {},
  ): Promise<void> {
    const { floodRetried = false, plainFallback = false, replyMarkup } = opts
    try {
      await this.call('sendMessage', {
        chat_id: target.chatId,
        ...(target.threadRef ? { message_thread_id: Number(target.threadRef) } : {}),
        text,
        ...(plainFallback ? {} : { parse_mode: 'MarkdownV2' }),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      })
    } catch (err) {
      const retryAfter = (err as { retryAfter?: number }).retryAfter
      if (!floodRetried && typeof retryAfter === 'number' && retryAfter <= 30) {
        await sleep(retryAfter * 1000)
        return await this.sendChunk(target, text, { floodRetried: true, plainFallback })
      }
      if (!plainFallback && isTelegramMarkdownParseError(err)) {
        return await this.sendChunk(target, stripTelegramMarkdownV2(text), { plainFallback: true })
      }
      throw err
    }
  }

  async sendTyping(target: ConversationRef): Promise<void> {
    await this.call('sendChatAction', {
      chat_id: target.chatId,
      ...(target.threadRef ? { message_thread_id: Number(target.threadRef) } : {}),
      action: 'typing',
    }).catch(() => {})
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    ;(t as { unref?: () => void }).unref?.()
  })
}
