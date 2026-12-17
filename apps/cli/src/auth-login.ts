/**
 * `podium auth login` and `podium auth logout` (POD-9037): the sign-in of the `podium` command
 * on a machine paired to a server elsewhere.
 *
 * LOGIN IS THE PAIRING CEREMONY a phone uses (`/auth/mobile-pair/*`, decision POD-7368 B), with
 * no new server flow. A signed-in client app creates a pairing code; the command claims it
 * with a verifier only it holds, prints the three words the client app shows, and polls until
 * a person approves there. The sign-in it receives has its own kind, `cli`, and is stored for
 * this machine's server origin only (`cli-sign-ins.json`). The secret never reaches argv's
 * echo, a log line or an error text: the pairing link is a short-lived claim ticket, and the
 * verifier exists only in this process, so Ctrl-C or an expired code leaves nothing anyone
 * can redeem.
 */
import { createHash, randomBytes } from 'node:crypto'
import { hostname as osHostname } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { type MobilePairingEnvelope, parseMobilePairingUrl } from '@podium/protocol'
import { loadConfig, type PodiumConfig, stateDir } from '@podium/runtime/config'
import {
  readRemoteSignIn,
  removeRemoteSignIn,
  saveRemoteSignIn,
} from '@podium/runtime/session-token'
import {
  NotConnectedError,
  resolveServerEndpoint,
  type ServerEndpoint,
  unreachableMessage,
} from './operator-client'

export class AuthLoginError extends Error {}

export interface AuthLoginIo {
  print(line: string): void
  printErr(line: string): void
}

export interface AuthLoginDeps {
  endpoint?: () => ServerEndpoint
  config?: PodiumConfig
  /** The state directory that holds the CLI's sign-ins. */
  at?: string
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Reads the pairing link when none was given on the command line. */
  readLink?: () => Promise<string | undefined>
  /** The name this machine's sign-in is listed under. */
  hostname?: () => string
  /** How often to ask whether the pairing was approved. */
  pollMs?: number
  /** Stops waiting; resolves when the person cancels (Ctrl-C). */
  cancelled?: Promise<void>
}

const SECURE_REQUIRED = /secure HTTPS is required/i

function pairedEndpoint(verb: string, endpoint: () => ServerEndpoint): ServerEndpoint {
  let resolved: ServerEndpoint
  try {
    resolved = endpoint()
  } catch (error) {
    if (error instanceof NotConnectedError) throw new AuthLoginError(error.message)
    throw error
  }
  if (resolved.kind === 'local') {
    throw new AuthLoginError(
      `\`podium auth ${verb}\` is for a machine paired to a server elsewhere; this machine runs ` +
        `its own server (${resolved.origin}), and the podium command here needs no sign-in.`,
    )
  }
  return resolved
}

/** The name the sign-in is listed under: the host name, printable and short. */
export function cliSignInName(raw: string): string {
  const name = raw.replace(/[^\x20-\x7e]/g, '').trim()
  return (name || 'this machine').slice(0, 120)
}

async function readLinkFromTerminal(io: AuthLoginIo): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
  try {
    io.printErr(
      'In a client app signed in to this workspace (web, desktop or phone), open Settings → ' +
        'Account → Pair a phone, and copy the link it shows.',
    )
    return (await rl.question('Paste the pairing link: ')).trim()
  } finally {
    rl.close()
  }
}

type Fetch = typeof fetch

