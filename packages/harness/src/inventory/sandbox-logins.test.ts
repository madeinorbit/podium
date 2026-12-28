/**
 * A LOGIN FOR A CLOUD SANDBOX (POD-9336): on two folders that play the person's machine and the
 * sandbox. Every token is obviously fake.
 *
 * THE PROOF that a sandbox never signs the person's machine out: for every harness whose login is
 * copied, the refresh token is in nothing that leaves the person's machine, the person's file is
 * not touched, and a sandbox refuses to hold a login that could renew itself.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { PortableCredentialKind } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_MANIFESTS, harnessSandboxCopy, harnessSandboxLogin } from '../registry.js'
import type { CredentialHandlerPorts } from './credentials.js'
import {
  handleSandboxLoginExport,
  handleSandboxLoginInstall,
  type SandboxLoginBundle,
} from './sandbox-logins.js'

const NOW = Date.now()
const END = NOW + 6 * 60 * 60_000
const REFRESH = 'FAKE-refresh-token'
const jwt = (claims: object) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.FAKE-signature`

interface FakeLogin {
  readonly path: string
  readonly contents: string
  readonly extra?: Readonly<Record<string, string>>
  /** What the sandbox must have afterwards. */
  readonly carries: string
}

const claude = (end = END) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: 'FAKE-claude-access',
      refreshToken: REFRESH,
      expiresAt: end,
      scopes: ['user:inference'],
      subscriptionType: 'max',
      someFutureToken: REFRESH,
    },
    mcpOAuth: { server: { refreshToken: REFRESH } },
  })

const codex = (end = END) =>
  JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      // Ended long ago, as on a real machine: Codex renews only when the access token needs it.
      id_token: jwt({ email: 'person@example.com', exp: Math.floor(NOW / 1000) - 8 * 86_400 }),
      access_token: jwt({ exp: Math.floor(end / 1000), marker: 'FAKE-codex-access' }),
      refresh_token: REFRESH,
      account_id: 'acct-1',
    },
    last_refresh: '2026-12-01T00:00:00Z',
  })

const LOGINS: Readonly<Record<string, FakeLogin>> = {
  'claude-code': {
    path: '.claude/.credentials.json',
    contents: claude(),
    extra: {
      '.claude.json': JSON.stringify({
        oauthAccount: { emailAddress: 'person@example.com', accountUuid: 'u-1' },
        machineID: 'the-persons-machine',
        projects: { '/home/person/secret-project': {} },
      }),
    },
    carries: 'FAKE-claude-access',
  },
  codex: { path: '.codex/auth.json', contents: codex(), carries: 'acct-1' },
  grok: {
    path: '.grok/auth.json',
    contents: JSON.stringify({
      'https://issuer.example::client': {
        key: 'FAKE-grok-key',
        refresh_token: REFRESH,
        create_time: '2026-12-01T00:00:00Z',
        expires_at: new Date(END).toISOString(),
        email: 'person@example.com',
      },
    }),
    carries: 'FAKE-grok-key',
  },
  pi: {
    path: '.pi/agent/auth.json',
    contents: JSON.stringify({
      anthropic: { type: 'oauth', access: 'FAKE-access', refresh: REFRESH, expires: END },
      openrouter: { type: 'api_key', key: 'FAKE-pi-key' },
      local: { type: 'api_key', key: '!print-my-key' },
    }),
    carries: 'FAKE-pi-key',
  },
  opencode: {
    path: '.local/share/opencode/auth.json',
    contents: JSON.stringify({
      openai: { type: 'oauth', access: 'FAKE-access', refresh: REFRESH, expires: END },
      zen: { type: 'api', key: 'FAKE-opencode-key' },
    }),
    carries: 'FAKE-opencode-key',
  },
}

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'podium-sandbox-login-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const ports = (home: string): CredentialHandlerPorts => ({
  homeDir: join(root, home),
  // No variable of the host: only the two folders are read.
  snapshotRuntime: async () => ({ env: {}, versions: new Map() }),
  reportInventory: () => {},
})

async function put(home: string, path: string, contents: string): Promise<void> {
  const file = join(root, home, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, contents)
}
const at = async (home: string, path: string) => await readFile(join(root, home, path), 'utf8')

