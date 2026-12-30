import { parseUserPreferencesRowId, type SessionId, type UserId } from '@podium/model'
import type { AutoContinueController } from '../../auto-continue'
import type { SessionStore } from '../../store'
import { readingsOf } from '../live-readings/session-now'
import { type LocalRefreshChange, localRefreshOf } from '../local-refresh'
import type { Session } from './session'

/** Last decisions only; every decision still reads the owner's current settings. */
export class AutoContinueSettingsRefresh {
  private readonly applied = new Map<UserId, boolean>()
  private readonly off: () => void

  constructor(
    private readonly store: SessionStore,
    private readonly sessions: ReadonlyMap<SessionId, Session>,
    private readonly controller: AutoContinueController,
  ) {
    this.off = localRefreshOf(store).on(
      ['userPreferences', 'instancePreferences'],
      async (change) => await this.refresh(change),
    )
  }

  /** Seed a newly resident owner's baseline. One session's decision cannot
   * advance the last refresh applied to every session of that owner. */
  noteApplied(member: UserId, enabled: boolean): void {
    if (!this.applied.has(member)) this.applied.set(member, enabled)
  }

  /** Boot restores the sessions before loading their owners' current switches. */
  async load(): Promise<void> {
    await this.refresh({ kind: 'instancePreferences', all: true })
  }

  private async refresh(change: LocalRefreshChange): Promise<void> {
    const byMember = new Map<UserId, Session[]>()
    for (const session of this.sessions.values()) {
      const owned = byMember.get(session.ownerUserId) ?? []
      owned.push(session)
      byMember.set(session.ownerUserId, owned)
    }
    for (const member of this.applied.keys()) {
      if (!byMember.has(member)) this.applied.delete(member)
    }
    const members =
      change.kind === 'userPreferences' && !('all' in change)
        ? change.ids.map((id) => parseUserPreferencesRowId(id).userId)
        : [...byMember.keys()]
    for (const member of members) {
      const sessions = byMember.get(member)
      if (!sessions) continue
      // Preferences deliberately expose one person's resolved view per read.
      const enabled = (await this.store.settings.getSettingsFor(member)).autoContinue.enabled
      const previous = this.applied.get(member)
      this.applied.set(member, enabled)
      if (previous === undefined || previous === enabled) continue
      const now = enabled
        ? await readingsOf(this.store).sessionNow(sessions.map((session) => session.sessionId))
        : undefined
      await this.controller.onSettingsChanged(
        enabled,
        enabled
          ? sessions
              .filter((session) => {
                const agent = now?.get(session.sessionId)?.state
                return (
                  (session.status === 'live' || session.status === 'starting') &&
                  agent?.state === 'error' &&
                  agent.error?.retryable === true
                )
              })
              .map((session) => session.sessionId)
          : [],
        sessions.map((session) => session.sessionId),
      )
    }
  }

  close(): void {
    this.off()
    this.applied.clear()
  }
}
