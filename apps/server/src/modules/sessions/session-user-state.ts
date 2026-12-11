/**
 * A PERSON'S STATE ON A SESSION, BY ROW (POD-8157; design POD-8105, task 5).
 *
 * The read mark (`session_user_state`) and the snooze (`snoozes`) are per-person rows, keyed
 * `(user, session)`: not columns of the session row. So no write here takes the session's
 * write turn, holds a session object or makes a session resident. Each write is one statement
 * on those rows, in the caller's writer's transaction, and the change reaches the change log
 * through the capture of that transaction, as before. Whether the session is there is decided
 * by the statement itself (`… FROM sessions WHERE id = ? AND deleted_at IS NULL`), and who may
 * read it by a narrow read of the row's owner (sessions are private: the owner only).
 *
 * Database only: a member of `ApiServices`, served the same by an api process and by the
 * machine process. The machine process's own writers (new output re-arms unread, an ended
 * turn clears the snoozes) call the same methods.
 *
 * THE SNOOZE LAPSE is no timer: {@link listSnoozes} deletes the reader's lapsed timed snoozes
 * when it reads them, through the store's change-log commit (`SessionsRepository.listSnoozes`).
 */

import type { SessionId, SessionUserOverlay, UserId } from '@podium/model'
import { mayReachPrivate } from '../../issue-authz'
import type { SessionStore, SnoozeMap } from '../../store'
import type { SessionWriter } from './session-lifecycle-types'

/** Who asks: the person whose rows these are. An agent acts for its person (`userId`). */
export interface SessionUserStatePrincipal {
  /** The human row owner. For an agent this is its on-behalf-of human. */
  readonly userId: UserId
}

export type SessionUserStateReadResult<T> =
  | { readonly kind: 'found'; readonly value: T }
  /** Invisible and nonexistent intentionally collapse to the same result. */
  | { readonly kind: 'absent' }

export interface SessionUserStatePorts {
  readonly store: Pick<SessionStore, 'sessions'>
  readonly now: () => number
}

export class SessionUserState {
  constructor(private readonly ports: SessionUserStatePorts) {}

