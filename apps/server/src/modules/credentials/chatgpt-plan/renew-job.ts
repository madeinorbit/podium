/**
 * THE RENEWAL OF A CHATGPT SIGN-IN, AS A BACKGROUND JOB (POD-8106).
 *
 * OpenAI replaces the refresh token on every renewal, so two renewal calls with one refresh
 * token must not run at once: the loser can be refused as "reused", which by our own rules means
 * the sign-in is gone. The call lives here, in a job keyed by the credential id: the job's hold
 * is the claim, so at most one renewal call per sign-in is in flight in any server process. A
 * caller never calls OpenAI; it schedules this job due now and waits for the stored token set to
 * change (`keeper.ts`).
 *
 * THE HANDLER, safe to run twice:
 *  1. Read the stored set. Gone, removed or unreadable: done (the caller's own read says so).
 *  2. Enough time left for the payload's `minLeftMs`: done (another run renewed already).
 *  3. Check `ctx.signal` before every send; never pass it to the call. A call that was sent is
 *     awaited to its own timeout and its answer saved: an aborted call is not un-sent, and the
 *     signal also fires on every orderly stop.
 *  4. Success: save with the version check (`sealCredentialSecret(…, set.seq)`); a conflict means
 *     a newer set is stored, which is fine. Done.
 *  5. A final error: read the stored version again inside the write transaction. Moved: another
 *     call renewed in between, so the refusal was ours alone; nothing is marked. Unchanged: mark
 *     the credential as needing attention, with its credential event and one inbox notice.
 *  6. A passing error after the last retry: throw, so the row backs off and runs again, three
 *     times at most; then it is dropped and the next caller schedules it afresh.
 *
 * HELD, WITH A 15 s HOLD. The run waits on the network (about 35 s at most with its retries), so
 * it runs in the held pool and never waits behind ordinary jobs. The runner renews the hold
 * while the run lives, so the hold only covers a dead holder, and it is shorter than a caller's
 * 20 s wait, so a dead holder is replaced while the caller still waits. A renewal therefore needs
 * a living background worker, which must open the vault with the same outside key file as the
 * api and machine processes.
 *
 * WHAT A CRASH DOES:
 * - The holder dies before the call: the hold ends after 15 s; the next claim calls. A waiting
 *   caller is served by the next holder within about 15 s, inside its 20 s wait.
 * - An orderly worker stop (deploy, restart) does not abort a sent call: the run awaits the answer
 *   and saves it with the version check; only its finish may be refused. A stop between two
 *   retries sends nothing more. The stop waits only 5 s (the worker's stop bound) and OpenAI may
 *   take 20 s: an answer later than that is lost as in the crash below. `keepHoldAtStop` leaves
 *   the row held then, so it too is retried only after the 15 s hold, by one holder, once.
 * - The holder dies after OpenAI answered and before the save: the new refresh token is lost. The
 *   next holder calls with the old one; OpenAI may refuse it, and then the person must sign in
 *   again. This window cannot be closed from our side.
 * - No worker runs: no renewal. A caller with a usable token gets it; one with a spent token gets
 *   `RenewalUnavailable` after 20 s naming the background worker, and the server logs an error.
 *   The first worker that starts runs the due job.
 * - A restart of every process: the job row and the stored set are all there is.
 *
 * GUARANTEED: one call in flight per sign-in. NOT GUARANTEED: exactly one call ever; a repeat
 * after a crash costs one more call with a refresh token OpenAI may already have replaced.
 */

import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asCredentialId, type CredentialId } from '@podium/model'
import { composedLedgerOf } from '../../../ledger-composition'
import type { SessionStore } from '../../../store'
import { type JobKinds, type JobRunContext, jobKinds } from '../../jobs/kinds'
import { recordCredentialEvent } from '../events'
import { attentionNoticeKey, cleanReason } from '../health'
import { sealCredentialSecret, withSecret } from '../vault'
import { CHATGPT_PLAN_TYPE } from './authorize'
import {
  type ChatgptTokenSet,
  type FetchLike,
  isFinalRefreshError,
  OpenAiTokenError,
  parseTokenSet,
  refreshTokens,
  type TokenAnswer,
} from './openai'
import { CHATGPT_RENEW, type ChatgptRenewPayload } from './renew-refs'

export { CHATGPT_RENEW } from './renew-refs'

const log = createLogger('server:chatgpt-plan')

/** A passing renewal failure is retried after these pauses, inside one run. */
export const RENEW_RETRY_DELAYS_MS: readonly number[] = [1_000, 4_000]
/** The hold: covers a dead holder only, and ends before a waiting caller gives up. */
export const CHATGPT_RENEW_HOLD_MS = 15_000

export interface ChatgptRenewDeps {
  /** OpenAI's token endpoint; tests pass a fake. Default: the global `fetch`. */
  readonly fetch?: FetchLike
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly retryDelaysMs?: readonly number[]
}

/** The text a refused renewal leaves on the credential and in its notice. */
export const rejectedReason = (code: string | undefined): string =>
  `OpenAI no longer accepts this ChatGPT sign-in${code ? ` (${code})` : ''}. Sign in with ChatGPT again.`

