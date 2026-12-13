import type { UserId } from '@podium/model'
import type { PodiumSettings } from '@podium/runtime'
import type { AttentionNotice } from '../../notify'
import type { MailKind } from './mail'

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

  static emailEnabled(routes: PodiumSettings['notifications'], kind: MailKind) {
    if (!routes.email || routes.emailMuted?.includes(kind)) return false
    switch (kind) {
      case 'mention':
        return routes.notices.mention
      case 'concertmaster-ask':
        return routes.notices.concertmasterAsk
      case 'credential-attention':
        return routes.notices.credentialAttention
      case 'agent-attention':
        return true
    }
  }

  async notifyEmail(user: UserId, kind: MailKind, address: string, notice: AttentionNotice) {
    if (!this.pushers.email) return
    const routes = (await this.deps.getSettings(user)).notifications
    if (NotificationDelivery.emailEnabled(routes, kind)) await this.pushers.email(address, notice)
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
