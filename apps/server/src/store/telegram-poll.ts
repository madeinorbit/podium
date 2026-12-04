// workspace-scoped (POD-6959)
import { createHash } from 'node:crypto'
import type { TelegramClaimCode, UserId } from '@podium/model'
import { and, asc, eq, gte, isNull, like, sql } from 'drizzle-orm'
import {
  TELEGRAM_DISPATCH,
  TELEGRAM_POLL,
  TELEGRAM_REPLIES,
  telegramChatJobKey,
} from '../modules/messaging/telegram-job-refs'
import { dialectOf } from './executor/dialect-prepared'
import { afterCommit } from './executor/executor'
import {
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  sameWorkspace,
  WORKSPACE,
  type WorkspaceQueries,
} from './executor/sync-drizzle'
import type { JobsRepository } from './jobs'

export const telegramBotId = (token: string) =>
  createHash('sha256').update(token.trim()).digest('hex')

export interface TelegramInboundRow {
  botId: string
  updateId: number
  chatId: string
  update: unknown
  receivedAt: string
}
export interface TelegramReply {
  method: string
  body: unknown
}
export interface TelegramReplyRow extends TelegramReply {
  botId: string
  updateId: number
  ordinal: number
}

const state = prepared((db, t) =>
  db
    .select({ botId: t.telegramPollState.botId, nextOffset: t.telegramPollState.nextOffset })
    .from(t.telegramPollState)
    .where(inWorkspace(t.telegramPollState))
    .prepare(),
)
const configure = prepared((db, t) =>
  db
    .insert(t.telegramPollState)
    .values({ workspaceId: WORKSPACE, botId: sql.placeholder('botId'), nextOffset: 0 })
    .onConflictDoUpdate({
      target: t.telegramPollState.workspaceId,
      set: { botId: sql.placeholder('botId'), nextOffset: 0 },
    })
    .prepare(),
)
const clearState = prepared((db, t) =>
  db.delete(t.telegramPollState).where(inWorkspace(t.telegramPollState)).prepare(),
)
const setOffset = prepared((db, t) =>
  db
    .update(t.telegramPollState)
    .set({ nextOffset: sql.placeholder('nextOffset'), botId: sql.placeholder('botId') })
    .where(
      inWorkspace(
        t.telegramPollState,
        eq(t.telegramPollState.botId, param(t.telegramPollState.botId, 'previousBotId')),
        eq(t.telegramPollState.nextOffset, param(t.telegramPollState.nextOffset, 'previousOffset')),
      ),
    )
    .returning({ nextOffset: t.telegramPollState.nextOffset })
    .prepare(),
)
const insertInbound = preparedFamily((db, t, size: number) =>
  db
    .insert(t.telegramInbox)
    .values(
      Array.from({ length: size }, (_, i) => ({
        workspaceId: WORKSPACE,
        botId: sql.placeholder(`bot${i}`),
        updateId: sql.placeholder(`id${i}`),
        chatId: sql.placeholder(`chat${i}`),
        updateJson: sql.placeholder(`json${i}`),
        receivedAt: sql.placeholder(`at${i}`),
      })),
    )
    .onConflictDoNothing({
      target: [t.telegramInbox.workspaceId, t.telegramInbox.botId, t.telegramInbox.updateId],
    })
    .returning({ chatId: t.telegramInbox.chatId })
    .prepare(),
)
const nextInbound = prepared((db, t) =>
  db
    .select({
      botId: t.telegramInbox.botId,
      updateId: t.telegramInbox.updateId,
      chatId: t.telegramInbox.chatId,
      updateJson: t.telegramInbox.updateJson,
      receivedAt: t.telegramInbox.receivedAt,
    })
    .from(t.telegramInbox)
    .where(
      inWorkspace(
        t.telegramInbox,
        eq(t.telegramInbox.botId, param(t.telegramInbox.botId, 'botId')),
        eq(t.telegramInbox.chatId, param(t.telegramInbox.chatId, 'chatId')),
        isNull(t.telegramInbox.handledAt),
      ),
    )
    .orderBy(asc(t.telegramInbox.updateId))
    .limit(1)
    .prepare(),
)
const finishInbound = prepared((db, t) =>
  db
    .update(t.telegramInbox)
    .set({ handledAt: sql.placeholder('now') })
    .where(
      inWorkspace(
        t.telegramInbox,
        eq(t.telegramInbox.botId, param(t.telegramInbox.botId, 'botId')),
        eq(t.telegramInbox.updateId, param(t.telegramInbox.updateId, 'updateId')),
        isNull(t.telegramInbox.handledAt),
      ),
    )
    .returning({ updateId: t.telegramInbox.updateId })
    .prepare(),
)
const insertReplies = preparedFamily((db, t, size: number) =>
  db
    .insert(t.telegramReplies)
    .values(
      Array.from({ length: size }, (_, i) => ({
        workspaceId: WORKSPACE,
        botId: sql.placeholder('botId'),
        updateId: sql.placeholder('updateId'),
        ordinal: i,
        method: sql.placeholder(`method${i}`),
        bodyJson: sql.placeholder(`body${i}`),
        state: 'pending',
      })),
    )
    .onConflictDoNothing({
      target: [
        t.telegramReplies.workspaceId,
        t.telegramReplies.botId,
        t.telegramReplies.updateId,
        t.telegramReplies.ordinal,
      ],
    })
    .prepare(),
)
const pendingReplies = prepared((db, t) =>
  db
    .select({
      botId: t.telegramReplies.botId,
      updateId: t.telegramReplies.updateId,
      ordinal: t.telegramReplies.ordinal,
      method: t.telegramReplies.method,
      bodyJson: t.telegramReplies.bodyJson,
    })
    .from(t.telegramInbox)
    .innerJoin(
      t.telegramReplies,
      and(
        sameWorkspace(t.telegramInbox, t.telegramReplies),
        eq(t.telegramInbox.botId, t.telegramReplies.botId),
        eq(t.telegramInbox.updateId, t.telegramReplies.updateId),
      ),
    )
    .where(
      inWorkspace(
        t.telegramInbox,
        eq(t.telegramInbox.botId, param(t.telegramInbox.botId, 'botId')),
        eq(t.telegramInbox.chatId, param(t.telegramInbox.chatId, 'chatId')),
        eq(t.telegramReplies.state, 'pending'),
      ),
    )
    .orderBy(asc(t.telegramReplies.updateId), asc(t.telegramReplies.ordinal))
    .limit(sql.placeholder('limit'))
    .prepare(),
)
const replyState = prepared((db, t) =>
  db
    .update(t.telegramReplies)
    .set({ state: sql.placeholder('state') })
    .where(
      inWorkspace(
        t.telegramReplies,
        eq(t.telegramReplies.botId, param(t.telegramReplies.botId, 'botId')),
        eq(t.telegramReplies.updateId, param(t.telegramReplies.updateId, 'updateId')),
        eq(t.telegramReplies.ordinal, param(t.telegramReplies.ordinal, 'ordinal')),
        eq(t.telegramReplies.state, param(t.telegramReplies.state, 'previous')),
      ),
    )
    .returning({ ordinal: t.telegramReplies.ordinal })
    .prepare(),
)
const mintSetup = prepared((db, t) =>
  db
    .insert(t.telegramSetups)
    .values({
      workspaceId: WORKSPACE,
      setupId: sql.placeholder('setupId'),
      botId: sql.placeholder('botId'),
      userId: sql.placeholder('userId'),
      code: sql.placeholder('code'),
      createdAt: sql.placeholder('createdAt'),
      expiresAt: sql.placeholder('expiresAt'),
    })
    .prepare(),
)
const setupById = prepared((db, t) =>
  db
    .select({
      botId: t.telegramSetups.botId,
      userId: t.telegramSetups.userId,
      code: t.telegramSetups.code,
      createdAt: t.telegramSetups.createdAt,
      expiresAt: t.telegramSetups.expiresAt,
    })
    .from(t.telegramSetups)
    .where(
      inWorkspace(
        t.telegramSetups,
        eq(t.telegramSetups.setupId, param(t.telegramSetups.setupId, 'setupId')),
      ),
    )
    .prepare(),
)
const removeSetup = prepared((db, t) =>
  db
    .delete(t.telegramSetups)
    .where(
      inWorkspace(
        t.telegramSetups,
        eq(t.telegramSetups.setupId, param(t.telegramSetups.setupId, 'setupId')),
      ),
    )
    .returning({ setupId: t.telegramSetups.setupId })
    .prepare(),
)
const removeUserSetups = prepared((db, t) =>
  db
    .delete(t.telegramSetups)
    .where(
      inWorkspace(
        t.telegramSetups,
        eq(t.telegramSetups.userId, param(t.telegramSetups.userId, 'userId')),
      ),
    )
    .prepare(),
)
const setupUpdates = prepared((db, t) =>
  db
    .select({ updateJson: t.telegramInbox.updateJson })
    .from(t.telegramInbox)
    .where(
      inWorkspace(
        t.telegramInbox,
        eq(t.telegramInbox.botId, param(t.telegramInbox.botId, 'botId')),
        gte(t.telegramInbox.receivedAt, param(t.telegramInbox.receivedAt, 'createdAt')),
        // Pairing codes fold ASCII on both engines; casting JSON loses the column's collation.
        like(
          dialectOf(db) === 'pg'
            ? sql`upper(CAST(${t.telegramInbox.updateJson} AS TEXT) COLLATE "C") COLLATE "C"`
            : sql`upper(CAST(${t.telegramInbox.updateJson} AS TEXT))`,
          sql.placeholder('code'),
        ),
      ),
    )
    .orderBy(asc(t.telegramInbox.receivedAt))
    .limit(100)
    .prepare(),
)

