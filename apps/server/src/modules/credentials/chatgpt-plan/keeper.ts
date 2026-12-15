/**
 * THE KEEPER OF A CHATGPT PLAN SIGN-IN (credential management §10 rule R3, §11
 * "Keeper"; epic Task 14, review focus 3; POD-8106).
 *
 * Podium's server is the one renewer of each ChatGPT sign-in. OpenAI replaces
 * the renewal token on every use, so two renewals of one sign-in must never
 * race, in any server process. The keeper never calls OpenAI to renew: the call
 * is the background job `credentials.chatgpt-renew` (`renew-job.ts`), one row per
 * sign-in, whose hold lets one call be in flight at a time. A caller whose token
 * runs low schedules that job due now and waits, bounded, for the stored token
 * set to change.
 *
 * `accessToken` returns a token with at least five minutes left, renewing
 * first when fewer are left. `earliest_refresh_at` is advisory (POD-6894: not
 * enforced), so the five-minute rule is the only one.
 *
 * THE WAIT is `awaitEffect`'s (`modules/effects/await.ts`): it subscribes to the
 * workspace's local refresh for `credential` first, then schedules and reads the
 * secret's stored version and the credential's status, and reads again on each
 * refresh naming this credential, from any process (a saved secret or a status
 * change publishes the `credential` wake-up after its commit). It opens the secret
 * only when the version moved. Its one timer is the 20 s bound, after which it reads
 * once more (a lost signal). It ends at once when the credential is marked as
 * needing attention (the job's verdict on a final refusal). When the 20 s are over: a credential needing attention is refused (it was marked
 * before the wait, so the mark could not end it); a token with more than 30 s
 * left is handed out; else {@link RenewalUnavailable}. A job row nobody claimed in that time means no
 * background worker runs: the server logs an error and the refusal says so. A
 * renewal therefore needs a living background worker.
 *
 * Every read of the token set goes through `withSecret`; nothing here logs a
 * token.
 */

import { createLogger } from '@podium/logger'
import type { CredentialId, WorkspaceId } from '@podium/model'
import type { StoreDatabase } from '../../../store'
import type { JobRow } from '../../../store/jobs'
import { scheduleJob } from '../../jobs/schedule'
import { type LocalRefreshFeed, type LocalRefreshStore, localRefreshOf } from '../../local-refresh'
import { CredentialRefusal } from '../../sessions/launch-config'
import { ACCESS_REFUSAL_MESSAGES } from '../access'
import { type SecretDeps, SecretUnavailableError, withSecret } from '../vault'
import { type ChatgptTokenSet, type FetchLike, parseTokenSet, revokeRefreshToken } from './openai'
import { CHATGPT_RENEW } from './renew-refs'

const log = createLogger('server:chatgpt-plan')

/** A token handed out has at least this long left (acceptance 6). */
export const RENEW_WHEN_LEFT_MS = 5 * 60_000
/** An unrenewed token is still handed out on a passing failure while this much is left. */
export const STILL_USABLE_MS = 30_000
/** How long a caller waits for the renewal job: longer than its 15 s hold. */
export const RENEW_WAIT_MS = 20_000

/** The refusal when OpenAI could not renew in time. */
export const RENEWAL_UNAVAILABLE_MESSAGE =
  'OpenAI could not renew this ChatGPT sign-in just now. Try again in a minute.'
/** The refusal when no background worker took the renewal. */
export const NO_WORKER_MESSAGE =
  "The ChatGPT sign-in could not be renewed: the server's background worker did not take the renewal. Check that the background worker runs."

/** What the keeper reads, schedules and listens with: a workspace's store. */
export interface KeeperStore extends SecretDeps, LocalRefreshStore {
  readonly database: StoreDatabase
  readonly workspaceId: WorkspaceId
}

/** The wait's one timer: resolves after `ms`, or at once when `signal` fires. */
export type WaitBound = (ms: number, signal: AbortSignal) => Promise<void>

const waitBound: WaitBound = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

