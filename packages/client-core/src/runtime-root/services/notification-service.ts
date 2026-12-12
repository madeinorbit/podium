import type { NoticeWire } from '@podium/model'
import type { Replica, ReplicaAddressedBatch } from '../../replica/contract'
import type { SocketHub } from '../../socket-transport'
import type { VisibilitySource } from '../connection/visibility'
import { ServiceLifetime } from './lifetime'

/**
 * Notice kinds that call for the person now: a new one raises a system notification while this
 * client is off screen, as an agent's attention does (POD-8422). Every other kind waits in the
 * tray.
 */
const ALERTING_NOTICE_KINDS: ReadonlySet<string> = new Set(['concertmaster-ask'])

/** How many alerted notice ids are remembered, so a later change of one never alerts again. */
const ALERTED_KEPT = 500

/** Where new notices come from: the replica's committed batches and its rows. */
export interface NoticeAlertSource {
  readonly replica: Pick<Replica, 'subscribeAddressedBatch' | 'row'>
  /** The person's "Browser notifications" switch (`notifications.web`). */
  webNotifications(): boolean
}

/**
 * Attention is a web notification only while this client is off screen: an agent's attention
 * from the request socket, and a new notice of an alerting kind from the saved rows.
 */
export class NotificationService {
  private readonly lifetime = new ServiceLifetime()
  private readonly alerted = new Set<string>()
  constructor(
    private readonly hub: Pick<SocketHub, 'on'>,
    private readonly visibility: VisibilitySource,
    private readonly notices?: NoticeAlertSource,
  ) {}
  start(): void {
    if (!this.lifetime.start()) return
    this.lifetime.add(
      this.hub.on('attention', (event) => {
        if (!this.lifetime.active || this.visibility.isVisible()) return
        this.show(event.title, event.body, event.sessionId)
      }),
    )
    const off = this.notices?.replica.subscribeAddressedBatch?.((batch) => this.noticed(batch))
    if (off) this.lifetime.add(off)
  }
  stop(): void {
    this.lifetime.stop()
  }
  dispose(): void {
    this.lifetime.dispose()
  }

  /**
   * A committed batch: each notice of an alerting kind it brings, unread and never alerted
   * before, alerts once. A whole-scope replacement (a first download, a new scope) brings what
   * was already there, and alerts nothing.
   */
  private noticed(batch: ReplicaAddressedBatch): void {
    if (!this.lifetime.active || batch.type !== 'update' || this.notices === undefined) return
    for (const { kind, id } of batch.rows) {
      if (kind !== 'inboxNotices') continue
      const notice = this.notices.replica.row?.('inboxNotices', id) as NoticeWire | undefined
      if (notice === undefined || !ALERTING_NOTICE_KINDS.has(notice.kind)) continue
      if (notice.readAt !== undefined || this.alerted.has(notice.noticeId)) continue
      this.remember(notice.noticeId)
      if (this.visibility.isVisible() || !this.notices.webNotifications()) continue
      this.show(notice.title, notice.body ?? '', notice.noticeId)
    }
  }

  private remember(noticeId: string): void {
    this.alerted.add(noticeId)
    if (this.alerted.size <= ALERTED_KEPT) return
    const oldest = this.alerted.values().next().value
    if (oldest !== undefined) this.alerted.delete(oldest)
  }

  private show(title: string, body: string, tag: string): void {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    try {
      new Notification(title, { body, tag })
    } catch {
      /* Some webviews cannot construct notifications. */
    }
  }
}
