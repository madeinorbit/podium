/**
 * THE CHATGPT RENEWAL'S STEPS INSIDE A CORE PROCESS (POD-8106), for `effect-once-scenarios.ts`.
 * The effect is a renewal call to OpenAI's token endpoint, counted from the fake's saved requests
 * (`servedOpenAi` of `chatgpt-renewal.core-process.bun.test.ts`, reached at the origin `core-test-openai-api.ts` reads). The trigger asks
 * the process's composed keeper for a Codex session's token, as a session start does; a process
 * with the `api` role schedules the renewal job and waits on rows, and the job runs in a worker.
 *
 * The other scenarios are a test's controls on the same sign-in: read its state, spend its token
 * again, give it a still-usable token, mark it, or schedule its renewal without waiting.
 */

import { asCredentialId, asUserId, type CredentialId } from '@podium/model'
import type { SessionRegistry } from '../live/relay'
import { CHATGPT_PLAN_TYPE } from '../modules/credentials/chatgpt-plan/authorize'
import { FAKE_CLIENT_ID } from '../modules/credentials/chatgpt-plan/fake-openai'
import { type ChatgptTokenSet, parseTokenSet } from '../modules/credentials/chatgpt-plan/openai'
import { CHATGPT_RENEW } from '../modules/credentials/chatgpt-plan/renew-refs'
import { SESSION_TOKEN_MIN_LEFT_MS } from '../modules/credentials/chatgpt-plan/session-renewal'
import { sealCredentialSecret, withSecret } from '../modules/credentials/vault'
import { scheduleJob } from '../modules/jobs/schedule'
import type { EffectOnceScenario } from './effect-once-scenarios'

/** The one sign-in of these scenarios. */
export const RENEW_CREDENTIAL: CredentialId = asCredentialId('cred_effect_once_chatgpt')
/** The fake's path that answers how many renewal requests it received. */
export const SERVED_REFRESH_COUNT_PATH = '/test/refresh-requests'

/** What the trigger answers: the token, and how long the caller waited (schedule to token). */
export interface RenewTriggerAnswer {
  readonly token: string
  readonly expiresAt: number
  readonly waitedMs: number
}

/** What the `state` control reads. */
export interface RenewState {
  readonly seq: number
  readonly refreshToken: string
  readonly expiresAt: number
  readonly status: string
  readonly row: { holder: string | null; attempt: number; dueAt: number | null } | null
}

const MIN = 60_000

function tokenSet(seq: number, leftMs: number, refresh: string): ChatgptTokenSet {
  return {
    seq,
    clientId: FAKE_CLIENT_ID,
    accessToken: `FAKE-access-token-seeded-${seq}`,
    refreshToken: refresh,
    idToken: 'FAKE.id.token',
    expiresAt: Date.now() + leftMs,
    scopes: ['chatgpt.tokens.use.direct'],
    savedAt: Date.now(),
  }
}

async function stored(registry: SessionRegistry): Promise<ChatgptTokenSet> {
  return await withSecret(registry.sessionStore, RENEW_CREDENTIAL, async (secret) =>
    parseTokenSet(secret.toString('utf8')),
  )
}

/** Store the next set, `leftMs` from now, keeping the refresh token; clear any attention mark. */
async function storeNext(registry: SessionRegistry, leftMs: number): Promise<number> {
  const store = registry.sessionStore
  const current = await stored(registry)
  const next = tokenSet(current.seq + 1, leftMs, current.refreshToken)
  const saved = await sealCredentialSecret(
    store,
    { id: RENEW_CREDENTIAL, type: CHATGPT_PLAN_TYPE },
    JSON.stringify(next),
    current.seq,
  )
  if (saved === 'conflict') throw new Error('the next token set lost its version check')
  await store.credentials.setStatus(RENEW_CREDENTIAL, 'ok')
  return saved
}

const noSeed = async () => {}
const noCount = async () => 0

export const CHATGPT_RENEW_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  /**
   * ONE RENEWAL CALL (POD-8106): two callers whose sign-in has three minutes left ask for a
   * session token at the same moment, one per process. One call reaches OpenAI; both get its
   * token.
   */
  'credentials.chatgpt-renew': {
    seed: async (registry) => {
      const store = registry.sessionStore
      const owner = await store.users.earliestAdmin()
      if (!owner) throw new Error('the renewal fixture needs an administrator')
      const set = tokenSet(1, 3 * MIN, 'FAKE-refresh-token-seeded')
      const sealed = await store.vault.seal(
        { credentialId: RENEW_CREDENTIAL, type: CHATGPT_PLAN_TYPE, version: 1 },
        Buffer.from(JSON.stringify(set)),
      )
      await store.credentials.insertWithSecret(
        {
          id: RENEW_CREDENTIAL,
          ownerUserId: asUserId(owner.id),
          label: 'ChatGPT (effect once)',
          type: CHATGPT_PLAN_TYPE,
        },
        sealed,
      )
    },
    trigger: async (registry): Promise<RenewTriggerAnswer> => {
      const started = performance.now()
      const issued = await registry.live.chatgptPlan.keeper.issue(RENEW_CREDENTIAL, {
        minLeftMs: SESSION_TOKEN_MIN_LEFT_MS,
      })
      return { ...issued, waitedMs: Math.round(performance.now() - started) }
    },
    count: async () => {
      const origin = process.env.PODIUM_CORE_TEST_OPENAI_API
      if (!origin) throw new Error('the renewal scenario needs PODIUM_CORE_TEST_OPENAI_API')
      return Number(await (await fetch(`${origin}${SERVED_REFRESH_COUNT_PATH}`)).text())
    },
  },
  'credentials.chatgpt-renew.state': {
    seed: noSeed,
    trigger: async (registry): Promise<RenewState> => {
      const store = registry.sessionStore
      const set = await stored(registry)
      const row = await store.database.jobs.get(
        store.workspaceId,
        CHATGPT_RENEW.kind,
        RENEW_CREDENTIAL,
      )
      return {
        seq: set.seq,
        refreshToken: set.refreshToken,
        expiresAt: set.expiresAt,
        status: (await store.credentials.get(RENEW_CREDENTIAL))?.status ?? 'gone',
        row: row ? { holder: row.holder, attempt: row.attempt, dueAt: row.dueAt } : null,
      }
    },
    count: noCount,
  },
  /** The token is nearly spent again (10 s left): the next session start must renew. */
  'credentials.chatgpt-renew.respend': {
    seed: noSeed,
    trigger: async (registry) => await storeNext(registry, 10_000),
    count: noCount,
  },
  /** Four minutes left: short of a session's margin, still usable. */
  'credentials.chatgpt-renew.usable': {
    seed: noSeed,
    trigger: async (registry) => await storeNext(registry, 4 * MIN),
    count: noCount,
  },
  'credentials.chatgpt-renew.mark': {
    seed: noSeed,
    trigger: async (registry) =>
      await registry.sessionStore.credentials.markAttention(RENEW_CREDENTIAL, 'Marked by a test.'),
    count: noCount,
  },
  /** Schedule the renewal due now, as a caller does, without waiting for it. */
  'credentials.chatgpt-renew.schedule': {
    seed: noSeed,
    trigger: async (registry) => {
      const store = registry.sessionStore
      await scheduleJob(store.database, CHATGPT_RENEW, {
        workspaceId: store.workspaceId,
        key: RENEW_CREDENTIAL,
        payload: { minLeftMs: SESSION_TOKEN_MIN_LEFT_MS },
      })
    },
    count: noCount,
  },
}
