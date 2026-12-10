/**
 * THE CHATGPT PLAN KEEPER (credential management §11 "Keeper"; epic Task 14,
 * acceptance 6, 7 and the revocation half of 9; review focus 3; POD-8106).
 *
 * A real store and vault; OpenAI is the fake in `fake-openai.ts`, and the clock
 * is the test's. The keeper never calls OpenAI to renew: it schedules the
 * renewal job and waits for the store's `credential` wake-up. Here an inline
 * worker runs the due row at each clock step of the wait's bound
 * (`test-support/chatgpt-renewal.ts`), or nothing does. Every token is
 * obviously fake.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { captureLogs } from '../../../test-support/capture-logs'
import {
  BOUND_STEP_MS,
  type ChatgptRenewalFixture,
  type ChatgptRenewalFixtureOptions,
  chatgptRenewalFixture,
  RENEWAL_OWNER,
} from '../../../test-support/chatgpt-renewal'
import { type EffectOnceCase, expectEffectOnce } from '../../../test-support/effect-once'
import { CredentialRefusal } from '../../sessions/launch-config'
import { sealCredentialSecret } from '../vault'
import { CHATGPT_PLAN_TYPE } from './authorize'
import { refreshInvalidated } from './fake-openai'
import {
  ChatgptPlanKeeper,
  NO_WORKER_MESSAGE,
  RENEW_WAIT_MS,
  RENEWAL_UNAVAILABLE_MESSAGE,
  RenewalUnavailable,
} from './keeper'
import { type ChatgptTokenSet, FINAL_REFRESH_ERRORS } from './openai'
import { RENEW_RETRY_DELAYS_MS } from './renew-job'
import { SESSION_TOKEN_MIN_LEFT_MS } from './session-renewal'

const MIN = 60_000
const waited = (f: ChatgptRenewalFixture) => f.waitSteps.reduce((sum, ms) => sum + ms, 0)

describe('ChatgptPlanKeeper', () => {
  let fixture: ChatgptRenewalFixture | undefined
  afterEach(async () => {
    await fixture?.store.close()
    fixture = undefined
  })

  async function setup(options: ChatgptRenewalFixtureOptions = {}) {
    fixture = await chatgptRenewalFixture(options)
    return fixture
  }

  describe('a token for a Codex session: a longer margin, with its expiry (epic Task 15)', () => {
    it('hands out the current token while it has the margin left, scheduling nothing', async () => {
      const f = await setup()
      const id = await f.signedIn(50 * MIN)
      expect(await f.keeper.issue(id, { minLeftMs: 40 * MIN })).toEqual({
        token: 'FAKE-access-token-original',
        expiresAt: f.now() + 50 * MIN,
      })
      expect(f.openai.state.tokenForms).toHaveLength(0)
      expect(await f.row(id)).toBeUndefined()
    })

    it('renews when less than the margin is left, though more than five minutes are', async () => {
      const f = await setup()
      const id = await f.signedIn(30 * MIN)
      const issued = await f.keeper.issue(id, { minLeftMs: 40 * MIN })
      expect(issued).toEqual({ token: 'FAKE-access-token-1', expiresAt: f.now() + 3600_000 })
      expect(f.openai.state.tokenForms).toHaveLength(1)
      // The normal added time: one step of the fake bound, in which the worker ran.
      expect(f.waitSteps).toEqual([BOUND_STEP_MS])
      // A model call in between needs only five minutes: no second renewal.
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-1')
      expect(f.openai.state.tokenForms).toHaveLength(1)
    })

    it('two sessions asking at once share one renewal', async () => {
      const f = await setup()
      const id = await f.signedIn(30 * MIN)
      const [a, b] = await Promise.all([
        f.keeper.issue(id, { minLeftMs: 40 * MIN }),
        f.keeper.issue(id, { minLeftMs: 40 * MIN }),
      ])
      expect(a).toEqual(b)
      expect(a.token).toBe('FAKE-access-token-1')
      expect(f.openai.state.tokenForms).toHaveLength(1)
    })
  })

  describe('acceptance 6: a fresh token, one renewal at a time', () => {
    it('returns a token with at least five minutes left without asking OpenAI', async () => {
      const f = await setup()
      const id = await f.signedIn(5 * MIN)
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-original')
      expect(f.openai.state.tokenForms).toHaveLength(0)
    })

    it('renews when fewer than five minutes are left, and stores the replaced renewal token', async () => {
      const f = await setup()
      const id = await f.signedIn(5 * MIN - 1)
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-1')
      const form = f.openai.state.tokenForms[0]
      expect(form?.get('grant_type')).toBe('refresh_token')
      expect(form?.get('refresh_token')).toBe('FAKE-refresh-token-original')
      expect(form?.get('resource')).toBe('https://api.openai.com/v1')
      expect(form?.has('scope')).toBe(false)
      expect(await f.stored(id)).toMatchObject({ seq: 2, refreshToken: 'FAKE-refresh-token-1' })
      expect((await f.store.credentials.latestSecret(id))?.version).toBe(2)
      // The job finished: its row is gone.
      expect(await f.row(id)).toBeUndefined()
    })

    it('two renewals started at once make one renewal request and store one token set', async () => {
      const f = await setup()
      const id = await f.signedIn(4 * MIN)
      const [a, b] = await Promise.all([f.keeper.accessToken(id), f.keeper.accessToken(id)])
      expect(a).toBe('FAKE-access-token-1')
      expect(b).toBe(a)
      expect(f.openai.state.tokenForms).toHaveLength(1)
      expect((await f.store.credentials.latestSecret(id))?.version).toBe(2)
    })

    it('a renewal that loses the version check hands out the winner’s tokens', async () => {
      const f = await setup()
      const id = await f.signedIn(4 * MIN)
      const winner: ChatgptTokenSet = {
        ...(await f.stored(id)),
        seq: 2,
        accessToken: 'FAKE-access-token-winner',
        refreshToken: 'FAKE-refresh-token-winner',
        expiresAt: f.now() + 3600_000,
      }
      f.openai.state.beforeTokenAnswer = async () => {
        f.openai.state.beforeTokenAnswer = undefined
        const result = await sealCredentialSecret(
          f.store,
          { id, type: CHATGPT_PLAN_TYPE },
          JSON.stringify(winner),
          1,
        )
        expect(result).toBe(2)
      }
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-winner')
      expect(f.openai.state.tokenForms).toHaveLength(1)
      expect((await f.stored(id)).refreshToken).toBe('FAKE-refresh-token-winner')
    })
  })

  describe('acceptance 7: final and passing renewal errors', () => {
    const finals = [...FINAL_REFRESH_ERRORS].map((code) => ({
      name: `400 ${code}`,
      answer: () =>
        Response.json({ error: code }, { status: code === 'invalid_client' ? 401 : 400 }),
    }))
    finals.push({
      name: 'disconnected grant (refresh_token_invalidated)',
      answer: refreshInvalidated,
    })

    it.each(
      finals,
    )('$name refuses at once, moves the credential to attention and raises one notice', async ({
      answer,
    }) => {
      const f = await setup()
      const id = await f.signedIn(MIN)
      f.openai.state.tokenQueue.push(answer, answer)
      const refused = await f.keeper.accessToken(id).catch((err: unknown) => err)
      expect(refused).toBeInstanceOf(CredentialRefusal)
      // The wait ended when the mark appeared, not after its 20 s.
      expect(waited(f)).toBeLessThan(1_000)
      const record = await f.store.credentials.get(id)
      expect(record?.status).toBe('attention')
      expect(record?.statusReason).toMatch(/Sign in with ChatGPT again/)
      expect(f.openai.state.tokenForms).toHaveLength(1) // not retried
      const notices = await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })
      expect(notices.map((n) => n.dedupeKey)).toEqual([`credential-attention:${id}`])
      // A second failing call raises no second notice.
      await expect(f.keeper.accessToken(id)).rejects.toBeInstanceOf(CredentialRefusal)
      expect(await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })).toHaveLength(1)
    })

    it('acceptance 2: refused as reused after another call renewed: not marked, the caller gets the stored token', async () => {
      const f = await setup()
      const id = await f.signedIn(4 * MIN)
      const winner: ChatgptTokenSet = {
        ...(await f.stored(id)),
        seq: 2,
        accessToken: 'FAKE-access-token-winner',
        refreshToken: 'FAKE-refresh-token-winner',
        expiresAt: f.now() + 3600_000,
      }
      // The forced double call: another renewal stored first, and OpenAI refuses this one.
      f.openai.state.tokenQueue.push(async () => {
        await sealCredentialSecret(
          f.store,
          { id, type: CHATGPT_PLAN_TYPE },
          JSON.stringify(winner),
          1,
        )
        return Response.json({ error: 'refresh_token_reused' }, { status: 400 })
      })
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-winner')
      expect((await f.store.credentials.get(id))?.status).toBe('ok')
      expect(await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })).toHaveLength(0)
    })

    it('a passing error (503) is retried inside the job and does not mark the credential', async () => {
      const f = await setup()
      const id = await f.signedIn(4 * MIN)
      const unavailable = () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
      f.openai.state.tokenQueue.push(unavailable, unavailable)
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-1')
      expect(f.openai.state.tokenForms).toHaveLength(3)
      expect(f.retryPauses).toEqual(RENEW_RETRY_DELAYS_MS)
      expect((await f.store.credentials.get(id))?.status).toBe('ok')
      expect(await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })).toHaveLength(0)
    })

    it('acceptance 4: OpenAI unreachable hands out a usable token after the wait, then refuses with today’s text', async () => {
      const f = await setup()
      const id = await f.signedIn(4 * MIN)
      f.openai.state.tokenQueue.push(
        ...Array.from({ length: 60 }, () => () => new Response('bad gateway', { status: 502 })),
      )
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-original')
      expect(waited(f)).toBeGreaterThanOrEqual(RENEW_WAIT_MS)
      expect(waited(f)).toBeLessThan(RENEW_WAIT_MS + 1_000)
      // The job failed, backed off and was dropped at its limit: three runs of three calls.
      expect(f.openai.state.tokenForms).toHaveLength(9)
      expect(await f.row(id)).toBeUndefined()
      f.advance(4 * MIN)
      f.waitSteps.length = 0
      const refused = await f.keeper.accessToken(id).catch((err: unknown) => err)
      expect(refused).toBeInstanceOf(RenewalUnavailable)
      expect((refused as Error).message).toBe(RENEWAL_UNAVAILABLE_MESSAGE)
      expect(waited(f)).toBeLessThan(RENEW_WAIT_MS + 1_000)
      expect((await f.store.credentials.get(id))?.status).toBe('ok')
      expect(await f.store.notices.listOpen(RENEWAL_OWNER, { limit: 10 })).toHaveLength(0)
    })
  })

  describe('acceptance 3b: no background worker', () => {
    it('a spent token: RenewalUnavailable after 20 s naming the worker, an error log; then a worker serves the next call', async () => {
      const f = await setup({ worker: 'none' })
      const id = await f.signedIn(20_000)
      const logs = captureLogs()
      try {
        const refused = await f.keeper.accessToken(id).catch((err: unknown) => err)
        expect(refused).toBeInstanceOf(RenewalUnavailable)
        expect((refused as Error).message).toBe(NO_WORKER_MESSAGE)
        expect(waited(f)).toBeGreaterThanOrEqual(RENEW_WAIT_MS)
        const errors = logs.at('error')
        expect(errors.map((r) => r.kind)).toEqual(['credentials.chatgpt-renew'])
        expect(errors[0]?.msg).toMatch(/no background worker/)
      } finally {
        logs.restore()
      }
      expect(f.openai.state.tokenForms).toHaveLength(0)
      // The row stays due; the first worker that starts runs it.
      expect(await f.row(id)).toMatchObject({ holder: null })
      f.worker.mode = 'inline'
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-1')
      expect(f.openai.state.tokenForms).toHaveLength(1)
    })

    it('more than 30 s left: the current token after the wait', async () => {
      const f = await setup({ worker: 'none' })
      const id = await f.signedIn(4 * MIN)
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-original')
      expect(waited(f)).toBeGreaterThanOrEqual(RENEW_WAIT_MS)
    })

    it('a credential marked as needing attention during the wait ends it at once', async () => {
      const f = await setup({ worker: 'none' })
      const id = await f.signedIn(MIN)
      f.worker.onStep = async () => {
        if (f.waitSteps.length === 2) await f.store.credentials.markAttention(id, 'Marked.')
      }
      await expect(f.keeper.accessToken(id)).rejects.toBeInstanceOf(CredentialRefusal)
      expect(f.waitSteps).toEqual([BOUND_STEP_MS, BOUND_STEP_MS])
    })

    it('reads on a wake-up, not on a timer: 20 s with nothing saved reads twice and opens nothing', async () => {
      const f = await setup({ worker: 'none' })
      const id = await f.signedIn(4 * MIN)
      let opened = 0
      const open = f.store.vault.open.bind(f.store.vault)
      f.store.vault.open = (binding, sealed) => {
        opened++
        return open(binding, sealed)
      }
      let versionReads = 0
      const latestSecret = f.store.credentials.latestSecret.bind(f.store.credentials)
      f.store.credentials.latestSecret = async (credentialId) => {
        versionReads++
        return await latestSecret(credentialId)
      }
      // A wake-up for another credential is not this wait's.
      f.worker.onStep = async () => {
        if (f.waitSteps.length === 3)
          f.store.database.wakeUps.publishCredentials(f.store.workspaceId, ['cred_other'])
      }
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-original')
      expect(waited(f)).toBe(RENEW_WAIT_MS)
      // The first read (it opens the secret), the wait's first read, its read after the bound, and
      // at most one more when the hub's listener (re)connects and asks for all: never one per step.
      expect(f.waitSteps).toHaveLength(RENEW_WAIT_MS / BOUND_STEP_MS)
      expect(versionReads).toBeGreaterThanOrEqual(3)
      expect(versionReads).toBeLessThanOrEqual(4)
      expect(opened).toBe(1)
    })

    it('a save in another process wakes the wait: one read more, the new token at once', async () => {
      const f = await setup({ worker: 'none' })
      const id = await f.signedIn(MIN)
      const renewed: ChatgptTokenSet = {
        ...(await f.stored(id)),
        seq: 2,
        accessToken: 'FAKE-access-token-elsewhere',
        refreshToken: 'FAKE-refresh-token-elsewhere',
        expiresAt: f.now() + 3600_000,
      }
      // The repository publishes the `credential` wake-up after the commit, as in any process.
      f.worker.onStep = async () => {
        if (f.waitSteps.length === 2)
          await sealCredentialSecret(
            f.store,
            { id, type: CHATGPT_PLAN_TYPE },
            JSON.stringify(renewed),
            1,
          )
      }
      expect(await f.keeper.accessToken(id)).toBe('FAKE-access-token-elsewhere')
      expect(f.waitSteps).toEqual([BOUND_STEP_MS, BOUND_STEP_MS])
    })
  })

  describe('one renewal call per sign-in (POD-8106)', () => {
    it('effect once: twice in one process, and across a schedule that failed before its commit', async () => {
      const fixtures: ChatgptRenewalFixture[] = []
      const fresh = async (): Promise<EffectOnceCase<ChatgptPlanKeeper>> => {
        const f = await chatgptRenewalFixture()
        fixtures.push(f)
        const id = await f.signedIn(3 * MIN)
        return {
          open: async (fault) =>
            f.newKeeper({ transact: fault.wrap((fn) => f.store.transact(fn)) }),
          trigger: async (keeper) => {
            const issued = await keeper.issue(id, { minLeftMs: SESSION_TOKEN_MIN_LEFT_MS })
            expect(issued.token).toBe('FAKE-access-token-1')
          },
          // The effect: a renewal request at the token endpoint.
          count: async () =>
            f.openai.state.tokenForms.filter((form) => form.get('grant_type') === 'refresh_token')
              .length,
        }
      }
      try {
        await expectEffectOnce(fresh)
      } finally {
        for (const f of fixtures) await f.store.close()
      }
    })
  })

  describe('acceptance 9: revocation', () => {
    it('posts the renewal token with its hint and the issued client id; 200 is confirmed', async () => {
      const f = await setup()
      const id = await f.signedIn(30 * MIN)
      expect(await f.keeper.revoke(id)).toBe('confirmed')
      const form = f.openai.state.revokeForms[0]
      expect(form?.get('token')).toBe('FAKE-refresh-token-original')
      expect(form?.get('token_type_hint')).toBe('refresh_token')
    })

    it('a 5xx is not confirmed, after one try: removal never waits on OpenAI', async () => {
      const f = await setup()
      const id = await f.signedIn(30 * MIN)
      f.openai.state.revokeStatus = 500
      expect(await f.keeper.revoke(id)).toBe('not-confirmed')
      expect(f.openai.state.revokeForms).toHaveLength(1)
      expect(f.waitSteps).toEqual([])
    })

    it('a revocation call that cannot reach OpenAI is not confirmed and does not throw', async () => {
      const f = await setup()
      const id = await f.signedIn(30 * MIN)
      const unreachable = new ChatgptPlanKeeper({
        store: f.store,
        fetch: async () => {
          throw new TypeError('fetch failed (fake)')
        },
      })
      expect(await unreachable.revoke(id)).toBe('not-confirmed')
    })
  })
})