/** How the call ended. */
type Called =
  | { readonly renewed: TokenAnswer }
  | { readonly final: unknown }
  | { readonly passing: unknown }
  | { readonly stopped: true }

/** The stored set, or `undefined` when there is none to renew (gone, removed, unreadable). */
async function storedSet(
  store: SessionStore,
  credentialId: CredentialId,
): Promise<ChatgptTokenSet | undefined> {
  try {
    return await withSecret(store, credentialId, async (secret) =>
      parseTokenSet(secret.toString('utf8')),
    )
  } catch {
    return undefined
  }
}

export function defineChatgptRenewJob(registry: JobKinds = jobKinds, deps: ChatgptRenewDeps = {}) {
  const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const delays = deps.retryDelaysMs ?? RENEW_RETRY_DELAYS_MS

  /** The call with its in-run retries. The signal is checked before each send, never passed. */
  async function call(signal: AbortSignal, set: ChatgptTokenSet): Promise<Called> {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) return { stopped: true }
      try {
        return {
          renewed: await refreshTokens(fetchImpl, {
            clientId: set.clientId,
            refreshToken: set.refreshToken,
          }),
        }
      } catch (err) {
        if (isFinalRefreshError(err)) return { final: err }
        const pause = delays[attempt]
        if (pause === undefined) return { passing: err }
        await sleep(pause)
      }
    }
  }

  /** Mark the credential rejected, unless another call stored a newer set meanwhile. */
  async function markRejected(
    ctx: JobRunContext<ChatgptRenewPayload>,
    store: SessionStore,
    credentialId: CredentialId,
    usedSeq: number,
    err: unknown,
  ): Promise<void> {
    const reason = cleanReason(
      rejectedReason(err instanceof OpenAiTokenError ? (err.code ?? err.error) : undefined),
    )
    await ctx.commit(async () => {
      // Read under the workspace write lock: a save of a newer set cannot pass this judgement.
      const latest = await store.credentials.latestSecret(credentialId)
      if ((latest?.version ?? 0) !== usedSeq) {
        log.info('a ChatGPT renewal was refused after another call renewed; nothing marked', {
          credentialId,
        })
        return
      }
      const record = await store.credentials.get(credentialId)
      if (!record || record.status === 'revoked') return
      const writer = composedLedgerOf(store)?.writes.system('credentials.chatgpt-renew')
      if (!writer) throw new Error('the ChatGPT renewal requires its Ledger composition')
      await writer.commit({
        write: async () => {
          if (!(await store.credentials.markAttention(credentialId, reason))) return
          await recordCredentialEvent(store, {
            kind: 'attention',
            credentialId,
            actorUserId: record.ownerUserId,
            detail: reason,
          })
          // The notice repository's write funnel also schedules durable push delivery.
          await store.notices.open({
            id: `ntc_${randomUUID()}`,
            recipientUserId: record.ownerUserId,
            kind: 'credential-attention',
            subjectKind: 'credential',
            subjectId: credentialId,
            title: `${record.label} needs attention`,
            body: `${reason} Renew it, or switch its sessions to another credential.`,
            dedupeKey: attentionNoticeKey(credentialId),
            createdAt: new Date(now()).toISOString(),
          })
        },
      })
    }, 'done')
  }

  return registry.define({
    ...CHATGPT_RENEW,
    maxItems: 1,
    held: true,
    keepHoldAtStop: true,
    holdMs: CHATGPT_RENEW_HOLD_MS,
    retry: { limit: 3 },
    atLimit: 'drop',
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error('a ChatGPT renewal requires a workspace')
      const credentialId = asCredentialId(ctx.key)
      const set = await storedSet(store, credentialId)
      if (!set) return 'done'
      if (set.expiresAt - now() >= ctx.payload.minLeftMs) return 'done'
      const called = await call(ctx.signal, set)
      if ('stopped' in called) {
        // Nothing was sent; the runner hands the row back and the next holder calls.
        return 'done'
      }
      if ('final' in called) {
        await markRejected(ctx, store, credentialId, set.seq, called.final)
        return undefined
      }
      if ('passing' in called) {
        const reason =
          called.passing instanceof Error ? called.passing.message : String(called.passing)
        log.warn('ChatGPT sign-in renewal failed for a passing reason', { credentialId, reason })
        throw new Error(`OpenAI could not renew the ChatGPT sign-in: ${reason}`)
      }
      const answer = called.renewed
      const savedAt = now()
      const next: ChatgptTokenSet = {
        seq: set.seq + 1,
        clientId: set.clientId,
        accessToken: answer.accessToken,
        refreshToken: answer.refreshToken,
        idToken: answer.idToken ?? set.idToken,
        expiresAt: savedAt + answer.expiresInSec * 1000,
        scopes: answer.scopes ?? set.scopes,
        savedAt,
      }
      // Saved even when the signal fired meanwhile: the answer holds the only valid refresh
      // token. A conflict means a newer set is stored, which is as good.
      await sealCredentialSecret(
        store,
        { id: credentialId, type: CHATGPT_PLAN_TYPE },
        JSON.stringify(next),
        set.seq,
      )
      return 'done'
    },
  })
}

export const CHATGPT_RENEW_JOB = defineChatgptRenewJob()
