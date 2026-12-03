import type { SessionId } from '@podium/model'
import { composedLedgerOf } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { isSystemLockSession, OPERATOR_LOCK_SESSION } from '../../store/locks'
import { saveSystemIssueNotice } from '../../system-notices'
import { advanceLockQueue, releaseSessionLocks } from './queue'

/** Release and advance using current database liveness, never a relay's session map. */
export async function releaseLocksOfSession(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  await releaseSessionLocks(
    store.locks,
    sessionId,
    async (repoId, name) =>
      await advanceLockQueue(
        store.locks,
        repoId,
        name,
        async (waiter) => {
          if (waiter.sessionId === OPERATOR_LOCK_SESSION || isSystemLockSession(waiter.sessionId))
            return true
          if (waiter.sessionId === 'unknown-session') return false
          const session = await store.sessions.getSession(waiter.sessionId)
          return (
            session !== undefined && session.status !== 'exited' && session.status !== 'hibernated'
          )
        },
        async (waiter) => {
          const now = Date.now()
          const lock = {
            repoId,
            name,
            holderSessionId: waiter.sessionId === OPERATOR_LOCK_SESSION ? null : waiter.sessionId,
            holderIssueId: waiter.issueId,
            holderLabel: waiter.label,
            note: waiter.note,
            acquiredAt: new Date(now).toISOString(),
            expiresAt: new Date(now + waiter.ttlSeconds * 1_000).toISOString(),
          }
          await store.locks.upsertLock(lock)
          if (waiter.issueId !== null) {
            const composition = composedLedgerOf(store)
            if (composition === undefined) throw new Error('lock grants require the store ledger')
            const ttl =
              waiter.ttlSeconds % 60 === 0 ? `${waiter.ttlSeconds / 60}m` : `${waiter.ttlSeconds}s`
            await saveSystemIssueNotice(
              store,
              composition.writes.system('messages.server'),
              'lock-manager',
              waiter.issueId,
              `Lock '${name}' granted to you (TTL ${ttl}). Release with \`podium lock release ${name}\` when done.`,
            )
          }
          return lock
        },
      ),
  )
}
