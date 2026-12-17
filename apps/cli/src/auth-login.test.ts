/**
 * POD-9037: `podium auth login` / `logout` refusals the server-side ceremony test does not
 * reach: where the machine's server is, which link and workspace it takes, and a server that
 * cannot be reached or reached only over plain HTTP. The full ceremony against the real
 * routes is apps/server/src/cli-pairing-sign-in.test.ts.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mobilePairingUrl } from '@podium/protocol'
import { readRemoteSignIn, saveRemoteSignIn } from '@podium/runtime/session-token'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { type AuthLoginDeps, authLogin, authLogout, cliSignInName } from './auth-login'
import type { ServerEndpoint } from './operator-client'

const ORIGIN = 'https://podium.example'
let at: string
beforeEach(() => {
  at = mkdtempSync(join(tmpdir(), 'podium-auth-login-'))
})
afterEach(() => rmSync(at, { recursive: true, force: true }))

function link(workspaceId?: string): string {
  return mobilePairingUrl({
    v: 2,
    kind: 'mobile-client',
    mode: 'pair',
    serverUrl: ORIGIN,
    pairCode: 'p'.repeat(43),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    instanceId: 'instance-one',
    ...(workspaceId ? { workspaceId } : {}),
  })
}

const paired = (): ServerEndpoint => ({ kind: 'paired', origin: ORIGIN })
const io = { print: () => {}, printErr: () => {} }

async function refusal(run: Promise<void>): Promise<string> {
  try {
    await run
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected a refusal')
}

function deps(over: AuthLoginDeps = {}): AuthLoginDeps {
  return { endpoint: paired, at, config: {}, hostname: () => 'build-box', pollMs: 0, ...over }
}

it('refuses on the server machine itself, where the command needs no sign-in', async () => {
  const local = () => ({ kind: 'local' as const, origin: 'http://localhost:18787' })
  expect(await refusal(authLogin([link()], io, deps({ endpoint: local })))).toBe(
    '`podium auth login` is for a machine paired to a server elsewhere; this machine runs its ' +
      'own server (http://localhost:18787), and the podium command here needs no sign-in.',
  )
})

it('refuses a link that is not a pairing link, and asks for one when none is given', async () => {
  expect(await refusal(authLogin(['https://example.com/'], io, deps()))).toBe(
    'This is not a valid Podium pairing link.',
  )
  expect(await refusal(authLogin([], io, deps({ readLink: async () => undefined })))).toMatch(
    /^usage: podium auth login <pairing-link>\./,
  )
})

it("refuses a link made for another workspace than this machine's", async () => {
  expect(
    await refusal(authLogin([link('ws_other')], io, deps({ config: { workspaceId: 'ws_mine' } }))),
  ).toMatch(/^This link is for another workspace than the one this machine belongs to \(ws_mine\)/)
})

it('says the server could not be reached, in words', async () => {
  const fetchImpl = (async () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  }) as unknown as typeof fetch
  const message = await refusal(authLogin([link()], io, deps({ fetchImpl })))
  expect(message).toBe(`Cannot reach the Podium server at ${ORIGIN}: connection refused.`)
})

it('says the server must be reached over HTTPS when it refuses plain HTTP', async () => {
  const fetchImpl = (async () =>
    Response.json(
      { error: 'secure HTTPS is required' },
      { status: 400 },
    )) as unknown as typeof fetch
  expect(await refusal(authLogin([link()], io, deps({ fetchImpl })))).toMatch(
    /does not reach the server over HTTPS, and signing in needs it/,
  )
})

it('sends the claim to this machine’s server as the command line, named for the machine', async () => {
  const seen: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      body: JSON.parse(String(init.body)),
      headers: new Headers(init.headers),
    })
    return Response.json({ error: 'pairing unavailable' }, { status: 400 })
  }) as unknown as typeof fetch
  await refusal(
    authLogin([link('ws_mine')], io, deps({ fetchImpl, config: { workspaceId: 'ws_mine' } })),
  )
  expect(seen[0]?.url).toBe(`${ORIGIN}/auth/mobile-pair/claim`)
  expect(seen[0]?.body).toMatchObject({
    client: 'cli',
    deviceName: 'build-box',
    deviceId: 'cli:build-box',
  })
  expect(seen[0]?.headers.get('Podium-Workspace-Id')).toBe('ws_mine')
  // No Origin: the server answers with a bearer sign-in, never a browser cookie.
  expect(seen[0]?.headers.get('origin')).toBeNull()
})

it('a cancelled wait saves nothing', async () => {
  const fetchImpl = (async (url: string) =>
    url.endsWith('/claim')
      ? Response.json({
          claimId: 'claim-1',
          phrase: ['velvet', 'orbit', 'pine'],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        })
      : new Response(JSON.stringify({ status: 'pending' }), {
          status: 202,
        })) as unknown as typeof fetch
  const cancelled = Promise.resolve()
  expect(await refusal(authLogin([link()], io, deps({ fetchImpl, cancelled })))).toBe(
    'Cancelled. Nothing was saved.',
  )
  expect(readRemoteSignIn(ORIGIN, at)).toBeUndefined()
})

it('logout forgets the sign-in here even when the server cannot be reached, and says so', async () => {
  saveRemoteSignIn(ORIGIN, { token: 'secret-token', expiresAt: '2999-01-01T00:00:00.000Z' }, at)
  const fetchImpl = (async () => {
    throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
  }) as unknown as typeof fetch
  const message = await refusal(authLogout(io, deps({ fetchImpl })))
  expect(message).toMatch(/^Signed out here, but the server did not confirm it ended the sign-in/)
  expect(message).not.toContain('secret-token')
  expect(readRemoteSignIn(ORIGIN, at)).toBeUndefined()
})

it('logout with no sign-in says so', async () => {
  const out: string[] = []
  await authLogout({ print: (line) => out.push(line), printErr: () => {} }, deps())
  expect(out).toEqual([`Not signed in to ${ORIGIN}.`])
})

it('names the sign-in for the host, printable and short', () => {
  expect(cliSignInName('build-box\u0007')).toBe('build-box')
  expect(cliSignInName('')).toBe('this machine')
  expect(cliSignInName('x'.repeat(200))).toHaveLength(120)
})
