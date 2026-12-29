/**
 * GIT AND GH IN A CLOUD SANDBOX (POD-9341; docs/design/cloud-sandboxes.md 3.8), the daemon's half.
 *
 *   git → `podium git-credential` → this socket → `gitCredentialRequest` → the server's sources
 *
 * The daemon learns that its machine is a sandbox from the server: the machine setting
 * `sandbox-git`, or a clone that says so (it may come before the setting on the first link). Then
 * {@link SandboxGit.ensure} opens the socket and writes two files under `<state>/sandbox-git`: a
 * git config included from the user's own, and a `gh` wrapper (`files.ts`). On any other machine
 * nothing here runs, and the server refuses its asks anyway.
 *
 * THE SOCKET is a unix socket only the daemon's own OS user can open (`user-socket.ts`): no port,
 * so nothing that forwards 127.0.0.1 reaches it. Every process in the sandbox runs as that user
 * and may ask; that is the design's rule (the sandbox is one member's, 5.3).
 *
 * NOTHING IS KEPT of a login: not in memory after its answer, not on disk, not in a log. What is
 * kept is the commit identity, the extra hosts, and the last refusal per address for a few
 * minutes, which is a sentence without a secret.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { delimiter, join } from 'node:path'
import { createLogger } from '@podium/logger'
import { httpsOriginUrl } from '@podium/model'
import {
  GitCredentialAsk,
  SANDBOX_GIT_SETTING_KEY,
  SandboxGitSetting,
} from '@podium/protocol/daemon'
import { listenUserSocket, type UserSocketServer } from '@podium/runtime/user-socket'
import { type GitRunner, runGit } from '../git/run-git'
import type { DaemonSettings } from '../settings'
import type { SandboxGitCalls } from './calls'
import { ghWrapperText, gitConfigText } from './files'
import { WELL_KNOWN_SSH_REWRITE_HOSTS } from './hosts'

const log = createLogger('daemon:sandbox-git')

/** The largest question the socket reads. */
const BODY_MAX_BYTES = 8 * 1024
/** How long a refusal can explain a failed clone, and how many are held. */
const REFUSAL_KEPT_MS = 35 * 60_000
const REFUSALS_KEPT = 64

export interface SandboxGitDeps {
  readonly calls: Pick<SandboxGitCalls, 'credential' | 'identity'>
  /** `<state>/sandbox-git`. */
  readonly folder: string
  readonly socketPath: string
  /** The `podium` argv this daemon runs from. */
  readonly podium: readonly string[]
  readonly git?: GitRunner
  /** The environment whose PATH finds `gh` for the daemon's own steps. */
  readonly env?: NodeJS.ProcessEnv
}

interface SavedFacts {
  readonly identity?: { name: string; email: string; source: 'machine' | 'account' }
  readonly hosts: readonly string[]
}

/** `host/owner/name`, as a refusal is remembered and looked up. */
const refusalKey = (host: string, path: string | undefined): string =>
  `${host}/${(path ?? '').replace(/^\/+/, '').replace(/\.git(?:\/.*)?$/, '')}`.toLowerCase()

export class SandboxGit {
  private ready: Promise<void> | undefined
  private server: UserSocketServer | undefined
  private facts: SavedFacts = { hosts: [] }
  private closed = false
  private readonly refusals = new Map<string, { sentence: string; at: number }>()

  constructor(private readonly deps: SandboxGitDeps) {}

  /** The git config file that names the helper. */
  get configPath(): string {
    return join(this.deps.folder, 'gitconfig')
  }

  /** The folder with `gh`, put ahead of PATH; undefined until this machine is set up. */
  get binFolder(): string | undefined {
    return this.server ? join(this.deps.folder, 'bin') : undefined
  }

  /** Set this machine up for a sandbox's git, once; a failed try is repeated by the next call. */
  async ensure(): Promise<void> {
    this.ready ??= this.setUp().catch((error: unknown) => {
      this.ready = undefined
      throw error
    })
    await this.ready
  }

