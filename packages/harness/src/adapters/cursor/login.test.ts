import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cursorManifest } from './index.js'
import { cursorLoginRoots, detectCursorLogin } from './login.js'

const subject = 'auth0|fixture-account'
const token = (claims: Record<string, unknown>) =>
  `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`
const pair = { accessToken: token({ sub: subject, exp: 1 }), refreshToken: 'fixture-refresh' }

let home: string
function write(folder: string, name: string, value: unknown) {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, name), JSON.stringify(value))
}
function auth(value: unknown = pair) {
  write(join(home, '.config/cursor'), 'auth.json', value)
}
function profile(value: unknown, folder = join(home, '.cursor')) {
  write(folder, 'cli-config.json', { authInfo: value })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cursor-login-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('Cursor local login', () => {
  it('reports a missing or malformed auth file as signed out, like native status', () => {
    expect(detectCursorLogin(home, {}, 'linux')).toEqual({ state: 'out' })
    auth()
    writeFileSync(join(home, '.config/cursor/auth.json'), '{incomplete')
    expect(detectCursorLogin(home, {}, 'linux')).toEqual({ state: 'out' })
  })

  it.each([
    null,
    [],
    'token',
    {},
    { accessToken: 'access' },
    { refreshToken: 'refresh' },
    { accessToken: ' ', refreshToken: 'refresh' },
    { accessToken: 'access', refreshToken: '' },
    { accessToken: {}, refreshToken: 'refresh' },
    { accessToken: 'access', refreshToken: 1 },
  ])('requires both nonempty token strings: %j', (value) => {
    auth(value)
    expect(detectCursorLogin(home, {}, 'linux')).toEqual({ state: 'out' })
  })

  it('keeps an expired token pair signed in without refreshing it, as status does', () => {
    auth()
    const path = join(home, '.config/cursor/auth.json')
    const before = readFileSync(path, 'utf8')
    expect(detectCursorLogin(home, {}, 'linux')).toMatchObject({
      state: 'in',
      account: 'Cursor login',
      identity: { providerAccountId: subject },
    })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it.each([
    'opaque-token',
    'a.not-json.b',
    token({ sub: 7 }),
    token({ exp: 1 }),
  ])('accepts a token pair without readable identity: %s', (accessToken) => {
    auth({ ...pair, accessToken })
    profile({ authId: subject, email: 'person@example.com' })
    expect(detectCursorLogin(home, {}, 'linux')).toEqual({ state: 'in', account: 'Cursor login' })
  })

  it('reports a matching cached account and a stable token-free identity', () => {
    auth()
    profile({ authId: subject, email: ' person@example.com ', displayName: 'Example Person' })
    const login = detectCursorLogin(home, {}, 'linux')
    expect(login).toEqual({
      state: 'in',
      account: 'person@example.com',
      identity: {
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        email: 'person@example.com',
        providerAccountId: subject,
      },
    })
    const fingerprint = login.identity?.fingerprint
    auth({ ...pair, accessToken: token({ sub: subject, exp: 2 }) })
    expect(detectCursorLogin(home, {}, 'linux').identity?.fingerprint).toBe(fingerprint)
    expect(JSON.stringify(login)).not.toContain(pair.refreshToken)
    expect(JSON.stringify(login)).not.toContain(pair.accessToken)
  })

  it('uses a matching display name when the cached email is absent', () => {
    auth()
    profile({ authId: subject, displayName: 'Example Person' })
    expect(detectCursorLogin(home, {}, 'linux').account).toBe('Example Person')
  })

  it.each([
    null,
    [],
    { email: 'person@example.com' },
    { authId: 'other-account', email: 'person@example.com' },
  ])('does not label the login with a stale or unmatched cached account: %j', (info) => {
    auth()
    profile(info)
    expect(detectCursorLogin(home, {}, 'linux')).toMatchObject({
      state: 'in',
      account: 'Cursor login',
      identity: { providerAccountId: subject },
    })
    expect(detectCursorLogin(home, {}, 'linux').identity).not.toHaveProperty('email')
  })

  it('reads credentials from XDG and identity from CURSOR_CONFIG_DIR, without fallback', () => {
    const xdg = join(home, 'xdg')
    const config = join(home, 'config')
    const env = { XDG_CONFIG_HOME: xdg, CURSOR_CONFIG_DIR: config }
    auth()
    profile({ authId: subject, email: 'stale@example.com' })
    write(config, 'auth.json', pair)
    expect(detectCursorLogin(home, env, 'linux')).toEqual({ state: 'out' })
    write(join(xdg, 'cursor'), 'auth.json', pair)
    profile({ authId: subject, email: 'person@example.com' }, config)
    expect(detectCursorLogin(home, env, 'linux').account).toBe('person@example.com')
    expect(detectCursorLogin(home, { XDG_CONFIG_HOME: xdg }, 'linux').account).toBe('Cursor login')
    profile({ authId: subject, email: 'xdg@example.com' }, join(xdg, 'cursor'))
    expect(detectCursorLogin(home, { XDG_CONFIG_HOME: xdg }, 'linux').account).toBe(
      'xdg@example.com',
    )
  })

  it('uses only the supplied home and env, even when the process has selectors', () => {
    auth()
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'ambient'))
    vi.stubEnv('CURSOR_CONFIG_DIR', join(home, 'ambient-config'))
    expect(detectCursorLogin(home, {}, 'linux').state).toBe('in')
    expect(detectCursorLogin(join(home, 'podium-home'), {}, 'linux')).toEqual({ state: 'out' })
  })

  it('leaves an unmeasured macOS keychain login unknown and honors explicit file or memory stores', () => {
    write(join(home, '.cursor'), 'auth.json', pair)
    expect(detectCursorLogin(home, {}, 'darwin')).toEqual({ state: 'unknown' })
    expect(detectCursorLogin(home, { AGENT_CLI_CREDENTIAL_STORE: 'file' }, 'darwin').state).toBe(
      'in',
    )
    auth()
    expect(detectCursorLogin(home, { AGENT_CLI_CREDENTIAL_STORE: 'memory' }, 'linux')).toEqual({
      state: 'out',
    })
  })

  it('wires inventory and login identity to the same local read', () => {
    const env = { AGENT_CLI_CREDENTIAL_STORE: 'file' }
    const roots = cursorLoginRoots(home, env)
    write(roots.credentials, 'auth.json', pair)
    profile({ authId: subject, email: 'person@example.com' }, roots.config)
    const login = cursorManifest.inventory.detectLogin(home, env)
    expect(login.state).toBe('in')
    const identity = cursorManifest.inventory.loginIdentity
    expect(identity.supported).toBe(true)
    if (!identity.supported) throw new Error('Cursor local identity is required')
    expect(identity.value(home, env)).toEqual(login.identity)
    expect(cursorManifest.inventory.loginCommandProbe.supported).toBe(false)
  })
})

describe('Cursor login folders', () => {
  it('keeps Linux file auth separate from config and treats blank selectors as unset', () => {
    expect(cursorLoginRoots(home, {}, 'linux')).toEqual({
      config: join(home, '.cursor'),
      credentials: join(home, '.config/cursor'),
    })
    expect(
      cursorLoginRoots(home, { CURSOR_CONFIG_DIR: ' ', XDG_CONFIG_HOME: '' }, 'linux'),
    ).toEqual(cursorLoginRoots(home, {}, 'linux'))
    expect(cursorLoginRoots(home, { XDG_CONFIG_HOME: '/xdg' }, 'linux')).toEqual({
      config: '/xdg/cursor',
      credentials: '/xdg/cursor',
    })
  })

  it('uses the native macOS and Windows file-backend paths', () => {
    expect(cursorLoginRoots(home, {}, 'darwin').credentials).toBe(join(home, '.cursor'))
    expect(cursorLoginRoots(home, {}, 'win32').credentials).toBe(
      join(home, 'AppData/Roaming/Cursor'),
    )
    expect(
      cursorLoginRoots(home, { APPDATA: '/roaming', XDG_CONFIG_HOME: '/ignored' }, 'win32')
        .credentials,
    ).toBe('/roaming/Cursor')
  })
})