/** Poll and delivery state is private server data; none of these tables feeds the sync log. */
export class TelegramPollRepository {
  constructor(
    private readonly queries: WorkspaceQueries,
    private readonly jobs: JobsRepository,
    private readonly wake: () => void,
  ) {}
  private get db() {
    return this.queries.db
  }
  async state() {
    return await state(this.db).get()
  }

  /** Called by the secret write funnel INSIDE the token's transaction. */
  async configured(token: string | undefined): Promise<void> {
    const current = await this.state()
    if (token && current?.botId === telegramBotId(token)) {
      await this.schedule(TELEGRAM_POLL.kind, 'worker', '')
      return
    }
    await this.jobs.cancel(this.db.context.workspaceId, TELEGRAM_POLL.kind)
    if (token) {
      await configure(this.db).run({ botId: telegramBotId(token) })
      await this.schedule(TELEGRAM_POLL.kind, 'worker', '')
    } else await clearState(this.db).run()
  }

  private async schedule(kind: string, lane: 'worker' | 'machine-link', key: string) {
    await this.jobs.schedule({
      workspace: this.db.context.workspaceId,
      kind,
      lane,
      key,
      payloadJson: null,
    })
    afterCommit(this.wake, `job wake-up ${kind}`)
  }

  /** The caller fences this bounded transaction with its held-job checkpoint. */
  async acceptBatch(
    botId: string,
    previousBotId: string,
    previousOffset: number,
    nextOffset: number,
    updates: readonly TelegramInboundRow[],
  ): Promise<void> {
    const [saved] = await setOffset(this.db).all({
      botId,
      previousBotId,
      previousOffset,
      nextOffset,
    })
    if (!saved) throw new Error('Telegram poll configuration or cursor changed')
    if (!updates.length) return
    const values: Record<string, unknown> = {}
    updates.forEach((row, i) => {
      Object.assign(values, {
        [`bot${i}`]: botId,
        [`id${i}`]: row.updateId,
        [`chat${i}`]: row.chatId,
        [`json${i}`]: JSON.stringify(row.update),
        [`at${i}`]: row.receivedAt,
      })
    })
    const inserted = await insertInbound(this.db, updates.length).all(values)
    const chats = [...new Set(inserted.map((row) => row.chatId))]
    await this.jobs.scheduleMany(
      chats.map((chatId) => ({
        workspace: this.db.context.workspaceId,
        kind: TELEGRAM_DISPATCH.kind,
        lane: TELEGRAM_DISPATCH.lane,
        key: telegramChatJobKey(botId, chatId),
        payloadJson: null,
      })),
    )
    if (chats.length) afterCommit(this.wake, 'Telegram dispatch wake-up')
  }

