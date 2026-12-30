/**
 * WHAT FOLLOWS A RENEWAL, ROWS ONLY (credential management §7 "RENEW"; POD-8361).
 *
 * A credential renewed (a pasted secret renewed, a ChatGPT sign-in again to an existing
 * credential) is followed, in the process that renewed it, whatever its role, by:
 *
 * - its limit cleared, its verification recorded when a provider checked it, and its attention
 *   and expiry notices resolved;
 * - ONE RESTART per running session on it: a `session.run` command whose wish says `replace`,
 *   created in its own transaction, as the credential switch creates it (`switch-credential.ts`).
 *   The machine process hands it over; the daemon stops the old process and starts it again
 *   with its conversation resumed, and the start material delivers the renewed secret. Its
 *   status is the session row's, as every start's (`sessionRunStatus`, POD-8019).
 *
 * A turn in progress is never cut: the daemon ends a restart that finds a turn running `in-turn`
 * without touching it, and the machine process that hears that end asks again at the turn's end
 * (`CredentialSwitcher.restartEnded`, `CredentialHealth.restartAtTurnBoundary`). A session with an
 * open access stop is not restarted (the stop ends it), and one that does not run has no process
 * holding the old secret: its next start resolves the credential afresh.
 *
 * Nothing here reads a live session or waits: every read is of a row.
 */

import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { CredentialId } from '@podium/model'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { CredentialRecord } from '../../store/credentials'
import { runCommandId } from '../sessions/run-command'
import { createRunCommand } from '../sessions/run-request'
import {
  attentionNoticeKey,
  type CredentialNoticePort,
  expiringNoticeKey,
  standingOf,
} from './health'

const log = createLogger('server:credentials')

export interface CredentialRenewalDeps {
  readonly store: SessionStore
  /** The inbox: the renewed credential's notices resolve. */
  readonly notices: Pick<CredentialNoticePort, 'resolve'>
  now(): number
}

/** What follows a renewal: rows only, in any process. */
export interface CredentialRenewal {
  /**
   * After a renewal is stored. `providerChecked`: a provider call accepted the secret, as
   * opposed to a shape check; only the first records a verification.
   */
  afterRenew(
    record: Pick<CredentialRecord, 'id'>,
    verification: { providerChecked: boolean },
  ): Promise<void>
}

export function composeCredentialRenewal(deps: CredentialRenewalDeps): CredentialRenewal {
  return {
    afterRenew: async (record, verification) => {
      const { store } = deps
      await store.credentials.setLimitReachedUntil(record.id, null)
      if (verification.providerChecked) {
        await store.credentials.markVerified(record.id, new Date(deps.now()).toISOString())
      }
      for (const key of [attentionNoticeKey(record.id), expiringNoticeKey(record.id)]) {
        try {
          await deps.notices.resolve(key)
        } catch (err) {
          log.warn('credential notice resolve failed', { err })
        }
      }
      await restartRenewedSessions(store, record.id)
    },
  }
}

/**
 * One `session.run` restart for each running session on the credential, each in its own
 * transaction: one that cannot be asked for (its machine takes no more work, the session moves)
 * is logged and does not keep the others from theirs.
 */
async function restartRenewedSessions(
  store: SessionStore,
  credentialId: CredentialId,
): Promise<void> {
  for (const sessionId of await store.sessions.liveSessionIdsOnCredential(credentialId)) {
    const row = await store.sessions.getSession(sessionId)
    if (!row || row.deletedAt || row.stopping) continue
    if (standingOf({ status: row.status }) === 'not-running') continue
    try {
      // The server's own write, set off by a renewal (a plain command).
      await asSystemWrite(
        async () =>
          await createRunCommand(store, {
            id: runCommandId.fresh(sessionId, randomUUID()),
            sessionId,
            machineId: row.machineId,
            cwd: row.cwd,
            wish: { origin: 'request', replace: true },
          }),
      )
    } catch (err) {
      log.warn('session did not restart after its credential was renewed', { err, sessionId })
    }
  }
}