  /** The setting, stored or new: set up and learn who the commits are by. */
  register(
    settings: Pick<DaemonSettings, 'registerSettingHandler' | 'currentSetting'>,
    machineId: () => string,
  ): () => void {
    const unregister = settings.registerSettingHandler(SANDBOX_GIT_SETTING_KEY, {
      schema: SandboxGitSetting,
      apply: async (_value, context) => {
        if (context.scope !== 'machine' || context.scopeId !== machineId()) {
          return { outcome: 'refused', reason: 'wrong-machine' }
        }
        await this.ensure()
        void this.learnIdentity()
        return { outcome: 'done' }
      },
    })
    // Acted on before this start: the socket and PATH are this process's, so they are made again.
    if (settings.currentSetting('machine', machineId(), SANDBOX_GIT_SETTING_KEY)) {
      void this.ensure().catch((err: unknown) =>
        log.warn('git was not set up for this sandbox', { err }),
      )
    }
    return unregister
  }

  /** A new link: the member's git identity may be known now (their own machine is online). */
  linkUp(): void {
    if (this.ready) void this.learnIdentity()
  }

  /**
   * The https address to clone `origin` from, with its host's ssh addresses rewritten from now on
   * (submodules, remotes an agent adds). An address with no host (a path) is returned as it is.
   */
  async cloneAddress(origin: string): Promise<string> {
    await this.ensure()
    const address = httpsOriginUrl(origin)
    if (address === undefined) return origin
    const host = new URL(address).host
    const known = [...WELL_KNOWN_SSH_REWRITE_HOSTS, ...this.facts.hosts]
    if (!known.includes(host))
      await this.save({ ...this.facts, hosts: [...this.facts.hosts, host] })
    return address
  }

  /** Why the server gave no login for `address` since `since` (epoch ms), if it was asked. */
  refusalFor(address: string, since: number): string | undefined {
    let url: URL
    try {
      url = new URL(address)
    } catch {
      return undefined
    }
    const refusal = this.refusals.get(refusalKey(url.host, url.pathname))
    return refusal && refusal.at >= since ? refusal.sentence : undefined
  }

