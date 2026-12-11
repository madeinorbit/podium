/**
 * SIGNING IN TO PODIUM WITH A CHATGPT PLAN (credential management §11; epic
 * Task 14; measured in POD-6894).
 *
 * The server runs the whole OAuth flow except the browser step:
 *
 *  - START mints a fresh `state`, `nonce` and PKCE verifier for the attempt and
 *    saves the attempt as a row (`store/chatgpt-sign-in-attempts.ts`). The
 *    command's result is the attempt id and the authorize address; the verifier
 *    never leaves the server.
 *  - The browser returns to `http://127.0.0.1:<port>/auth/callback` on the
 *    person's own computer. A daemon listening there relays the callback's
 *    query fields (`oauthLoopbackCallback`), or the person pastes the address
 *    their browser ended on. Both reach COMPLETE with the same checks: the
 *    attempt is known and the person's own, younger than ten minutes, not
 *    completed before, and the `state` matches.
 *  - COMPLETE exchanges the code here, checks the ID token (signature, issuer,
 *    audience, expiry, nonce), and seals the token set in the vault. The token
 *    set never passes through a daemon or a client.
 *
 * A first sign-in registers Podium for that account (`dynamic_agent_client`,
 * the app name, this server's host id) and the callback returns the issued
 * client id. A later sign-in to the same credential sends the stored client id
 * and the retained ID token as `id_token_hint`; a callback naming another client
 * id is refused. Signing in again with an account that already has a credential
 * updates that credential (same id, next version).
 *
 * WHERE AN ATTEMPT LIVES (POD-7999). In the database, not in a process: any
 * server process completes it, exactly once (the claim statement), and it
 * survives a restart. The row holds the `state` only as its SHA-256 and the
 * `nonce` and verifier sealed by the vault, bound to the attempt id; the sealed
 * columns are cleared when the attempt is done. A vault that cannot seal
 * refuses at START. A process that dies after its claim leaves the attempt
 * `completing`: it reads as waiting for {@link CHATGPT_CLAIM_STALE_MS}, then as
 * interrupted.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asCredentialId, type CredentialId, type UserId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { CLIENT_REFUSAL, type RefusalCode } from '../../../client-refusal'
import type { SessionStore } from '../../../store'
import {
  CHATGPT_ATTEMPT_OUTCOME_KEPT_MS,
  type ChatgptAttemptRow,
  signInStateHash,
} from '../../../store/chatgpt-sign-in-attempts'
import { type CredentialRecord, newCredentialId } from '../../../store/credentials'
import { recordCredentialEvent } from '../events'
import { credentialFingerprint } from '../fingerprint'
import { type SecretDeps, sealCredentialSecret, withSecret } from '../vault'
import {
  CHATGPT_APP_NAME,
  CHATGPT_CALLBACK_PATH,
  CHATGPT_PLAN_SCOPE,
  CHATGPT_RESOURCE,
  CHATGPT_SCOPES,
  type ChatgptTokenSet,
  DYNAMIC_CLIENT_ID,
  exchangeCode,
  type FetchLike,
  IdTokenError,
  OPENAI_AUTHORIZE_URL,
  OpenAiTokenError,
  parseTokenSet,
  verifyIdToken,
} from './openai'

const log = createLogger('server:chatgpt-plan')

export const CHATGPT_PLAN_TYPE = 'openai.chatgpt-plan'
/** An attempt older than this is refused (acceptance 2). */
export const CHATGPT_SIGN_IN_TTL_MS = 10 * 60_000
/**
 * A claimed attempt with no outcome after this long: the process that claimed it died. Status
 * reads it as waiting until then, and as interrupted after.
 */
export const CHATGPT_CLAIM_STALE_MS = 2 * 60_000
/** The vault binding type of an attempt's sealed `{ nonce, verifier }`. */
export const CHATGPT_SIGN_IN_ATTEMPT_SECRET_TYPE = 'openai.chatgpt-plan.sign-in-attempt'

export const PLAN_NOT_ENABLED_REASON =
  'ChatGPT plan use is not enabled for Podium. Sign in again and allow Podium to use your plan.'

/** The query fields of the address the browser returned to. Never a token. */
export interface ChatgptCallback {
  code?: string | undefined
  state?: string | undefined
  clientId?: string | undefined
  scope?: string | undefined
  error?: string | undefined
  errorDescription?: string | undefined
}

