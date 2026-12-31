/**
 * THE MACHINE PROCESS FOLLOWS THE PREFERENCE RECORDS (POD-8187; design POD-8105, section 3.1).
 *
 * A settings write runs in whichever process served the request, an api process included, and
 * tells nobody: the settings service holds no `EventBus`. What used to listen to its
 * `settings.changed` event reacts here instead, to the change-log records of the instance and
 * the personal preferences, in the machine process that holds the sessions and the daemon
 * links. A record arrives only after its commit, so a rolled-back change reaches no reaction.
 *
 * Three reactions, each with the last value this process saw, so one change reacts once:
 *
 * - the hibernation policy (POD-7681): every machine holds the same `hibernation` value, and a
 *   change is pushed to each machine as a changed machine setting;
 * - the copies of transcripts (POD-9520): the machines stop or start copying theirs up;
 * - a member's resolved notification routing (POD-6291): a newly configured external target
 *   is sent the member's current blocked states. An instance change resolves every member's
 *   routing again, and each member whose routing moved is replayed to.
 */

import { createLogger } from '@podium/logger'
import { asUserId, parseUserPreferencesRowId, type UserId } from '@podium/model'
import type { PodiumSettings } from '@podium/runtime'
import { type LocalRefreshChange, localRefreshOf } from '../modules/local-refresh'
import type { SessionStore } from '../store'

const log = createLogger('server:settings-follower')

type NotificationSettings = PodiumSettings['notifications']

export interface SettingsFollowerDeps {
  readonly store: SessionStore
  /** The workspace's hibernation policy changed: tell every machine. */
  hibernationChanged(): Promise<void>
  /** Copies of transcripts were turned on or off: tell every machine. */
  transcriptCopiesChanged(): Promise<void>
  /** `member`'s resolved notification routing changed from `previous` to `next`. */
  notificationsChanged(
    previous: NotificationSettings,
    next: NotificationSettings,
    member: UserId,
  ): Promise<void>
}

export class SettingsFollower {
  private hibernation: string | undefined
  private mirror: { readonly value: boolean | undefined } | undefined
  private readonly lastNotifications = new Map<UserId, NotificationSettings>()
  private readonly off: () => void

  constructor(private readonly deps: SettingsFollowerDeps) {
    this.off = localRefreshOf(deps.store).on(
      ['userPreferences', 'instancePreferences'],
      async (change) => await this.refresh(change),
    )
  }

  /** The values the reactions compare against, read once when the workspace loads. */
  async load(): Promise<void> {
    const settings = await this.deps.store.settings.getSettings()
    this.hibernation = JSON.stringify(settings.hibernation)
    this.mirror = { value: settings.transcripts.mirror }
    for (const member of await this.members()) await this.seen(member)
  }

  close(): void {
    this.off()
    this.lastNotifications.clear()
  }

  private async members(): Promise<UserId[]> {
    return (await this.deps.store.users.list())
      .filter((user) => !user.disabledAt)
      .map((user) => asUserId(user.id))
  }

  /** Record `member`'s routing as seen; answer what it was before, if this process knew it. */
  private async seen(
    member: UserId,
  ): Promise<{ previous: NotificationSettings | undefined; next: NotificationSettings }> {
    const next = (await this.deps.store.settings.getSettingsFor(member)).notifications
    const previous = this.lastNotifications.get(member)
    this.lastNotifications.set(member, next)
    return { previous, next }
  }

  private async refresh(change: LocalRefreshChange): Promise<void> {
    const instance = change.kind === 'instancePreferences' || 'all' in change
    if (instance) {
      const settings = await this.deps.store.settings.getSettings()
      const mirrorBefore = this.mirror
      this.mirror = { value: settings.transcripts.mirror }
      const hibernation = JSON.stringify(settings.hibernation)
      const before = this.hibernation
      this.hibernation = hibernation
      if (before !== undefined && before !== hibernation) {
        await this.deps.hibernationChanged().catch((err: unknown) => {
          log.warn('could not send the changed hibernation policy', { err })
        })
      }
      if (mirrorBefore && mirrorBefore.value !== this.mirror.value) {
        await this.deps.transcriptCopiesChanged().catch((err: unknown) => {
          log.warn('could not send the changed choice about copies of transcripts', { err })
        })
      }
    }
    const members = instance
      ? await this.members()
      : (change as { readonly ids: readonly string[] }).ids.map(
          (id) => parseUserPreferencesRowId(id).userId,
        )
    for (const member of members) {
      const { previous, next } = await this.seen(member)
      if (previous === undefined || JSON.stringify(previous) === JSON.stringify(next)) continue
      await this.deps.notificationsChanged(previous, next, member).catch((err: unknown) => {
        log.warn('could not replay to the new notification targets', { member, err })
      })
    }
  }
}