export interface ChatgptPlanKeeperDeps {
  store: KeeperStore
  /** OpenAI's revocation endpoint (renewal is the job's). Default: the global `fetch`. */
  fetch?: FetchLike
  now?: () => number
  /** The wait's bound; default a `setTimeout` of `waitMs`, cleared when the wait ends. */
  bound?: WaitBound
  /** How long a caller waits for the renewal; default {@link RENEW_WAIT_MS}. */
  waitMs?: number
  /** The refresh the wait listens to; default the store's ({@link localRefreshOf}). */
  localRefresh?: Pick<LocalRefreshFeed, 'on'>
  /**
   * What the schedule runs in. Default: as it is, one statement on the install table `jobs`,
   * which takes no workspace write lock. The effect-once restart check breaks it here.
   */
  transact?: <T>(fn: () => Promise<T>) => Promise<T>
}

/** A token handed out, and when it stops working (epoch ms). */
export interface IssuedToken {
  token: string
  expiresAt: number
}

const issued = (set: ChatgptTokenSet): IssuedToken => ({
  token: set.accessToken,
  expiresAt: set.expiresAt,
})

/** Renewal failed for a passing reason and the current token is (nearly) spent. */
export class RenewalUnavailable extends Error {
  override readonly name = 'RenewalUnavailable'
}

const needsAttention = () =>
  new CredentialRefusal('needs-attention', ACCESS_REFUSAL_MESSAGES['needs-attention'])

export class ChatgptPlanKeeper {
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly bound: WaitBound
  private readonly waitMs: number
  private readonly localRefresh: Pick<LocalRefreshFeed, 'on'>
  private readonly transact: <T>(fn: () => Promise<T>) => Promise<T>

