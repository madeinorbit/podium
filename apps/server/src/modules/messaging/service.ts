import { createLogger, describeError } from '@podium/logger'
import type {
  AgentRuntimeState,
  IssueId,
  IssueReport,
  SessionId,
  TelegramChatBinding,
  ThreadId,
  TranscriptItem,
  UserId,
} from '@podium/model'
import { asThreadId, resolveTelegramPrincipal } from '@podium/model'
import { issueDisplayRef } from '@podium/protocol'
import { pushTelegramText, type TelegramConfig } from '../../notify'
import type { MessagingIssueTopicRow } from '../../store/messaging-topics'
import type { EventBus } from '../bus'
import type { LocalRefreshFeed } from '../local-refresh'
import type { SessionFacts } from '../sessions/facts'
import {
  buildIssuesMessage,
  HELP_TEXT,
  parseIssueCallbackData,
  parseSlashCommand,
  pickIssueSession,
  registerTelegramCommands,
} from './commands'
import {
  type DirectSessionPort,
  type SessionAttachmentStore,
  SessionAttachments,
} from './session-attachment'
import { TelegramChannel } from './telegram'
import { formatTopicRecap, TOPIC_INACTIVITY_MS, transcriptSessionIdForThread } from './topic-recap'
import type {
  ChannelAdapter,
  ConversationRef,
  InboundChatMessage,
  SendOptions,
  TelegramNoticePort,
} from './types'

const log = createLogger('server:messaging')

/** How a superagent turn is dispatched — the slice of SuperagentService the
 *  bridge needs (kept narrow for tests). */
export interface SuperagentTurnPort {
  sendTurn(input: {
    ownerUserId: UserId
    threadId: ThreadId
    text: string
  }): Promise<{ threadId: ThreadId; podiumSessionId: SessionId }>
  interruptTurn(input: { ownerUserId: UserId; threadId: ThreadId }): void
  restartThread(input: { ownerUserId: UserId; threadId: ThreadId }): void
  startBtwTurn(input: { ownerUserId: UserId; sessionId: SessionId }): Promise<{
    threadId: ThreadId
    isNew: boolean
  }>
  ensureConciergeThread(input: { ownerUserId: UserId; repoPath: string }): Promise<{
    threadId: ThreadId
    isNew: boolean
  }>
}

/** Persisted forum-topic ↔ superagent-thread bindings. */
export interface MessagingTopicsPort {
  listForChat(chatId: string): Promise<MessagingIssueTopicRow[]>
  getByIssue(chatId: string, issueId: IssueId): Promise<MessagingIssueTopicRow | undefined>
  getByThreadRef(chatId: string, threadRef: string): Promise<MessagingIssueTopicRow | undefined>
  upsert(row: MessagingIssueTopicRow): Promise<void>
}

/** Per-user outbound routing. The bridge never reads a global chat id. */
export interface MessagingRoutingPort {
  /** Exactly one current route for this user, or undefined to fail closed. */
  chatIdForUser(userId: UserId): Promise<string | undefined>
}

/** Transcript source for issue-topic entry recaps. */
export interface TopicRecapPort {
  getSuperagentThread(threadId: ThreadId): Promise<
    | {
        ownerUserId: UserId
        podiumSessionId?: SessionId | null
        originSessionId?: SessionId | null
      }
    | undefined
  >
  readTranscript(input: {
    sessionId: SessionId
    direction: 'before' | 'after'
    limit: number
  }): Promise<{ items: TranscriptItem[] }>
}

export interface MessagingDeps {
  bus: EventBus
  localRefresh: Pick<LocalRefreshFeed, 'on'>
  routing: MessagingRoutingPort
  /** The Telegram bot token out of the server-only secret store (POD-419) —
   *  `''` when none is configured. The chat id stays in the blob (per-user
   *  routing); only the material moved. Required, not optional: an omitted
   *  dependency would leave the bridge permanently unconfigured on an instance
   *  that has a token, which reads as "Telegram is broken" rather than as a
   *  missing wire. */
  telegramBotToken(): Promise<string>
  superagent: SuperagentTurnPort
  /** Issue list for /issues slash commands. */
  issues?: { list(): Promise<IssueReport[]> }
  /** Sessions held by this server, resolved by explicit issueId membership.
   *  Facts, not the projection [POD-3857]: {@link pickIssueSession} reads
   *  `issueId`, `archived`, `headless`, `status` and `lastActiveAt`, and the
   *  only thing done with its answer is to start a thread on that session. */
  sessions?: {
    readSessionFactsByIssue(worktreePath: string | null, issueId: IssueId): Promise<SessionFacts[]>
  }
  /** Forum-topic bindings (SQLite). */
  topics?: MessagingTopicsPort
  /** Session → explicit issue attachment for notice topic routing. */
  sessionIssueId?: (sessionId: SessionId) => Promise<IssueId | null>
  /** Bound-thread transcript for entry recaps. */
  topicRecap?: TopicRecapPort
  /** Clock for inactivity gating (tests inject a fixed/advanceable now). */
  now?: () => number
  /** True while the settings telegram-setup pairing window owns getUpdates. */
  telegramSetupPending?: () => boolean
  /**
   * THE BINDING TABLE — the ONLY thing an inbound chat id may be resolved
   * against (ADR 3 Amendment 1 D22.1), and REQUIRED.
   *
   * Not optional with an empty-list default: an absent reader would make every
   * chat unbound, which fails closed and is therefore invisible — the bridge
   * would simply stop working with no error, and the obvious fix would be to
   * make the gate permissive. A missing dependency is a compile error instead.
   */
  telegramBindings: { list(): Promise<TelegramChatBinding[]> }
  /** Direct session attachment (POD-6212): sessions as the bound user, and the
   *  per-conversation attachment rows. Both or neither. */
  directSessions?: DirectSessionPort
  sessionAttachments?: SessionAttachmentStore
  /** Attached-session relay re-read delay — injected in tests. */
  sessionRelayRetryMs?: number
  /** Adapter factory — injected in tests. */
  createTelegram?: (config: { botToken: string; chatId: string }) => ChannelAdapter
  /** Telegram setMyCommands — injected in tests. */
  registerTelegramCommands?: (botToken: string) => Promise<void>
}