  /** Ask who the member's commits are by, and write it. An account's name never replaces a
   *  machine's own git identity learned before. */
  async learnIdentity(): Promise<void> {
    try {
      const outcome = await this.deps.calls.identity()
      if (!('answer' in outcome) || this.closed) return
      const { ok, name, email, source } = outcome.answer
      if (!ok || !name || !email || !source) return
      const held = this.facts.identity
      if (source === 'account' && held?.source === 'machine') return
      if (held?.name === name && held.email === email && held.source === source) return
      await this.save({ ...this.facts, identity: { name, email, source } })
    } catch (err) {
      log.warn('the commit identity was not written', { err })
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.server?.close()
  }

  private async setUp(): Promise<void> {
    const { folder, socketPath } = this.deps
    const bin = join(folder, 'bin')
    await mkdir(bin, { recursive: true, mode: 0o700 })
    this.facts = await this.saved()
    await this.save(this.facts)
    const gh = join(bin, 'gh')
    await writeFile(gh, ghWrapperText(this.helper(), bin), { mode: 0o700 })
    await chmod(gh, 0o700)
    await this.include()
    this.server ??= await listenUserSocket(
      socketPath,
      (request, response) => void this.serve(request, response),
      'git credential socket',
    )
    // The daemon's own `gh` steps (a pull request, a repository list) use the same wrapper.
    const env = this.deps.env ?? process.env
    const path = env.PATH ?? ''
    if (!path.split(delimiter).includes(bin)) env.PATH = path ? `${bin}${delimiter}${path}` : bin
    log.info('git is set up for this sandbox')
  }

  private helper(): string[] {
    return [...this.deps.podium, 'git-credential', '--socket', this.deps.socketPath]
  }

  /** The user's own git config includes ours, once. */
  private async include(): Promise<void> {
    const git = this.deps.git ?? runGit
    const held = await git(['config', '--global', '--get-all', 'include.path'], this.deps.folder)
    if (held.stdout.split('\n').includes(this.configPath)) return
    const added = await git(
      ['config', '--global', '--add', 'include.path', this.configPath],
      this.deps.folder,
    )
    if (!added.ok) throw new Error(`git config could not be written: ${added.output.slice(0, 500)}`)
  }

  private async saved(): Promise<SavedFacts> {
    try {
      const raw = JSON.parse(
        await readFile(join(this.deps.folder, 'facts.json'), 'utf8'),
      ) as SavedFacts
      return {
        ...(raw.identity ? { identity: raw.identity } : {}),
        hosts: Array.isArray(raw.hosts) ? raw.hosts : [],
      }
    } catch {
      return { hosts: [] }
    }
  }

  private async save(facts: SavedFacts): Promise<void> {
    this.facts = facts
    await this.replace(join(this.deps.folder, 'facts.json'), `${JSON.stringify(facts)}\n`)
    await this.replace(
      this.configPath,
      gitConfigText({ helper: this.helper(), identity: facts.identity, hosts: facts.hosts }),
    )
  }

  /** Written whole: a git that reads the file at the same moment sees the old one or the new. */
  private async replace(path: string, text: string): Promise<void> {
    const next = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`
    await writeFile(next, text, { mode: 0o600 })
    await rename(next, path)
  }

  /** `POST /credential` with `{ protocol, host, path? }`: the login, or `{ ok: false, reason }`. */
  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const end = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    try {
      if (request.method !== 'POST' || request.url !== '/credential') return end(404, {})
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += (chunk as Buffer).length
        if (size > BODY_MAX_BYTES) return end(413, {})
        chunks.push(chunk as Buffer)
      }
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return end(400, {})
      }
      const ask = GitCredentialAsk.safeParse(body)
      if (!ask.success) {
        return end(200, { ok: false, reason: 'Podium gives git logins only for https addresses.' })
      }
      const outcome = await this.deps.calls.credential(ask.data)
      const refused =
        'refused' in outcome
          ? outcome.refused
          : outcome.answer.ok
            ? undefined
            : (outcome.answer.reason ?? 'Podium has no git login for this address.')
      if (refused !== undefined || !('answer' in outcome)) {
        this.remember(refusalKey(ask.data.host, ask.data.path), refused ?? '')
        return end(200, { ok: false, reason: refused })
      }
      const { username, password, expiresAt } = outcome.answer
      end(200, { ok: true, username, password, ...(expiresAt ? { expiresAt } : {}) })
    } catch (error) {
      // The class only: an error built from a body could repeat it.
      log.warn('a git login question failed', {
        error: error instanceof Error ? error.name : typeof error,
      })
      if (!response.headersSent) end(500, {})
    }
  }

  private remember(key: string, sentence: string): void {
    const now = Date.now()
    this.refusals.delete(key)
    this.refusals.set(key, { sentence, at: now })
    for (const [held, { at }] of this.refusals) {
      if (this.refusals.size <= REFUSALS_KEPT && now - at < REFUSAL_KEPT_MS) break
      this.refusals.delete(held)
    }
  }
}

/** This process's sandbox git, for the code no context reaches (the clone, a pull request). */
let current: SandboxGit | undefined

/** One per daemon process: set at its start, cleared at its close. */
export function useSandboxGit(sandboxGit: SandboxGit | undefined): void {
  current = sandboxGit
}

export const currentSandboxGit = (): SandboxGit | undefined => current

/** Whether this machine is set up as a sandbox: `gh` gets its login per call, from Podium. */
export const sandboxGitActive = (): boolean => current?.binFolder !== undefined
