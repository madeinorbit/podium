import { memberRowsAsMemberships, type UsersRepository } from '../store/users'

/** Bare store fixtures seed member rows only. Opening a real identity replaces this stub. */
export function bindFixtureMemberships(users: UsersRepository): void {
  users.setMemberships(memberRowsAsMemberships(users))
}

/** Memberships kept elsewhere, as on hosted Podium: they can end before the member rows follow. */
export interface MembershipSource {
  /** Members whose membership ended, or was disabled, where it is kept. */
  readonly ended: Set<string>
  /** The source cannot be read now. */
  unavailable: boolean
  /** How often a member was asked about. */
  asked: number
}

/** Put a {@link MembershipSource} behind `users`; its member rows stay as they are. */
export function bindMembershipSource(users: UsersRepository): MembershipSource {
  const source: MembershipSource = { ended: new Set(), unavailable: false, asked: 0 }
  const rows = memberRowsAsMemberships(users)
  users.setMemberships({
    ...rows,
    async accountOfActiveMember(memberId) {
      source.asked += 1
      if (source.unavailable) throw new Error('the platform database is busy')
      return source.ended.has(memberId) ? undefined : await rows.accountOfActiveMember(memberId)
    },
    async activeMemberOfAccount(accountId) {
      if (source.unavailable) throw new Error('the platform database is busy')
      const memberId = await rows.activeMemberOfAccount(accountId)
      return memberId !== undefined && source.ended.has(memberId) ? undefined : memberId
    },
  })
  return source
}
