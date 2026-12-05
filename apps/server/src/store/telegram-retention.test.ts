import { asUserId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { asc, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DRIZZLE_MIGRATIONS } from '../migrations/drizzle-manifest.generated'
import { runDrizzleMigrations } from '../migrations/index'
import { createJobKinds } from '../modules/jobs/kinds'
import {
  TELEGRAM_DISPATCH,
  TELEGRAM_PRUNE,
  TELEGRAM_REPLIES,
  telegramChatJobKey,
} from '../modules/messaging/telegram-job-refs'
import {
  defineTelegramRetentionJob,
  TELEGRAM_PRUNE_BATCH_ROWS,
  TELEGRAM_RETENTION_MS,
} from '../modules/messaging/telegram-retention-job'
import type { SessionStore } from '../store'
import { expectWithinLoopBudget, runJobNow, runJobTwice, testJobRunner } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { countStatements } from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import {
  executeRaw,
  inWorkspace,
  prepared,
  preparedFamily,
  WORKSPACE,
  workspaceQueries,
} from './executor/sync-drizzle'

const NOW = new Date(Date.now() + 60 * 60_000).toISOString()
const OLD = '2026-11-01T00:00:00.000Z'
const CUTOFF = new Date(Date.parse(NOW) - TELEGRAM_RETENTION_MS).toISOString()
const BOT = 'test-bot'
const USER = asUserId('telegram-user')
const kinds = createJobKinds()
defineTelegramRetentionJob(kinds, () => Date.parse(NOW))
let store: SessionStore | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await store?.close()
  store = undefined
})
const db = (s: SessionStore) => workspaceQueries(s.database.queries, s.workspaceId).db

const inboxRows = preparedFamily((q, t, size: number) =>
  q
    .insert(t.telegramInbox)
    .values(
      Array.from({ length: size }, (_, i) => ({
        workspaceId: WORKSPACE,
        botId: BOT,
        updateId: sql.placeholder(`id${i}`),
        chatId: '42',
        updateJson: '{}',
        receivedAt: OLD,
        handledAt: sql.placeholder('handledAt'),
      })),
    )
    .prepare(),
)
const replyRows = preparedFamily((q, t, size: number) =>
  q
    .insert(t.telegramReplies)
    .values(
      Array.from({ length: size }, (_, i) => ({
        workspaceId: WORKSPACE,
        botId: BOT,
        updateId: sql.placeholder(`id${i}`),
        ordinal: sql.placeholder('ordinal'),
        method: 'sendMessage',
        bodyJson: '{"chat_id":"42","text":"reply"}',
        state: sql.placeholder('state'),
        dispatchedAt: sql.placeholder('dispatchedAt'),
      })),
    )
    .prepare(),
)
const inboxIds = prepared((q, t) =>
  q
    .select({ id: t.telegramInbox.updateId })
    .from(t.telegramInbox)
    .where(inWorkspace(t.telegramInbox))
    .orderBy(asc(t.telegramInbox.updateId))
    .prepare(),
)
const replyIds = prepared((q, t) =>
  q
    .select({ id: t.telegramReplies.updateId, state: t.telegramReplies.state })
    .from(t.telegramReplies)
    .where(inWorkspace(t.telegramReplies))
    .orderBy(asc(t.telegramReplies.updateId))
    .prepare(),
)
const remainingInbox = prepared((q, t) =>
  q
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(t.telegramInbox)
    .where(inWorkspace(t.telegramInbox))
    .prepare(),
)
const remainingReplies = prepared((q, t) =>
  q
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(t.telegramReplies)
    .where(inWorkspace(t.telegramReplies))
    .prepare(),
)
const boundPgStatement = prepared((q) => q.run(sql`SET LOCAL statement_timeout = '5s'`))

const ids = (values: number[]) => Object.fromEntries(values.map((id, i) => [`id${i}`, id]))
async function seedInbox(s: SessionStore, values: number[], handledAt: string | null = OLD) {
  await inboxRows(db(s), values.length).run({ ...ids(values), handledAt })
}
async function seedReplies(
  s: SessionStore,
  values: number[],
  state = 'sent',
  ordinal = 0,
  dispatchedAt = OLD,
) {
  await replyRows(db(s), values.length).run({ ...ids(values), state, ordinal, dispatchedAt })
}
async function setup(s: SessionStore, id: string, expiresAt: string) {
  await s.telegramPoll.mint(id, BOT, {
    userId: USER,
    code: 'PODIUM-CODE',
    createdAt: new Date(Date.parse(expiresAt) - 24 * 60 * 60_000).toISOString(),
    expiresAt,
  })
}
const target = (s: SessionStore) => ({ kind: TELEGRAM_PRUNE.kind, workspace: s.workspaceId })

