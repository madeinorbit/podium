import type { UsersRepository } from '../store/users'

/** Bare store fixtures seed member rows only. Opening a real identity replaces this stub. */
export function bindFixtureMemberships(users: UsersRepository): void {
  users.setMemberships({
    async firstTwoActiveMembers() {
      return (await users.recordMembers())
        .flatMap(({ id, role }) => (role === 'support' ? [] : [{ id, role }]))
        .slice(0, 2)
    },
  })
}
