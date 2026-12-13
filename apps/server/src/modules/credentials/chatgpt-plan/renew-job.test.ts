/**
 * THE RENEWAL JOB'S HANDLER (POD-8106): its six branches, run directly with a context the test
 * controls (the signal, the commit), and through the job runner for the retry limit. A real store
 * and vault; OpenAI is the fake of `fake-openai.ts`. Every token is obviously fake.
 */

import { asUserId, type CredentialId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type ChatgptRenewalFixture,
  chatgptRenewalFixture,
  RENEWAL_OWNER,
} from '../../../test-support/chatgpt-renewal'
import { runJobNow } from '../../../test-support/jobs'
import { openWorkspaceStores } from '../../../test-support/workspace-stores'
import type { JobOutcome, JobRunContext } from '../../jobs/kinds'
import { createJobKinds } from '../../jobs/kinds'
import { JobRunner } from '../../jobs/runner'
import { sealCredentialSecret } from '../vault'
import { CHATGPT_PLAN_TYPE } from './authorize'
import { FAKE_CLIENT_ID, fakeOpenAi } from './fake-openai'
import { ChatgptPlanKeeper } from './keeper'
import { type ChatgptTokenSet, FINAL_REFRESH_ERRORS } from './openai'
import { CHATGPT_RENEW_HOLD_MS, defineChatgptRenewJob, RENEW_RETRY_DELAYS_MS } from './renew-job'
import type { ChatgptRenewPayload } from './renew-refs'
import { CHATGPT_RENEW } from './renew-refs'

const MIN = 60_000

let fixture: ChatgptRenewalFixture | undefined
afterEach(async () => {
  await fixture?.store.close()
  fixture = undefined
})

async function setup() {
  fixture = await chatgptRenewalFixture({ worker: 'none' })
  return fixture
}

/** Run the handler once, as the runner would, with a signal and a commit the test controls. */
async function runHandler(
  f: ChatgptRenewalFixture,
  id: CredentialId,
  i: { minLeftMs?: number; abort?: AbortController } = {},
) {
  const abort = i.abort ?? new AbortController()
  let committed: JobOutcome | undefined
  const ctx: JobRunContext<ChatgptRenewPayload> = {
    kind: f.kind.kind,
    key: id,
    workspaceId: f.store.workspaceId,
    store: f.store,
    database: f.store.database,
    machine: undefined,
    services: undefined,
    machineQueries: undefined,
    identity: undefined,
    payload: { minLeftMs: i.minLeftMs ?? 5 * MIN },
    attempt: 1,
    maxItems: 1,
    signal: abort.signal,
    checkpoint: async (write) => await f.store.transact(write),
    commit: async (write, how) => {
      await f.store.transact(async () => {
        const value = await write()
        committed = typeof how === 'function' ? how(value) : how
      })
      return undefined
    },
  }
  const returned = await f.kind.run(ctx)
  return returned ?? committed
}

/** Store `seq` 2 as another renewer would, while this run waits for OpenAI. */
async function storeWinner(f: ChatgptRenewalFixture, id: CredentialId): Promise<void> {
  const winner: ChatgptTokenSet = {
    ...(await f.stored(id)),
    seq: 2,
    accessToken: 'FAKE-access-token-winner',
    refreshToken: 'FAKE-refresh-token-winner',
    expiresAt: f.now() + 3600_000,
  }
  expect(
    await sealCredentialSecret(f.store, { id, type: CHATGPT_PLAN_TYPE }, JSON.stringify(winner), 1),
  ).toBe(2)
}

const reused = () => Response.json({ error: 'refresh_token_reused' }, { status: 400 })
const unavailable = () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 })

