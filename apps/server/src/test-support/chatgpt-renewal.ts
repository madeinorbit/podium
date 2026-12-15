/**
 * A CHATGPT SIGN-IN AND ITS RENEWAL JOB IN ONE TEST PROCESS (POD-8106): a real store and vault,
 * OpenAI as the fake of `fake-openai.ts`, the renewal kind in a registry of the test's own, and a
 * keeper whose wait listens to the store's real local refresh (the `credential` wake-up) and whose
 * 20 s bound is the test's clock. The bound steps the clock {@link BOUND_STEP_MS} at a time; with
 * `worker: 'inline'` each step runs the renewal row when it is due and not held, as a background
 * worker would, and then lets the wake-up reach the keeper before the next step. With
 * `worker: 'none'` nothing runs it.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asUserId,
  type CredentialId,
  firstAdminMemberId,
  primeFirstAdminMember,
  type UserId,
} from '@podium/model'
import { CHATGPT_PLAN_TYPE } from '../modules/credentials/chatgpt-plan/authorize'
import { FAKE_CLIENT_ID, fakeOpenAi } from '../modules/credentials/chatgpt-plan/fake-openai'
import {
  ChatgptPlanKeeper,
  type ChatgptPlanKeeperDeps,
} from '../modules/credentials/chatgpt-plan/keeper'
import { type ChatgptTokenSet, parseTokenSet } from '../modules/credentials/chatgpt-plan/openai'
import { defineChatgptRenewJob } from '../modules/credentials/chatgpt-plan/renew-job'
import { CHATGPT_RENEW } from '../modules/credentials/chatgpt-plan/renew-refs'
import { withSecret } from '../modules/credentials/vault'
import { createJobKinds } from '../modules/jobs/kinds'
import { localRefreshOf } from '../modules/local-refresh'
import type { SessionStore } from '../store'
import { newCredentialId } from '../store/credentials'
import { memberFacts } from '../store/fixtures/test-support'
import { runJobNow } from './jobs'
import { openTestStore } from './open-test-store'
import { testRecordWritingStores } from './record-writing-stores'

export const RENEWAL_OWNER: UserId = asUserId('user:keeper-owner')
export const RENEWAL_T0 = Date.parse('2026-11-16T12:00:00Z')
/** How far the fake bound moves the clock per step. Not a read interval: the keeper reads on wake-ups. */
export const BOUND_STEP_MS = 250

export interface ChatgptRenewalFixtureOptions {
  /** Who runs the renewal row during the keeper's wait. Default `inline`. */
  readonly worker?: 'inline' | 'none'
}

