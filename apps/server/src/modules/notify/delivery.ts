import type { SessionId, UserId } from '@podium/model'
import type { PodiumSettings } from '@podium/runtime'
import type { AttentionNotice, TelegramConfig } from '../../notify'

export interface NotificationPushers {
  ntfy(topic: string, notice: AttentionNotice): void | Promise<void>
  telegram(config: TelegramConfig, notice: AttentionNotice): void | Promise<void>
}

export interface NotificationDeliveryDeps {
  getSettings(ownerUserId?: UserId): PodiumSettings | Promise<PodiumSettings>
  telegramBotToken(): string | Promise<string>
  telegramRouteAvailable?(ownerUserId: UserId): boolean | Promise<boolean>
  requestTelegram?(input: {
    ownerUserId: UserId
    text: string
    sessionId?: SessionId
  }): Promise<void>
}

/** Shared routing rules for external notices and the background attention push. */
export class NotificationDelivery {
  constructor(
    private readonly deps: NotificationDeliveryDeps,
    private readonly pushers: NotificationPushers,
  ) {}

  async telegramEnabled(
    ownerUserId: UserId,
    settings: PodiumSettings['notifications'],
    botToken: string,
  ): Promise<boolean> {
    if (!botToken.trim()) return false
    return this.deps.telegramRouteAvailable
      ? await this.deps.telegramRouteAvailable(ownerUserId)
      : settings.telegramChatId.trim() !== ''
  }

  async sendTelegram(
    ownerUserId: UserId | undefined,
    config: TelegramConfig,
    notice: AttentionNotice,
    sessionId?: SessionId,
  ): Promise<void> {
    if (ownerUserId && this.deps.requestTelegram) {
      await this.deps.requestTelegram({
        ownerUserId,
        text: notice.title + '\n\n' + notice.body,
        ...(sessionId ? { sessionId } : {}),
      })
    } else await this.pushers.telegram(config, notice)
  }

  async notifyExternal(
    notice: AttentionNotice,
    ownerUserId?: UserId,
    sessionId?: SessionId,
    /** Checked after route reads, immediately before the first irreversible send. */
    suppressed?: () => Promise<boolean>,
  ): Promise<void> {
    const settings = (await this.deps.getSettings(ownerUserId)).notifications
    const botToken = await this.deps.telegramBotToken()
    const telegramEnabled = ownerUserId
      ? await this.telegramEnabled(ownerUserId, settings, botToken)
      : botToken.trim() !== '' && settings.telegramChatId.trim() !== ''
    if (!settings.ntfyTopic && !telegramEnabled) return
    if (await suppressed?.()) return
    if (settings.ntfyTopic) await this.pushers.ntfy(settings.ntfyTopic, notice)
    if (telegramEnabled)
      await this.sendTelegram(
        ownerUserId,
        { botToken, chatId: settings.telegramChatId },
        notice,
        sessionId,
      )
  }
}
