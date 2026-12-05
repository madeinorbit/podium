import { asUserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import { telegramBotId } from '../../store/telegram-poll'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements } from '../../test-support/statement-count'
import { EventBus } from '../bus'
import { createJobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { scheduleJob } from '../jobs/schedule'
import { SettingsService } from '../settings/service'
import { MessagingService } from './service'
import {
  TELEGRAM_DISPATCH,
  TELEGRAM_POLL,
  TELEGRAM_REPLIES,
  telegramChatJobKey,
} from './telegram-job-refs'
import { defineTelegramJobs, TELEGRAM_UPDATE_MAX_AGE_MS, telegramInboxBatch } from './telegram-jobs'

const TOKEN = 'test:token'
const BOT = telegramBotId(TOKEN)
const USER = asUserId('telegram-user')
const at = new Date().toISOString()
const raw = (id: number, text = '/help', ageMs = 0) => ({
  update_id: id,
  message: {
    date: Math.floor((Date.now() - ageMs) / 1000),
    chat: { id: '42', type: 'private' },
    text,
  },
})
let store: SessionStore
const runners: JobRunner[] = []

beforeEach(async () => {
  store = await openTestStore(':memory:')
})
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close(0)))
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await store.close()
})

async function until(work: () => Promise<boolean>) {
  const deadline = Date.now() + 5_000
  while (!(await work())) {
    if (Date.now() >= deadline) throw new Error('Telegram test timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
function runner(lane: 'worker' | 'machine-link' = 'worker', modules?: RegistryModules) {
  const kinds = createJobKinds(new Map([['telegram.dispatch', 'POD-7775']]))
  defineTelegramJobs(kinds)
  const instance = new JobRunner({
    database: store.database,
    kinds,
    lane,
    ...(lane === 'machine-link' ? { workspace: store.workspaceId, modules } : {}),
  })
  runners.push(instance)
  return instance
}
const seed = async (updates: unknown[]) => {
  const batch = telegramInboxBatch(updates, BOT, Date.now())
  const state = await store.telegramPoll.state()
  await store.transact(
    async () =>
      await store.telegramPoll.acceptBatch(
        BOT,
        state!.botId,
        state!.nextOffset,
        batch.nextOffset!,
        batch.updates,
      ),
  )
}

describe('Telegram durable polling', () => {
  it('keeps the existing holder and cursor when the configured token is saved again', async () => {
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    await seed([raw(1)])
    await store.database.jobs.claim({
      workspace: store.workspaceId,
      kind: TELEGRAM_POLL.kind,
      key: '',
      lane: 'worker',
      holder: 'same-token-holder',
      holdMs: 10_000,
    })
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    expect(await store.telegramPoll.state()).toEqual({ botId: BOT, nextOffset: 2 })
    expect(await store.database.jobs.get(store.workspaceId, TELEGRAM_POLL.kind, '')).toMatchObject({
      holder: 'same-token-holder',
      attempt: 1,
    })
  })

  it('creates/removes its row in the token transaction, with no row for an unconfigured workspace', async () => {
    expect(await store.telegramPoll.state()).toBeUndefined()
    expect(await store.database.jobs.get(store.workspaceId, TELEGRAM_POLL.kind, '')).toBeUndefined()
    await expect(
      store.transact(async () => {
        await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await store.telegramPoll.state()).toBeUndefined()
    expect(await store.secrets.get('notifications.telegramBotToken')).toBeUndefined()
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    expect(await store.telegramPoll.state()).toEqual({ botId: BOT, nextOffset: 0 })
    expect(await store.database.jobs.get(store.workspaceId, TELEGRAM_POLL.kind, '')).toMatchObject({
      lane: 'worker',
      holder: null,
    })
    await expect(
      store.transact(async () => {
        await store.secrets.clear('notifications.telegramBotToken')
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await store.secrets.get('notifications.telegramBotToken')).toBe(TOKEN)
    expect(await store.telegramPoll.state()).toEqual({ botId: BOT, nextOffset: 0 })
    await store.secrets.clear('notifications.telegramBotToken')
    expect(await store.telegramPoll.state()).toBeUndefined()
    expect(await store.database.jobs.get(store.workspaceId, TELEGRAM_POLL.kind, '')).toBeUndefined()
  })

  it('retries a rolled-back batch at its durable offset, and stores each update once', async () => {
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    const offsets: number[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string) as { offset: number }
        offsets.push(body.offset)
        if (body.offset === 0) return Response.json({ ok: true, result: [raw(1)] })
        return await new Promise<Response>((_resolve, reject) => {
          if (init.signal!.aborted) {
            reject(new Error('aborted'))
            return
          }
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          })
        })
      }),
    )
    const schedule = store.database.jobs.scheduleMany.bind(store.database.jobs)
    vi.spyOn(store.database.jobs, 'scheduleMany')
      .mockImplementationOnce(async () => {
        throw new Error('failed transaction')
      })
      .mockImplementation(schedule)
    const poller = runner()
    expect((await poller.runNow(TELEGRAM_POLL.kind, store.workspaceId))?.outcome).toBe('failed')
    expect(await store.telegramPoll.state()).toMatchObject({ nextOffset: 0 })
    expect(await store.telegramPoll.next(BOT, '42')).toBeUndefined()
    await scheduleJob(store.database, TELEGRAM_POLL, {
      workspaceId: store.workspaceId,
      payload: undefined,
    })
    const retry = poller.runNow(TELEGRAM_POLL.kind, store.workspaceId)
    await until(async () => (await store.telegramPoll.state())?.nextOffset === 2)
    await poller.close(0)
    await retry
    expect(offsets.slice(0, 2)).toEqual([0, 0])
    expect(await store.telegramPoll.next(BOT, '42')).toMatchObject({ updateId: 1 })
    await store.transact(
      async () =>
        await store.telegramPoll.acceptBatch(
          BOT,
          BOT,
          2,
          2,
          telegramInboxBatch([raw(1)], BOT, Date.now()).updates,
        ),
    )
    const row = (await store.telegramPoll.next(BOT, '42'))!
    await store.telegramPoll.handled(row, [], at)
    expect(await store.telegramPoll.next(BOT, '42')).toBeUndefined()
  })

  it('acknowledges old or undated updates without storing work; recovers fresh messages after a gap', async () => {
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    await seed([
      raw(1, '/help', TELEGRAM_UPDATE_MAX_AGE_MS + 1_000),
      { update_id: 2, message: { chat: { id: '42' }, text: 'undated' } },
      raw(3),
    ])
    expect(await store.telegramPoll.state()).toMatchObject({ nextOffset: 4 })
    expect(await store.telegramPoll.next(BOT, '42')).toMatchObject({ updateId: 3 })
    await store.telegramPoll.handled((await store.telegramPoll.next(BOT, '42'))!, [], at)
    expect(await store.telegramPoll.next(BOT, '42')).toBeUndefined()
  })

  it('keeps acceptance statement count constant across a bounded batch', async () => {
    const counts: number[] = []
    for (const size of [1, 50]) {
      await store.secrets.clear('notifications.telegramBotToken')
      await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
      const batch = telegramInboxBatch(
        Array.from({ length: size }, (_, i) => raw(i + 100)),
        BOT,
        Date.now(),
      )
      const measured = await countStatements(
        store,
        async () =>
          await store.transact(
            async () =>
              await store.telegramPoll.acceptBatch(BOT, BOT, 0, batch.nextOffset!, batch.updates),
          ),
      )
      counts.push(measured.statements)
    }
    expect(counts[0]).toBe(3)
    expect(counts[1]).toBe(3)
  })

  it('pairs through the durable inbox across settings instances without calling getUpdates', async () => {
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    const requests: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requests.push(url)
        return Response.json({ ok: true, result: { username: 'test_bot' } })
      }),
    )
    const settings = () =>
      new SettingsService(store.settings, store.secrets, new EventBus(), {
        telegramBindings: store.telegramBindings,
        telegramPoll: store.telegramPoll,
        audit: { repo: { append: async () => {} }, now: () => at },
        generateTelegramSetupCode: () => 'PODIUM-CODE',
        modelProbe: { list: vi.fn(async () => []) } as never,
      })
    const setup = await settings().startTelegramSetup(USER)
    await seed([raw(1, `/start ${setup.code.toLowerCase()}`)])
    expect(await settings().pollTelegramSetup(setup.setupId, USER)).toMatchObject({
      status: 'connected',
      chatId: '42',
    })
    expect(await store.telegramBindings.list()).toMatchObject([{ userId: USER, chatId: '42' }])
    expect(requests.some((url) => url.includes('getUpdates'))).toBe(false)
    expect(await settings().pollTelegramSetup(setup.setupId, USER)).toEqual({ status: 'expired' })
  })

  it('a rolled-back dispatch sends no reply; retry commits one outbox and sends it once', async () => {
    await store.secrets.set('notifications.telegramBotToken', TOKEN, at)
    await store.telegramBindings.upsert({
      chatId: '42',
      userId: USER,
      boundAt: at,
      boundBy: { actor: { kind: 'user', id: USER }, onBehalfOf: USER },
    })
    const sent: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('sendMessage')) sent.push(url)
        return Response.json({ ok: true, result: true })
      }),
    )
    const messaging = new MessagingService({
      bus: new EventBus(),
      localRefresh: { on: () => () => {} },
      routing: { chatIdForUser: async () => '42' },
      telegramBotToken: async () => TOKEN,
      telegramBindings: store.telegramBindings,
      superagent: {
        sendTurn: vi.fn() as never,
        interruptTurn: () => {},
        restartThread: () => {},
        startBtwTurn: vi.fn() as never,
        ensureConciergeThread: vi.fn() as never,
      },
      registerTelegramCommands: async () => {},
    })
    await messaging.configure()
    try {
      await seed([raw(1)])
      const handled = store.telegramPoll.handled.bind(store.telegramPoll)
      vi.spyOn(store.telegramPoll, 'handled')
        .mockImplementationOnce(async (...args) => {
          await handled(...args)
          throw new Error('dispatch rollback')
        })
        .mockImplementation(handled)
      const dispatch = runner('machine-link', {
        workspaceId: store.workspaceId,
        messaging,
      } as RegistryModules)
      const key = telegramChatJobKey(BOT, '42')
      expect((await dispatch.runNow(TELEGRAM_DISPATCH.kind, store.workspaceId, key))?.outcome).toBe(
        'failed',
      )
      expect(sent).toHaveLength(0)
      expect(await store.telegramPoll.replies(BOT, '42', 20)).toEqual([])
      expect(await store.telegramPoll.next(BOT, '42')).toMatchObject({ updateId: 1 })
      await scheduleJob(store.database, TELEGRAM_DISPATCH, {
        workspaceId: store.workspaceId,
        key,
        payload: undefined,
      })
      await dispatch.runNow(TELEGRAM_DISPATCH.kind, store.workspaceId, key)
      expect(sent).toHaveLength(0)
      const outbound = runner()
      await outbound.runNow(TELEGRAM_REPLIES.kind, store.workspaceId, key)
      expect(sent).toHaveLength(1)
      await outbound.runNow(TELEGRAM_REPLIES.kind, store.workspaceId, key)
      expect(sent).toHaveLength(1)
    } finally {
      messaging.stop()
    }
  })
})