interface QueuedInbound {
  ownerUserId: UserId
  threadId: ThreadId
  source: ConversationRef
  text: string
  senderLabel?: string
}

interface AwaitedReply {
  source: ConversationRef
  ownerUserId: UserId
}

/** One shared typing interval per conversation target, refcounted by owner so
 *  superagent-turn typing and ambient session-working typing never double-fire
 *  into the same topic. */
interface TypingLease {
  source: ConversationRef
  interval: ReturnType<typeof setInterval>
  owners: Set<string>
}

const QUEUE_CAP = 20
/** Telegram's typing action lasts ~5s; refresh a beat earlier so it never lapses. */
export const TYPING_REFRESH_MS = 4000
function topicKey(chatId: string, id: string): string {
  return `${chatId}\0${id}`
}

function turnKey(ownerUserId: UserId, threadId: ThreadId): string {
  return `${ownerUserId}\0${threadId}`
}

function conversationKey(ref: ConversationRef): string {
  return `${ref.chatId}\0${ref.threadRef ?? ''}`
}

/**
 * Two-way messaging-app bridge. Inbound chat messages become
 * superagent turns; the reply text rides the `superagent.turnEnded` bus event
 * back to the chat. Attention notices ride the same ChannelAdapter (formatting,
 * chunking, forum-topic threading) via {@link sendNotice}, with a direct-send
 * fallback when the bridge is stopped.
 *
 * Ambient working signal: while a session bound to an issue
 * forum topic is in a working phase, refresh `sendChatAction` typing into that
 * topic. Driven by `session.stateChanged` + session→issue→topic binding (the
 * reverse of {@link noticeThreadRef}). Sessions without a bound topic are
 * silent. Superagent-turn typing shares the same per-topic lease so the two
 * paths never double-fire.
 *
 * Thread mapping: main chat → global; forum topics opened from /issues buttons
 * map to btw_<session> (live agent) or the repo concierge thread. Bindings
 * persist in `messaging_issue_topics`. `resolveThreadId` is the seam.
 *
 * Issue-topic entry recap: last ~3 bound-agent messages are posted
 * on topic create, issue-button re-tap, and the first user message after >30min
 * inactivity (before that message is dispatched). MarkdownV2-safe via the
 * existing send path. Activity is tracked in-memory by threadRef.
 */
export class MessagingService implements TelegramNoticePort {
  private adapter: ChannelAdapter | undefined
  private adapterKey = ''
  /** Last inbound conversation ref per bound chat; no route can overwrite another user's. */
  private readonly lastInboundRefByChat = new Map<string, ConversationRef>()
  /** FIFO of inbound messages not yet dispatched, per superagent thread. */
  private readonly queues = new Map<string, QueuedInbound[]>()
  /** Turns this bridge dispatched and is awaiting, per superagent thread. */
  private readonly awaiting = new Map<string, AwaitedReply>()
  /** Threads with a sendTurn dispatch in flight (pre-ack) — a second pump
   *  while the first promise is pending must not re-send queue[0]. */
  private readonly dispatching = new Set<string>()
  /** Forum-topic threadRef → superagent thread id. */
  private readonly topicThreadByRef = new Map<string, ThreadId>()
  /** Issue id → forum-topic threadRef for reopen. */
  private readonly topicRefByIssue = new Map<string, string>()
  /** Resolved at boot/settings production for synchronous adapter admission. */
  private configuredBindings: readonly TelegramChatBinding[] = []
  /** The unique configured outbound route per user, consumed by the sync
   * session-state handler without yielding across that event boundary. */
  private readonly configuredChatIdByUser = new Map<UserId, string>()
  private configureTail: Promise<void> = Promise.resolve()
  private appliedConfiguration: string | undefined
  private readonly offConfigurationRefresh: () => void
  /** Shared typing intervals, keyed by conversation (chatId + threadRef). */
  private readonly typingLeases = new Map<string, TypingLease>()
  /** Ambient typing owners still held for a session (sessionId → conversation key). */
  private readonly ambientTypingBySession = new Map<string, string>()
  /**
   * Last activity (inbound or outbound) per forum threadRef, for entry recaps
   * In-memory only — recap-on-restart after process bounce is OK.
   */
  private readonly lastActivityByThreadRef = new Map<string, number>()
  /** Conversations attached directly to a session (POD-6212). */
  private readonly attachments: SessionAttachments | undefined

