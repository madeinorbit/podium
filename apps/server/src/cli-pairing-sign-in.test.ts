/**
 * POD-9037: `podium auth login` is the phone pairing ceremony with its own sign-in kind, `cli`
 * (decision POD-7368 B). The CLI's own login and logout code drives the server's real pairing,
 * sign-in and logout routes on the real identity package; a signed-in browser approves or
 * refuses as a person would. The server sees HTTPS as it does behind the proxy that serves it.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firstAdminMemberId } from '@podium/model'
import { decodePairingEnvelope } from '@podium/protocol'
import { readRemoteSignIn, remoteSignInsPath } from '@podium/runtime/session-token'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { authCliMain } from '../../cli/src/auth-cli'
import type { ServerEndpoint } from '../../cli/src/operator-client'
import { registerAuthRoute } from './auth-route'
import { createMemberOfRequest, type MemberOfRequest } from './identity/member-of-request'
import { registerMobilePairingRoutes } from './mobile-pairing-route'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { registerSignInRoutes } from './sign-in-routes'
import type { SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'
import { cookieOf, openTestIdentity, type TestIdentity } from './test-support/test-identity'

const ORIGIN = 'https://podium.example'
const PASSWORD = 'cli pairing test password'
/** What the HTTPS proxy in front of the server states. */
const PROXIED = { 'x-forwarded-for': '198.51.100.20', 'x-forwarded-proto': 'https' }

let store: SessionStore
let identity: TestIdentity
let memberOfRequest: MemberOfRequest
let browserCookie: string
let app: Hono
let at: string

const paired: ServerEndpoint = { kind: 'paired', origin: ORIGIN }

/** The CLI's fetch, answered by the server in this process behind its HTTPS proxy. */
const viaProxy: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  const headers = new Headers(init?.headers)
  for (const [name, value] of Object.entries(PROXIED)) headers.set(name, value)
  headers.set('x-podium-peer-address', '127.0.0.1')
  return await app.request(url.pathname, { ...init, headers })
}) as typeof fetch

async function browser(path: string, body: unknown): Promise<Response> {
  return await app.request(path, {
    method: 'POST',
    headers: {
      ...PROXIED,
      'x-podium-peer-address': '127.0.0.1',
      'content-type': 'application/json',
      cookie: browserCookie,
    },
    body: JSON.stringify(body),
  })
}

/** A person opens "Pair a phone" in a signed-in client app: the pairing id and its link. */
async function startPairing(): Promise<{ pairingId: string; link: string }> {
  const started = (await (await browser('/auth/mobile-pair/start', {})).json()) as {
    pairingId: string
    envelope: string
    pairingUrl: string
  }
  expect(decodePairingEnvelope(started.envelope)).toMatchObject({ mode: 'pair' })
  return { pairingId: started.pairingId, link: started.pairingUrl }
}

function output() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: { print: (line: string) => out.push(line), printErr: (line: string) => err.push(line) },
  }
}

/** Runs `podium auth <argv>`; each poll lets `onPoll` act as the person at the client app. */
async function podiumAuth(
  argv: string[],
  onPoll: () => Promise<void> = async () => {},
  now: () => number = Date.now,
  captured = output(),
) {
  const { out, err, io } = captured
  let error: unknown
  try {
    await authCliMain(argv, io, undefined, undefined, () => paired, {
      at,
      config: {},
      fetchImpl: viaProxy,
      hostname: () => 'build-box',
      now,
      sleep: onPoll,
      pollMs: 0,
    })
  } catch (caught) {
    error = caught
  }
  return { out, err, error: error instanceof Error ? error.message : undefined }
}

async function signInsOfKind(kind: string) {
  return (await identity.workspace.core.deviceSignIns.listForAccount(accountIdOf())).filter(
    (signIn) => signIn.kind === kind,
  )
}

let adminAccountId: string
const accountIdOf = () => adminAccountId

beforeEach(async () => {
  store = await openTestStore(':memory:')
  identity = await openTestIdentity(store)
  adminAccountId = (await identity.workspace.memberships.list())[0]!.account!.id
  await identity.credentials.setPassword(firstAdminMemberId(), PASSWORD)
  browserCookie = cookieOf(await identity.signIn({ password: PASSWORD }))
  at = mkdtempSync(join(tmpdir(), 'podium-cli-pairing-'))
  memberOfRequest = createMemberOfRequest({
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    identity: identity.workspace,
    users: store.users,
    trustedProxyHops: 1,
  })
  app = new Hono()
  registerMobilePairingRoutes(app, () => ({
    identity: identity.workspace,
    memberOfRequest,
    memberOfAccount: (id) => store.users.findMemberByAccount(id),
    allowedOrigins: new Set([ORIGIN]),
    serverIdentity: () => ({ publicUrl: ORIGIN, instanceId: 'instance-one' }),
  }))
  registerSignInRoutes(app, () => ({
    identity: identity.workspace,
    memberOfRequest,
    audit: store.settingsAudit,
  }))
  registerAuthRoute(app, () => ({
    identity: identity.workspace,
    memberOfRequest,
    memberOfAccount: (id) => store.users.findMemberByAccount(id),
    allowedOrigins: new Set([ORIGIN]),
  }))
})