async function signIn(harness: string): Promise<FakeLogin> {
  const login = LOGINS[harness]
  if (!login) throw new Error(`no fake login of ${harness}`)
  await put('person', login.path, login.contents)
  for (const [path, contents] of Object.entries(login.extra ?? {}))
    await put('person', path, contents)
  return login
}

async function exported(harness: string): Promise<SandboxLoginBundle> {
  const answer = await handleSandboxLoginExport(ports('person'), {
    kind: harness as PortableCredentialKind,
  })
  if (!('bundle' in answer)) throw new Error(`not exported: ${answer.unavailable}`)
  return answer.bundle
}

const everythingIn = (bundle: SandboxLoginBundle) =>
  [bundle.contentBase64, bundle.accountBase64 ?? '']
    .map((part) => Buffer.from(part, 'base64').toString('utf8'))
    .join('\n')

const copied = Object.keys(AGENT_MANIFESTS).filter(
  (kind) => harnessSandboxLogin(kind).way !== 'sign-in',
)

describe('every harness declares how it is signed in in a sandbox', () => {
  it('a rule that copies has its copy, and one that does not has none', () => {
    for (const kind of Object.keys(AGENT_MANIFESTS)) {
      const rule = harnessSandboxLogin(kind)
      expect(rule.why.length, kind).toBeGreaterThan(20)
      expect(harnessSandboxCopy(kind) !== undefined, kind).toBe(rule.way !== 'sign-in')
    }
    // Every copying harness is proved below: a new one needs its fake login here.
    expect(copied.sort()).toEqual(Object.keys(LOGINS).sort())
  })
})

describe.each(copied)('%s: the person stays signed in', (harness) => {
  it('sends no refresh token, leaves the file alone, and signs the sandbox in', async () => {
    const login = await signIn(harness)
    const bundle = await exported(harness)
    expect(everythingIn(bundle)).not.toContain(REFRESH)
    expect(everythingIn(bundle)).not.toContain('the-persons-machine')
    expect(everythingIn(bundle)).not.toContain('secret-project')
    expect(await at('person', login.path)).toBe(login.contents)

    expect(await handleSandboxLoginInstall(ports('sandbox'), { bundle })).toEqual({
      installed: true,
    })
    const there = await at('sandbox', login.path)
    expect(there).toContain(login.carries)
    expect(there).not.toContain(REFRESH)
    expect(
      AGENT_MANIFESTS[harness as keyof typeof AGENT_MANIFESTS]?.inventory.detectLogin(
        join(root, 'sandbox'),
        {},
      ).state,
    ).toBe('in')
  })

  it('a sandbox refuses the whole login', async () => {
    const login = await signIn(harness)
    const whole = {
      kind: harness as PortableCredentialKind,
      contentBase64: Buffer.from(login.contents).toString('base64'),
    }
    await expect(handleSandboxLoginInstall(ports('sandbox'), { bundle: whole })).rejects.toThrow(
      'never holds a login that can renew itself',
    )
    await expect(at('sandbox', login.path)).rejects.toThrow()
  })
})

