/**
 * `podium git-credential` (POD-9341; docs/design/cloud-sandboxes.md 3.8): git's credential helper
 * in a cloud sandbox. The sandbox's daemon writes the git config that names it, with the socket it
 * answers on:
 *
 *   podium git-credential --socket <path> get|store|erase     (git adds the last word)
 *   podium git-credential --socket <path> gh-token -- <gh's arguments>
 *
 * `get` reads git's question on stdin, asks the daemon and prints the login on stdout, the only
 * place it goes. `store` and `erase` read their input and do nothing: no login is kept here. A
 * refusal is a sentence on stderr and `quit=1` on stdout, which makes git stop instead of asking
 * for a user name in a terminal nobody watches.
 *
 * `gh-token` prints `<host> <token>` for one run of `gh`, for the wrapper the daemon puts in front of
 * it: the wrapper gives `gh` the token for that host only, so no host is sent another's login.
 * It names the repository `gh` is about to work on when it can tell (`-R`, `GH_REPO`, the words of
 * `gh repo` and `gh api`, else the origin of the folder), so the login can be for that one alone.
 */
import { execFile } from 'node:child_process'
import { request } from 'node:http'
import { httpsOriginUrl } from '@podium/model'

/** Longer than the daemon's own limit, so its sentence arrives. */
const ANSWER_LIMIT_MS = 45_000
const INPUT_MAX_BYTES = 64 * 1024

export interface GitCredentialQuestion {
  readonly protocol: string
  readonly host: string
  readonly path?: string
}

export type GitCredentialReply =
  | { ok: true; username: string; password: string; expiresAt?: number }
  | { ok: false; reason: string }

export interface GitCredentialIo {
  readonly stdin: AsyncIterable<Buffer | string>
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
  readonly env: Readonly<Record<string, string | undefined>>
  readonly ask: (socket: string, question: GitCredentialQuestion) => Promise<GitCredentialReply>
  /** The origin of the repository of the current folder, if it is one. */
  readonly origin: () => Promise<string | undefined>
}

const askDaemon = (socket: string, question: GitCredentialQuestion): Promise<GitCredentialReply> =>
  new Promise((resolve) => {
    const failed = (): void =>
      resolve({
        ok: false,
        reason: 'Podium is not running in this sandbox, so there is no git login. Try again soon.',
      })
    const call = request(
      {
        socketPath: socket,
        path: '/credential',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        timeout: ANSWER_LIMIT_MS,
        // One question: no connection kept open for a next one, which would hold this process.
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('error', failed)
        response.on('end', () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString('utf8')) as GitCredentialReply
            if (reply.ok === true || typeof reply.reason === 'string') resolve(reply)
            else failed()
          } catch {
            failed()
          }
        })
      },
    )
    call.on('timeout', () => call.destroy(new Error('timeout')))
    call.on('error', failed)
    call.end(JSON.stringify(question))
  })

const folderOrigin = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile('git', ['config', '--get', 'remote.origin.url'], { timeout: 5_000 }, (error, out) =>
      resolve(error ? undefined : String(out).trim() || undefined),
    )
  })

const processIo = (): GitCredentialIo => ({
  stdin: process.stdin,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  env: process.env,
  ask: askDaemon,
  origin: folderOrigin,
})

/** The `key=value` lines git sends, up to the empty line. */
export function readQuestion(input: string): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const line of input.split('\n')) {
    if (line === '' || line === '\r') break
    const cut = line.indexOf('=')
    if (cut > 0) attributes.set(line.slice(0, cut), line.slice(cut + 1))
  }
  return attributes
}

/** `[HOST/]OWNER/REPO`, or an address, as `gh -R` takes it. */
function repositoryNamed(name: string, host: string): GitCredentialQuestion | undefined {
  const address = /^[^/:\s]+\/[^/:\s]+$/.test(name)
    ? `https://${host}/${name}`
    : /^[^/:\s]+\/[^/:\s]+\/[^/:\s]+$/.test(name)
      ? `https://${name}`
      : name
  const https = httpsOriginUrl(address)
  if (https === undefined) return undefined
  const url = new URL(https)
  return { protocol: 'https', host: url.host, path: url.pathname.replace(/^\/+/, '') }
}

/** `gh`'s words that need no login. */
const NO_LOGIN = new Set(['', 'help', 'version', 'completion', '--help', '-h', '--version'])