afterEach(async () => {
  rmSync(at, { recursive: true, force: true })
  await store.close()
})

describe('podium auth login on a paired machine', () => {
  it('signs in through an approved pairing: a cli sign-in named for the machine, kept per origin', async () => {
    const { pairingId, link } = await startPairing()
    const captured = output()
    let asked = false
    const onPoll = async () => {
      if (asked) return
      asked = true
      // The client app shows the claim: the command line, its name and the three words.
      const status = (await (await browser('/auth/mobile-pair/status', { pairingId })).json()) as {
        state: string
        client: string
        deviceName: string
        phrase: string[]
      }
      expect(status).toMatchObject({ state: 'claimed', client: 'cli', deviceName: 'build-box' })
      // The terminal shows the same three words.
      expect(captured.err.join('\n')).toContain(status.phrase.join(' · '))
      expect((await browser('/auth/mobile-pair/approve', { pairingId })).status).toBe(200)
    }
    const run = await podiumAuth(['login', link], onPoll, Date.now, captured)
    expect(asked).toBe(true)
    expect(run.error).toBeUndefined()
    expect(run.out.join('\n')).toMatch(/^Signed in to https:\/\/podium\.example\. Expires /)

    const stored = readRemoteSignIn(ORIGIN, at)
    expect(stored?.token).toBeTruthy()
    expect(statSync(remoteSignInsPath(at)).mode & 0o777).toBe(0o600)
    // The secret is never printed.
    expect([...run.out, ...run.err].join('\n')).not.toContain(stored?.token as string)

    // The server reads it as the admin, through a sign-in of its own kind.
    const caller = await memberOfRequest(
      new Request(`${ORIGIN}/auth/status`, {
        headers: { ...PROXIED, authorization: `Bearer ${stored?.token}` },
      }),
    )
    expect(caller).toMatchObject({ kind: 'member', deviceSignIn: { kind: 'cli' } })
    expect(await signInsOfKind('cli')).toEqual([
      expect.objectContaining({ kind: 'cli', deviceName: 'build-box' }),
    ])
    // Listed beside the person's other sign-ins, as the client apps read them.
    const listed = (await (
      await app.request('/auth/client-sessions', {
        headers: { ...PROXIED, 'x-podium-peer-address': '127.0.0.1', cookie: browserCookie },
      })
    ).json()) as { signIns: Array<{ kind: string; deviceName: string }> }
    expect(listed.signIns).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'cli', deviceName: 'build-box' })]),
    )
  })

  it('logout ends the sign-in at the server and forgets it here', async () => {
    const { pairingId, link } = await startPairing()
    await podiumAuth(['login', link], async () => {
      await browser('/auth/mobile-pair/approve', { pairingId })
    })
    const token = readRemoteSignIn(ORIGIN, at)?.token as string
    expect(await signInsOfKind('cli')).toHaveLength(1)

    const out = await podiumAuth(['logout'])
    expect(out.error).toBeUndefined()
    expect(out.out).toEqual([`Signed out of ${ORIGIN}.`])
    expect(readRemoteSignIn(ORIGIN, at)).toBeUndefined()
    expect(await signInsOfKind('cli')).toHaveLength(0)
    expect(
      await memberOfRequest(
        new Request(`${ORIGIN}/auth/status`, {
          headers: { ...PROXIED, authorization: `Bearer ${token}` },
        }),
      ),
    ).not.toMatchObject({ kind: 'member' })
  })

  it('a refused approval saves nothing and says it was refused', async () => {
    const { pairingId, link } = await startPairing()
    const run = await podiumAuth(['login', link], async () => {
      await browser('/auth/mobile-pair/deny', { pairingId })
    })
    expect(run.error).toMatch(/^The sign-in was refused in the client app\. Nothing was saved\./)
    expect(readRemoteSignIn(ORIGIN, at)).toBeUndefined()
    expect(await signInsOfKind('cli')).toHaveLength(0)
  })

  it('an expired code saves nothing and says it expired', async () => {
    const { link } = await startPairing()
    // Nobody approves; the CLI's clock passes the claim's expiry while it waits.
    let clock = Date.now()
    const run = await podiumAuth(
      ['login', link],
      async () => {
        clock += 60 * 60_000
      },
      () => clock,
    )
    expect(run.error).toMatch(
      /^The pairing code expired before it was approved\. Nothing was saved\./,
    )
    expect(readRemoteSignIn(ORIGIN, at)).toBeUndefined()
    expect(await signInsOfKind('cli')).toHaveLength(0)
  })

  it('a used link is refused at the claim, with nothing saved', async () => {
    const { pairingId, link } = await startPairing()
    await podiumAuth(['login', link], async () => {
      await browser('/auth/mobile-pair/approve', { pairingId })
    })
    const again = await podiumAuth(['login', link])
    expect(again.error).toMatch(/did not accept this pairing link/)
  })
})