describe('Telegram retention', () => {
  it.skipIf(testStoreEngine() === 'pg')(
    'backfills reply ages and seeds only workspaces with Telegram history on upgrade',
    () => {
      const legacy = openDatabase(':memory:')
      try {
        runDrizzleMigrations(
          legacy,
          DRIZZLE_MIGRATIONS.filter((m) => !m.name.endsWith('_telegram-retention')),
        )
        for (const workspace of ['legacy-telegram', 'idle-telegram'])
          legacy
            .prepare(
              'INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq) VALUES (?, ?, ?, 0, 0, 1)',
            )
            .run(workspace, workspace, workspace)
        legacy
          .prepare(`INSERT INTO telegram_inbox (workspace_id, bot_id, update_id, chat_id, update_json, received_at, handled_at)
        VALUES ('legacy-telegram', 'bot', 1, '42', '{}', ?, ?)`)
          .run(OLD, OLD)
        legacy
          .prepare(`INSERT INTO telegram_replies (workspace_id, bot_id, update_id, ordinal, method, body_json, state)
        VALUES ('legacy-telegram', 'bot', 1, 0, 'sendMessage', '{}', 'sent')`)
          .run()
        runDrizzleMigrations(legacy, DRIZZLE_MIGRATIONS)
        expect(legacy.prepare('SELECT dispatched_at AS at FROM telegram_replies').get()).toEqual({
          at: OLD,
        })
        expect(
          legacy
            .prepare('SELECT workspace_id AS workspace FROM jobs WHERE kind = ?')
            .all(TELEGRAM_PRUNE.kind),
        ).toEqual([{ workspace: 'legacy-telegram' }])
      } finally {
        legacy.close()
      }
    },
  )

  it('keeps undispatched updates, pending/ambiguous replies and recent dispatch receipts on replay', async () => {
    const s = await openTestStore(':memory:')
    store = s
    await seedInbox(s, [1], null)
    await seedInbox(s, [2, 3, 4, 8])
    await seedInbox(s, [5], CUTOFF)
    await seedInbox(s, [6, 7], NOW)
    await seedReplies(s, [2], 'pending')
    await seedReplies(s, [3], 'sending')
    await seedReplies(s, [4])
    await seedReplies(s, [5], 'sent', 0, CUTOFF)
    await seedReplies(s, [6, 7], 'sent', 0, NOW)
    // Both jobs may be waiting or held when retention runs. Their inputs must survive.
    for (const ref of [TELEGRAM_DISPATCH, TELEGRAM_REPLIES])
      await s.database.jobs.schedule({
        workspace: s.workspaceId,
        kind: ref.kind,
        lane: ref.lane,
        key: telegramChatJobKey(BOT, '42'),
        payloadJson: null,
      })
    await s.database.jobs.claim({
      workspace: s.workspaceId,
      kind: TELEGRAM_REPLIES.kind,
      lane: TELEGRAM_REPLIES.lane,
      key: telegramChatJobKey(BOT, '42'),
      holder: 'sender',
      holdMs: 60_000,
    })
    expect((await runJobTwice(s.database, kinds, target(s))).map((r) => r?.outcome)).toEqual([
      'again',
      'again',
    ])
    expect(await inboxIds(db(s)).all()).toEqual([1, 2, 3, 6, 7].map((id) => ({ id })))
    expect(await replyIds(db(s)).all()).toEqual([
      { id: 2, state: 'pending' },
      { id: 3, state: 'sending' },
      ...[6, 7].map((id) => ({ id, state: 'sent' })),
    ])
    expect(await s.telegramPoll.next(BOT, '42')).toMatchObject({ updateId: 1 })
    expect(await s.telegramPoll.replies(BOT, '42', 20)).toMatchObject([{ updateId: 2 }])
    expect(
      await s.database.jobs.get(
        s.workspaceId,
        TELEGRAM_DISPATCH.kind,
        telegramChatJobKey(BOT, '42'),
      ),
    ).toBeDefined()
  })

  it('expires pairing rows at their 24-hour deadline and caps even one update with many sent replies', async () => {
    const s = await openTestStore(':memory:')
    store = s
    await seedInbox(s, [1])
    for (let ordinal = 0; ordinal < 5; ordinal++) await seedReplies(s, [1], 'sent', ordinal)
    await setup(s, 'expired', OLD)
    await setup(s, 'boundary', NOW)
    await setup(s, 'live', new Date(Date.parse(NOW) + 1).toISOString())
    const first = await s.telegramPoll.pruneBatch(CUTOFF, NOW, 2)
    expect(first).toEqual({ replies: 2, inbox: 0, setups: 2 })
    expect(await s.telegramPoll.setup('expired')).toBeUndefined()
    expect(await s.telegramPoll.setup('boundary')).toBeUndefined()
    expect(await s.telegramPoll.setup('live')).toBeDefined()
    expect(await s.telegramPoll.pruneBatch(CUTOFF, NOW, 2)).toEqual({
      replies: 2,
      inbox: 0,
      setups: 0,
    })
    expect(await s.telegramPoll.pruneBatch(CUTOFF, NOW, 2)).toEqual({
      replies: 1,
      inbox: 1,
      setups: 0,
    })
    expect(await s.telegramPoll.pruneBatch(CUTOFF, NOW, 2)).toEqual({
      replies: 0,
      inbox: 0,
      setups: 0,
    })
  })

  it('rolls back all three tables when the job finish fails', async () => {
    const s = await openTestStore(':memory:')
    store = s
    await seedInbox(s, [1])
    await seedReplies(s, [1])
    await setup(s, 'expired', OLD)
    vi.spyOn(s.database.jobs, 'finish').mockRejectedValueOnce(new Error('finish failed'))
    expect((await runJobNow(s.database, kinds, target(s)))?.outcome).toBe('failed')
    expect(await inboxIds(db(s)).all()).toEqual([{ id: 1 }])
    expect(await replyIds(db(s)).all()).toEqual([{ id: 1, state: 'sent' }])
    expect(await s.telegramPoll.setup('expired')).toBeDefined()
    expect((await runJobNow(s.database, kinds, target(s)))?.outcome).toBe('done')
    expect(await inboxIds(db(s)).all()).toEqual([])
    expect(await replyIds(db(s)).all()).toEqual([])
    expect(await s.telegramPoll.setup('expired')).toBeUndefined()
  })

  it('leaves idle workspaces unscheduled and isolates colliding row keys', async () => {
    const [a, b] = await openWorkspaceStores(['telegram-retention-a', 'telegram-retention-b'])
    store = a
    for (const s of [a, b]) {
      expect(await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, '')).toBeUndefined()
      await seedInbox(s, [1])
      await seedReplies(s, [1])
      await setup(s, 'same-id', OLD)
    }
    expect((await runJobNow(a.database, kinds, target(a)))?.outcome).toBe('done')
    expect(await inboxIds(db(a)).all()).toEqual([])
    expect(await replyIds(db(a)).all()).toEqual([])
    expect(await a.telegramPoll.setup('same-id')).toBeUndefined()
    expect(await inboxIds(db(b)).all()).toEqual([{ id: 1 }])
    expect(await replyIds(db(b)).all()).toEqual([{ id: 1, state: 'sent' }])
    expect(await b.telegramPoll.setup('same-id')).toBeDefined()
    await a.database.provisionWorkspace(a.workspaceId)
    expect(await a.database.jobs.get(a.workspaceId, TELEGRAM_PRUNE.kind, '')).toBeUndefined()
  })

  it('schedules the earliest deadline from writes and removes its job after the last row expires', async () => {
    const s = await openTestStore(':memory:')
    store = s
    await seedInbox(s, [1], null)
    const receiptDue = Date.parse(NOW) + TELEGRAM_RETENTION_MS
    await s.telegramPoll.handled({ botId: BOT, updateId: 1, chatId: '42' }, [], NOW)
    expect((await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, ''))?.dueAt).toBe(
      receiptDue,
    )
    await setup(s, 'soon', new Date(Date.parse(NOW) + 60_000).toISOString())
    await setup(s, 'later', new Date(receiptDue + 60_000).toISOString())
    expect((await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, ''))?.dueAt).toBe(
      Date.parse(NOW) + 60_000,
    )
    expect((await runJobNow(s.database, kinds, target(s)))?.outcome).toBe('again')
    expect((await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, ''))?.dueAt).toBe(
      Date.parse(NOW) + 60_000,
    )
    await s.telegramPoll.removeSetup('soon')
    await s.telegramPoll.removeSetup('later')
    expect((await runJobNow(s.database, kinds, target(s)))?.outcome).toBe('again')
    expect((await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, ''))?.dueAt).toBe(
      receiptDue,
    )
  })

  it('parks no timer for unfinished replies and re-arms cleanup when a late reply is sent', async () => {
    const s = await openTestStore(':memory:')
    store = s
    await seedInbox(s, [1])
    await seedReplies(s, [1], 'sending')
    expect((await runJobNow(s.database, kinds, target(s)))?.outcome).toBe('done')
    expect(await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, '')).toBeUndefined()
    await s.telegramPoll.replyState(
      { botId: BOT, updateId: 1, ordinal: 0, method: 'sendMessage', body: {} },
      'sending',
      'sent',
    )
    expect((await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, ''))?.dueAt).toBe(
      Date.parse(OLD) + TELEGRAM_RETENTION_MS,
    )
    expect((await runJobNow(s.database, kinds, target(s)))?.outcome).toBe('done')
    expect(await s.database.jobs.get(s.workspaceId, TELEGRAM_PRUNE.kind, '')).toBeUndefined()
    expect(await inboxIds(db(s)).all()).toEqual([])
  })

  it('pins bounded deletes and next-deadline reads for small and full batches', async () => {
    const counts: number[] = []
    const s = await openTestStore(':memory:')
    store = s
    for (const size of [1, TELEGRAM_PRUNE_BATCH_ROWS]) {
      const values = Array.from({ length: size }, (_, i) => i)
      await seedInbox(s, values)
      await seedReplies(s, values)
      await setup(s, 'expired', OLD)
      const measured = await countStatements(s, () =>
        s.transact(async () => {
          const result = await s.telegramPoll.pruneBatch(CUTOFF, NOW, size)
          expect(await s.telegramPoll.nextPruneAt(CUTOFF, NOW)).toBeUndefined()
          return result
        }),
      )
      expect(measured.result).toEqual({ replies: size, inbox: size, setups: 1 })
      counts.push(measured.statements)
    }
    expect(counts).toEqual([9, 9])
  })

  it('drains a 100,000-update backlog in bounded worker turns while requests keep progressing', async () => {
    const s = await openTestStore(':memory:')
    store = s
    await s.transact(async () => {
      for (let start = 0; start < 100_000; start += 500) {
        const values = Array.from({ length: 500 }, (_, i) => start + i)
        await seedInbox(s, values)
        await seedReplies(s, values)
      }
    })
    const original = s.telegramPoll.pruneBatch.bind(s.telegramPoll)
    let remaining = 100_000
    let batches = 0
    vi.spyOn(s.telegramPoll, 'pruneBatch').mockImplementation(async (...args) => {
      if (testStoreEngine() === 'pg') await executeRaw(boundPgStatement(db(s)))
      const start = performance.now()
      const counts = await original(...args)
      expect(performance.now() - start).toBeLessThan(1_000)
      expect(counts.replies).toBeLessThanOrEqual(TELEGRAM_PRUNE_BATCH_ROWS)
      expect(counts.inbox).toBeLessThanOrEqual(TELEGRAM_PRUNE_BATCH_ROWS)
      remaining -= counts.inbox
      return counts
    })
    const runner = testJobRunner(s.database, kinds)
    try {
      await s.database.jobs.schedule({
        workspace: s.workspaceId,
        kind: TELEGRAM_PRUNE.kind,
        lane: TELEGRAM_PRUNE.lane,
        key: '',
        payloadJson: null,
        dueAt: 0,
      })
      do {
        const result = await runner.runNow(TELEGRAM_PRUNE.kind, s.workspaceId)
        expect(result?.error).toBeUndefined()
        expect(result?.outcome).toBe('again')
        expectWithinLoopBudget(result)
        expect(++batches).toBeLessThanOrEqual(1_000)
        if (batches % 100 === 0) {
          // A normal request reads and writes between batches instead of waiting
          // for the entire backlog to drain under one workspace write lock.
          await setup(s, 'request', new Date(Date.parse(NOW) + 60_000).toISOString())
          expect(await s.telegramPoll.setup('request')).toBeDefined()
          await s.telegramPoll.removeSetup('request')
        }
      } while (remaining > 0)
      expect(batches).toBe(1_000)
      expect((await remainingInbox(db(s)).get())?.n).toBe(0)
      expect((await remainingReplies(db(s)).get())?.n).toBe(0)
      expect((await runner.runNow(TELEGRAM_PRUNE.kind, s.workspaceId))?.outcome).toBe('done')
      expect(await s.telegramPoll.pruneBatch(CUTOFF, NOW, 100)).toEqual({
        replies: 0,
        inbox: 0,
        setups: 0,
      })
      expect(await runner.runNow(TELEGRAM_PRUNE.kind, s.workspaceId)).toBeUndefined()
    } finally {
      await runner.close(0)
    }
  }, 120_000)
})
