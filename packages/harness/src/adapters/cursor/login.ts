import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HarnessEnvironment, HarnessLogin } from '../../manifest.js'
import { fingerprintForLoginIdentity } from '../shared/login-identity.js'

/** Config and file credentials have different selectors in Cursor Agent. */
export function cursorLoginRoots(
  home: string,
  env: HarnessEnvironment,
  platform = process.platform,
): { config: string; credentials: string } {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return {
    config: env.CURSOR_CONFIG_DIR?.trim() || (xdg ? join(xdg, 'cursor') : join(home, '.cursor')),
    credentials:
      platform === 'darwin'
        ? join(home, '.cursor')
        : platform === 'win32'
          ? join(env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'Cursor')
          : join(xdg || join(home, '.config'), 'cursor'),
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readRecord(path: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return undefined
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Decode only identity, never validate or refresh a provider token. */
function tokenSubject(token: string): string | undefined {
  try {
    return text(
      record(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()))?.sub,
    )
  } catch {
    return undefined
  }
}

/**
 * Cursor status/whoami uses this token-pair rule too, even for expired tokens.
 * Its account fetch adds network traffic without validating the saved login.
 * A refreshable login stays signed in; Cursor owns refreshing it on use.
 */
export function detectCursorLogin(
  home: string,
  env: HarnessEnvironment,
  platform = process.platform,
): HarnessLogin {
  if (env.AGENT_CLI_CREDENTIAL_STORE === 'memory') return { state: 'out' }
  // The default macOS backend is the keychain, not the file we can read.
  if (platform === 'darwin' && env.AGENT_CLI_CREDENTIAL_STORE !== 'file') {
    return { state: 'unknown' }
  }
  const roots = cursorLoginRoots(home, env, platform)
  const auth = readRecord(join(roots.credentials, 'auth.json'))
  const accessToken = text(auth?.accessToken)
  if (!accessToken || !text(auth?.refreshToken)) return { state: 'out' }

  const subject = tokenSubject(accessToken)
  if (!subject) return { state: 'in', account: 'Cursor login' }

  // cli-config.json can retain a previous account. Its authId must match the
  // current access token before any cached email or display name is shown.
  const info = record(readRecord(join(roots.config, 'cli-config.json'))?.authInfo)
  const matches = text(info?.authId) === subject
  const email = matches ? text(info?.email) : undefined
  const displayName = matches ? text(info?.displayName) : undefined
  return {
    state: 'in',
    account: email ?? displayName ?? 'Cursor login',
    identity: {
      fingerprint: fingerprintForLoginIdentity(subject),
      providerAccountId: subject,
      ...(email ? { email } : {}),
    },
  }
}
