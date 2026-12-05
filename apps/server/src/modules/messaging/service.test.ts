import { asSessionId, asUserId, type TelegramChatBinding } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../bus'
import { MessagingService } from './service'
import { chunkTelegramText, parseTelegramUpdates } from './telegram'
import type { ChannelAdapter } from './types'

describe('parseTelegramUpdates', () => {
  it('extracts text messages and the last update id', () => {
    const { messages, callbacks, lastUpdateId } = parseTelegramUpdates([
      {
        update_id: 10,
        message: {
          text: 'hello',
          chat: { id: 42 },
          from: { first_name: 'Mika', username: 'mika' },
        },
      },
      { update_id: 11, message: { chat: { id: 42 }, photo: [{}] } },
      { update_id: 12, edited_message: { text: 'edited', chat: { id: 42 } } },
    ])
    expect(messages).toEqual([{ updateId: 10, chatId: '42', text: 'hello', senderLabel: '@mika' }])
    expect(callbacks).toEqual([])
    expect(lastUpdateId).toBe(12)
  })

  it('extracts callback_query presses', () => {
    const { callbacks } = parseTelegramUpdates([
      {
        update_id: 3,
        callback_query: {
          id: 'cb1',
          data: 'i:iss_abc',
          from: { first_name: 'Mika' },
          message: { chat: { id: 42 }, message_thread_id: 5 },
        },
      },
    ])
    expect(callbacks).toEqual([
      {
        updateId: 3,
        chatId: '42',
        threadRef: '5',
        callbackQueryId: 'cb1',
        data: 'i:iss_abc',
        senderLabel: 'Mika',
      },
    ])
  })

  it('skips bot senders and carries forum topic ids as threadRef', () => {
    const { messages } = parseTelegramUpdates([
      {
        update_id: 1,
        message: { text: 'from bot', chat: { id: 1 }, from: { is_bot: true } },
      },
      {
        update_id: 2,
        message: { text: 'in topic', chat: { id: 1 }, message_thread_id: 77 },
      },
    ])
    expect(messages).toEqual([{ updateId: 2, chatId: '1', threadRef: '77', text: 'in topic' }])
  })

  it('tolerates garbage', () => {
    expect(parseTelegramUpdates(undefined).messages).toEqual([])
    expect(parseTelegramUpdates([null, 3, { update_id: 'x' }]).messages).toEqual([])
  })
})

describe('chunkTelegramText', () => {
  it('passes short text through untouched', () => {
    expect(chunkTelegramText('hi')).toEqual(['hi'])
  })

  it('splits long text at newline boundaries under the cap', () => {
    const para = 'a'.repeat(3000)
    const chunks = chunkTelegramText(`${para}\n${para}`, 4000)
    expect(chunks).toEqual([para, para])
  })

  it('hard-splits a single unbroken run', () => {
    const chunks = chunkTelegramText('x'.repeat(9000), 4000)
    expect(chunks.map((c) => c.length)).toEqual([4000, 4000, 1000])
  })
})

const USER = asUserId('person-one')
const OTHER = asUserId('person-two')
const binding = (chatId = '42', userId = USER): TelegramChatBinding => ({
  userId,
  chatId,
  boundAt: '2026-07-31T00:00:00.000Z',
  boundBy: { actor: { kind: 'user', id: userId }, onBehalfOf: userId },
})
const services: MessagingService[] = []
afterEach(() => {
  for (const service of services.splice(0)) service.stop()
  vi.unstubAllGlobals()
})

async function harness(initialBindings = [binding()]) {
  let bindings = initialBindings
  let token = 'tok'
  let refresh: (() => Promise<void>) | undefined
  const bus = new EventBus()
  const send = vi.fn<ChannelAdapter['send']>(async () => {})
  const answerCallback = vi.fn<NonNullable<ChannelAdapter['answerCallback']>>(async () => {})
  const stop = vi.fn()
  const adapter: ChannelAdapter = {
    channel: 'telegram',
    start: () => {},
    stop,
    send,
    answerCallback,
  }
  const createTelegram = vi.fn(() => adapter)
  const register = vi.fn(async () => {})
  const service = new MessagingService({
    bus,
    localRefresh: {
      on: (_kinds, changed) => {
        refresh = async () => {
          await changed({ kind: 'notificationConfig', all: true })
        }
        return () => {}
      },
    },
    routing: {
      chatIdForUser: async (user) => {
        const rows = bindings.filter((row) => row.userId === user)
        return rows.length === 1 ? rows[0]?.chatId : undefined
      },
    },
    telegramBindings: { list: async () => bindings },
    telegramBotToken: async () => token,
    issues: { list: async () => [] },
    createTelegram,
    registerTelegramCommands: register,
  })
  services.push(service)
  await service.configure()
  const inbound = async (text: string, threadRef?: string, callback = false) =>
    await service.onInbound({
      source: { channel: 'telegram', chatId: '42', ...(threadRef ? { threadRef } : {}) },
      text,
      ...(callback ? { callback: { id: 'callback-one', data: 'old-topic' } } : {}),
    })
  return {
    service,
    bus,
    send,
    stop,
    answerCallback,
    createTelegram,
    register,
    inbound,
    setBindings: (rows: TelegramChatBinding[]) => {
      bindings = rows
    },
    setToken: (next: string) => {
      token = next
    },
    refresh: async () => await refresh?.(),
  }
}