export type ChatgptSignInStatus =
  | {
      state: 'waiting'
      /** The machine stopped listening (POD-8189): what the person does now. */
      notice?: string
    }
  | {
      state: 'signed-in'
      credentialId: CredentialId
      label: string
      email?: string
      /** False: signed in, but the person did not allow plan use (§11). */
      planEnabled: boolean
      /** True when an existing credential of the same account was updated. */
      updated: boolean
    }
  | { state: 'failed'; reason: string }

/** Refused before anything was claimed: the attempt is unchanged. */
export class SignInRefused extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'BAD_REQUEST'
  }
  override readonly name = 'SignInRefused'
}

/** Parse what a person pasted: the whole address their browser ended on. */
export function parseCallbackAddress(pasted: string): ChatgptCallback | { invalid: string } {
  let url: URL
  try {
    url = new URL(pasted.trim())
  } catch {
    return { invalid: 'That is not an address. Paste the whole address from the browser’s bar.' }
  }
  if (url.pathname !== CHATGPT_CALLBACK_PATH || url.searchParams.get('state') === null) {
    return {
      invalid:
        'That is not the address OpenAI sent you back to. It starts with http://127.0.0.1 and contains /auth/callback.',
    }
  }
  const q = url.searchParams
  const field = (name: string) => q.get(name) ?? undefined
  return {
    code: field('code'),
    state: field('state'),
    clientId: field('client_id'),
    scope: field('scope'),
    error: field('error'),
    errorDescription: field('error_description'),
  }
}

export type SignInStore = SecretDeps &
  Pick<SessionStore, 'secrets' | 'settingsAudit' | 'chatgptSignInAttempts' | 'transact'>

export interface ChatgptSignInDeps {
  store: SignInStore
  /** This server's `ext_agent_host_id` (host-id.ts). */
  hostId: () => Promise<string>
  fetch?: FetchLike
  now?: () => number
  /** After a credential's secret is replaced: notices resolve, sessions restart (Task 13). */
  afterRenew?: (record: CredentialRecord) => Promise<void>
}

/** A sign-in again to an existing credential: its stored client id and the account. */
interface Returning {
  credentialId: CredentialId
  clientId: string
  fingerprint: string | undefined
}

/** A claimed attempt with its secrets opened, for the one completion that runs. */
interface Attempt {
  id: string
  ownerUserId: UserId
  label: string | undefined
  nonce: string
  verifier: string
  redirectUri: string
  returning?: Returning
}

/** What the vault seals for an attempt. */
interface AttemptSecrets {
  nonce: string
  verifier: string
}

/** The vault binding of an attempt's secrets: the attempt id, so they open on no other row. */
export const attemptBinding = (attemptId: string) => ({
  credentialId: attemptId,
  type: CHATGPT_SIGN_IN_ATTEMPT_SECRET_TYPE,
  version: 1,
})

const random = (bytes: number): string => randomBytes(bytes).toString('base64url')
const challengeOf = (verifier: string): string =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url')

export class ChatgptSignIn {
  private readonly fetchImpl: FetchLike
  private readonly now: () => number