  constructor(private readonly deps: MessagingDeps) {
    deps.bus.on('superagent.turnEnded', async (ev) => await this.onTurnEnded(ev))
    deps.bus.on(
      'notification.telegramRequested',
      async (request) => await this.sendUserNotice(request),
    )
    this.offConfigurationRefresh = deps.localRefresh.on(
      ['instancePreferences', 'userPreferences', 'notificationConfig'],
      async () => {
        const [token, bindings] = await Promise.all([
          deps.telegramBotToken(),
          deps.telegramBindings.list(),
        ])
        if (this.configurationKey(token, bindings) !== this.appliedConfiguration)
          await this.configure()
      },
    )
    // Rule 51b: the typing indicator SCHEDULES, it does not answer. Resolving
    // the topic moved into this already-deferred best-effort body, alongside the
    // three sibling handlers that are async on this same bus — not into the
    // producer, which must not wait on a cosmetic indicator.
    deps.bus.on('session.stateChanged', async ({ sessionId, ownerUserId, next }) => {
      await this.onSessionStateChanged(sessionId, ownerUserId, next)
    })
    deps.bus.on('session.exited', ({ sessionId }) => {
      this.stopAmbientTyping(sessionId)
    })
    this.attachments =
      deps.directSessions && deps.sessionAttachments
        ? new SessionAttachments({
            bus: deps.bus,
            store: deps.sessionAttachments,
            sessions: deps.directSessions,
            reply: async (target, text, opts) => await this.reply(target, text, opts),
            answerCallback: async (id, text) => {
              try {
                await this.adapter?.answerCallback?.(id, text)
              } catch (err) {
                log.warn('callback answer failed', { err })
              }
            },
            typing: {
              acquire: (owner, source) => {
                if (this.adapter) this.acquireTyping(owner, source)
              },
              release: (owner, source) => this.releaseTyping(owner, source),
            },
            defaultRoute: async (source) =>
              (await this.isBoundIssueTopic(source))
                ? 'this topic’s issue agent'
                : 'the superagent',
            ...(deps.now ? { now: deps.now } : {}),
            ...(deps.sessionRelayRetryMs !== undefined
              ? { relayRetryMs: deps.sessionRelayRetryMs }
              : {}),
          })
        : undefined
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private touchTopicActivity(source: ConversationRef): void {
    if (source.threadRef) this.lastActivityByThreadRef.set(conversationKey(source), this.now())
  }

  /** Bound issue topics only (main chat / unrecognized topics skip recap). */
  private async isBoundIssueTopic(source: ConversationRef): Promise<boolean> {
    const ref = source.threadRef
    if (!ref) return false
    if (this.topicThreadByRef.has(conversationKey(source))) return true
    return !!(await this.deps.topics?.getByThreadRef(source.chatId, ref))
  }

  private async shouldPostInactivityRecap(source: ConversationRef): Promise<boolean> {
    if (!this.deps.topicRecap) return false
    if (!(await this.isBoundIssueTopic(source))) return false
    const ref = source.threadRef
    if (!ref) return false
    const last = this.lastActivityByThreadRef.get(conversationKey(source))
    if (last === undefined) return true
    return this.now() - last >= TOPIC_INACTIVITY_MS
  }

  /** (Re)build the adapter from current settings. Safe to call repeatedly. */
  async configure(): Promise<void> {
    const configured = this.configureTail.then(async () => await this.applyConfiguration())
    this.configureTail = configured.catch(() => undefined)
    await configured
  }

  private configurationKey(token: string, bindings: readonly TelegramChatBinding[]): string {
    const routes = bindings
      .map(({ chatId, userId }) => [chatId, userId] as const)
      .sort(
        ([chatA, userA], [chatB, userB]) =>
          chatA.localeCompare(chatB) || userA.localeCompare(userB),
      )
    return JSON.stringify([token.trim(), routes])
  }

  private async applyConfiguration(): Promise<void> {
    const [botTokenValue, bindings] = await Promise.all([
      this.deps.telegramBotToken(),
      this.deps.telegramBindings.list(),
    ])
    const botToken = botTokenValue.trim()
    const chatIds = [...new Set(bindings.map((row) => row.chatId))].sort()
    const topics = this.deps.topics
      ? (
          await Promise.all(
            chatIds.map(async (chatId) => await this.deps.topics?.listForChat(chatId)),
          )
        ).flatMap((rows) => rows ?? [])
      : []

    // Publish the resolved snapshot only after every read succeeds. Adapter
    // admission is an early synchronous filter; onInbound re-reads bindings at
    // the async producer boundary before it performs any effect.
    this.configuredBindings = bindings
    this.configuredChatIdByUser.clear()
    const chatsByUser = new Map<UserId, string[]>()
    for (const binding of bindings) {
      const userChats = chatsByUser.get(binding.userId) ?? []
      userChats.push(binding.chatId)
      chatsByUser.set(binding.userId, userChats)
    }
    for (const [userId, userChats] of chatsByUser) {
      if (userChats.length === 1 && userChats[0]) {
        this.configuredChatIdByUser.set(userId, userChats[0])
      }
    }
    for (const topic of topics) {
      this.topicThreadByRef.set(topicKey(topic.chatId, topic.threadRef), topic.superagentThreadId)
      this.topicRefByIssue.set(topicKey(topic.chatId, topic.issueId), topic.threadRef)
    }

    this.appliedConfiguration = this.configurationKey(botToken, bindings)
    const chatId = chatIds[0] ?? ''
    const key = botToken && chatIds.length > 0 ? `${botToken}\n${chatIds.join('\n')}` : ''
    if (key === this.adapterKey) return
    this.clearAllTyping()
    this.adapter?.stop()
    this.adapter = undefined
    this.adapterKey = key
    if (!key) return
    const create =
      this.deps.createTelegram ??
      ((config: { botToken: string; chatId: string }) =>
        new TelegramChannel(
          config,
          this.deps.telegramSetupPending ?? (() => false),
          (candidate) => resolveTelegramPrincipal(this.configuredBindings, candidate).ok,
        ))
    this.adapter = create({ botToken, chatId })
    this.adapter.start(async (msg) => await this.onInbound(msg))
    const register = this.deps.registerTelegramCommands ?? registerTelegramCommands
    void register(botToken).catch((err) => {
      log.warn('command menu registration failed', { err })
    })
    log.info('telegram bridge polling for bound user routes', { chatIds })
  }

  stop(): void {
    this.offConfigurationRefresh()
    this.clearAllTyping()
    this.adapter?.stop()
    this.adapter = undefined
    this.adapterKey = ''
    this.lastInboundRefByChat.clear()
  }

  /**
   * Fire-and-forget attention notice. Uses the live ChannelAdapter when running;
   * falls back to bare sendMessage when the bridge is stopped or config differs.
   *
   * When `sessionId` is set, route to the issue's bound forum topic (if any) and
   * otherwise the main chat. Without `sessionId`, thread into the last inbound
   * forum topic (subscription / legacy callers).
   */
  private async sendUserNotice(input: {
    ownerUserId: UserId
    text: string
    sessionId?: SessionId
  }): Promise<void> {
    const [botTokenValue, chatIdValue] = await Promise.all([
      this.deps.telegramBotToken(),
      this.deps.routing.chatIdForUser(input.ownerUserId),
    ])
    const botToken = botTokenValue.trim()
    const chatId = chatIdValue?.trim()
    if (!botToken || !chatId) return
    if (this.adapter) {
      const threadRef = await this.noticeThreadRef(chatId, input.sessionId)
      const target: ConversationRef = {
        channel: 'telegram',
        chatId,
        ...(threadRef ? { threadRef } : {}),
      }
      void this.adapter.send(target, input.text).catch((err) => {
        log.warn('Telegram push failed', { err })
      })
      return
    }
    pushTelegramText({ botToken, chatId }, input.text)
  }
  async sendNotice(
    text: string,
    config: TelegramConfig,
    opts?: { sessionId?: SessionId },
  ): Promise<void> {
    const botToken = config.botToken.trim()
    const chatId = config.chatId.trim()
    if (!botToken || !chatId) return
    const key = `${botToken}\n${chatId}`

    if (this.adapter && key === this.adapterKey) {
      const threadRef = await this.noticeThreadRef(chatId, opts?.sessionId)
      const target: ConversationRef = {
        channel: 'telegram',
        chatId,
        ...(threadRef ? { threadRef } : {}),
      }
      void this.adapter.send(target, text).catch((err) => {
        log.warn('Telegram push failed', { err })
      })
      return
    }
    pushTelegramText(config, text)
  }

  /**
   * Resolve the forum topic for an outbound notice.
   *
   * The DURABLE binding is asked first and the in-memory map is the fallback,
   * which is the order this has always used: `messaging_issue_topics` is where a
   * binding survives a process bounce, and the map only holds what THIS process
   * has seen since it started. Dropping the store read because it had become
   * async would have made every notice after a restart land in the main chat
   * instead of its issue topic — silently, since a missing thread is a legal
   * send. Rule 51 CASE 1: every caller may yield, so the port is widened and
   * awaited rather than the read being removed.
   */
  private async noticeThreadRef(
    chatId: string,
    sessionId?: SessionId,
  ): Promise<string | undefined> {
    if (sessionId) {
      const issueId = await this.deps.sessionIssueId?.(sessionId)
      if (!issueId) return undefined
      return (
        (await this.deps.topics?.getByIssue(chatId, issueId))?.threadRef ??
        this.topicRefByIssue.get(topicKey(chatId, issueId))
      )
    }
    const lastInbound = this.lastInboundRefByChat.get(chatId)
    if (lastInbound?.threadRef) {
      return lastInbound.threadRef
    }
    return undefined
  }

  /** Map a chat location to a superagent thread. Main chat → global; a forum
   *  topic → the btw/concierge thread bound when the issue button was opened. */
  private async resolveThreadId(msg: InboundChatMessage): Promise<ThreadId> {
    const ref = msg.source.threadRef
    if (!ref) return asThreadId('global')
    const cached = this.topicThreadByRef.get(topicKey(msg.source.chatId, ref))
    if (cached) return cached
    const row = await this.deps.topics?.getByThreadRef(msg.source.chatId, ref)
    if (row) {
      this.topicThreadByRef.set(topicKey(msg.source.chatId, ref), row.superagentThreadId)
      this.topicRefByIssue.set(topicKey(msg.source.chatId, row.issueId), ref)
      return row.superagentThreadId
    }
    return asThreadId('global')
  }

  private async resolveIssueThread(issue: IssueReport, ownerUserId: UserId): Promise<ThreadId> {
    const sessions =
      (await this.deps.sessions?.readSessionFactsByIssue(issue.worktreePath ?? null, issue.id)) ??
      []
    const session = pickIssueSession(issue, sessions)
    if (session) {
      return (
        await this.deps.superagent.startBtwTurn({ ownerUserId, sessionId: session.sessionId })
      ).threadId
    }
    return (
      await this.deps.superagent.ensureConciergeThread({ ownerUserId, repoPath: issue.repoPath })
    ).threadId
  }

  private async issueThreadNote(issue: IssueReport): Promise<string> {
    const sessions =
      (await this.deps.sessions?.readSessionFactsByIssue(issue.worktreePath ?? null, issue.id)) ??
      []
    const session = pickIssueSession(issue, sessions)
    if (session) {
      return `Agent session ${session.name ?? session.title} is wired to this topic.`
    }
    return `No agent session — messages here go to the ${issue.repoPath} concierge.`
  }

  /**
   * WHICH USER DOES THIS CHAT SPEAK AS — or nobody (ADR 3 Amendment 1 D22.2).
   *
   * Reads the binding table LIVE on every message. No cache: unbinding a chat
   * has to take effect on the next message with no invalidation step to forget,
   * the same next-pass freshness rule used by grant snapshots.
   *
   * There is no fallback branch. Not "fall back to the configured chat", not
   * "fall back to the first admin" — D22.2 forbids both by name, and the reason
   * is that either one turns knowledge of the bot's handle into an
   * unauthenticated write path against the whole instance.
   */
  private async resolveInboundUser(source: ConversationRef): Promise<UserId | undefined> {
    const resolution = resolveTelegramPrincipal(
      await this.deps.telegramBindings.list(),
      source.chatId,
    )
    return resolution.ok ? resolution.userId : undefined
  }

  private async onInbound(msg: InboundChatMessage): Promise<void> {
    // THE GATE, BEFORE ANY EFFECT. Every inbound path below this line — slash
    // commands, callbacks, plain turns — acts on the instance, so the check
    // belongs at the one place all three pass through rather than on each.
    //
    // The refusal is SILENT: no reply, no error, nothing that distinguishes
    // "this instance exists and you are not bound" from "nothing is here". D22.2
    // — the refusal must not disclose more than an unbound chat already knows.
    // A helpful "you are not authorised, run /start" would be an oracle for
    // whether a Podium instance is behind this bot.
    const boundUser = await this.resolveInboundUser(msg.source)
    if (!boundUser) return

    this.lastInboundRefByChat.set(msg.source.chatId, msg.source)
    // An attached conversation (POD-6212) is answered by its session, before any
    // superagent or issue-topic routing gets a say.
    if (msg.callback) {
      if (await this.attachments?.handleCallback(msg, boundUser)) return
      void (await this.handleCallback(msg, boundUser))
      return
    }
    const slash = parseSlashCommand(msg.text)
    if (slash) {
      if (await this.attachments?.handleSlash(boundUser, msg.source, slash)) return
      const threadId = await this.resolveThreadId(msg)
      void (await this.handleSlash(boundUser, threadId, msg.source, slash))
      return
    }
    if (await this.attachments?.handleChat(msg, boundUser)) return
    void (await this.handleChatMessage(msg, boundUser))
  }

  /** Plain chat (not slash/callback): optional inactivity recap, then queue. */
  private async handleChatMessage(msg: InboundChatMessage, ownerUserId: UserId): Promise<void> {
    const resolvedThreadId = await this.resolveThreadId(msg)
    const threadId = resolvedThreadId
    // First message after >30min idle → recap BEFORE dispatch.
    if (await this.shouldPostInactivityRecap(msg.source)) {
      await this.postTopicRecap(msg.source, threadId, ownerUserId)
    }
    this.touchTopicActivity(msg.source)
    const key = turnKey(ownerUserId, threadId)
    const queue = this.queues.get(key) ?? []
    if (queue.length >= QUEUE_CAP) {
      await this.reply(msg.source, '⚠️ Message queue is full — wait for the current replies.')
      return
    }
    queue.push({
      ownerUserId,
      threadId,
      source: msg.source,
      text: msg.text,
      ...(msg.senderLabel ? { senderLabel: msg.senderLabel } : {}),
    })
    this.queues.set(key, queue)
    await this.pump(ownerUserId, threadId)
  }

  /**
   * Last ~3 conversational messages from the bound agent transcript
   * Best-effort: missing deps/session/transcript → silent skip.
   */
  private async buildTopicRecap(
    superagentThreadId: ThreadId,
    ownerUserId: UserId,
  ): Promise<string | undefined> {
    const port = this.deps.topicRecap
    if (!port) return undefined
    const thread = await port.getSuperagentThread(superagentThreadId)
    if (!thread || thread.ownerUserId !== ownerUserId) return undefined
    const sessionId = transcriptSessionIdForThread(thread, superagentThreadId)
    if (!sessionId) return undefined
    try {
      const { items } = await port.readTranscript({
        sessionId,
        direction: 'before',
        limit: 50,
      })
      return formatTopicRecap(items)
    } catch (err) {
      log.warn('topic recap failed', { err })
      return undefined
    }
  }

  private async postTopicRecap(
    source: ConversationRef,
    superagentThreadId: ThreadId,
    ownerUserId: UserId,
  ): Promise<void> {
    const text = await this.buildTopicRecap(superagentThreadId, ownerUserId)
    if (!text) return
    await this.reply(source, text)
    this.touchTopicActivity(source)
  }

  private acquireTyping(owner: string, source: ConversationRef): void {
    const key = conversationKey(source)
    const existing = this.typingLeases.get(key)
    if (existing) {
      existing.owners.add(owner)
      return
    }
    this.adapter?.sendTyping?.(source)
    const interval = setInterval(() => this.adapter?.sendTyping?.(source), TYPING_REFRESH_MS)
    ;(interval as { unref?: () => void }).unref?.()
    this.typingLeases.set(key, { source, interval, owners: new Set([owner]) })
  }

  private releaseTyping(owner: string, source: ConversationRef): void {
    const key = conversationKey(source)
    const lease = this.typingLeases.get(key)
    if (!lease) return
    lease.owners.delete(owner)
    if (lease.owners.size > 0) return
    clearInterval(lease.interval)
    this.typingLeases.delete(key)
  }

  private clearAllTyping(): void {
    for (const lease of this.typingLeases.values()) clearInterval(lease.interval)
    this.typingLeases.clear()
    this.ambientTypingBySession.clear()
  }

  /** Ambient typing into the issue's bound forum topic while the agent works
   * No-op when the session has no bound topic. */
  private async onSessionStateChanged(
    sessionId: SessionId,
    ownerUserId: UserId | undefined,
    next: AgentRuntimeState,
  ): Promise<void> {
    if (next.phase === 'working' && ownerUserId)
      await this.startAmbientTyping(sessionId, ownerUserId)
    else this.stopAmbientTyping(sessionId)
  }

  private async startAmbientTyping(sessionId: SessionId, ownerUserId: UserId): Promise<void> {
    if (this.ambientTypingBySession.has(sessionId)) return
    if (!this.adapter) return
    const chatId = this.configuredChatIdByUser.get(ownerUserId)?.trim() ?? ''
    if (!chatId) return
    const threadRef = await this.noticeThreadRef(chatId, sessionId)
    // Only indicate for sessions with a bound issue topic — never main chat.
    if (!threadRef) return
    // NO SECOND GUARD HERE, deliberately. The await above IS a window the sync
    // version did not have — two `working` transitions can both pass the entry
    // check before either registers — but `acquireTyping` is idempotent per
    // conversation: the second call joins the existing lease's owner set and
    // starts no second interval. Re-checking here was written first and removed
    // once a mutation showed it killed nothing that `acquireTyping`'s own dedup
    // does not already kill.
    const source: ConversationRef = {
      channel: 'telegram',
      chatId,
      threadRef,
    }
    const owner = ambientTypingOwner(sessionId)
    this.acquireTyping(owner, source)
    this.ambientTypingBySession.set(sessionId, conversationKey(source))
  }

  private stopAmbientTyping(sessionId: SessionId): void {
    const key = this.ambientTypingBySession.get(sessionId)
    if (!key) return
    this.ambientTypingBySession.delete(sessionId)
    const lease = this.typingLeases.get(key)
    if (!lease) return
    this.releaseTyping(ambientTypingOwner(sessionId), lease.source)
  }

  private async pump(ownerUserId: UserId, threadId: ThreadId): Promise<void> {
    const key = turnKey(ownerUserId, threadId)
    if (this.awaiting.has(key) || this.dispatching.has(key)) return
    const queue = this.queues.get(key)
    const next = queue?.[0]
    if (!next) return
    this.dispatching.add(key)
    const turnOwner = turnTypingOwner(key)
    this.acquireTyping(turnOwner, next.source)
    void this.deps.superagent
      .sendTurn({
        ownerUserId: next.ownerUserId,
        threadId: asThreadId(threadId),
        text: this.turnText(next),
      })
      .then(() => {
        this.dispatching.delete(key)
        queue?.shift()
        this.awaiting.set(key, { ownerUserId, source: next.source })
      })
      .catch(async (err: unknown) => {
        this.dispatching.delete(key)
        this.releaseTyping(turnOwner, next.source)
        if ((err instanceof Error ? err.message : String(err)).includes('already running')) return
        const message = describeError(err)
        queue?.shift()
        void (await this.reply(next.source, `⚠️ Could not reach the superagent: ${message}`))
        await this.pump(ownerUserId, threadId)
      })
  }

  private async handleSlash(
    ownerUserId: UserId,
    threadId: ThreadId,
    source: ConversationRef,
    slash: { command: string; args: string[] },
  ): Promise<void> {
    try {
      switch (slash.command) {
        case 'help':
          await this.reply(source, HELP_TEXT)
          return
        case 'issues': {
          const list = await this.deps.issues?.list()
          if (!list) {
            await this.reply(source, 'Issue list is unavailable.')
            return
          }
          const built = buildIssuesMessage(list, slash.args[0])
          await this.reply(
            source,
            built.text,
            built.buttons ? { replyMarkup: { inlineKeyboard: built.buttons } } : undefined,
          )
          return
        }
        case 'stop':
          try {
            this.deps.superagent.interruptTurn({ ownerUserId, threadId: asThreadId(threadId) })
            await this.reply(source, 'Stopping the current turn…')
          } catch (err) {
            const message = describeError(err)
            await this.reply(source, `⚠️ ${message}`)
          }
          return
        case 'new':
          try {
            this.deps.superagent.restartThread({ ownerUserId, threadId: asThreadId(threadId) })
            this.queues.delete(turnKey(ownerUserId, threadId))
            await this.reply(
              source,
              'Superagent thread restarted — next message uses a fresh harness session.',
            )
          } catch (err) {
            const message = describeError(err)
            await this.reply(source, `⚠️ ${message}`)
          }
          return
        case 'sessions':
        case 'attach':
        case 'detach':
        case 'status':
        case 'wake':
          // Only reached when the bridge was composed without session attachment.
          await this.reply(source, 'Session attachment is unavailable on this server.')
          return
      }
    } catch (err) {
      log.warn('slash command failed', { err })
      await this.reply(source, '⚠️ Command failed — try again or use /help.')
    }
  }

  private turnText(msg: QueuedInbound): string {
    const sender = msg.senderLabel ? ` from ${msg.senderLabel}` : ''
    return `(Telegram message${sender} — you are replying into a phone chat: be concise, plain text, no markdown tables)\n\n${msg.text}`
  }

  private async onTurnEnded(ev: {
    ownerUserId?: UserId
    threadId: ThreadId
    ok: boolean
    deliveryStatus?: 'unknown'
    output?: string
    error?: string
  }): Promise<void> {
    const suffix = `\0${ev.threadId}`
    const candidates = ev.ownerUserId
      ? [turnKey(ev.ownerUserId, ev.threadId)]
      : [...new Set([...this.awaiting.keys(), ...this.queues.keys()])].filter((key) =>
          key.endsWith(suffix),
        )
    if (candidates.length !== 1) return
    const key = candidates[0]
    if (!key) return
    const awaited = this.awaiting.get(key)
    if (awaited) {
      this.releaseTyping(turnTypingOwner(key), awaited.source)
      this.awaiting.delete(key)
      const text = ev.ok
        ? ev.output?.trim() || '(the superagent finished without a text reply)'
        : ev.deliveryStatus === 'unknown'
          ? `⚠️ Delivery unknown: ${ev.error ?? 'Delivery could not be proven; the message may have reached the agent.'}`
          : `⚠️ Turn failed: ${ev.error ?? 'unknown error'}`
      void (await this.reply(awaited.source, text))
    }
    const ownerUserId = awaited?.ownerUserId ?? this.queues.get(key)?.[0]?.ownerUserId
    if (ownerUserId) await this.pump(ownerUserId, ev.threadId)
  }

  private async handleCallback(msg: InboundChatMessage, ownerUserId: UserId): Promise<void> {
    const cb = msg.callback
    if (!cb) return
    const issueId = parseIssueCallbackData(cb.data)
    try {
      if (!issueId) {
        await this.adapter?.answerCallback?.(cb.id, 'Unknown button')
        return
      }
      const issues = await this.deps.issues?.list()
      const issue = issues?.find((i) => i.id === issueId)
      if (!issue) {
        await this.adapter?.answerCallback?.(cb.id, 'Issue not found')
        return
      }
      const opened = await this.openIssueTopic(ownerUserId, msg.source.chatId, issue)
      await this.adapter?.answerCallback?.(cb.id, opened.reused ? 'Opened topic' : 'Created topic')
      const topicRef: ConversationRef = {
        channel: msg.source.channel,
        chatId: msg.source.chatId,
        threadRef: opened.threadRef,
      }
      await this.reply(topicRef, opened.text)
      // Topic create + issue-button re-tap both post a recap.
      await this.postTopicRecap(topicRef, opened.superagentThreadId, ownerUserId)
    } catch (err) {
      log.warn('callback failed', { err })
      try {
        // Bot API 9.3: bots may only create topics in a private chat after the
        // USER enables topic mode for it — surface the one-time setup step
        // instead of a dead-end toast.
        if (isNotAForumError(err)) {
          await this.adapter?.answerCallback?.(cb.id, 'Topic mode not enabled for this bot')
          await this.reply(
            { channel: msg.source.channel, chatId: msg.source.chatId },
            'Topic mode is off for this bot: enable it in @BotFather → /mybots → ' +
              'select this bot → Bot Settings → "Thread mode". Then tap the issue button again.',
          )
          return
        }
        await this.adapter?.answerCallback?.(cb.id, 'Could not open issue topic')
      } catch {
        /* best-effort */
      }
    }
  }

  private async persistTopicBinding(
    issueId: IssueId,
    chatId: string,
    threadRef: string,
    superagentThreadId: ThreadId,
  ): Promise<void> {
    await this.deps.topics?.upsert({
      issueId,
      chatId,
      threadRef,
      superagentThreadId,
      updatedAt: new Date().toISOString(),
    })
    this.topicRefByIssue.set(topicKey(chatId, issueId), threadRef)
    this.topicThreadByRef.set(topicKey(chatId, threadRef), superagentThreadId)
  }

  private async openIssueTopic(
    ownerUserId: UserId,
    chatId: string,
    issue: IssueReport,
  ): Promise<{ threadRef: string; text: string; reused: boolean; superagentThreadId: ThreadId }> {
    const threadId = await this.resolveIssueThread(issue, ownerUserId)
    const ref = issueDisplayRef(issue)
    const sessionNote = await this.issueThreadNote(issue)
    const existing =
      (await this.deps.topics?.getByIssue(chatId, issue.id))?.threadRef ??
      this.topicRefByIssue.get(topicKey(chatId, issue.id))
    if (existing) {
      await this.persistTopicBinding(issue.id, chatId, existing, threadId)
      return {
        threadRef: existing,
        reused: true,
        text: `${ref} ${issue.title}\n${sessionNote}\nReply in this topic to continue.`,
        superagentThreadId: threadId,
      }
    }
    if (!this.adapter?.createForumTopic) {
      throw new Error('forum topics are not supported by the messaging adapter')
    }
    const topicName = `${ref} ${issue.title}`.slice(0, 128)
    const { threadRef } = await this.adapter.createForumTopic(chatId, topicName)
    await this.persistTopicBinding(issue.id, chatId, threadRef, threadId)
    return {
      threadRef,
      reused: false,
      text: `${ref} ${issue.title}\n${sessionNote}\nReply in this topic to continue.`,
      superagentThreadId: threadId,
    }
  }

  private async reply(target: ConversationRef, text: string, opts?: SendOptions): Promise<void> {
    try {
      await this.adapter?.send(target, text, opts)
      this.touchTopicActivity(target)
    } catch (err) {
      log.warn('reply send failed', { err })
    }
  }
}
/** Telegram's "Bad Request: the chat is not a forum" — topic mode not enabled
 *  by the user for this private chat (Bot API 9.3 has_topics_enabled). */
function isNotAForumError(err: unknown): boolean {
  return err instanceof Error && /not a forum/i.test(err.message)
}

function turnTypingOwner(turnKeyValue: string): string {
  return `turn:${turnKeyValue}`
}

function ambientTypingOwner(sessionId: SessionId): string {
  return `session:${sessionId}`
}
