import { createLogger } from '@podium/logger'
import type { IssueReport, SessionId, TelegramChatBinding, UserId } from '@podium/model'
import { resolveTelegramPrincipal } from '@podium/model'
import { pushTelegramText, type TelegramConfig } from '../../notify'
import type { EventBus } from '../bus'
import type { LocalRefreshFeed } from '../local-refresh'
import { formatIssues, HELP_TEXT, parseSlashCommand, registerTelegramCommands } from './commands'
import {
  type DirectSessionPort,
  type SessionAttachmentStore,
  SessionAttachments,
} from './session-attachment'
import { TelegramChannel } from './telegram'
import type {
  ChannelAdapter,
  ConversationRef,
  InboundChatMessage,
  SendOptions,
  TelegramNoticePort,
} from './types'

const log = createLogger('server:messaging')

export interface MessagingRoutingPort {
  /** Exactly one current route for this user, or undefined to fail closed. */
  chatIdForUser(userId: UserId): Promise<string | undefined>
}

export interface MessagingDeps {
  bus: EventBus
  localRefresh: Pick<LocalRefreshFeed, 'on'>
  routing: MessagingRoutingPort
  telegramBotToken(): Promise<string>
  issues?: { list(): Promise<IssueReport[]> }
  /** Read live for every inbound message; unknown chats never act as an operator. */
  telegramBindings: { list(): Promise<TelegramChatBinding[]> }
  directSessions?: DirectSessionPort
  sessionAttachments?: SessionAttachmentStore
  now?: () => number
  sessionRelayRetryMs?: number
  createTelegram?: (config: { botToken: string; chatId: string }) => ChannelAdapter
  registerTelegramCommands?: (botToken: string) => Promise<void>
}

interface TypingLease {
  source: ConversationRef
  interval: ReturnType<typeof setInterval>
  owners: Set<string>
}

/** Telegram's typing action lasts ~5s; refresh before it lapses. */
export const TYPING_REFRESH_MS = 4000
const conversationKey = (ref: ConversationRef): string => `${ref.chatId}\0${ref.threadRef ?? ''}`

/** Authenticated session attachment and per-user attention notices over Telegram. */
export class MessagingService implements TelegramNoticePort {
  private adapter: ChannelAdapter | undefined
  private adapterKey = ''
  private readonly lastInboundRefByChat = new Map<string, ConversationRef>()
  private configureTail: Promise<void> = Promise.resolve()
  private appliedConfiguration: string | undefined
  private readonly offConfigurationRefresh: () => void
  private readonly typingLeases = new Map<string, TypingLease>()
  private readonly attachments: SessionAttachments | undefined

  constructor(private readonly deps: MessagingDeps) {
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
            ...(deps.now ? { now: deps.now } : {}),
            ...(deps.sessionRelayRetryMs !== undefined
              ? { relayRetryMs: deps.sessionRelayRetryMs }
              : {}),
          })
        : undefined
  }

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
    this.appliedConfiguration = this.configurationKey(botToken, bindings)
    const chatId = chatIds[0] ?? ''
    const key = botToken && chatIds.length > 0 ? `${botToken}\n${chatIds.join('\n')}` : ''
    if (key === this.adapterKey) return
    this.clearAllTyping()
    this.adapter?.stop()
    this.adapter = undefined
    this.adapterKey = key
    if (!key) return
    const create = this.deps.createTelegram ?? ((config) => new TelegramChannel(config))
    this.adapter = create({ botToken, chatId })
    this.adapter.start(async (msg) => await this.onInbound(msg))
    const register = this.deps.registerTelegramCommands ?? registerTelegramCommands
    void register(botToken).catch((err) => log.warn('command menu registration failed', { err }))
    log.info('telegram bridge configured for bound user routes', { chatIds })
  }

  stop(): void {
    this.offConfigurationRefresh()
    this.clearAllTyping()
    this.adapter?.stop()
    this.adapter = undefined
    this.adapterKey = ''
    this.lastInboundRefByChat.clear()
  }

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
      const threadRef = this.noticeThreadRef(chatId, input.sessionId)
      const target: ConversationRef = {
        channel: 'telegram',
        chatId,
        ...(threadRef ? { threadRef } : {}),
      }
      void this.adapter
        .send(target, input.text)
        .catch((err) => log.warn('Telegram push failed', { err }))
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
    if (this.adapter && `${botToken}\n${chatId}` === this.adapterKey) {
      const threadRef = this.noticeThreadRef(chatId, opts?.sessionId)
      const target: ConversationRef = {
        channel: 'telegram',
        chatId,
        ...(threadRef ? { threadRef } : {}),
      }
      void this.adapter.send(target, text).catch((err) => log.warn('Telegram push failed', { err }))
      return
    }
    pushTelegramText(config, text)
  }

  private noticeThreadRef(chatId: string, sessionId?: SessionId): string | undefined {
    return sessionId ? undefined : this.lastInboundRefByChat.get(chatId)?.threadRef
  }

  private async resolveInboundUser(source: ConversationRef): Promise<UserId | undefined> {
    const resolution = resolveTelegramPrincipal(
      await this.deps.telegramBindings.list(),
      source.chatId,
    )
    return resolution.ok ? resolution.userId : undefined
  }

  async onInbound(msg: InboundChatMessage): Promise<void> {
    // Gate every path against current bindings. Refuse unknown chats silently.
    const boundUser = await this.resolveInboundUser(msg.source)
    if (!boundUser) return
    this.lastInboundRefByChat.set(msg.source.chatId, msg.source)
    if (msg.callback) {
      if (await this.attachments?.handleCallback(msg, boundUser)) return
      await this.adapter?.answerCallback?.(msg.callback.id, 'Use /attach to choose a session.')
      return
    }
    const slash = parseSlashCommand(msg.text)
    if (slash) {
      if (await this.attachments?.handleSlash(boundUser, msg.source, slash)) return
      await this.handleSlash(msg.source, slash)
      return
    }
    if (await this.attachments?.handleChat(msg, boundUser)) return
    await this.reply(
      msg.source,
      'This chat is not attached to a session. Use /attach <session> or /sessions.',
    )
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
  }

  private async handleSlash(
    source: ConversationRef,
    slash: { command: string; args: string[] },
  ): Promise<void> {
    try {
      if (slash.command === 'help') {
        await this.reply(source, HELP_TEXT)
        return
      }
      if (slash.command === 'issues') {
        const list = await this.deps.issues?.list()
        await this.reply(
          source,
          list ? formatIssues(list, slash.args[0]) : 'Issue list is unavailable.',
        )
        return
      }
      await this.reply(
        source,
        this.attachments
          ? 'This chat is not attached to a session. Use /attach <session> or /sessions.'
          : 'Session attachment is unavailable on this server.',
      )
    } catch (err) {
      log.warn('slash command failed', { err })
      await this.reply(source, '⚠️ Command failed — try again or use /help.')
    }
  }

  private async reply(target: ConversationRef, text: string, opts?: SendOptions): Promise<void> {
    try {
      await this.adapter?.send(target, text, opts)
    } catch (err) {
      log.warn('reply send failed', { err })
    }
  }
}
