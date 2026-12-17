/**
 * The CLI caches the signed device sign-in redeemed through the server's
 * local control socket. Old, unsigned caches belong to sign-in carry-over.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stateDir } from './config'

export interface MintedSession {
  token: string
  expiresAt: string
}

const CACHE_VERSION = 2

/** Where the CLI keeps the operator's credential between invocations. */
export function sessionTokenPath(at: string = stateDir()): string {
  return join(at, 'cli-session.json')
}

/** Persist a minted session for later CLI calls, owner-readable only. */
export function saveCachedSessionToken(session: MintedSession, at: string = stateDir()): void {
  const path = sessionTokenPath(at)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ version: CACHE_VERSION, ...session }, null, 2)}\n`, {
    mode: 0o600,
  })
}

/** The cached token if one is present and unexpired. Any problem — missing, unreadable,
 *  malformed, stale — reads as "no credential" rather than throwing: the caller's next
 *  step is a 401 that names the fix, which is a better error than a parse failure here. */
export function readCachedSessionToken(
  at: string = stateDir(),
  now: () => number = Date.now,
): string | undefined {
  let parsed: Partial<MintedSession> & { version?: number }
  try {
    parsed = JSON.parse(readFileSync(sessionTokenPath(at), 'utf8')) as Partial<MintedSession> & {
      version?: number
    }
  } catch {
    return undefined
  }
  if (parsed?.version !== CACHE_VERSION) return undefined
  if (typeof parsed.token !== 'string' || typeof parsed.expiresAt !== 'string') return undefined
  return Date.parse(parsed.expiresAt) > now() ? parsed.token : undefined
}

// ── Sign-ins to a server on another machine (POD-9037) ───────────────────────
//
// A machine that only runs a daemon paired to a server elsewhere keeps the
// person's CLI sign-in here, one entry per server origin. The entry is looked up
// by the exact origin the command is about to call, so after a re-pair to
// another server nothing of the old server's sign-in is ever sent to the new one.

const REMOTE_CACHE_VERSION = 1

export interface RemoteSignIn extends MintedSession {
  /** The device sign-in's public id, when the server named it; used to revoke it. */
  id?: string
}

/** Where the CLI keeps its sign-ins to servers on other machines. */
export function remoteSignInsPath(at: string = stateDir()): string {
  return join(at, 'cli-sign-ins.json')
}

function readRemoteSignIns(at: string): Record<string, RemoteSignIn> {
  try {
    const parsed = JSON.parse(readFileSync(remoteSignInsPath(at), 'utf8')) as {
      version?: number
      signIns?: unknown
    }
    if (parsed?.version !== REMOTE_CACHE_VERSION) return {}
    const signIns = parsed.signIns
    if (!signIns || typeof signIns !== 'object' || Array.isArray(signIns)) return {}
    return signIns as Record<string, RemoteSignIn>
  } catch {
    return {}
  }
}

function writeRemoteSignIns(signIns: Record<string, RemoteSignIn>, at: string): void {
  const path = remoteSignInsPath(at)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ version: REMOTE_CACHE_VERSION, signIns }, null, 2)}\n`, {
    mode: 0o600,
  })
}

/** The stored sign-in to exactly `origin`, if present and unexpired. Any problem reads as none. */
export function readRemoteSignIn(
  origin: string,
  at: string = stateDir(),
  now: () => number = Date.now,
): RemoteSignIn | undefined {
  const entry = readRemoteSignIns(at)[origin]
  if (!entry || typeof entry.token !== 'string' || typeof entry.expiresAt !== 'string')
    return undefined
  return Date.parse(entry.expiresAt) > now() ? entry : undefined
}

/** Keep a sign-in to `origin`, owner-readable only, beside any other origin's. */
export function saveRemoteSignIn(
  origin: string,
  signIn: RemoteSignIn,
  at: string = stateDir(),
): void {
  writeRemoteSignIns({ ...readRemoteSignIns(at), [origin]: signIn }, at)
}

/** Forget the sign-in to `origin`. Answers the removed entry, if there was one. */
export function removeRemoteSignIn(
  origin: string,
  at: string = stateDir(),
): RemoteSignIn | undefined {
  const all = readRemoteSignIns(at)
  const removed = all[origin]
  if (!removed) return undefined
  delete all[origin]
  writeRemoteSignIns(all, at)
  return removed
}

/** The form of a session token from before shared sign-in: 32 random bytes, base64url, unsigned. */
const OLD_SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/

/** A signed device sign-in token always carries a signature after a dot; an old token never does. */
export function isOldFormSessionToken(value: string): boolean {
  return OLD_SESSION_TOKEN.test(value)
}

// LEGACY(remove-after: 2027-06): reads the `cli-session.json` a `podium auth mint-session` from before shared sign-in wrote; removing it makes the host mint a new session once after such an upgrade.
/**
 * The token of an OLD-FORM cache file, unexpired: `{ token, expiresAt }` with
 * no version, as the command wrote it before shared sign-in. It is not a
 * credential any more. The `podium` command exchanges it once at the server's
 * status route for a signed device sign-in and rewrites the file
 * (docs/design/sign-in-carry-over.md, section 6.1). Never deletes the file.
 */
export function readOldFormSessionToken(
  at: string = stateDir(),
  now: () => number = Date.now,
): { token: string; expiresAt: string } | undefined {
  let parsed: Partial<MintedSession> & { version?: number }
  try {
    parsed = JSON.parse(readFileSync(sessionTokenPath(at), 'utf8')) as Partial<MintedSession> & {
      version?: number
    }
  } catch {
    return undefined
  }
  if (parsed?.version !== undefined) return undefined
  if (typeof parsed.token !== 'string' || typeof parsed.expiresAt !== 'string') return undefined
  if (!isOldFormSessionToken(parsed.token)) return undefined
  return Date.parse(parsed.expiresAt) > now()
    ? { token: parsed.token, expiresAt: parsed.expiresAt }
    : undefined
}

/**
 * The operator credential for a direct (non-relay) CLI call, or undefined when there is
 * none — which is the correct state on an instance with no password configured, where
 * same-machine requests are already admitted.
 *
 * PODIUM_SESSION_TOKEN wins over the cache so a caller can drive another instance, or a
 * short-lived session, without disturbing the stored one.
 */
export function resolveSessionToken(
  // `Record<string, string | undefined>`, not a one-key literal: Bun's `ProcessEnv`
  // declares no properties of its own, so a literal parameter type has nothing in
  // common with it and `= process.env` will not typecheck against one.
  env: Record<string, string | undefined> = process.env,
  at: string = stateDir(),
  now: () => number = Date.now,
): string | undefined {
  const fromEnv = env.PODIUM_SESSION_TOKEN?.trim()
  if (fromEnv) return fromEnv
  return readCachedSessionToken(at, now)
}
