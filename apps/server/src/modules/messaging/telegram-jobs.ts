import type { TelegramInboundRow } from '../../store/telegram-poll'
import { telegramBotId } from '../../store/telegram-poll'
import { type JobKinds, type JobRunContext, jobKinds } from '../jobs/kinds'
import { callTelegram, collectTelegramReplies, parseTelegramUpdates } from './telegram'
import { TELEGRAM_DISPATCH, TELEGRAM_POLL, TELEGRAM_REPLIES } from './telegram-job-refs'
import { isTelegramMarkdownParseError, stripTelegramMarkdownV2 } from './telegram-markdown'
import type { InboundChatMessage } from './types'

/** Recover up to 24 hours of messages after a gap; acknowledge older updates without effects. */
export const TELEGRAM_UPDATE_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const TELEGRAM_POLL_HOLD_MS = 6_000
export const TELEGRAM_POLL_TIMEOUT_S = 50

/** Validate the fields needed for durable delivery, while retaining the setup chat metadata. */
export function telegramInboxBatch(
  result: unknown,
  botId: string,
  now: number,
): {
  nextOffset?: number
  updates: TelegramInboundRow[]
} {
  const updates: TelegramInboundRow[] = []
  let nextOffset: number | undefined
  if (!Array.isArray(result)) return { updates }
  for (const raw of result) {
    if (!raw || typeof raw !== 'object') continue
    const update = raw as {
      update_id?: unknown
      message?: unknown
      channel_post?: unknown
      callback_query?: { message?: unknown }
    }
    if (typeof update.update_id !== 'number' || !Number.isSafeInteger(update.update_id)) continue
    nextOffset = Math.max(nextOffset ?? 0, update.update_id + 1)
    const msg = (update.message ?? update.channel_post ?? update.callback_query?.message) as
      | { date?: unknown; chat?: { id?: unknown } }
      | undefined
    // Undated updates cannot prove freshness and are acknowledged without acting on them.
    if (typeof msg?.date !== 'number' || now - msg.date * 1000 >= TELEGRAM_UPDATE_MAX_AGE_MS)
      continue
    const chat = msg.chat?.id
    if (typeof chat !== 'number' && typeof chat !== 'string') continue
    updates.push({
      botId,
      updateId: update.update_id,
      chatId: String(chat),
      update: raw,
      receivedAt: new Date(now).toISOString(),
    })
  }
  return { nextOffset, updates }
}

export function telegramInbound(update: unknown): InboundChatMessage | undefined {
  const { messages, callbacks } = parseTelegramUpdates([update])
  const message = messages[0]
  const callback = callbacks[0]
  const item = message ?? callback
  if (!item) return undefined
  return {
    source: {
      channel: 'telegram',
      chatId: item.chatId,
      ...(item.threadRef ? { threadRef: item.threadRef } : {}),
    },
    text: message?.text ?? '',
    ...(item.senderLabel ? { senderLabel: item.senderLabel } : {}),
    ...(callback ? { callback: { id: callback.callbackQueryId, data: callback.data } } : {}),
  }
}

export async function pollTelegram(ctx: JobRunContext<undefined>): Promise<'done' | undefined> {
  const store = ctx.store
  if (!store) throw new Error('Telegram polling requires a workspace')
  while (!ctx.signal.aborted) {
    const [state, token] = await Promise.all([
      store.telegramPoll.state(),
      store.secrets.get('notifications.telegramBotToken'),
    ])
    if (!state || !token) return 'done'
    const botId = telegramBotId(token)
    // A changed secret is paired with its state transactionally. Legacy imports start at ''.
    if (state.botId !== '' && state.botId !== botId) return 'done'
    const body = await callTelegram(
      token,
      'getUpdates',
      {
        offset: state.nextOffset,
        timeout: TELEGRAM_POLL_TIMEOUT_S,
        limit: ctx.maxItems,
        allowed_updates: ['message', 'channel_post', 'callback_query'],
      },
      ctx.signal,
    )
    if (ctx.signal.aborted) return
    const batch = telegramInboxBatch(body.result, botId, Date.now())
    const nextOffset = batch.nextOffset
    if (nextOffset === undefined) continue
    // The receipt IS the poll's effect. A crash before commit re-reads the same batch;
    // a crash after commit leaves dispatch jobs and resumes at exactly this cursor.
    await ctx.checkpoint(
      async () =>
        await store.telegramPoll.acceptBatch(
          botId,
          state.botId,
          state.nextOffset,
          Math.max(state.nextOffset, nextOffset),
          batch.updates.filter((row) => row.updateId >= state.nextOffset),
        ),
    )
  }
}

