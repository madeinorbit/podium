import type { AgentRuntimeState, SessionId, SessionMeta, UserId } from '@podium/model'
import { machinePathBasename } from '@podium/model'
import type { AgentObservation, LiveServerMessage, ServerMessage } from '@podium/protocol'
import type { PodiumSettings } from '@podium/runtime'
import {
  type AttentionNotice,
  attentionNotice,
  pushNtfy,
} from '../../notify'
import type { EventBus } from '../bus'
import { NotificationDelivery, type NotificationPushers } from './delivery'

export type { NotificationPushers } from './delivery'

export const DEFAULT_NOTIFICATION_PUSHERS: NotificationPushers = {
  ntfy: pushNtfy,
}

type NotificationSettings = PodiumSettings['notifications']

/** The session fields an attention notice needs — a plain projection so the
 *  service never holds live Session objects. */
export interface SessionNoticeInfo {
  sessionId: SessionId
  status: SessionMeta['status']
  name?: string
  title?: string
  cwd: string
  agentKind: string
}

export interface NotifyDeps {
  getSettings(ownerUserId?: UserId): PodiumSettings | Promise<PodiumSettings>
  /** The durable podium_events log; wired to the store's grouped append (POD-6233). */
  appendEvent(e: {
    ts: string
    kind: string
    subject: string
    repoPath?: string | null
    payload?: unknown
  }): void
  now(): number
  clients(ownerUserId?: UserId): Iterable<{ send(msg: ServerMessage): void; visible: boolean }>
  /** Resolve the notice projection for a session (undefined = unknown session),
   *  from the database where it is not resident (POD-6160). */
  sessionInfo(
    sessionId: SessionId,
  ): SessionNoticeInfo | undefined | Promise<SessionNoticeInfo | undefined>
  /** Runtime state per not-exited session (running or hibernated) —
   *  notifyAttentionForNewExternalTargets replays the current blocked states to
   *  a freshly configured external target. From the database where a session
   *  is not resident (POD-6160). */
  sessionStates(): Promise<
    Iterable<{
      info: SessionNoticeInfo
      state: AgentRuntimeState | undefined
      ownerUserId?: UserId
    }>
  >
}

/**
 * Attention notifications (ntfy / in-app attentionEvent) — peeled off
 * SessionRegistry (issue #13 Phase 2). Subscribes to the typed bus:
 * - 'session.stateChanged' → notifyAttention (durable phase-event + smart-routed push)
 * - 'settings.changed'     → replay current blocked states to newly configured targets
 */
export class NotifyService {
  private readonly delivery: NotificationDelivery

  constructor(
    private readonly deps: NotifyDeps,
    private readonly pushers: NotificationPushers = DEFAULT_NOTIFICATION_PUSHERS,
    bus: EventBus,
  ) {
    this.delivery = new NotificationDelivery(deps, pushers)
    bus.on('session.stateChanged', async ({ sessionId, ownerUserId, prev, next, observation }) => {
      // No ambient operator fallback: unresolved ownership means no recipient.
      if (!ownerUserId) return
      const info = await this.deps.sessionInfo(sessionId)
      // Bus delivery is deferred past commit. A stop that won that interval
      // must not turn an earlier state projection into a fresh terminal notice.
      if (!info || info.status === 'hibernated' || info.status === 'exited') return
      return this.notifyAttention(ownerUserId, info, prev, next, observation)
    })
    bus.on('attention.raised', async ({ sessionId, ownerUserId, title, body }) => {
      const info = await this.deps.sessionInfo(sessionId)
      if (!info) return
      // The session wiring persists the failure before raising this live-only
      // attention event. Keeping persistence out of this listener means an
      // ownerless or disconnected session still has the same durable record.
      return this.notifyNotice(ownerUserId, info, { title, body })
    })
    bus.on('settings.changed', ({ previous, next, member }) => {
      return this.notifyAttentionForNewExternalTargets(
        previous.notifications,
        next.notifications,
        member,
      )
    })
  }

  private attentionNoticeName(info: SessionNoticeInfo): string {
    return info.name || info.title || machinePathBasename(info.cwd) || 'agent'
  }

