/**
 * SIGNING IN WITH A CHATGPT PLAN (credential management §11; epic Task 14,
 * acceptance 1, 2, 3, 5 and 10; attempts as rows, POD-7999).
 *
 * A real store and vault, on both engines; OpenAI is the fake in
 * `fake-openai.ts`. Every token is obviously fake, and each search for one
 * first proves it can find it. Two `ChatgptSignIn`s over one store stand for
 * two server processes; `chatgpt-sign-in.core-process.bun.test.ts` runs real
 * ones.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asUserId, firstAdminMemberId, primeFirstAdminMember } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../../store'
import {
  CHATGPT_ATTEMPT_OUTCOME_KEPT_MS,
  signInStateHash,
} from '../../../store/chatgpt-sign-in-attempts'
import { memberFacts } from '../../../store/fixtures/test-support'
import { credentialStorageRows } from '../../../test-support/credential-storage-rows'
import { endCommandAsMachine } from '../../../test-support/machine-command-end'
import { openTestStore } from '../../../test-support/open-test-store'
import { countStatements } from '../../../test-support/statement-count'
import { workspaceRows } from '../../../test-support/store-sql'
import { commandEndedContext, expireDueCommands, getMachineCommand } from '../../machine-commands'
import { VaultLockedError, withSecret } from '../vault'
import { CHATGPT_ATTEMPT_EXPIRY } from './attempt-expiry-refs'
import {
  attemptBinding,
  CHATGPT_CLAIM_STALE_MS,
  CHATGPT_PLAN_TYPE,
  CHATGPT_SIGN_IN_TTL_MS,
  type ChatgptCallback,
  ChatgptSignIn,
  INTERRUPTED_REASON,
  PLAN_NOT_ENABLED_REASON,
  parseCallbackAddress,
  SignInRefused,
} from './authorize'
import { FAKE_ACCOUNT, FAKE_CLIENT_ID, fakeOpenAi } from './fake-openai'
import {
  CHATGPT_LISTEN_START_BY_MS,
  chatgptListenCommandId,
  chatgptListenEnded,
} from './listen-command'
import { parseTokenSet } from './openai'
import { ChatgptSignInFlow, LoopbackUnavailable } from './service'

const OWNER = asUserId('user:chatgpt-owner')
const OTHER = asUserId('user:chatgpt-other')
const MACHINE = asMachineId('machine:chatgpt-listener')
const ELSEWHERE = asMachineId('machine:chatgpt-elsewhere')
const HOST_ID =
  'urn:ietf:params:oauth:jwk-thumbprint:sha-256:FAKEhostThumbprint00000000000000000000000000'
const T0 = Date.parse('2026-11-16T12:00:00Z')

describe('ChatGPT sign-in', () => {
  let store: SessionStore | undefined
  afterEach(async () => {
    await store?.close()
    store = undefined
  })

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'chatgpt-sign-in-'))
    store = await openTestStore(join(dir, 'podium.db'), undefined, {
      vaultKeyFile: join(dir, 'vault.key'),
      // A store-level fixture with no change log attached (POD-6920), as health.test.
      changeCapture: 'whenLogAttaches',
    })
    primeFirstAdminMember(await firstAdminMemberId(store))
    for (const id of [OWNER, OTHER]) {
      await memberFacts(store).create(
        {
          id,
          displayName: id,
          role: 'member',
          createdAt: new Date(T0).toISOString(),
          disabledAt: null,
        },
        'not-a-real-hash',
      )
    }
    let now = T0
    const openai = fakeOpenAi({ now: () => now })
    const renewed: string[] = []
    const opened = store
    /** A sign-in module over the same store: another server process, or this one restarted. */
    const another = () =>
      new ChatgptSignIn({
        store: opened,
        hostId: async () => HOST_ID,
        fetch: openai.fetch,
        now: () => now,
        afterRenew: async (record) => {
          renewed.push(record.id)
        },
      })
    const signIn = another()
    await store.machines.upsertMachine({
      id: MACHINE,
      name: 'Listener',
      hostname: 'listener.invalid',
      tokenHash: 'hash-listener',
      ownerUserId: OWNER,
    })
    return {
      store,
      openai,
      signIn,
      another,
      /** The sign-in of another server process (an api process included). */
      flow: () => new ChatgptSignInFlow(another(), opened),
      renewed,
      advance: (ms: number) => {
        now += ms
      },
      now: () => now,
      rows: async () => await workspaceRows(opened, 'chatgpt_sign_in_attempts', opened.workspaceId),
    }
  }

  /** Start an attempt and read back what the authorize address says. */
  async function begin(
    signIn: ChatgptSignIn,
    openai: ReturnType<typeof fakeOpenAi>,
    extra: { credentialId?: Parameters<ChatgptSignIn['start']>[0]['credentialId'] } = {},
  ) {
    const started = await signIn.start({ ownerUserId: OWNER, port: 1455, ...extra })
    const url = new URL(started.authorizeUrl)
    openai.state.nonce = url.searchParams.get('nonce') ?? ''
    return { ...started, url, state: url.searchParams.get('state') ?? '' }
  }

  const callback = (state: string, more: Partial<ChatgptCallback> = {}): ChatgptCallback => ({
    code: 'FAKE-code-0001',
    state,
    clientId: FAKE_CLIENT_ID,
    scope: 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke',
    ...more,
  })

  /** The `chatgpt.listen` row of an attempt, as stored. */
  const listenRow = async (store: SessionStore, attemptId: string) =>
    await store.machineCommands.get(chatgptListenCommandId(attemptId))

  const pastedAddress = (state: string, code = 'FAKE-pasted-code') => {
    const pasted = new URL('http://127.0.0.1:1455/auth/callback')
    pasted.searchParams.set('state', state)
    pasted.searchParams.set('code', code)
    pasted.searchParams.set('client_id', FAKE_CLIENT_ID)
    return pasted.toString()
  }

  /** Start on the machine through `flow`, with the fake OpenAI primed for its nonce. */
  async function beginOnMachine(
    flow: ChatgptSignInFlow,
    openai: ReturnType<typeof fakeOpenAi>,
    machineId = MACHINE,
  ) {
    const started = await flow.start({ ownerUserId: OWNER, machineId })
    const url = new URL(started.authorizeUrl)
    openai.state.nonce = url.searchParams.get('nonce') ?? ''
    return { ...started, url, state: url.searchParams.get('state') ?? '' }
  }

  describe('a machine listens through a chatgpt.listen command (POD-8189)', () => {
    it('start saves the attempt and its command in one transaction; the command holds no secret', async () => {
      const { store, flow, openai, now } = await setup()
      const started = await beginOnMachine(flow(), openai)
      expect(started.via).toBe('machine')
      const attempt = await store.chatgptSignInAttempts.get(started.attemptId)
      const row = await listenRow(store, started.attemptId)
      expect(row).toMatchObject({
        machineId: MACHINE,
        kind: 'chatgpt.listen',
        partition: `chatgpt-listen:${MACHINE}:1455`,
        onBehalfOf: OWNER,
        startBy: now() + CHATGPT_LISTEN_START_BY_MS,
      })
      expect(JSON.parse(row?.bodyJson ?? 'null')).toEqual({
        attemptId: started.attemptId,
        port: 1455,
        stateHash: signInStateHash(started.state),
        notAfter: attempt?.expiresAt,
      })
      // Acceptance 2: no row of the command table holds the state or a code. The search first
      // proves it finds the state where it is (the authorize address).
      expect(started.authorizeUrl).toContain(started.state)
      const commands = JSON.stringify(
        await workspaceRows(store, 'machine_commands', store.workspaceId),
      )
      expect(commands).toContain(signInStateHash(started.state))
      expect(commands).not.toContain(started.state)
      expect(commands).not.toContain('FAKE-code')
      // The expiry of a listener its machine never takes is scheduled with it.
      expect(await store.machineCommands.nextStartBy()).toBe(now() + CHATGPT_LISTEN_START_BY_MS)
    })

    it('a second start while the first listens on 1455 takes another port', async () => {
      const { store, flow, openai } = await setup()
      const first = await beginOnMachine(flow(), openai)
      const second = await beginOnMachine(flow(), openai)
      const port = JSON.parse((await listenRow(store, second.attemptId))?.bodyJson ?? 'null').port
      expect(port).not.toBe(1455)
      expect(port).toBeGreaterThanOrEqual(49_152)
      expect(second.url.searchParams.get('redirect_uri')).toBe(
        `http://127.0.0.1:${port}/auth/callback`,
      )
      expect((await listenRow(store, first.attemptId))?.partition).toBe(
        `chatgpt-listen:${MACHINE}:1455`,
      )
    })

    it('a machine not in the workspace refuses the start and saves nothing', async () => {
      const { store, flow, rows } = await setup()
      await expect(
        flow().start({ ownerUserId: OWNER, machineId: asMachineId('machine:nowhere') }),
      ).rejects.toBeInstanceOf(LoopbackUnavailable)
      expect(await rows()).toEqual([])
      expect(await workspaceRows(store, 'machine_commands', store.workspaceId)).toEqual([])
    })

    it('the relayed return completes as the owner in another process; a second delivery is answered and changes nothing', async () => {
      const { store, flow, openai } = await setup()
      const started = await beginOnMachine(flow(), openai)
      const receiver = flow()
      const complete = vi.spyOn(receiver.signIn, 'complete')
      const commandId = chatgptListenCommandId(started.attemptId)
      await receiver.onOauthLoopbackCallback(MACHINE, commandId, callback(started.state))
      expect(complete).toHaveBeenCalledExactlyOnceWith({
        attemptId: started.attemptId,
        actorUserId: OWNER,
        callback: callback(started.state),
      })
      expect(await flow().status(started.attemptId, OWNER)).toMatchObject({ state: 'signed-in' })
      const after = await workspaceRows(store, 'chatgpt_sign_in_attempts', store.workspaceId)
      // Acceptance 6: the link dropped before the acknowledgement; the machine sends it again.
      await expect(
        receiver.onOauthLoopbackCallback(MACHINE, commandId, callback(started.state)),
      ).resolves.toBeUndefined()
      expect(await workspaceRows(store, 'chatgpt_sign_in_attempts', store.workspaceId)).toEqual(
        after,
      )
      expect(openai.state.tokenForms).toHaveLength(1)
    })

    it('a return from another machine, for an unknown command or with another state changes nothing', async () => {
      const { store, flow, rows, openai } = await setup()
      await store.machines.upsertMachine({
        id: ELSEWHERE,
        name: 'Elsewhere',
        hostname: 'elsewhere.invalid',
        tokenHash: 'hash-elsewhere',
        ownerUserId: OWNER,
      })
      const plan = flow()
      const started = await beginOnMachine(plan, openai)
      const commandId = chatgptListenCommandId(started.attemptId)
      const before = await rows()
      for (const [machineId, id, fields] of [
        [ELSEWHERE, commandId, callback(started.state)],
        [MACHINE, 'chatgpt-listen:nothing', callback(started.state)],
        [MACHINE, commandId, callback('FAKE-unknown-state')],
        [MACHINE, commandId, callback(started.state, { state: undefined })],
      ] as const) {
        await expect(plan.onOauthLoopbackCallback(machineId, id, fields)).resolves.toBeUndefined()
        expect(await rows()).toEqual(before)
      }
      expect(await plan.status(started.attemptId, OWNER)).toEqual({ state: 'waiting' })
      expect(openai.state.tokenForms).toHaveLength(0)
    })

    it('acceptance 7: a paste in another process completes and cancels the listener in its claim', async () => {
      const { store, flow, openai } = await setup()
      const started = await beginOnMachine(flow(), openai)
      expect(
        await flow().completePasted({
          attemptId: started.attemptId,
          actorUserId: OWNER,
          pastedUrl: pastedAddress(started.state),
        }),
      ).toMatchObject({ state: 'signed-in' })
      expect(await listenRow(store, started.attemptId)).toMatchObject({ state: 'cancelled' })
      expect((await store.chatgptSignInAttempts.get(started.attemptId))?.listenerEnd).toBeNull()
    })

    it('a refused paste leaves the listener listening', async () => {
      const { store, flow, openai } = await setup()
      const started = await beginOnMachine(flow(), openai)
      await expect(
        flow().completePasted({
          attemptId: started.attemptId,
          actorUserId: OWNER,
          pastedUrl: pastedAddress('FAKE-not-the-state'),
        }),
      ).rejects.toBeInstanceOf(SignInRefused)
      expect(await listenRow(store, started.attemptId)).toMatchObject({ state: 'waiting' })
    })

    it('a machine return and a paste race through the same single claim', async () => {
      const { flow, openai } = await setup()
      const starter = flow()
      const started = await beginOnMachine(starter, openai)
      const receiver = flow()
      const commandId = chatgptListenCommandId(started.attemptId)
      const outcomes = await Promise.allSettled([
        receiver.onOauthLoopbackCallback(MACHINE, commandId, callback(started.state)),
        starter.completePasted({
          attemptId: started.attemptId,
          actorUserId: OWNER,
          pastedUrl: pastedAddress(started.state, 'FAKE-racing-code'),
        }),
      ])
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(SignInRefused)
      }
      expect(await receiver.status(started.attemptId, OWNER)).toMatchObject({ state: 'signed-in' })
      expect(openai.state.tokenForms).toHaveLength(1)
    })

    it('acceptance 3: a machine that never connects lets the command expire in the worker; the status names it; a paste completes', async () => {
      const { store, flow, openai, now } = await setup()
      const started = await beginOnMachine(flow(), openai)
      // One millisecond before its start-by nothing expires; after it, the worker's job ends it
      // with no live composition anywhere.
      await expireDueCommands(store, 10, { now: () => now() + CHATGPT_LISTEN_START_BY_MS - 1 })
      expect(await listenRow(store, started.attemptId)).toMatchObject({ state: 'waiting' })
      expect(await flow().status(started.attemptId, OWNER)).toEqual({ state: 'waiting' })
      await expireDueCommands(store, 10, { now: () => now() + CHATGPT_LISTEN_START_BY_MS + 1 })
      expect(await listenRow(store, started.attemptId)).toMatchObject({ state: 'expired' })
      expect(await flow().status(started.attemptId, OWNER)).toEqual({
        state: 'waiting',
        notice: 'Listener is not connected; paste the address the browser shows.',
      })
      expect(
        await flow().completePasted({
          attemptId: started.attemptId,
          actorUserId: OWNER,
          pastedUrl: pastedAddress(started.state),
        }),
      ).toMatchObject({ state: 'signed-in' })
    })

    it('acceptance 4 and 5: the end the machine reported is in the status until a paste completes', async () => {
      const { store, flow, openai } = await setup()
      for (const [end, words] of [
        [
          { state: 'failed', reason: 'interrupted' },
          'Listener stopped listening (the machine restarted while waiting for the browser). Paste the address the browser shows, or start again.',
        ],
        [
          {
            state: 'failed',
            reason: 'port-in-use',
            result: { message: 'Port 1455 on this machine is in use by another program.' },
          },
          'Listener stopped listening (Port 1455 on this machine is in use by another program). Paste the address the browser shows, or start again.',
        ],
        [
          { state: 'failed', reason: 'timed-out' },
          'Listener stopped listening (the time ran out). Paste the address the browser shows, or start again.',
        ],
      ] as const) {
        const started = await beginOnMachine(flow(), openai)
        await endCommandAsMachine(store, chatgptListenCommandId(started.attemptId), end)
        expect(await flow().status(started.attemptId, OWNER)).toEqual({
          state: 'waiting',
          notice: words,
        })
        expect(
          await flow().completePasted({
            attemptId: started.attemptId,
            actorUserId: OWNER,
            pastedUrl: pastedAddress(started.state),
          }),
        ).toMatchObject({ state: 'signed-in' })
      }
    })

    it('the end handler: a missing attempt, the same end twice and a completed attempt write nothing and never throw', async () => {
      const { store, flow, openai, rows } = await setup()
      const started = await beginOnMachine(flow(), openai)
      const id = chatgptListenCommandId(started.attemptId)
      await endCommandAsMachine(store, id, { state: 'failed', reason: 'interrupted' })
      const ended = await getMachineCommand(store, id)
      if (!ended) throw new Error('no command')
      const ctx = commandEndedContext(store)
      const before = await rows()
      // The same end again.
      await chatgptListenEnded(ended, ctx)
      expect(await rows()).toEqual(before)
      // An attempt row that is gone.
      await expect(
        chatgptListenEnded(
          { ...ended, body: { ...(ended.body as object), attemptId: 'gone' } },
          ctx,
        ),
      ).resolves.toBeUndefined()
      expect(await rows()).toEqual(before)
      // A completed attempt keeps its outcome.
      await flow().completePasted({
        attemptId: started.attemptId,
        actorUserId: OWNER,
        pastedUrl: pastedAddress(started.state),
      })
      const done = await rows()
      await chatgptListenEnded({ ...ended, reason: 'timed-out' }, ctx)
      expect(await rows()).toEqual(done)
      // Nothing was parked for a later try.
      expect(await workspaceRows(store, 'machine_reports_parked', store.workspaceId)).toEqual([])
    })

    it('pins resolving a relayed return at two reads before complete', async () => {
      const { store, flow, openai } = await setup()
      const started = await beginOnMachine(flow(), openai)
      const plan = flow()
      const complete = vi.spyOn(plan.signIn, 'complete').mockResolvedValueOnce({ state: 'waiting' })
      const relay = await countStatements(store, () =>
        plan.onOauthLoopbackCallback(
          MACHINE,
          chatgptListenCommandId(started.attemptId),
          callback(started.state),
        ),
      )
      expect(relay.statements).toBe(2)
      expect(complete).toHaveBeenCalledOnce()
      complete.mockRestore()
    })
  })

  describe('acceptance 1: the authorize address', () => {
    it('has an S256 challenge, the scopes and resource exactly, a loopback return address and a state bound to the attempt; the verifier is not in the result', async () => {
      const { signIn, openai } = await setup()
      const first = await begin(signIn, openai)
      const q = first.url.searchParams
      expect(`${first.url.origin}${first.url.pathname}`).toBe(
        'https://auth.openai.com/api/accounts/authorize',
      )
      expect(q.get('code_challenge_method')).toBe('S256')
      expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(q.get('scope')).toBe(
        'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      )
      expect(q.get('resource')).toBe('https://api.openai.com/v1')
      expect(q.get('redirect_uri')).toBe('http://127.0.0.1:1455/auth/callback')
      expect(q.get('response_type')).toBe('code')
      expect(q.get('client_id')).toBe('dynamic_agent_client')
      expect(q.get('agent_name_hint')).toBe('Podium')
      expect(q.get('ext_agent_host_id')).toBe(HOST_ID)
      expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(q.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/)

      // The state is bound to this attempt: a second attempt has its own.
      const second = await begin(signIn, openai)
      expect(second.state).not.toBe(first.state)
      expect(second.attemptId).not.toBe(first.attemptId)

      // The verifier stays on the server: the result has two fields, and the
      // verifier the exchange later sends appears nowhere in them.
      expect(
        Object.keys(first)
          .filter((k) => k !== 'url' && k !== 'state')
          .sort(),
      ).toEqual(['attemptId', 'authorizeUrl'])
      await signIn.complete({
        attemptId: first.attemptId,
        callback: callback(first.state),
        actorUserId: OWNER,
      })
      const verifier = openai.state.tokenForms[0]?.get('code_verifier') ?? ''
      expect(verifier.length).toBeGreaterThanOrEqual(43) // canary: the exchange sent one
      expect(JSON.stringify({ a: first.attemptId, u: first.authorizeUrl })).not.toContain(verifier)
      expect(openai.state.tokenForms[0]?.get('redirect_uri')).toBe(
        'http://127.0.0.1:1455/auth/callback',
      )
      expect(openai.state.tokenForms[0]?.get('client_id')).toBe(FAKE_CLIENT_ID)
      expect(openai.state.tokenForms[0]?.get('resource')).toBe('https://api.openai.com/v1')
    })
  })

  /** The three checks, through whichever path delivers the callback. */
  const threeChecks = (via: 'relay' | 'paste') => {
    const deliver = (state: string, more: Partial<ChatgptCallback> = {}): ChatgptCallback => {
      const cb = callback(state, more)
      if (via === 'relay') return cb
      const address = new URL('http://127.0.0.1:1455/auth/callback')
      if (cb.code) address.searchParams.set('code', cb.code)
      if (cb.scope) address.searchParams.set('scope', cb.scope)
      if (cb.state) address.searchParams.set('state', cb.state)
      if (cb.clientId) address.searchParams.set('client_id', cb.clientId)
      const parsed = parseCallbackAddress(`  ${address.toString()}  `)
      if ('invalid' in parsed) throw new Error(parsed.invalid)
      return parsed
    }

    it('refuses a wrong state and leaves the attempt open', async () => {
      const { signIn, openai } = await setup()
      const a = await begin(signIn, openai)
      await expect(
        signIn.complete({
          attemptId: a.attemptId,
          callback: deliver('FAKE-not-the-state'),
          actorUserId: OWNER,
        }),
      ).rejects.toBeInstanceOf(SignInRefused)
      expect(openai.state.tokenForms).toHaveLength(0)
      expect(await signIn.status(a.attemptId, OWNER)).toEqual({ state: 'waiting' })
      const done = await signIn.complete({
        attemptId: a.attemptId,
        callback: deliver(a.state),
        actorUserId: OWNER,
      })
      expect(done.state).toBe('signed-in')
    })

    it('refuses an attempt older than ten minutes', async () => {
      const { signIn, openai, advance } = await setup()
      const a = await begin(signIn, openai)
      advance(CHATGPT_SIGN_IN_TTL_MS + 1)
      await expect(
        signIn.complete({ attemptId: a.attemptId, callback: deliver(a.state), actorUserId: OWNER }),
      ).rejects.toThrow(/more than ten minutes/)
      expect(openai.state.tokenForms).toHaveLength(0)
    })

    it('cannot complete an attempt twice, even at the same moment', async () => {
      const { signIn, openai, store, another } = await setup()
      const a = await begin(signIn, openai)
      // Two processes over one store, at the same moment.
      const both = await Promise.allSettled([
        signIn.complete({ attemptId: a.attemptId, callback: deliver(a.state), actorUserId: OWNER }),
        another().complete({
          attemptId: a.attemptId,
          callback: deliver(a.state),
          actorUserId: OWNER,
        }),
      ])
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      const lost = both.find((r) => r.status === 'rejected')
      expect(lost?.status === 'rejected' && lost.reason).toBeInstanceOf(SignInRefused)
      expect(lost?.status === 'rejected' && (lost.reason as Error).message).toBe(
        'This sign-in was completed already.',
      )
      await expect(
        signIn.complete({ attemptId: a.attemptId, callback: deliver(a.state), actorUserId: OWNER }),
      ).rejects.toThrow(/completed already/)
      expect(openai.state.tokenForms).toHaveLength(1)
      expect(await store.credentials.listVisibleTo(OWNER)).toHaveLength(1)
    })

    it('refuses another person completing the attempt', async () => {
      const { signIn, openai } = await setup()
      const a = await begin(signIn, openai)
      await expect(
        signIn.complete({ attemptId: a.attemptId, callback: deliver(a.state), actorUserId: OTHER }),
      ).rejects.toBeInstanceOf(SignInRefused)
    })
  }

  describe('acceptance 2: completion through the relay', () => threeChecks('relay'))
  describe('acceptance 3: completion through a pasted address', () => {
    threeChecks('paste')

    it('refuses a pasted address that is not the callback', () => {
      expect(parseCallbackAddress('not an address')).toHaveProperty('invalid')
      expect(parseCallbackAddress('https://chatgpt.com/settings')).toHaveProperty('invalid')
    })
  })

  describe('the callback and the ID token (POD-6894 §9 items 3–5)', () => {
    it('a first sign-in whose callback has no client id is an incomplete registration', async () => {
      const { signIn, openai, store } = await setup()
      const a = await begin(signIn, openai)
      const out = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state, { clientId: undefined }),
        actorUserId: OWNER,
      })
      expect(out).toMatchObject({ state: 'failed', reason: expect.stringMatching(/registering/) })
      expect(openai.state.tokenForms).toHaveLength(0)
      expect(await store.credentials.listVisibleTo(OWNER)).toHaveLength(0)
    })

    it('an ID token for another nonce is refused and nothing is stored', async () => {
      const { signIn, openai, store } = await setup()
      const a = await begin(signIn, openai)
      openai.state.nonce = 'FAKE-other-nonce'
      const out = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      expect(out).toMatchObject({ state: 'failed', reason: expect.stringMatching(/sign-in/) })
      expect(await store.credentials.listVisibleTo(OWNER)).toHaveLength(0)
    })

    it('a cancelled sign-in stores nothing', async () => {
      const { signIn, openai } = await setup()
      const a = await begin(signIn, openai)
      const out = await signIn.complete({
        attemptId: a.attemptId,
        callback: { state: a.state, error: 'access_denied' },
        actorUserId: OWNER,
      })
      expect(out).toMatchObject({ state: 'failed', reason: expect.stringMatching(/cancelled/) })
    })

    it('scopes without plan use keep the sign-in and mark it as needing attention', async () => {
      const { signIn, openai, store } = await setup()
      openai.state.scope = 'email offline_access openid profile resource.invoke'
      const a = await begin(signIn, openai)
      const out = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      expect(out).toMatchObject({ state: 'signed-in', planEnabled: false })
      const [record] = await store.credentials.listVisibleTo(OWNER)
      expect(record?.status).toBe('attention')
      expect(record?.statusReason).toBe(PLAN_NOT_ENABLED_REASON)
    })

    it('a returning sign-in sends the stored client id, the ID token hint and no app name; another client id on the callback is refused', async () => {
      const { signIn, openai, store } = await setup()
      const a = await begin(signIn, openai)
      const first = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      if (first.state !== 'signed-in') throw new Error('first sign-in failed')
      const storedIdToken = await withSecret(
        store,
        first.credentialId,
        async (s) => parseTokenSet(s.toString('utf8')).idToken,
      )
      const again = await begin(signIn, openai, { credentialId: first.credentialId })
      const q = again.url.searchParams
      expect(q.get('client_id')).toBe(FAKE_CLIENT_ID)
      expect(q.get('agent_name_hint')).toBeNull()
      expect(q.get('ext_agent_host_id')).toBe(HOST_ID)
      expect(q.get('id_token_hint')).toBe(storedIdToken)
      const refused = await signIn.complete({
        attemptId: again.attemptId,
        callback: callback(again.state, { clientId: 'oaiapp_FAKEsomeOtherClient000000000000' }),
        actorUserId: OWNER,
      })
      expect(refused).toMatchObject({ state: 'failed', reason: expect.stringMatching(/different/) })
      expect((await store.credentials.latestSecret(first.credentialId))?.version).toBe(1)
    })
  })

  describe('acceptance 5: what is stored and shown', () => {
    it('the raw rows hold no token; the credential shows the email and claims no plan', async () => {
      const { signIn, openai, store } = await setup()
      const a = await begin(signIn, openai)
      const out = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      if (out.state !== 'signed-in') throw new Error('sign-in failed')
      const set = await withSecret(store, out.credentialId, async (s) =>
        parseTokenSet(s.toString('utf8')),
      )
      const planted = [set.accessToken, set.refreshToken, set.idToken]
      // Canary: the values are what the fake issued, and the search can find one.
      expect(set.accessToken).toBe('FAKE-access-token-1')
      expect(JSON.stringify({ planted })).toContain(set.refreshToken)
      for (const table of ['credentials', 'credentialSecrets', 'settingsAuditEvents'] as const) {
        const rows = JSON.stringify(await credentialStorageRows(store, table))
        for (const secret of planted) expect(rows).not.toContain(secret)
      }
      const [record] = await store.credentials.listVisibleTo(OWNER)
      expect(record?.type).toBe(CHATGPT_PLAN_TYPE)
      expect(record?.identity.email).toBe(FAKE_ACCOUNT.email)
      expect(record?.identity.plan).toBeUndefined()
      expect(record?.status).toBe('ok')
      expect(record?.verifiedAt).toBeTruthy()
      expect(set).toMatchObject({ seq: 1, clientId: FAKE_CLIENT_ID, expiresAt: T0 + 3600_000 })
    })
  })

  describe('acceptance 10: signing in again with the same account', () => {
    it('updates the existing credential: same id, next version, no second credential', async () => {
      const { signIn, openai, store, renewed } = await setup()
      const a = await begin(signIn, openai)
      const first = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      if (first.state !== 'signed-in') throw new Error('first sign-in failed')
      await store.credentials.markAttention(first.credentialId, 'disconnected (fake)')
      const b = await begin(signIn, openai)
      const second = await signIn.complete({
        attemptId: b.attemptId,
        callback: callback(b.state, { clientId: 'oaiapp_FAKEsecondRegistration0000000000' }),
        actorUserId: OWNER,
      })
      expect(second).toMatchObject({
        state: 'signed-in',
        credentialId: first.credentialId,
        updated: true,
      })
      const listed = await store.credentials.listVisibleTo(OWNER)
      expect(listed).toHaveLength(1)
      expect(listed[0]?.status).toBe('ok')
      expect((await store.credentials.latestSecret(first.credentialId))?.version).toBe(2)
      const set = await withSecret(store, first.credentialId, async (s) =>
        parseTokenSet(s.toString('utf8')),
      )
      expect(set).toMatchObject({ seq: 2, clientId: 'oaiapp_FAKEsecondRegistration0000000000' })
      expect(renewed).toEqual([first.credentialId])
    })
  })

  describe('the attempt is a row (POD-7999)', () => {
    /** Every spelling a secret could take in a row: text as is, bytes as text, hex and base64. */
    const spellings = (rows: Record<string, unknown>[]): string =>
      rows
        .flatMap((row) =>
          Object.values(row).flatMap((value) => {
            if (value instanceof Uint8Array) {
              const bytes = Buffer.from(value)
              return [
                bytes.toString('utf8'),
                bytes.toString('hex'),
                bytes.toString('base64'),
                bytes.toString('base64url'),
              ]
            }
            return [String(value)]
          }),
        )
        .join('\n')

    it('started in one process, completed by another, with the status read in that other', async () => {
      const { signIn, openai, another, store } = await setup()
      const a = await begin(signIn, openai)
      const b = another()
      expect(await b.status(a.attemptId, OWNER)).toEqual({ state: 'waiting' })
      const done = await b.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      expect(done).toMatchObject({ state: 'signed-in', updated: false })
      expect(await b.status(a.attemptId, OWNER)).toEqual(done)
      expect(await signIn.status(a.attemptId, OWNER)).toEqual(done)
      expect(await store.credentials.listVisibleTo(OWNER)).toHaveLength(1)
    })

    it('another member reads the same failed answer as for an unknown attempt', async () => {
      const { signIn, openai, another } = await setup()
      const a = await begin(signIn, openai)
      const unknown = await another().status('chatgpt_not-an-attempt', OWNER)
      expect(unknown).toEqual({
        state: 'failed',
        reason: 'This sign-in is not known any more. Start again.',
      })
      expect(await another().status(a.attemptId, OTHER)).toEqual(unknown)
    })

    it('a restart between start and complete: the paste after it completes the attempt', async () => {
      const { signIn, openai, another } = await setup()
      const a = await begin(signIn, openai)
      // Nothing of the attempt is in the module: a new one over the same database completes it.
      const restarted = another()
      expect(
        await restarted.complete({
          attemptId: a.attemptId,
          callback: callback(a.state),
          actorUserId: OWNER,
        }),
      ).toMatchObject({ state: 'signed-in' })
      expect(openai.state.tokenForms).toHaveLength(1)
    })

    it('stores no clear-text secret; the sealed value opens only with its own attempt id', async () => {
      const { signIn, openai, store, rows } = await setup()
      const a = await begin(signIn, openai)
      const other = await begin(signIn, openai)
      const nonce = a.url.searchParams.get('nonce') ?? ''
      const saved = (await store.chatgptSignInAttempts.get(a.attemptId))?.sealed
      if (!saved) throw new Error('the attempt has no sealed secrets')
      const opened = JSON.parse(
        store.vault.open(attemptBinding(a.attemptId), saved).toString('utf8'),
      ) as { nonce: string; verifier: string }
      expect(opened.nonce).toBe(nonce)
      const planted = [a.state, nonce, opened.verifier]
      // Canary: the search finds a secret in any of the spellings it reads.
      expect(spellings([{ c: Buffer.from(opened.verifier) }])).toContain(opened.verifier)
      expect(spellings([{ c: a.state }])).toContain(a.state)
      const text = spellings(await rows())
      for (const secret of planted) expect(text).not.toContain(secret)
      // Bound to the attempt id: another attempt's binding does not open it.
      expect(() => store.vault.open(attemptBinding(other.attemptId), saved)).toThrow()
    })

    it('a done attempt has no sealed columns, and its outcome stays readable for ten minutes', async () => {
      const { signIn, openai, rows, advance, another } = await setup()
      const a = await begin(signIn, openai)
      const done = await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      const [row] = await rows()
      expect(row).toMatchObject({
        phase: 'done',
        sealed_ciphertext: null,
        sealed_nonce: null,
        sealed_key_id: null,
      })
      advance(CHATGPT_ATTEMPT_OUTCOME_KEPT_MS - 1)
      expect(await another().status(a.attemptId, OWNER)).toEqual(done)
      advance(1)
      expect(await another().status(a.attemptId, OWNER)).toMatchObject({
        state: 'failed',
        reason: 'This sign-in is not known any more. Start again.',
      })
    })

    it('an expired attempt reads as failed in status before any expiry job ran', async () => {
      const { signIn, openai, rows, advance } = await setup()
      const a = await begin(signIn, openai)
      advance(CHATGPT_SIGN_IN_TTL_MS)
      expect(await rows()).toHaveLength(1)
      expect(await signIn.status(a.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: 'This sign-in started more than ten minutes ago. Start again.',
      })
      await expect(
        signIn.complete({
          attemptId: a.attemptId,
          callback: callback(a.state),
          actorUserId: OWNER,
        }),
      ).rejects.toThrow('This sign-in started more than ten minutes ago. Start again.')
    })

    it('an attempt left completing by a process that died reads as waiting for two minutes, then as interrupted', async () => {
      const { signIn, openai, another, advance, rows } = await setup()
      const a = await begin(signIn, openai)
      // The claiming process never hears back from OpenAI: it stands for one that died.
      let release: () => void = () => {}
      openai.state.beforeTokenAnswer = () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
      const dying = signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      await vi.waitFor(() => expect(openai.state.tokenForms).toHaveLength(1))
      expect((await rows())[0]).toMatchObject({ phase: 'completing' })
      const b = another()
      expect(await b.status(a.attemptId, OWNER)).toEqual({ state: 'waiting' })
      advance(CHATGPT_CLAIM_STALE_MS - 1)
      expect(await b.status(a.attemptId, OWNER)).toEqual({ state: 'waiting' })
      advance(1)
      expect(await b.status(a.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: INTERRUPTED_REASON,
      })
      expect(INTERRUPTED_REASON).toMatch(/interrupted/)
      expect(INTERRUPTED_REASON).toMatch(/credentials/)
      expect(INTERRUPTED_REASON).toMatch(/start again/)
      // Nor can it be completed again.
      await expect(
        b.complete({ attemptId: a.attemptId, callback: callback(a.state), actorUserId: OWNER }),
      ).rejects.toThrow('This sign-in was completed already.')
      release()
      await dying
    })

    it('every refusal leaves the row unchanged, with the texts in use', async () => {
      const { signIn, openai, rows, advance } = await setup()
      const a = await begin(signIn, openai)
      const before = await rows()
      const refused = async (call: Promise<unknown>): Promise<string> => {
        try {
          await call
        } catch (error) {
          if (!(error instanceof SignInRefused)) throw error
          expect(await rows()).toEqual(before)
          return error.message
        }
        throw new Error('expected a refusal')
      }
      const attempt = (more: Partial<Parameters<ChatgptSignIn['complete']>[0]> = {}) =>
        signIn.complete({
          attemptId: a.attemptId,
          callback: callback(a.state),
          actorUserId: OWNER,
          ...more,
        })
      expect(await refused(attempt({ attemptId: 'chatgpt_not-an-attempt' }))).toBe(
        'This sign-in is not known any more. Start again.',
      )
      expect(await refused(attempt({ actorUserId: OTHER }))).toBe(
        'This sign-in is not known any more. Start again.',
      )
      expect(await refused(attempt({ callback: callback('FAKE-not-the-state') }))).toBe(
        'That address belongs to another sign-in. Paste the address from the sign-in you just finished.',
      )
      expect(await refused(attempt({ callback: { code: 'FAKE-code-0001' } }))).toBe(
        'That address belongs to another sign-in. Paste the address from the sign-in you just finished.',
      )
      advance(CHATGPT_SIGN_IN_TTL_MS)
      expect(await refused(attempt())).toBe(
        'This sign-in started more than ten minutes ago. Start again.',
      )
      expect(openai.state.tokenForms).toHaveLength(0)
    })

    it('a done attempt refuses another complete as completed already, and changes nothing', async () => {
      const { signIn, openai, rows } = await setup()
      const a = await begin(signIn, openai)
      await signIn.complete({
        attemptId: a.attemptId,
        callback: callback(a.state),
        actorUserId: OWNER,
      })
      const before = await rows()
      await expect(
        signIn.complete({
          attemptId: a.attemptId,
          callback: callback(a.state),
          actorUserId: OWNER,
        }),
      ).rejects.toThrow('This sign-in was completed already.')
      expect(await rows()).toEqual(before)
    })

    it('a vault that cannot seal refuses at start and saves nothing', async () => {
      const { signIn, rows, store } = await setup()
      vi.spyOn(store.vault, 'seal').mockRejectedValueOnce(new VaultLockedError('locked (fake)'))
      await expect(signIn.start({ ownerUserId: OWNER, port: 1455 })).rejects.toBeInstanceOf(
        VaultLockedError,
      )
      expect(await rows()).toEqual([])
    })

    it('re-seals a sign-in attempt if another process reset the vault', async () => {
      const { signIn, openai, store } = await setup()
      const first = await begin(signIn, openai)
      const before = await store.chatgptSignInAttempts.get(first.attemptId)
      await store.credentials.deleteVaultKeyAndSecrets('vault-reset')
      const next = await begin(signIn, openai)
      const after = await store.chatgptSignInAttempts.get(next.attemptId)
      expect(after?.sealed?.keyId).not.toBe(before?.sealed?.keyId)
      expect(
        await signIn.complete({
          attemptId: next.attemptId,
          callback: callback(next.state),
          actorUserId: OWNER,
        }),
      ).toMatchObject({ state: 'signed-in' })
    })

    it('statement counts: start, status, a refused complete, the claim and the finish', async () => {
      const { signIn, openai, store } = await setup()
      // The first seal creates the vault's data key; pin a start after it.
      await begin(signIn, openai)
      const start = await countStatements(store, () =>
        signIn.start({ ownerUserId: OWNER, port: 1455 }),
      )
      expect(start.statements).toBe(3)
      const startQueries = [...start.byQuery.keys()]
      // Check the seal's key once under the same workspace write lock as reset.
      expect(startQueries.filter((q) => /from "?vault_key/i.test(q))).toHaveLength(1)
      expect(
        startQueries.filter((q) => /insert into "?chatgpt_sign_in_attempts/i.test(q)),
      ).toHaveLength(1)
      expect(startQueries.filter((q) => /insert into "?jobs/i.test(q))).toHaveLength(1)
      expect(
        await store.database.jobs.get(store.workspaceId, CHATGPT_ATTEMPT_EXPIRY.kind, ''),
      ).toMatchObject({ dueAt: T0 + CHATGPT_SIGN_IN_TTL_MS + CHATGPT_ATTEMPT_OUTCOME_KEPT_MS })
      const { attemptId, authorizeUrl } = start.result
      const state = new URL(authorizeUrl).searchParams.get('state') ?? ''

      const status = await countStatements(store, () => signIn.status(attemptId, OWNER))
      expect(status.result).toEqual({ state: 'waiting' })
      expect(status.statements).toBe(1)

      const refused = await countStatements(store, () =>
        signIn
          .complete({ attemptId, callback: callback('FAKE-not-the-state'), actorUserId: OWNER })
          .catch((error: unknown) => error),
      )
      expect(refused.result).toBeInstanceOf(SignInRefused)
      expect(refused.statements).toBe(1)

      const attempts = store.chatgptSignInAttempts
      const claim = await countStatements(store, () => attempts.claim(attemptId, T0))
      expect(claim.result).toMatchObject({ phase: 'completing' })
      expect(claim.statements).toBe(1)
      expect([...claim.byQuery.keys()][0]).toMatch(/^update "?chatgpt_sign_in_attempts/i)
      const finish = await countStatements(store, () => attempts.finish(attemptId, '{}', T0))
      expect(finish.result).toBe(true)
      expect(finish.statements).toBe(1)
      expect(state).not.toBe('')
    })
  })
})