/** Open a store with a signed-in owner; close it with `fixture.store.close()`. */
export async function chatgptRenewalFixture(options: ChatgptRenewalFixtureOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chatgpt-renewal-'))
  const store: SessionStore = await openTestStore(join(dir, 'podium.db'), undefined, {
    vaultKeyFile: join(dir, 'vault.key'),
    changeCapture: 'whenLogAttaches',
  })
  primeFirstAdminMember(await firstAdminMemberId(store))
  await memberFacts(store).create(
    {
      id: RENEWAL_OWNER,
      displayName: RENEWAL_OWNER,
      role: 'member',
      createdAt: new Date(RENEWAL_T0).toISOString(),
      disabledAt: null,
    },
    'not-a-real-hash',
  )
  let now = RENEWAL_T0
  const clock = () => now
  // The job writes its attention mark, audit and notice through the workspace's composition.
  await testRecordWritingStores(store.database, {
    now: clock,
    effectExecutors: { get: () => undefined },
  }).store(store.workspaceId)
  const openai = fakeOpenAi({ now: clock })
  /** The pauses the job's in-run retries asked for. */
  const retryPauses: number[] = []
  const kinds = createJobKinds()
  const kind = defineChatgptRenewJob(kinds, {
    fetch: openai.fetch,
    now: clock,
    sleep: async (ms) => {
      retryPauses.push(ms)
    },
  })
  const worker: {
    mode: 'inline' | 'none'
    runs: number
    /** Runs at every step of the keeper's bound, before the worker. */
    onStep?: (() => Promise<void>) | undefined
  } = { mode: options.worker ?? 'inline', runs: 0 }
  const target = (id: CredentialId) => ({
    kind: CHATGPT_RENEW.kind,
    workspace: store.workspaceId,
    key: id,
  })
  const row = async (id: CredentialId) =>
    await store.database.jobs.get(store.workspaceId, CHATGPT_RENEW.kind, id)
  /** Run the credential's renewal row once if it exists and nobody holds it. */
  const runRenewal = async (id: CredentialId) => {
    const existing = await row(id)
    if (!existing || existing.holder !== null) return undefined
    worker.runs++
    return await runJobNow(store.database, kinds, target(id))
  }
  /** The clock steps of the keeper's bound, in order. */
  const waitSteps: number[] = []
  // The credential ids published and not yet back through the hub: on Postgres a wake-up is a
  // NOTIFY that arrives later than its send settles.
  const inFlight = new Set<string>()
  const wakeUps = store.database.wakeUps
  const publishCredentials = wakeUps.publishCredentials.bind(wakeUps)
  wakeUps.publishCredentials = (workspaceId, ids) => {
    for (const id of ids) inFlight.add(id)
    publishCredentials(workspaceId, ids)
  }
  wakeUps.subscribeCredentials(store.workspaceId, (ids) => {
    for (const id of ids ?? []) inFlight.delete(id)
  })
  // The keeper's credential reads in flight: on Postgres each is a round trip, and the clock must
  // not step on while a woken keeper still reads.
  let reading = 0
  const credentials = store.credentials
  const get = credentials.get.bind(credentials)
  const latestSecret = credentials.latestSecret.bind(credentials)
  credentials.get = async (id) => {
    reading++
    try {
      return await get(id)
    } finally {
      reading--
    }
  }
  credentials.latestSecret = async (id) => {
    reading++
    try {
      return await latestSecret(id)
    } finally {
      reading--
    }
  }
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
  /** Let a committed write's wake-up reach the keeper, and the keeper read. */
  const settle = async () => {
    await wakeUps.settled()
    const deadline = Date.now() + 5_000
    while (inFlight.size > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2))
    }
    await localRefreshOf(store).settled()
    // Idle: no read in flight across two turns (a read's next one starts within a turn).
    let idleTurns = 0
    while (idleTurns < 2 && Date.now() < deadline) {
      await turn()
      idleTurns = reading === 0 ? idleTurns + 1 : 0
    }
  }
  let waitingFor: CredentialId | undefined
  /** A keeper over the fixture's store, clock and worker; `extra` overrides its dependencies. */
  const newKeeper = (extra: Partial<ChatgptPlanKeeperDeps> = {}) =>
    new ChatgptPlanKeeper({
      store,
      fetch: openai.fetch,
      now: clock,
      bound: async (ms, signal) => {
        let waited = 0
        await settle()
        while (waited < ms && !signal.aborted) {
          const step = Math.min(BOUND_STEP_MS, ms - waited)
          waited += step
          now += step
          waitSteps.push(step)
          await worker.onStep?.()
          if (worker.mode === 'inline' && waitingFor) await runRenewal(waitingFor)
          await settle()
        }
      },
      ...extra,
    })
  const keeper = newKeeper()
  /** A signed-in credential whose access token expires `leftMs` from now. */
  const signedIn = async (leftMs: number, into: SessionStore = store): Promise<CredentialId> => {
    const id = newCredentialId()
    const set: ChatgptTokenSet = {
      seq: 1,
      clientId: FAKE_CLIENT_ID,
      accessToken: 'FAKE-access-token-original',
      refreshToken: 'FAKE-refresh-token-original',
      idToken: 'FAKE.id.token',
      expiresAt: now + leftMs,
      scopes: ['chatgpt.tokens.use.direct'],
      savedAt: now,
    }
    const sealed = await into.vault.seal(
      { credentialId: id, type: CHATGPT_PLAN_TYPE, version: 1 },
      Buffer.from(JSON.stringify(set)),
    )
    await into.credentials.insertWithSecret(
      { id, ownerUserId: RENEWAL_OWNER, label: 'ChatGPT', type: CHATGPT_PLAN_TYPE },
      sealed,
    )
    waitingFor = id
    return id
  }
  const stored = async (id: CredentialId) =>
    await withSecret(store, id, async (secret) => parseTokenSet(secret.toString('utf8')))
  return {
    store,
    openai,
    kinds,
    kind,
    keeper,
    newKeeper,
    worker,
    retryPauses,
    waitSteps,
    signedIn,
    stored,
    row,
    target,
    runRenewal,
    now: clock,
    advance: (ms: number) => {
      now += ms
    },
    /** The credential whose renewal the inline worker runs during the keeper's wait. */
    waitFor: (id: CredentialId) => {
      waitingFor = id
    },
  }
}

export type ChatgptRenewalFixture = Awaited<ReturnType<typeof chatgptRenewalFixture>>
