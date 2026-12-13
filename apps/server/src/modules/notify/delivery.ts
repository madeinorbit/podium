import type { UserId } from '@podium/model'
import type { PodiumSettings } from '@podium/runtime'
import type { AttentionNotice } from '../../notify'

export interface NotificationPushers {
  email?(address: string, notice: AttentionNotice): Promise<void>
  ntfy(topic: string, notice: AttentionNotice): void | Promise<void>
}

export interface NotificationDeliveryDeps {
  getSettings(ownerUserId?: UserId): PodiumSettings | Promise<PodiumSettings>
}

/** Shared routing rules for external notices and the background attention push. */
export class NotificationDelivery {
  constructor(
    private readonly deps: NotificationDeliveryDeps,
    private readonly pushers: NotificationPushers,
  ) {}

  async notifyEmail(address: string, notice: AttentionNotice) {
    await this.pushers.email?.(address, notice)
  }

  async notifyExternal(
    notice: AttentionNotice,
    ownerUserId?: UserId,
    /** Checked after route reads, immediately before the first irreversible send. */
    suppressed?: () => Promise<boolean>,
  ): Promise<void> {
    const settings = (await this.deps.getSettings(ownerUserId)).notifications
    if (!settings.ntfyTopic) return
    if (await suppressed?.()) return
    if (settings.ntfyTopic) await this.pushers.ntfy(settings.ntfyTopic, notice)
  }
}