  /**
   * Replay the current blocked states to a target that just became reachable.
   *
   * PER MEMBER (POD-6291). A personal change names its `member`: the new ntfy
   * topic is THAT member's, so only that member's sessions are replayed to it.
   */
  private async notifyAttentionForNewExternalTargets(
    previous: NotificationSettings,
    next: NotificationSettings,
    member?: UserId,
  ): Promise<void> {
    const previousNtfy = previous.ntfyTopic.trim()
    const nextNtfy = next.ntfyTopic.trim()
    const sendNtfy = nextNtfy !== '' && previousNtfy !== nextNtfy
    if (!sendNtfy) return
    for (const { info, state, ownerUserId } of await this.deps.sessionStates()) {
      if (!ownerUserId) continue
      // A member's own new target hears only about that member's sessions.
      if (member !== undefined && ownerUserId !== member) continue
      if (!state) continue
      const notice = attentionNotice(this.attentionNoticeName(info), undefined, state)
      if (!notice) continue
      if (sendNtfy) await this.pushers.ntfy(nextNtfy, notice)
    }
  }

  /**
   * Push a notice to the configured EXTERNAL target (ntfy) — the
   * delivery behind a subscription's "Notify" switch (#470), which
   * until now wrote a `steward.notify` event nobody read.
   *
   * Two deliberate differences from notifyAttention:
   *  - No visibility gate. The attention path suppresses the phone push while a
   *    Podium window is visible (a heuristic about where you are looking). A
   *    subscription's Notify is an EXPLICIT standing request for an external
   *    ping — silently dropping it because a browser tab is open would reproduce
   *    the exact bug this fixes.
   *  - No in-app `attentionEvent`. That message is keyed on a session; a
   *    subscription's subscriber may be an issue.
   */
  async notifyExternal(notice: AttentionNotice, ownerUserId?: UserId): Promise<void> {
    await this.delivery.notifyExternal(notice, ownerUserId)
  }

  /**
   * Smart-routed attention notifications. Web clients always get the event
   * (each shows it only while hidden); the mobile push (ntfy) fires only when
   * NO Podium window is visible anywhere — if you're looking at a desktop, the
   * phone stays quiet.
   */
  private async notifyAttention(
    ownerUserId: UserId,
    info: SessionNoticeInfo,
    prev: AgentRuntimeState | undefined,
    next: AgentRuntimeState,
    observation?: AgentObservation,
  ): Promise<void> {
    // Durable event log: one row per REAL phase transition (the caller fires on
    // every agentState message, including same-phase refreshes). prev==null is the
    // first seed after a server restart (agentState isn't restored from the DB) —
    // skip it or every redeploy logs a phantom row per live session. Best-effort.
    if (prev != null && prev.phase !== next.phase) {
      try {
        this.deps.appendEvent({
          ts: new Date(this.deps.now()).toISOString(),
          kind: 'session.phase',
          subject: info.sessionId,
          payload: {
            producer: 'notify.session.stateChanged',
            sessionStatus: info.status,
            phase: next.phase,
            ...(next.idle?.kind ? { verdict: next.idle.kind } : {}),
            ...(observation
              ? {
                  transitionId: observation.transitionId,
                  provider: observation.provider,
                  providerSessionId: observation.providerSessionId,
                  providerTurnId: observation.providerTurnId,
                  providerPromptId: observation.providerPromptId,
                  observerGeneration: observation.observerGeneration,
                  providerCursor: observation.providerCursor,
                  turnEpoch: observation.turnEpoch,
                  transitionKind: observation.transitionKind,
                  providerAt: observation.providerAt,
                  receivedAt: observation.receivedAt,
                  sourceEventKind: observation.sourceEventKind,
                  provenance: observation.provenance,
                  inputOrigin: observation.inputOrigin,
                  priorPhase: observation.priorPhase,
                  nextPhase: observation.nextPhase,
                }
              : {}),
            agentKind: info.agentKind,
            cwd: info.cwd,
          },
        })
      } catch {}
    }
    const name = this.attentionNoticeName(info)
    const notice = attentionNotice(name, prev, next)
    if (!notice) return
    await this.notifyNotice(ownerUserId, info, notice, false)
  }

  private async notifyNotice(
    ownerUserId: UserId,
    info: SessionNoticeInfo,
    notice: AttentionNotice,
    external = true,
  ): Promise<void> {
    const settings = (await this.deps.getSettings(ownerUserId)).notifications
    if (settings.web) {
      const event: LiveServerMessage = {
        type: 'attentionEvent',
        sessionId: info.sessionId,
        title: notice.title,
        body: notice.body,
      }
      for (const c of this.deps.clients(ownerUserId)) c.send(event)
    }
    if (external) {
      await this.delivery.notifyExternal(notice, ownerUserId, async () =>
        [...this.deps.clients(ownerUserId)].some((c) => c.visible),
      )
    }
  }
}