  async next(botId: string, chatId: string): Promise<TelegramInboundRow | undefined> {
    const row = await nextInbound(this.db).get({ botId, chatId })
    return (
      row && {
        botId: row.botId,
        updateId: row.updateId,
        chatId: row.chatId,
        update: JSON.parse(row.updateJson),
        receivedAt: row.receivedAt,
      }
    )
  }

  /** The dispatch's last transaction: its receipt, replies and reply job commit together. */
  async handled(
    row: Pick<TelegramInboundRow, 'botId' | 'updateId' | 'chatId'>,
    replies: readonly TelegramReply[],
    now: string,
  ): Promise<void> {
    const saved = await finishInbound(this.db).all({ ...row, now })
    if (!saved.length) return
    if (replies.length) {
      const values: Record<string, unknown> = { botId: row.botId, updateId: row.updateId }
      replies.forEach((reply, i) => {
        Object.assign(values, {
          [`method${i}`]: reply.method,
          [`body${i}`]: JSON.stringify(reply.body),
        })
      })
      await insertReplies(this.db, replies.length).run(values)
      await this.schedule(
        TELEGRAM_REPLIES.kind,
        TELEGRAM_REPLIES.lane,
        telegramChatJobKey(row.botId, row.chatId),
      )
    }
  }
  async replies(botId: string, chatId: string, limit: number): Promise<TelegramReplyRow[]> {
    return (await pendingReplies(this.db).all({ botId, chatId, limit })).map((row) => ({
      botId: row.botId,
      updateId: row.updateId,
      ordinal: row.ordinal,
      method: row.method,
      body: JSON.parse(row.bodyJson),
    }))
  }
  async replyState(row: TelegramReplyRow, previous: string, next: string): Promise<boolean> {
    return (
      (
        await replyState(this.db).all({
          botId: row.botId,
          updateId: row.updateId,
          ordinal: row.ordinal,
          previous,
          state: next,
        })
      ).length > 0
    )
  }
  async mint(setupId: string, botId: string, mint: TelegramClaimCode): Promise<void> {
    await mintSetup(this.db).run({ setupId, botId, ...mint })
  }
  async setup(setupId: string) {
    return await setupById(this.db).get({ setupId })
  }
  async removeSetup(setupId: string): Promise<boolean> {
    return (await removeSetup(this.db).all({ setupId })).length > 0
  }
  async removeUserSetups(userId: UserId) {
    await removeUserSetups(this.db).run({ userId })
  }
  async setupUpdates(botId: string, mint: TelegramClaimCode): Promise<unknown[]> {
    const escaped = mint.code.toUpperCase()
    return (
      await setupUpdates(this.db).all({ botId, createdAt: mint.createdAt, code: `%${escaped}%` })
    ).map((row) => JSON.parse(row.updateJson))
  }
}