describe('MessagingService session bridge', () => {
  it('registers commands once and keeps an unchanged adapter', async () => {
    const h = await harness()
    await h.service.configure()
    expect(h.createTelegram).toHaveBeenCalledTimes(1)
    expect(h.register).toHaveBeenCalledWith('tok')
  })

  it('answers help and issue lists for a bound chat', async () => {
    const h = await harness()
    await h.inbound('/help')
    await h.inbound('/issues')
    expect(h.send.mock.calls[0]?.[1]).toContain('/attach')
    expect(h.send.mock.calls[1]?.[1]).toBe('No active issues.')
  })

  it('leaves an unattached conversation detached and explains how to attach', async () => {
    const h = await harness()
    await h.inbound('hello', '77')
    expect(h.send).toHaveBeenCalledWith(
      { channel: 'telegram', chatId: '42', threadRef: '77' },
      'This chat is not attached to a session. Use /attach <session> or /sessions.',
      undefined,
    )
    await h.inbound('', '77', true)
    expect(h.answerCallback).toHaveBeenCalledWith(
      'callback-one',
      'Use /attach to choose a session.',
    )
  })

  it.each(
    [[], [binding('99')], [binding(), binding('42', OTHER)]].map((bindings) => ({ bindings })),
  )('silently refuses unbound or ambiguous chats for every inbound path', async ({ bindings }) => {
    const h = await harness(bindings)
    await h.inbound('hello')
    await h.inbound('/help')
    await h.inbound('', undefined, true)
    expect(h.send).not.toHaveBeenCalled()
    expect(h.answerCallback).not.toHaveBeenCalled()
  })

  it('re-reads revocation before the next message without a refresh', async () => {
    const h = await harness()
    h.setBindings([])
    await h.inbound('/help')
    expect(h.send).not.toHaveBeenCalled()
  })

  it('reconfigures on secret changes and stops when the binding disappears', async () => {
    const h = await harness()
    h.setToken('next-token')
    await h.refresh()
    expect(h.createTelegram).toHaveBeenCalledTimes(2)
    expect(h.stop).toHaveBeenCalledTimes(1)
    h.setBindings([])
    await h.refresh()
    expect(h.stop).toHaveBeenCalledTimes(2)
  })

  it('routes notices by their owner and drops an owner without a route', async () => {
    const h = await harness()
    await h.bus.emitSettled('notification.telegramRequested', {
      ownerUserId: USER,
      text: 'for one',
    })
    await h.bus.emitSettled('notification.telegramRequested', {
      ownerUserId: OTHER,
      text: 'for two',
    })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send).toHaveBeenCalledWith({ channel: 'telegram', chatId: '42' }, 'for one')
  })

  it('keeps unspecific notices in the last conversation and session notices in main chat', async () => {
    const h = await harness()
    await h.inbound('/help', '77')
    h.send.mockClear()
    await h.service.sendNotice('context', { botToken: 'tok', chatId: '42' })
    await h.service.sendNotice(
      'session',
      { botToken: 'tok', chatId: '42' },
      { sessionId: asSessionId('s1') },
    )
    expect(h.send.mock.calls.map(([target]) => target)).toEqual([
      { channel: 'telegram', chatId: '42', threadRef: '77' },
      { channel: 'telegram', chatId: '42' },
    ])
  })

  it('falls back to direct notice delivery after the adapter stops', async () => {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }))
    vi.stubGlobal('fetch', fetch)
    const h = await harness()
    h.service.stop()
    await h.service.sendNotice('notice', { botToken: 'tok', chatId: '42' })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(h.send).not.toHaveBeenCalled()
  })
})
