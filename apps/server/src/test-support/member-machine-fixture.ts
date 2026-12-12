import type { MachineId, UserId, UserRole } from '@podium/model'
import type { SessionStore } from '../store'
import { memberFacts } from '../store/fixtures/test-support'

export async function addMember(store: SessionStore, id: UserId, role: UserRole): Promise<void> {
  await memberFacts(store).create(
    { id, displayName: id, role, createdAt: '2026-11-23T00:00:00.000Z', disabledAt: null },
    'not-a-real-hash',
  )
}

/** A machine in `owner`'s custody (custody brings `use` and `manage`). */
export async function addMachine(store: SessionStore, id: MachineId, owner: UserId): Promise<void> {
  await store.machines.upsertMachine({
    id,
    name: id,
    hostname: `${id}.example.com`,
    tokenHash: `hash-${id}`,
    ownerUserId: owner,
  })
}