  constructor(private readonly deps: ChatgptPlanKeeperDeps) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init))
    this.now = deps.now ?? Date.now
    this.bound = deps.bound ?? waitBound
    this.waitMs = deps.waitMs ?? RENEW_WAIT_MS
    this.localRefresh = deps.localRefresh ?? localRefreshOf(deps.store)
    this.transact = deps.transact ?? (async (fn) => await fn())
  }

  /**
   * An access token with at least five minutes left. Throws `CredentialRefusal`
   * when the credential cannot be read or its grant is gone, and
   * {@link RenewalUnavailable} when it could not be renewed in time.
   */
  async accessToken(credentialId: CredentialId): Promise<string> {
    return (await this.issue(credentialId)).token
  }

  /**
   * A token with at least `minLeftMs` left (default five minutes), and its
   * expiry. A Codex session holds its token for as long as its engine runs, so
   * it asks for a longer margin than a single model call (epic Task 15). Same
   * errors as {@link accessToken}.
   */
  async issue(credentialId: CredentialId, opts: { minLeftMs?: number } = {}): Promise<IssuedToken> {
    const minLeft = opts.minLeftMs ?? RENEW_WHEN_LEFT_MS
    const current = await this.read(credentialId)
    if (current.expiresAt - this.now() >= minLeft) return issued(current)
    return await this.awaitRenewal(credentialId, current, minLeft)
  }

  /**
   * Schedule the renewal job due now and wait for the stored set to change.
   * Reads rows only: the call to OpenAI is the job's, in whichever worker holds it.
   */
  private async awaitRenewal(
    credentialId: CredentialId,
    current: ChatgptTokenSet,
    minLeftMs: number,
  ): Promise<IssuedToken> {
    const { database, workspaceId, credentials } = this.deps.store
    // SUBSCRIBE BEFORE READING, as `awaitEffect`: a save that commits between a read and the
    // subscription would otherwise be missed until the bound.
    let refreshed = false
    let wake: () => void = () => undefined
    const off = this.localRefresh.on(['credential'], (change) => {
      if (!('all' in change) && !change.ids.includes(credentialId)) return
      refreshed = true
      wake()
    })
    const ended = new AbortController()
    try {
      await this.transact(
        async () =>
          await scheduleJob(database, CHATGPT_RENEW, {
            workspaceId,
            key: credentialId,
            payload: { minLeftMs },
          }),
      )
      const scheduled = await database.jobs.get(workspaceId, CHATGPT_RENEW.kind, credentialId)
      // A mark that was there before this wait is not the job's verdict on it.
      const markedBefore = (await credentials.get(credentialId))?.status === 'attention'
      const timedOut = this.bound(this.waitMs, ended.signal).then(() => 'timeout' as const)
      let latest = current
      let last = false
      for (;;) {
        refreshed = false
        const record = await credentials.get(credentialId)
        if (record?.status === 'attention' && !markedBefore) throw needsAttention()
        const stored = await credentials.latestSecret(credentialId)
        // Gone, removed or emptied meanwhile: the read says which.
        if (!record || record.status === 'revoked' || !stored) await this.read(credentialId)
        if (stored && stored.version !== latest.seq) {
          latest = await this.read(credentialId)
          if (latest.expiresAt - this.now() >= minLeftMs) return issued(latest)
        }
        if (last) break
        // A refresh during the reads above asks for one more round at once.
        if (refreshed) continue
        const next = new Promise<'refresh'>((resolve) => {
          wake = () => resolve('refresh')
        })
        // The bound is over: read once more (a lost signal), then give up.
        if ((await Promise.race([next, timedOut])) === 'timeout') last = true
      }
      return await this.gaveUp(credentialId, latest, scheduled)
    } finally {
      off()
      ended.abort()
    }
  }

  /** The wait is over and the set did not change enough: hand out what is usable, or refuse. */
  private async gaveUp(
    credentialId: CredentialId,
    latest: ChatgptTokenSet,
    scheduled: JobRow | undefined,
  ): Promise<IssuedToken> {
    const { database, workspaceId, credentials } = this.deps.store
    // Marked (by this renewal's refusal, or before it): refused as today, usable token or not.
    if ((await credentials.get(credentialId))?.status === 'attention') throw needsAttention()
    if (latest.expiresAt - this.now() > STILL_USABLE_MS) return issued(latest)
    const row = await database.jobs.get(workspaceId, CHATGPT_RENEW.kind, credentialId)
    const unclaimed =
      scheduled !== undefined &&
      row !== undefined &&
      row.holder === null &&
      row.attempt === scheduled.attempt
    if (unclaimed) {
      log.error('no background worker claimed a ChatGPT sign-in renewal', {
        kind: CHATGPT_RENEW.kind,
        credentialId,
        waitedMs: this.waitMs,
      })
      throw new RenewalUnavailable(NO_WORKER_MESSAGE)
    }
    throw new RenewalUnavailable(RENEWAL_UNAVAILABLE_MESSAGE)
  }

  /**
   * End the renewable session at OpenAI. `confirmed` only on its empty 200.
   * One try with a short timeout: removal must never wait on the provider, so
   * a failure, a 5xx or no answer is reported as not confirmed. Never throws.
   */
  async revoke(credentialId: CredentialId): Promise<'confirmed' | 'not-confirmed'> {
    return await revokeChatgptGrant(this.deps.store, this.fetchImpl, credentialId)
  }

  private async read(credentialId: CredentialId): Promise<ChatgptTokenSet> {
    try {
      return await withSecret(this.deps.store, credentialId, async (secret) => {
        try {
          return parseTokenSet(secret.toString('utf8'))
        } catch {
          // Not a token set: nothing can be renewed or handed out from it.
          throw new SecretUnavailableError(
            credentialId,
            'needs-attention',
            'The stored ChatGPT sign-in cannot be read. Sign in with ChatGPT again.',
          )
        }
      })
    } catch (err) {
      if (err instanceof SecretUnavailableError) {
        const refusal =
          err.reason === 'not-found' || err.reason === 'revoked' ? err.reason : 'needs-attention'
        throw new CredentialRefusal(refusal, ACCESS_REFUSAL_MESSAGES[refusal])
      }
      throw err
    }
  }
}

/** What a removal in any process uses to end a stored ChatGPT sign-in at OpenAI (POD-8190). */
export interface ChatgptGrantRevoker {
  revoke(credentialId: CredentialId): Promise<'confirmed' | 'not-confirmed'>
}

/**
 * End a stored ChatGPT sign-in's renewable session at OpenAI (§11), from its stored grant: what a
 * removal does in any process (POD-8190). `confirmed` only on the provider's empty 200; an
 * unreadable grant, a failure or no answer is `not-confirmed`. Never throws.
 */
export async function revokeChatgptGrant(
  store: SecretDeps,
  fetchImpl: FetchLike,
  credentialId: CredentialId,
): Promise<'confirmed' | 'not-confirmed'> {
  let set: ChatgptTokenSet
  try {
    set = await withSecret(store, credentialId, async (secret) =>
      parseTokenSet(secret.toString('utf8')),
    )
  } catch {
    return 'not-confirmed'
  }
  const revoked = await revokeRefreshToken(fetchImpl, {
    clientId: set.clientId,
    refreshToken: set.refreshToken,
  })
  return revoked ? 'confirmed' : 'not-confirmed'
}