/** Well-known git hosts that run something else than GitHub. */
const NOT_GITHUB = new Set(['gitlab.com', 'bitbucket.org', 'codeberg.org', 'dev.azure.com'])

/** What `gh <args>` is about to talk to, or undefined when it talks to nobody. */
export async function ghQuestion(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  origin: () => Promise<string | undefined>,
): Promise<GitCredentialQuestion | undefined> {
  if (NO_LOGIN.has(args[0] ?? '')) return undefined
  const option = (...names: string[]): string | undefined => {
    for (const [index, arg] of args.entries()) {
      if (names.includes(arg)) return args[index + 1]
      const long = names.find((name) => name.startsWith('--') && arg.startsWith(`${name}=`))
      if (long) return arg.slice(long.length + 1)
    }
    return undefined
  }
  const host = option('--hostname') ?? env.GH_HOST ?? 'github.com'
  const named =
    option('-R', '--repo') ??
    env.GH_REPO ??
    // `gh repo clone owner/name`, `gh repo view owner/name`.
    (args[0] === 'repo'
      ? args.slice(2).find((arg) => /^[^-\s][^\s]*\/[^\s]+$/.test(arg))
      : undefined) ??
    // `gh api repos/owner/name/…`.
    (args[0] === 'api'
      ? args.map((arg) => /^\/?repos\/([^/{}\s]+\/[^/{}\s?]+)/.exec(arg)?.[1]).find(Boolean)
      : undefined)
  const chosen = named ? repositoryNamed(named, host) : undefined
  if (chosen) return chosen
  const here = await origin()
  const local = here ? repositoryNamed(here, host) : undefined
  // An explicit host wins over the folder's, and `gh` never talks to a host that is not GitHub.
  const explicit = option('--hostname') ?? env.GH_HOST
  if (local && (local.host === host || (!explicit && !NOT_GITHUB.has(local.host)))) return local
  return { protocol: 'https', host }
}

export async function gitCredentialMain(
  argv: readonly string[],
  io: GitCredentialIo = processIo(),
): Promise<number> {
  const args = [...argv]
  let socket: string | undefined
  if (args[0] === '--socket') {
    socket = args[1]
    args.splice(0, 2)
  }
  const operation = args.shift()
  // Everything after `gh-token --` is gh's own; any other flag is refused by name, on stderr only.
  const own = operation === 'gh-token' && args[0] === '--' ? [] : args
  const unknown = [operation, ...own].find((arg) => arg?.startsWith('-'))
  if (unknown !== undefined) return usage(io, unknown)
  if (operation === 'gh-token') {
    if (args[0] === '--') args.shift()
    if (!socket) return usage(io)
    const question = await ghQuestion(args, io.env, io.origin)
    if (question === undefined) return 0
    const reply = await io.ask(socket, question)
    if (reply.ok) io.stdout(`${question.host} ${reply.password}\n`)
    else io.stderr(`podium: ${reply.reason}\n`)
    return 0
  }
  if (operation !== 'get' && operation !== 'store' && operation !== 'erase') return usage(io)
  let input = ''
  for await (const chunk of io.stdin) {
    input += chunk.toString()
    if (input.length > INPUT_MAX_BYTES) break
  }
  // Nothing is stored here, so there is nothing to store or forget.
  if (operation !== 'get') return 0
  if (!socket) return usage(io)
  const asked = readQuestion(input)
  const path = asked.get('path')
  const reply = await io.ask(socket, {
    protocol: asked.get('protocol') ?? '',
    host: asked.get('host') ?? '',
    ...(path ? { path } : {}),
  })
  if (!reply.ok) {
    io.stderr(`podium: ${reply.reason}\n`)
    io.stdout('quit=1\n')
    return 0
  }
  io.stdout(
    [
      `username=${reply.username}`,
      `password=${reply.password}`,
      ...(reply.expiresAt ? [`password_expiry_utc=${Math.floor(reply.expiresAt / 1000)}`] : []),
      '',
    ].join('\n'),
  )
  return 0
}

function usage(io: GitCredentialIo, unknown?: string): number {
  if (unknown !== undefined) io.stderr(`podium git-credential: unknown flag ${unknown}\n`)
  io.stderr(
    'podium git-credential is git’s credential helper in a cloud sandbox. Git runs it; there is nothing to run by hand.\n',
  )
  return 2
}