describe('the ChatGPT renewal job', () => {
  it('is held, with a hold shorter than a caller’s wait, and drops at three failures', async () => {
    const { kind } = await setup()
    expect(kind).toMatchObject({
      kind: 'credentials.chatgpt-renew',
      lane: 'worker',
      held: true,
      keepHoldAtStop: true,
      holdMs: CHATGPT_RENEW_HOLD_MS,
      maxItems: 1,
      atLimit: 'drop',
      retry: { limit: 3 },
    })
    expect(CHATGPT_RENEW_HOLD_MS).toBe(15_000)
  })

  it('1. a credential that is gone, removed or unreadable: done, no call', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    await f.store.credentials.remove(id)
    expect(await runHandler(f, id)).toBe('done')
    expect(await runHandler(f, 'cred_never_was' as CredentialId)).toBe('done')
    expect(f.openai.state.tokenForms).toHaveLength(0)
  })

  it('2. enough time left for the payload: done, no call (another run renewed)', async () => {
    const f = await setup()
    const id = await f.signedIn(30 * MIN)
    expect(await runHandler(f, id, { minLeftMs: 5 * MIN })).toBe('done')
    expect(f.openai.state.tokenForms).toHaveLength(0)
  })

  it('3. a signal that fired before the send: nothing is sent', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    const abort = new AbortController()
    abort.abort(new Error('the process is stopping'))
    expect(await runHandler(f, id, { abort })).toBe('done')
    expect(f.openai.state.tokenForms).toHaveLength(0)
    expect((await f.stored(id)).seq).toBe(1)
  })

  it('3. a signal that fires while the call is out: the answer is awaited and saved', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    const abort = new AbortController()
    f.openai.state.beforeTokenAnswer = async () => {
      abort.abort(new Error('the process is stopping'))
    }
    expect(await runHandler(f, id, { abort })).toBe('done')
    expect(f.openai.state.tokenForms).toHaveLength(1)
    expect(await f.stored(id)).toMatchObject({
      seq: 2,
      accessToken: 'FAKE-access-token-1',
      refreshToken: 'FAKE-refresh-token-1',
    })
  })

  it('3. a signal that fires between two retries: no further send', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    const abort = new AbortController()
    f.openai.state.tokenQueue.push(async () => {
      abort.abort(new Error('the process is stopping'))
      return unavailable()
    })
    expect(await runHandler(f, id, { abort })).toBe('done')
    expect(f.openai.state.tokenForms).toHaveLength(1)
    expect((await f.stored(id)).seq).toBe(1)
  })

  it('4. success: the next set is saved with the version check', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    expect(await runHandler(f, id)).toBe('done')
    const form = f.openai.state.tokenForms[0]
    expect(form?.get('grant_type')).toBe('refresh_token')
    expect(form?.get('refresh_token')).toBe('FAKE-refresh-token-original')
    expect(await f.stored(id)).toMatchObject({
      seq: 2,
      refreshToken: 'FAKE-refresh-token-1',
      expiresAt: f.now() + 3600_000,
    })
    expect((await f.store.credentials.latestSecret(id))?.version).toBe(2)
  })

  it('4. a save that loses the version check keeps the newer set and finishes', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    f.openai.state.beforeTokenAnswer = async () => {
      f.openai.state.beforeTokenAnswer = undefined
      await storeWinner(f, id)
    }
    expect(await runHandler(f, id)).toBe('done')
    expect(await f.stored(id)).toMatchObject({ seq: 2, refreshToken: 'FAKE-refresh-token-winner' })
  })

  it('5. refused as reused after another call renewed: nothing is marked', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    f.openai.state.tokenQueue.push(async () => {
      await storeWinner(f, id)
      return reused()
    })
    expect(await runHandler(f, id)).toBe('done')
    expect(await f.store.credentials.get(id)).toMatchObject({ status: 'ok' })
    expect(await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })).toHaveLength(0)
    expect((await f.stored(id)).refreshToken).toBe('FAKE-refresh-token-winner')
  })

  it.each([
    ...FINAL_REFRESH_ERRORS,
  ])('5. %s with the version unchanged: marked once, with its event and one notice', async (code) => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    const answer = () =>
      Response.json({ error: code }, { status: code === 'invalid_client' ? 401 : 400 })
    f.openai.state.tokenQueue.push(answer, answer)
    expect(await runHandler(f, id)).toBe('done')
    const record = await f.store.credentials.get(id)
    expect(record?.status).toBe('attention')
    expect(record?.statusReason).toBe(
      `OpenAI no longer accepts this ChatGPT sign-in (${code}). Sign in with ChatGPT again.`,
    )
    expect(f.openai.state.tokenForms).toHaveLength(1) // not retried
    const notices = await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })
    expect(notices.map((n) => [n.kind, n.dedupeKey])).toEqual([
      ['credential-attention', `credential-attention:${id}`],
    ])
    // Run twice: no second notice.
    expect(await runHandler(f, id)).toBe('done')
    expect(await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })).toHaveLength(1)
  })

  it('6. a passing error after the in-run retries throws; the row backs off and drops at three', async () => {
    const f = await setup()
    const id = await f.signedIn(4 * MIN)
    const down = () => new Response('bad gateway', { status: 502 })
    // Three calls in the direct run, then three in each of three runner runs.
    for (let i = 0; i < 12; i++) f.openai.state.tokenQueue.push(down)
    await expect(runHandler(f, id)).rejects.toThrow(/OpenAI could not renew/)
    expect(f.retryPauses).toEqual(RENEW_RETRY_DELAYS_MS)
    expect(await f.store.credentials.get(id)).toMatchObject({ status: 'ok' })
    f.retryPauses.length = 0

    await f.store.database.jobs.schedule({
      workspace: f.store.workspaceId,
      kind: f.kind.kind,
      key: id,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({ minLeftMs: 5 * MIN }),
    })
    const outcomes: (string | undefined)[] = []
    for (let i = 0; i < 3; i++) {
      outcomes.push((await runJobNow(f.store.database, f.kinds, f.target(id)))?.outcome)
    }
    expect(outcomes).toEqual(['failed', 'failed', 'dropped'])
    expect(await f.row(id)).toBeUndefined()
    expect(f.openai.state.tokenForms).toHaveLength(12)
    expect(await f.store.credentials.get(id)).toMatchObject({ status: 'ok' })
  })

  it('runs twice safely: the second run finds the renewed set and makes no call', async () => {
    const f = await setup()
    const id = await f.signedIn(MIN)
    await f.store.database.jobs.schedule({
      workspace: f.store.workspaceId,
      kind: f.kind.kind,
      key: id,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({ minLeftMs: 5 * MIN }),
    })
    expect((await runJobNow(f.store.database, f.kinds, f.target(id)))?.outcome).toBe('done')
    expect(await f.row(id)).toBeUndefined()
    await f.store.database.jobs.schedule({
      workspace: f.store.workspaceId,
      kind: f.kind.kind,
      key: id,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({ minLeftMs: 5 * MIN }),
    })
    expect((await runJobNow(f.store.database, f.kinds, f.target(id)))?.outcome).toBe('done')
    expect(f.openai.state.tokenForms).toHaveLength(1)
    expect((await f.stored(id)).seq).toBe(2)
  })

  it('acceptance 6: two workspaces in one process, one row each; one renewal does not wait for the other', async () => {
    const stores = await openWorkspaceStores(['ws_renew_a', 'ws_renew_b'])
    const [a, b] = stores
    const id = 'cred_two_workspaces' as CredentialId
    const openai = fakeOpenAi()
    let releaseA: () => void = () => {}
    const heldA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    let seenA = false
    // Workspace A's call is held at the fake until the test releases it.
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body ?? ''))
      if (form.get('refresh_token') === 'FAKE-refresh-token-a') {
        seenA = true
        await heldA
      }
      return await openai.fetch(url, init)
    }
    const kinds = createJobKinds()
    defineChatgptRenewJob(kinds, { fetch: fetchImpl })
    const runner = new JobRunner({
      database: a.database,
      kinds,
      lane: 'worker',
      holder: 'two-workspaces',
      pollMs: 50,
    })
    try {
      for (const [store, refresh] of [
        [a, 'FAKE-refresh-token-a'],
        [b, 'FAKE-refresh-token-b'],
      ] as const) {
        const set: ChatgptTokenSet = {
          seq: 1,
          clientId: FAKE_CLIENT_ID,
          accessToken: `FAKE-access-token-${refresh}`,
          refreshToken: refresh,
          idToken: 'FAKE.id.token',
          expiresAt: Date.now() + MIN,
          scopes: ['chatgpt.tokens.use.direct'],
          savedAt: Date.now(),
        }
        const sealed = await store.vault.seal(
          { credentialId: id, type: CHATGPT_PLAN_TYPE, version: 1 },
          Buffer.from(JSON.stringify(set)),
        )
        await store.credentials.insertWithSecret(
          { id, ownerUserId: asUserId('user:two'), label: 'ChatGPT', type: CHATGPT_PLAN_TYPE },
          sealed,
        )
      }
      runner.start()
      const keeperA = new ChatgptPlanKeeper({ store: a })
      const keeperB = new ChatgptPlanKeeper({ store: b })
      const waitingA = keeperA.accessToken(id)
      while (!seenA) await new Promise((r) => setTimeout(r, 10))
      const started = performance.now()
      const tokenB = await keeperB.accessToken(id)
      expect(performance.now() - started).toBeLessThan(5_000)
      expect(tokenB).toMatch(/^FAKE-access-token-\d+$/)
      // A's renewal is still out, on its own row.
      const rowA = await a.database.jobs.get(a.workspaceId, CHATGPT_RENEW.kind, id)
      expect(rowA?.holder).toBe('two-workspaces')
      releaseA()
      expect(await waitingA).toMatch(/^FAKE-access-token-\d+$/)
      expect(await waitingA).not.toBe(tokenB)
      expect(openai.state.tokenForms.map((f) => f.get('refresh_token')).sort()).toEqual([
        'FAKE-refresh-token-a',
        'FAKE-refresh-token-b',
      ])
    } finally {
      releaseA()
      await runner.close(0)
      await a.close()
    }
  })
})
