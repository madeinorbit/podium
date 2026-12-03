import type { RepoId, SessionId } from '@podium/model'
import type { LockRow, LocksRepository, LockWaiterRow } from '../../store/locks'

/** Shared FIFO semantics; callers supply liveness and how a grant is saved. */
export async function advanceLockQueue(
  locks: LocksRepository,
  repoId: RepoId,
  name: string,
  running: (waiter: LockWaiterRow) => boolean | Promise<boolean>,
  grant: (waiter: LockWaiterRow) => Promise<LockRow>,
): Promise<LockRow | null> {
  for (const waiter of await locks.listWaiters(repoId, name)) {
    const alive = await running(waiter)
    await locks.removeWaiter(waiter.id)
    if (alive) return await grant(waiter)
  }
  await locks.deleteLock(repoId, name)
  return null
}

/** Prune the ended session before advancing any queue it held. */
export async function releaseSessionLocks(
  locks: LocksRepository,
  sessionId: SessionId,
  advance: (repoId: RepoId, name: string) => Promise<LockRow | null>,
): Promise<void> {
  for (const waiter of await locks.listWaitsBySession(sessionId))
    await locks.removeWaiter(waiter.id)
  for (const lock of await locks.listLocksHeldBySession(sessionId))
    await advance(lock.repoId, lock.name)
}