export function defineTelegramJobs(registry: JobKinds) {
  const poll = registry.define({
    ...TELEGRAM_POLL,
    maxItems: 100,
    held: true,
    holdMs: TELEGRAM_POLL_HOLD_MS,
    recurring: { everyMs: 1_000 },
    retry: { limit: 8, baseMs: 1_000, maxMs: 5_000 },
    run: pollTelegram,
  })
  const dispatch = registry.define({
    ...TELEGRAM_DISPATCH,
    maxItems: 1,
    needsMachineLink: { removedBy: 'POD-7775' },
    run: async (ctx) => {
      const store = ctx.store
      const messaging = ctx.modules?.messaging
      if (!store) throw new Error('Telegram dispatch requires a workspace')
      if (!messaging) return { again: { delayMs: 1_000 } }
      const [botId, chatId] = JSON.parse(ctx.key) as [string, string]
      const state = await store.telegramPoll.state()
      if (!state || state.botId !== botId) return 'done'
      const row = await store.telegramPoll.next(botId, chatId)
      if (!row) return 'done'
      const message = telegramInboxBatch([row.update], botId, Date.now()).updates.length
        ? telegramInbound(row.update)
        : undefined
      const replies = message
        ? await collectTelegramReplies(async () => await messaging.onInbound(message))
        : []
      return await ctx.commit(async () => {
        await store.telegramPoll.handled(row, replies, new Date().toISOString())
      }, 'more')
    },
  })
  const replies = registry.define({
    ...TELEGRAM_REPLIES,
    maxItems: 20,
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error('Telegram replies require a workspace')
      const [botId, chatId] = JSON.parse(ctx.key) as [string, string]
      const token = await store.secrets.get('notifications.telegramBotToken')
      if (!token || telegramBotId(token) !== botId) return 'done'
      const batch = await store.telegramPoll.replies(botId, chatId, ctx.maxItems)
      for (const reply of batch) {
        // Reserve before HTTP. A crash with an ambiguous result stays 'sending' and is
        // never sent twice; a known success is recorded as 'sent'. No HTTP in a write.
        if (
          !(await ctx.checkpoint(
            async () => await store.telegramPoll.replyState(reply, 'pending', 'sending'),
          ))
        )
          continue
        try {
          try {
            await callTelegram(token, reply.method, reply.body, ctx.signal)
          } catch (error) {
            const body = reply.body as { text?: string; parse_mode?: string }
            if (
              reply.method !== 'sendMessage' ||
              body.parse_mode !== 'MarkdownV2' ||
              !isTelegramMarkdownParseError(error)
            )
              throw error
            const { parse_mode: _mode, ...plain } = body
            await callTelegram(
              token,
              reply.method,
              { ...plain, text: stripTelegramMarkdownV2(body.text ?? '') },
              ctx.signal,
            )
          }
          await ctx.checkpoint(
            async () => await store.telegramPoll.replyState(reply, 'sending', 'sent'),
          )
        } catch (error) {
          // Telegram definitively refused it (e.g. flood control): safe for the normal retry.
          if (typeof (error as { status?: number }).status === 'number')
            await ctx.checkpoint(
              async () => await store.telegramPoll.replyState(reply, 'sending', 'pending'),
            )
          throw error
        }
      }
      return batch.length === ctx.maxItems ? 'more' : 'done'
    },
  })
  return { poll, dispatch, replies }
}

export const telegramJobs = defineTelegramJobs(jobKinds)