describe('what the sandbox holds', () => {
  it('a newer copy replaces the older one, and a sign-in made in the sandbox stays', async () => {
    await signIn('codex')
    await handleSandboxLoginInstall(ports('sandbox'), { bundle: await exported('codex') })
    await put('person', '.codex/auth.json', codex(END + 60_000))
    const newer = await exported('codex')
    expect(newer.expiresAt).toBeGreaterThan(END)
    expect(await handleSandboxLoginInstall(ports('sandbox'), { bundle: newer })).toEqual({
      installed: true,
    })
    const own = codex().replaceAll('acct-1', 'acct-own')
    await put('sandbox', '.codex/auth.json', own)
    expect(await handleSandboxLoginInstall(ports('sandbox'), { bundle: newer })).toEqual({
      preserved: true,
    })
    expect(await at('sandbox', '.codex/auth.json')).toBe(own)
  })

  it('Codex gets tokens in the mode it neither renews nor withdraws', async () => {
    await signIn('codex')
    const copy = JSON.parse(everythingIn(await exported('codex')))
    expect(copy).toMatchObject({
      auth_mode: 'chatgptAuthTokens',
      tokens: { refresh_token: '', account_id: 'acct-1' },
      // Without it Codex sends no login at all, and still calls itself signed in (POD-9360).
      last_refresh: '2026-12-01T00:00:00.000Z',
    })
  })

  it('a Codex login whose file names no last refresh still gets one', async () => {
    const { last_refresh: _, ...file } = JSON.parse(codex())
    file.tokens.access_token = jwt({ exp: Math.floor(END / 1000), iat: 1_798_000_000 })
    await put('person', '.codex/auth.json', JSON.stringify(file))
    expect(JSON.parse(everythingIn(await exported('codex'))).last_refresh).toBe(
      new Date(1_798_000_000_000).toISOString(),
    )
  })

  it('a copy Codex would not send is no login, and the next copy replaces it', async () => {
    await signIn('codex')
    const bundle = await exported('codex')
    const { last_refresh: _, ...before } = JSON.parse(everythingIn(bundle))
    await put('sandbox', '.codex/auth.json', JSON.stringify(before))
    const login = () => AGENT_MANIFESTS.codex.inventory.detectLogin(join(root, 'sandbox'), {}).state
    expect(login()).toBe('out')
    expect(await handleSandboxLoginInstall(ports('sandbox'), { bundle })).toEqual({
      installed: true,
    })
    expect(login()).toBe('in')
  })

  it('keys join what was signed in to in the sandbox', async () => {
    await signIn('opencode')
    const own = { openai: { type: 'oauth', access: 'FAKE-own', refresh: 'FAKE-own-refresh' } }
    await put('sandbox', '.local/share/opencode/auth.json', JSON.stringify(own))
    await handleSandboxLoginInstall(ports('sandbox'), { bundle: await exported('opencode') })
    expect(JSON.parse(await at('sandbox', '.local/share/opencode/auth.json'))).toEqual({
      ...own,
      zen: { type: 'api', key: 'FAKE-opencode-key' },
    })
  })
})

describe('a token about to end', () => {
  it('is renewed by the person’s own harness first, and said to be ended when that fails', async () => {
    await put('person', '.codex/auth.json', codex(NOW - 60_000))
    const asked: string[] = []
    const ask = async (renews: () => Promise<void>) =>
      await handleSandboxLoginExport(
        {
          ...ports('person'),
          renewLogin: async (harness) => {
            asked.push(harness)
            await renews()
          },
        },
        { kind: 'codex' },
      )
    expect(
      await ask(async () => {
        throw new Error('the harness could not')
      }),
    ).toEqual({ unavailable: 'expired' })
    const answer = await ask(async () => await put('person', '.codex/auth.json', codex()))
    expect(answer).toMatchObject({ bundle: { expiresAt: Math.floor(END / 1000) * 1000 } })
    // A token with time left is not touched.
    await ask(async () => {})
    expect(asked).toEqual(['codex', 'codex'])
  })
})

describe('what is not sent', () => {
  it('a token about to end, another account, only renewing logins, and a sign-in harness', async () => {
    const ask = async (kind: PortableCredentialKind, expectedFingerprint?: string) =>
      await handleSandboxLoginExport(ports('person'), {
        kind,
        ...(expectedFingerprint ? { expectedFingerprint } : {}),
      })
    expect(await ask('codex')).toEqual({ unavailable: 'no-login' })
    await put('person', '.claude/.credentials.json', claude(NOW + 60_000))
    expect(await ask('claude-code')).toEqual({ unavailable: 'expired' })
    await signIn('codex')
    expect(await ask('codex', 'somebody-else')).toEqual({ unavailable: 'no-login' })
    const { anthropic } = JSON.parse(LOGINS.pi?.contents ?? '{}')
    await put('person', '.pi/agent/auth.json', JSON.stringify({ anthropic }))
    expect(await ask('pi')).toEqual({ unavailable: 'nothing-to-copy' })
    expect(await ask('antigravity')).toEqual({ unavailable: 'nothing-to-copy' })
  })
})