  /**
   * Whether this person may read the session: it is live and theirs (design §2.3, POD-6283).
   * Absence and invisibility share one false, so this is no existence oracle.
   */
  async mayRead(principal: SessionUserStatePrincipal, sessionId: SessionId): Promise<boolean> {
    const owner = await this.ports.store.sessions.liveSessionOwner(sessionId)
    return owner !== undefined && mayReachPrivate(principal.userId, { id: sessionId, owner })
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** The reader's own read mark and snooze of a session it is known to see. */
  async overlay(userId: UserId, sessionId: SessionId): Promise<SessionUserOverlay> {
    return (
      (await this.overlaySnapshot(userId, [sessionId])).get(sessionId) ?? {
        readAt: null,
        snoozedUntil: undefined,
      }
    )
  }

  /** One reader's overlays of a set of sessions, read together. */
  async overlaySnapshot(
    userId: UserId,
    sessionIds: readonly SessionId[],
  ): Promise<ReadonlyMap<SessionId, SessionUserOverlay>> {
    const rows = await this.ports.store.sessions.userStateOf(userId, sessionIds)
    return new Map(
      sessionIds.map((id) => {
        const row = rows.get(id)
        return [
          id,
          {
            readAt: row?.readAt ?? null,
            snoozedUntil: row && 'snoozedUntil' in row ? row.snoozedUntil : undefined,
          },
        ]
      }),
    )
  }

  async readOverlay(
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
  ): Promise<SessionUserStateReadResult<SessionUserOverlay>> {
    if (!(await this.mayRead(principal, sessionId))) return { kind: 'absent' }
    return { kind: 'found', value: await this.overlay(principal.userId, sessionId) }
  }

  async isSnoozed(userId: UserId, sessionId: SessionId): Promise<boolean> {
    return (await this.overlay(userId, sessionId)).snoozedUntil !== undefined
  }

  /**
   * The reader's snoozes of the sessions it may read. A lapsed timed snooze is not listed and
   * is deleted here, the reader's only, through the change log: the lapse is this lazy delete.
   */
  async listSnoozes(principal: SessionUserStatePrincipal): Promise<SnoozeMap> {
    const rows = await this.ports.store.sessions.listSnoozes(principal.userId)
    const visible: SnoozeMap = {}
    for (const [rawId, until] of Object.entries(rows)) {
      const sessionId = rawId as SessionId
      if (await this.mayRead(principal, sessionId)) visible[sessionId] = until
    }
    return visible
  }

  // -------------------------------------------------------------------------
  // A person's writes: false when the session is not there or not theirs to read
  // -------------------------------------------------------------------------

  /**
   * THE MARK-READ RULE, with the activity time from the row (`sessions.last_active_at`, the
   * record's time: written on events that matter, POD-8055, and the one a resident session
   * holds too). No `observedAt`: now. An `observedAt` before now: now when the session showed
   * no activity after the observation (post-read grace for a quiet session), else
   * `observedAt` (a delayed receipt cannot cover activity that came after it). An `observedAt`
   * at or after now: itself. A mark already at or past the value is kept.
   */
  async markRead(
    writer: SessionWriter,
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
    observedAt?: string,
  ): Promise<boolean> {
    if (!(await this.mayRead(principal, sessionId))) return false
    const now = new Date(this.ports.now()).toISOString()
    const rule =
      observedAt === undefined || observedAt === ''
        ? { observedAt: now, graceAt: null }
        : { observedAt, graceAt: now > observedAt ? now : null }
    await writer.commit({
      write: async (scope) =>
        await this.ports.store.sessions.markReadByRule(scope, principal.userId, sessionId, rule),
    })
    return true
  }

  async markUnread(
    writer: SessionWriter,
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    if (!(await this.mayRead(principal, sessionId))) return false
    await writer.commit({
      write: async (scope) =>
        await this.ports.store.sessions.clearLiveReadAt(scope, principal.userId, sessionId),
    })
    return true
  }

  /**
   * Set the caller's read mark to exactly this value (null: unread). The generic record edit
   * (ADR 12 D3, `modules/records`): the patch the client app shows IS the value written;
   * {@link markRead}'s rule belongs to that command, not to a plain edit.
   */
  async setReadAt(
    writer: SessionWriter,
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
    readAt: string | null,
  ): Promise<boolean> {
    if (!(await this.mayRead(principal, sessionId))) return false
    const store = this.ports.store.sessions
    const { result } = await writer.commit({
      write: async (scope) => {
        if (readAt !== null)
          return await store.setLiveReadAt(scope, principal.userId, sessionId, readAt)
        await store.clearLiveReadAt(scope, principal.userId, sessionId)
        return true
      },
    })
    return result
  }

  /** Forget the caller's own state on this session (read mark and snooze) in one write: the
   *  generic record remove. */
  async clearUserState(
    writer: SessionWriter,
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    if (!(await this.mayRead(principal, sessionId))) return false
    const store = this.ports.store.sessions
    await writer.commit({
      write: async (scope) => {
        await store.clearLiveReadAt(scope, principal.userId, sessionId)
        await store.clearLiveSnooze(scope, principal.userId, sessionId)
      },
    })
    return true
  }

  /** Snooze for the caller: `until` null snoozes until the next message; a time, until then. */
  async setSnooze(
    writer: SessionWriter,
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
    until: string | null,
  ): Promise<boolean> {
    if (!(await this.mayRead(principal, sessionId))) return false
    const createdAt = new Date(this.ports.now()).toISOString()
    const { result } = await writer.commit({
      write: async (scope) =>
        await this.ports.store.sessions.setLiveSnooze(
          scope,
          principal.userId,
          sessionId,
          until,
          createdAt,
        ),
    })
    return result
  }

  async clearSnooze(
    writer: SessionWriter,
    principal: SessionUserStatePrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    if (!(await this.mayRead(principal, sessionId))) return false
    await writer.commit({
      write: async (scope) =>
        await this.ports.store.sessions.clearLiveSnooze(scope, principal.userId, sessionId),
    })
    return true
  }

  // -------------------------------------------------------------------------
  // Every reader's rows at once: the machine process's writes about the session
  // -------------------------------------------------------------------------

  /** The session became something new (a terminal transition): unread again for every
   *  person who read it. */
  async rearmUnreadForAll(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    await writer.commit({
      write: async (scope) => await this.ports.store.sessions.clearAllReadAt(scope, sessionId),
    })
  }

  /** Shared session activity ends every person's snooze of it. */
  async clearAllSnoozes(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    if (!(await this.ports.store.sessions.hasAnySnooze(sessionId))) return
    await writer.commit({
      write: async (scope) => await this.ports.store.sessions.clearAllSnoozes(scope, sessionId),
    })
  }
}