async function post(
  fetchImpl: Fetch,
  endpoint: ServerEndpoint,
  path: string,
  body: object,
  workspaceId: string | undefined,
  extra: Record<string, string> = {},
): Promise<Response> {
  try {
    return await fetchImpl(`${endpoint.origin}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(workspaceId ? { 'Podium-Workspace-Id': workspaceId } : {}),
        ...extra,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new AuthLoginError(unreachableMessage(endpoint, error))
  }
}

async function errorText(response: Response): Promise<string> {
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined
  return typeof body?.error === 'string' ? body.error : ''
}

export async function authLogin(
  argv: string[],
  io: AuthLoginIo,
  deps: AuthLoginDeps = {},
): Promise<void> {
  const endpoint = pairedEndpoint('login', deps.endpoint ?? (() => resolveServerEndpoint()))
  const config = deps.config ?? loadConfig()
  const fetchImpl = deps.fetchImpl ?? fetch
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const at = deps.at ?? stateDir()

  const given = argv.find((arg) => !arg.startsWith('--'))
  const raw = given ?? (await (deps.readLink ?? (() => readLinkFromTerminal(io)))())
  if (!raw) {
    throw new AuthLoginError(
      'usage: podium auth login <pairing-link>. Create the link in a client app signed in to ' +
        'this workspace: Settings → Account → Pair a phone.',
    )
  }
  let envelope: MobilePairingEnvelope
  try {
    // The one parser every client app uses for this link (https fragment or podium:// bridge).
    envelope = parseMobilePairingUrl(raw.trim(), now())
  } catch (error) {
    throw new AuthLoginError(
      error instanceof Error && /expired/.test(error.message)
        ? 'This pairing link has expired. Create a new one and run `podium auth login` again.'
        : 'This is not a valid Podium pairing link.',
    )
  }
  if (envelope.mode !== 'pair') {
    throw new AuthLoginError(
      `That server runs without sign-in; the podium command needs no \`podium auth login\` for it.`,
    )
  }
  if (config.workspaceId && envelope.workspaceId && envelope.workspaceId !== config.workspaceId) {
    throw new AuthLoginError(
      `This link is for another workspace than the one this machine belongs to ` +
        `(${config.workspaceId}). Create the link in a client app signed in to that workspace.`,
    )
  }
  const workspaceId = config.workspaceId ?? envelope.workspaceId

  // The verifier: 32 random bytes that never leave this process. The server keeps their hash.
  const secret = randomBytes(32)
  const claimHash = createHash('sha256').update(secret).digest('hex')
  const name = cliSignInName((deps.hostname ?? osHostname)())
  // Claimed at THIS machine's server, where the sign-in will be used, whatever server the
  // link names: a code from anywhere else is unknown there and refused.
  const claim = await post(
    fetchImpl,
    endpoint,
    '/auth/mobile-pair/claim',
    {
      pairCode: envelope.pairCode,
      claimHash,
      deviceId: `cli:${name}`,
      deviceName: name,
      platform: 'unknown',
      client: 'cli',
    },
    workspaceId,
  )
  if (!claim.ok) {
    const why = await errorText(claim)
    if (SECURE_REQUIRED.test(why))
      throw new AuthLoginError(
        `${endpoint.origin} does not reach the server over HTTPS, and signing in needs it. ` +
          'Pair this machine through the server’s HTTPS address.',
      )
    if (claim.status === 429)
      throw new AuthLoginError('Too many pairing attempts. Wait a minute, then try again.')
    throw new AuthLoginError(
      `${endpoint.origin} did not accept this pairing link: it has expired, was already used, ` +
        'or was made by another server. Create a new one and run `podium auth login` again.',
    )
  }
  const claimed = (await claim.json()) as { claimId: string; phrase: string[]; expiresAt: string }
  const expiresAt = Date.parse(claimed.expiresAt)
  io.printErr(`Signing in to ${endpoint.origin} as "${name}".`)
  io.printErr(
    'In the client app that shows the pairing code, check that it shows these words, then approve:',
  )
  io.printErr(`    ${claimed.phrase.join(' · ')}`)
  io.printErr('Waiting for approval… (Ctrl-C cancels; nothing is saved until it is approved)')

  let cancelled = false
  void deps.cancelled?.then(() => {
    cancelled = true
  })
  const body = { claimId: claimed.claimId, claimSecret: secret.toString('base64url') }
  for (;;) {
    if (cancelled) throw new AuthLoginError('Cancelled. Nothing was saved.')
    const answer = await post(fetchImpl, endpoint, '/auth/mobile-pair/complete', body, workspaceId)
    if (answer.status === 202) {
      if (now() >= expiresAt) break
      await Promise.race([sleep(deps.pollMs ?? 2_000), deps.cancelled ?? new Promise(() => {})])
      continue
    }
    if (answer.ok) {
      const done = (await answer.json()) as { token?: unknown; expiresAt?: unknown }
      if (typeof done.token !== 'string' || typeof done.expiresAt !== 'string')
        throw new AuthLoginError(`${endpoint.origin} approved the sign-in but returned none.`)
      saveRemoteSignIn(endpoint.origin, { token: done.token, expiresAt: done.expiresAt }, at)
      io.print(`Signed in to ${endpoint.origin}. Expires ${done.expiresAt}.`)
      return
    }
    if (answer.status === 429)
      throw new AuthLoginError('Too many pairing attempts. Wait a minute, then try again.')
    // The server answers a refused and an expired request alike; the clock tells them apart.
    if (now() < expiresAt)
      throw new AuthLoginError(
        'The sign-in was refused in the client app. Nothing was saved. If that was a mistake, ' +
          'create a new pairing code and run `podium auth login` again.',
      )
    break
  }
  throw new AuthLoginError(
    'The pairing code expired before it was approved. Nothing was saved. Create a new one and ' +
      'run `podium auth login` again.',
  )
}

/**
 * Ends this machine's sign-in at its server and forgets it here. Forgets it even when the
 * server cannot be reached, and then says how to end it from a client app.
 */
export async function authLogout(io: AuthLoginIo, deps: AuthLoginDeps = {}): Promise<void> {
  const endpoint = pairedEndpoint('logout', deps.endpoint ?? (() => resolveServerEndpoint()))
  const config = deps.config ?? loadConfig()
  const at = deps.at ?? stateDir()
  const stored = readRemoteSignIn(endpoint.origin, at, () => 0)
  if (!stored) {
    removeRemoteSignIn(endpoint.origin, at)
    io.print(`Not signed in to ${endpoint.origin}.`)
    return
  }
  let ended: string | undefined
  try {
    const answer = await post(
      deps.fetchImpl ?? fetch,
      endpoint,
      '/auth/logout',
      {},
      config.workspaceId,
      { authorization: `Bearer ${stored.token}` },
    )
    if (!answer.ok) ended = `${endpoint.origin} answered ${answer.status}`
  } catch (error) {
    ended = error instanceof Error ? error.message : String(error)
  } finally {
    removeRemoteSignIn(endpoint.origin, at)
  }
  if (ended !== undefined) {
    throw new AuthLoginError(
      `Signed out here, but the server did not confirm it ended the sign-in (${ended}). End it ` +
        'from the sign-in list in a client app: Settings → Account → Where you’re signed in.',
    )
  }
  io.print(`Signed out of ${endpoint.origin}.`)
}