  constructor(private readonly deps: ChatgptSignInDeps) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init))
    this.now = deps.now ?? Date.now
  }

  /**
   * Begin an attempt whose browser step returns to `127.0.0.1:<port>`. With
   * `credentialId`, sign in again to that credential (its owner's, checked by
   * the caller) with its stored client id.
   */
  async start(
    i: {
      ownerUserId: UserId
      label?: string
      port: number
      credentialId?: CredentialId
    },
    /**
     * More rows of the start, written in the insert's transaction (POD-8189: the machine's
     * `chatgpt.listen`). A throw takes the attempt back with it.
     */
    alsoSave?: (saved: {
      attemptId: string
      stateHash: string
      expiresAt: number
      now: number
    }) => Promise<void>,
  ): Promise<{ attemptId: string; authorizeUrl: string }> {
    const returning = i.credentialId ? await this.returningOf(i.credentialId) : undefined
    const id = `chatgpt_${randomUUID()}`
    const state = random(32)
    const secrets: AttemptSecrets = { nonce: random(32), verifier: random(48) }
    const redirectUri = `http://127.0.0.1:${i.port}${CHATGPT_CALLBACK_PATH}`
    const params = new URLSearchParams()
    params.set('client_id', returning ? returning.attempt.clientId : DYNAMIC_CLIENT_ID)
    if (!returning) params.set('agent_name_hint', CHATGPT_APP_NAME)
    params.set('ext_agent_host_id', await this.deps.hostId())
    if (returning?.idToken) params.set('id_token_hint', returning.idToken)
    params.set('response_type', 'code')
    params.set('redirect_uri', redirectUri)
    params.set('scope', CHATGPT_SCOPES.join(' '))
    params.set('resource', CHATGPT_RESOURCE)
    params.set('state', state)
    params.set('nonce', secrets.nonce)
    params.set('code_challenge_method', 'S256')
    params.set('code_challenge', challengeOf(secrets.verifier))
    // Sealed before the insert's transaction opens; a vault that cannot seal refuses here.
    const plaintext = Buffer.from(JSON.stringify(secrets), 'utf8')
    let sealed: Awaited<ReturnType<SignInStore['vault']['seal']>>
    try {
      sealed = await this.deps.store.vault.seal(attemptBinding(id), plaintext)
    } finally {
      plaintext.fill(0)
    }
    const createdAt = this.now()
    const expiresAt = createdAt + CHATGPT_SIGN_IN_TTL_MS
    await this.deps.store.transact(async () => {
      await this.deps.store.chatgptSignInAttempts.insert({
        id,
        ownerUserId: i.ownerUserId,
        label: i.label?.trim() || undefined,
        state,
        redirectUri,
        returningJson: returning ? JSON.stringify(returning.attempt) : undefined,
        sealed,
        createdAt,
        expiresAt,
        deleteAt: expiresAt + CHATGPT_ATTEMPT_OUTCOME_KEPT_MS,
      })
      await alsoSave?.({
        attemptId: id,
        stateHash: signInStateHash(state),
        expiresAt,
        now: createdAt,
      })
    })
    return { attemptId: id, authorizeUrl: `${OPENAI_AUTHORIZE_URL}?${params.toString()}` }
  }

  /**
   * Where an attempt stands, for its owner; unknown attempts read as failed. One read, and for a
   * waiting attempt whose machine stopped listening, what `notice` reads for it (POD-8189).
   */
  async status(
    attemptId: string,
    ownerUserId: UserId,
    notice?: (row: ChatgptAttemptRow) => Promise<string | undefined>,
  ): Promise<ChatgptSignInStatus> {
    const now = this.now()
    const row = await this.deps.store.chatgptSignInAttempts.get(attemptId)
    if (!row || row.ownerUserId !== ownerUserId || now >= row.deleteAt) {
      return { state: 'failed', reason: unknownReason }
    }
    switch (row.phase) {
      case 'done':
        return outcomeOf(row)
      case 'completing':
        return now - (row.claimedAt ?? row.createdAt) < CHATGPT_CLAIM_STALE_MS
          ? { state: 'waiting' }
          : { state: 'failed', reason: INTERRUPTED_REASON }
      case 'waiting': {
        if (now >= row.expiresAt) return { state: 'failed', reason: expiredReason }
        const said = notice ? await notice(row) : undefined
        return said === undefined ? { state: 'waiting' } : { state: 'waiting', notice: said }
      }
    }
  }

  /**
   * Complete an attempt from its callback. Throws {@link SignInRefused}, and
   * changes nothing, when the attempt is unknown, someone else's, expired,
   * already completed, or the `state` does not match. After that the attempt is
   * spent: a failure is its outcome.
   */
  async complete(i: {
    attemptId: string
    callback: ChatgptCallback
    actorUserId: UserId
    /** More rows of the claim, in its transaction (POD-8189: a paste cancels the listener). */
    alsoOnClaim?: () => Promise<void>
  }): Promise<ChatgptSignInStatus> {
    const attempts = this.deps.store.chatgptSignInAttempts
    const now = this.now()
    const row = await attempts.get(i.attemptId)
    if (!row || row.ownerUserId !== i.actorUserId || now >= row.deleteAt) {
      throw new SignInRefused(unknownReason)
    }
    if (now >= row.expiresAt) throw new SignInRefused(expiredReason)
    if (row.phase !== 'waiting') throw new SignInRefused(completedReason)
    if (!i.callback.state || !sameHash(signInStateHash(i.callback.state), row.stateHash)) {
      throw new SignInRefused(
        'That address belongs to another sign-in. Paste the address from the sign-in you just finished.',
      )
    }
    // The single completion, in any process: of two claims at once, one gets the row.
    const claimed = await this.deps.store.transact(async () => {
      const row = await attempts.claim(i.attemptId, now)
      if (row) await i.alsoOnClaim?.()
      return row
    })
    if (!claimed) throw new SignInRefused(completedReason)
    // Outside any transaction: the exchange calls OpenAI.
    let outcome: ChatgptSignInStatus
    try {
      outcome = await this.finish(await this.opened(claimed), i.callback)
    } catch (err) {
      outcome = { state: 'failed', reason: failureReason(err) }
    }
    if (!(await attempts.finish(claimed.id, JSON.stringify(outcome), this.now()))) {
      log.warn('a ChatGPT sign-in attempt was no longer completing when it finished', {
        attemptId: claimed.id,
      })
    }
    return outcome
  }

  /** A claimed row with its sealed secrets opened, for {@link finish}. */
  private async opened(row: ChatgptAttemptRow): Promise<Attempt> {
    if (!row.sealed) throw new Error('the claimed sign-in attempt has no sealed secrets')
    const vault = this.deps.store.vault
    // Another process may have created the vault's data key after this one booted.
    await vault.refreshForKey(row.sealed.keyId)
    const plaintext = vault.open(attemptBinding(row.id), row.sealed)
    let secrets: AttemptSecrets
    try {
      secrets = JSON.parse(plaintext.toString('utf8')) as AttemptSecrets
    } finally {
      plaintext.fill(0)
    }
    return {
      id: row.id,
      ownerUserId: row.ownerUserId,
      label: row.label ?? undefined,
      nonce: secrets.nonce,
      verifier: secrets.verifier,
      redirectUri: row.redirectUri,
      ...(row.returningJson ? { returning: JSON.parse(row.returningJson) as Returning } : {}),
    }
  }

  private async finish(attempt: Attempt, callback: ChatgptCallback): Promise<ChatgptSignInStatus> {
    if (callback.error) {
      return {
        state: 'failed',
        reason:
          callback.error === 'access_denied'
            ? 'The sign-in was cancelled in the browser. Nothing was stored.'
            : `OpenAI ended the sign-in (${callback.error}). Nothing was stored.`,
      }
    }
    let clientId: string
    if (attempt.returning) {
      if (callback.clientId && callback.clientId !== attempt.returning.clientId) {
        return {
          state: 'failed',
          reason:
            'OpenAI returned a different app registration than this credential’s. Nothing was changed.',
        }
      }
      clientId = attempt.returning.clientId
    } else {
      if (!callback.clientId || callback.clientId === DYNAMIC_CLIENT_ID) {
        return {
          state: 'failed',
          reason: 'OpenAI did not finish registering Podium for this account. Start again.',
        }
      }
      clientId = callback.clientId
    }
    if (!callback.code) {
      return { state: 'failed', reason: 'The address has no sign-in code. Start again.' }
    }
    const tokens = await exchangeCode(this.fetchImpl, {
      clientId,
      code: callback.code,
      verifier: attempt.verifier,
      redirectUri: attempt.redirectUri,
    })
    if (!tokens.idToken) {
      return { state: 'failed', reason: 'OpenAI answered without an ID token. Start again.' }
    }
    const identity = await verifyIdToken(this.fetchImpl, tokens.idToken, {
      clientId,
      nonce: attempt.nonce,
      now: this.now(),
    })
    const fingerprint = credentialFingerprint(
      CHATGPT_PLAN_TYPE,
      identity.subject,
      await this.deps.store.secrets.fingerprintKey(),
    )
    if (attempt.returning?.fingerprint && attempt.returning.fingerprint !== fingerprint) {
      return {
        state: 'failed',
        reason:
          'You signed in with a different ChatGPT account than this credential’s. Nothing was changed.',
      }
    }
    const scopes = tokens.scopes ?? callback.scope?.split(/\s+/).filter(Boolean) ?? []
    const planEnabled = scopes.includes(CHATGPT_PLAN_SCOPE)
    const savedAt = this.now()
    const set = (seq: number): ChatgptTokenSet => ({
      seq,
      clientId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      idToken: tokens.idToken as string,
      expiresAt: savedAt + tokens.expiresInSec * 1000,
      scopes,
      savedAt,
    })
    const store = this.deps.store
    const existing = attempt.returning
      ? await store.credentials.get(attempt.returning.credentialId)
      : await store.credentials.findByIdentity({
          ownerUserId: attempt.ownerUserId,
          type: CHATGPT_PLAN_TYPE,
          fingerprint,
        })
    const ident = { fingerprint, ...(identity.email ? { email: identity.email } : {}) }
    if (existing && existing.status !== 'revoked') {
      await this.replaceSecret(existing, set)
      await store.credentials.setIdentity(existing.id, { ...existing.identity, ...ident })
      if (planEnabled) {
        if (existing.status !== 'ok') await store.credentials.setStatus(existing.id, 'ok')
      } else {
        await store.credentials.setStatus(existing.id, 'attention', PLAN_NOT_ENABLED_REASON)
      }
      await store.credentials.markVerified(existing.id, new Date(savedAt).toISOString())
      await recordCredentialEvent(store, {
        kind: 'renew',
        credentialId: existing.id,
        actorUserId: attempt.ownerUserId,
        detail: 'signed in with ChatGPT again',
      })
      if (planEnabled) await this.deps.afterRenew?.(existing)
      return {
        state: 'signed-in',
        credentialId: existing.id,
        label: existing.label,
        ...(identity.email ? { email: identity.email } : {}),
        planEnabled,
        updated: true,
      }
    }
    const id = newCredentialId()
    const label = attempt.label ?? (identity.email ? `ChatGPT (${identity.email})` : 'ChatGPT plan')
    const plaintext = Buffer.from(JSON.stringify(set(1)), 'utf8')
    try {
      const sealed = await store.vault.seal(
        { credentialId: id, type: CHATGPT_PLAN_TYPE, version: 1 },
        plaintext,
      )
      await store.credentials.insertWithSecret(
        { id, ownerUserId: attempt.ownerUserId, label, type: CHATGPT_PLAN_TYPE, identity: ident },
        sealed,
      )
    } finally {
      plaintext.fill(0)
    }
    await store.credentials.markVerified(id, new Date(savedAt).toISOString())
    if (!planEnabled) await store.credentials.markAttention(id, PLAN_NOT_ENABLED_REASON)
    await recordCredentialEvent(store, {
      kind: 'add',
      credentialId: id,
      actorUserId: attempt.ownerUserId,
      detail: CHATGPT_PLAN_TYPE,
    })
    return {
      state: 'signed-in',
      credentialId: id,
      label,
      ...(identity.email ? { email: identity.email } : {}),
      planEnabled,
      updated: false,
    }
  }

  /** Seal the new set as the next version; a concurrent renewal is simply overtaken. */
  private async replaceSecret(
    record: CredentialRecord,
    set: (seq: number) => ChatgptTokenSet,
  ): Promise<void> {
    for (let tries = 0; tries < 3; tries++) {
      const version = (await this.deps.store.credentials.latestSecret(record.id))?.version ?? 0
      const stored = await sealCredentialSecret(
        this.deps.store,
        record,
        JSON.stringify(set(version + 1)),
        version,
      )
      if (stored !== 'conflict') return
    }
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The credential kept changing while it was being signed in again.',
    })
  }

  /** The stored client id, retained ID token and account of a credential to sign in again. */
  private async returningOf(credentialId: CredentialId): Promise<{
    attempt: Returning
    idToken: string | undefined
  }> {
    const record = await this.deps.store.credentials.get(asCredentialId(credentialId))
    if (!record || record.status === 'revoked' || record.type !== CHATGPT_PLAN_TYPE) {
      throw new SignInRefused('This credential is not a ChatGPT sign-in.')
    }
    try {
      return await withSecret(this.deps.store, record.id, async (secret) => {
        const set = parseTokenSet(secret)
        return {
          attempt: {
            credentialId: record.id,
            clientId: set.clientId,
            fingerprint: record.identity.fingerprint,
          },
          idToken: set.idToken,
        }
      })
    } catch {
      // The tokens are gone (vault reset): a new registration for the same account.
      throw new SignInRefused(
        'This sign-in’s stored registration cannot be read. Add the ChatGPT plan again.',
      )
    }
  }
}

const unknownReason = 'This sign-in is not known any more. Start again.'
const expiredReason = 'This sign-in started more than ten minutes ago. Start again.'
const completedReason = 'This sign-in was completed already.'
/** A claimed attempt whose process stopped before it recorded the outcome. */
export const INTERRUPTED_REASON =
  'This sign-in was interrupted before it finished. Check your credentials: if the ChatGPT plan is not there, start again.'

/** Compare two SHA-256 hex digests in constant time. */
function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function outcomeOf(row: ChatgptAttemptRow): ChatgptSignInStatus {
  if (!row.outcomeJson) return { state: 'failed', reason: INTERRUPTED_REASON }
  return JSON.parse(row.outcomeJson) as ChatgptSignInStatus
}

function failureReason(err: unknown): string {
  if (err instanceof IdTokenError) return `${err.message} Nothing was stored.`
  if (err instanceof OpenAiTokenError) {
    return err.code === 'invalid_grant'
      ? 'OpenAI no longer accepts this sign-in code. Start again.'
      : `${err.message} Nothing was stored; start again.`
  }
  return 'The sign-in could not be finished. Nothing was stored; start again.'
}
