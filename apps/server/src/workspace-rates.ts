/**
 * THE TRAFFIC LIMITS ONE SERVER PROCESS KEEPS PER WORKSPACE AND PER SOCKET (POD-8459), so that one
 * workspace's traffic cannot take the process's CPU and event loop from the others. The socket
 * and machine-link counts are workspace-limits.ts; these are rates.
 *
 * Token buckets, all in this process's memory, refilled when they are read (no timer):
 *
 * | rate                                  | per             | over it                             |
 * | ------------------------------------- | --------------- | ----------------------------------- |
 * | client frames                         | client socket   | dropped, one notice a second; 30 s  |
 * |                                       |                 | over closes the socket with 4431    |
 * | daemon frames                         | daemon link     | held in order and handled later     |
 * | daemon bytes, after inflate           | daemon link     | held in order and handled later     |
 * |                                       | and workspace   |                                     |
 * | daemon handling time (ms of the loop) | daemon link     | held in order and handled later     |
 * |                                       | and workspace   |                                     |
 * | terminal input bytes                  | workspace       | dropped like a client frame         |
 * | terminal output bytes, fanned out     | workspace       | not sent: the viewer is owed the    |
 * |                                       |                 | latest screen, as for a slow viewer |
 * | machine queries                       | workspace       | refused `workspace-rate-limited`    |
 * | machine commands created              | workspace       | refused `workspace-rate-limited`    |
 *
 * A bucket holds {@link RATE_BURST_SECONDS} seconds of its rate. Counting is per process on
 * purpose: these protect this process's own loop. A limit that must hold across processes (sign-in
 * attempts) is not one of these.
 *
 * Process settings, read once at start like workspace-limits.ts (docs/configuration.md); a start
 * option overrides each, and a malformed value fails the start naming the setting. None applies
 * to a workspace held permanently (a self-hosted server's one workspace).
 *
 * No statement is run for any of this: a bucket is two numbers.
 */
import type { WorkspaceId } from '@podium/model'
import { DaemonLinkLedger, resolveDaemonLinkMemoryBytes } from './gateway/daemon-link-ledger'

export interface WorkspaceRates {
  /** Frames one client socket (`/client`) may send per second. */
  readonly clientFrames: number
  /** Frames one daemon link (`/daemon`, `/machine`) is handled at per second. */
  readonly daemonFrames: number
  /**
   * Bytes of frames one daemon link is handled at per second, counted after inflate (POD-8714):
   * a compressible frame costs what it parses to, not what it took on the wire.
   */
  readonly daemonBytes: number
  /** The same bytes, all daemon links of one workspace summed. */
  readonly daemonWorkspaceBytes: number
  /**
   * Milliseconds of this process's loop one daemon link's frames may take per second, parse and
   * synchronous handling measured per frame (POD-8714): a frame that is cheap on the wire but
   * slow to parse is charged what it cost.
   */
  readonly daemonHandlingMs: number
  /** The same time, all daemon links of one workspace summed. */
  readonly daemonWorkspaceHandlingMs: number
  /** Terminal input bytes the client sockets of one workspace may send per second. */
  readonly terminalInputBytes: number
  /** Terminal output bytes one workspace's viewers may be sent per second, all viewers summed. */
  readonly terminalOutputBytes: number
  /** Machine queries this process asks of one workspace's machines per second. */
  readonly machineQueries: number
  /** Machine commands this process creates for one workspace per second. */
  readonly machineCommands: number
}

/** A bucket holds this many seconds of its rate: the burst. */
export const RATE_BURST_SECONDS = 4

export const DEFAULT_WORKSPACE_RATES: WorkspaceRates = {
  clientFrames: 50,
  daemonFrames: 500,
  daemonBytes: 8 * 1024 * 1024,
  daemonWorkspaceBytes: 16 * 1024 * 1024,
  daemonHandlingMs: 250,
  daemonWorkspaceHandlingMs: 400,
  terminalInputBytes: 64 * 1024,
  terminalOutputBytes: 4 * 1024 * 1024,
  machineQueries: 20,
  machineCommands: 10,
}

export const WORKSPACE_RATE_SETTINGS: Record<keyof WorkspaceRates, string> = {
  clientFrames: 'PODIUM_WORKSPACE_CLIENT_FRAMES_PER_SECOND',
  daemonFrames: 'PODIUM_WORKSPACE_DAEMON_FRAMES_PER_SECOND',
  daemonBytes: 'PODIUM_WORKSPACE_DAEMON_BYTES_PER_SECOND',
  daemonWorkspaceBytes: 'PODIUM_WORKSPACE_DAEMON_WORKSPACE_BYTES_PER_SECOND',
  daemonHandlingMs: 'PODIUM_WORKSPACE_DAEMON_HANDLING_MS_PER_SECOND',
  daemonWorkspaceHandlingMs: 'PODIUM_WORKSPACE_DAEMON_WORKSPACE_HANDLING_MS_PER_SECOND',
  terminalInputBytes: 'PODIUM_WORKSPACE_TERMINAL_INPUT_BYTES_PER_SECOND',
  terminalOutputBytes: 'PODIUM_WORKSPACE_TERMINAL_OUTPUT_BYTES_PER_SECOND',
  machineQueries: 'PODIUM_WORKSPACE_MACHINE_QUERIES_PER_SECOND',
  machineCommands: 'PODIUM_WORKSPACE_MACHINE_COMMANDS_PER_SECOND',
}

const RATE_KEYS = Object.keys(WORKSPACE_RATE_SETTINGS) as (keyof WorkspaceRates)[]

function positive(name: string, raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive whole number, got ${JSON.stringify(raw)}`)
  return value
}

/** The process's rates: the start option, else the setting, else the default. */
export function resolveWorkspaceRates(
  env: Readonly<Record<string, string | undefined>>,
  overrides: Partial<WorkspaceRates> = {},
): WorkspaceRates {
  const rates = {} as Record<keyof WorkspaceRates, number>
  for (const key of RATE_KEYS) {
    const override = overrides[key]
    const raw = env[WORKSPACE_RATE_SETTINGS[key]]
    rates[key] =
      override !== undefined
        ? positive(key, override)
        : raw !== undefined && raw.trim() !== ''
          ? positive(WORKSPACE_RATE_SETTINGS[key], raw)
          : DEFAULT_WORKSPACE_RATES[key]
  }
  return rates
}

/**
 * A TOKEN BUCKET: `rate` tokens a second, at most `burst` held. Refilled from the clock when it is
 * read, so it needs no timer. A take larger than the burst passes when the bucket is full and
 * leaves it in debt, so one large frame is slowed, never refused forever.
 */
export class TokenBucket {
  private tokens: number
  private at: number

  constructor(
    readonly rate: number,
    readonly burst: number,
    now: number,
  ) {
    this.tokens = burst
    this.at = now
  }

  private refill(now: number): void {
    if (now > this.at) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) * this.rate) / 1000)
      this.at = now
    }
  }

  /**
   * Take `n` tokens whether they are there or not: a cost known only once it was paid (the time
   * a frame took). The bucket may go into debt, and {@link waitMs} of 0 tokens says how long it
   * stays there.
   */
  charge(now: number, n: number): void {
    this.refill(now)
    this.tokens -= n
  }

  /** Take `n` tokens if they are there; false takes nothing. */
  take(now: number, n = 1): boolean {
    this.refill(now)
    if (this.tokens < Math.min(n, this.burst)) return false
    this.tokens -= n
    return true
  }

  /** Milliseconds until a take of `n` would pass; 0 when it would now. 0 tokens: out of debt. */
  waitMs(now: number, n = 1): number {
    this.refill(now)
    const missing = Math.min(n, this.burst) - this.tokens
    return missing <= 0 ? 0 : Math.ceil((missing * 1000) / this.rate)
  }

  /** Whether it holds its whole burst: a full bucket carries no state worth keeping. */
  full(now: number): boolean {
    this.refill(now)
    return this.tokens >= this.burst
  }
}

/** A bucket of `rate` per second holding {@link RATE_BURST_SECONDS} seconds of it. */
export const bucketOf = (rate: number, now: number): TokenBucket =>
  new TokenBucket(rate, rate * RATE_BURST_SECONDS, now)

/** The rates kept per workspace. */
export type WorkspaceRateKind =
  | 'daemonWorkspaceBytes'
  | 'daemonWorkspaceHandlingMs'
  | 'terminalInputBytes'
  | 'terminalOutputBytes'
  | 'machineQueries'
  | 'machineCommands'

/** Every limit, for the refusal counts. */
export type RateLimitKind = keyof WorkspaceRates

/** Workspaces with buckets at once; past it the oldest entry goes (it is made again, full). */
export const MAX_RATED_WORKSPACES = 4096

export interface WorkspaceRateLimiterDeps {
  readonly rates: WorkspaceRates
  /** A workspace held permanently (a self-hosted server's one): no limit applies. */
  readonly exempt?: (workspaceId: WorkspaceId) => boolean
  readonly now?: () => number
  /**
   * What every daemon link of the process may hold and have in flight, in bytes
   * (gateway/daemon-link-ledger.ts); by default sized to the machine's memory.
   */
  readonly linkMemoryBytes?: number
}

/**
 * THE PROCESS'S LIMITER: the per-workspace buckets, and the per-socket buckets' rates. One per
 * process ({@link configureWorkspaceRates}); every site reads it with {@link workspaceRates}.
 */
export class WorkspaceRateLimiter {
  readonly rates: WorkspaceRates
  private readonly exemptOf: (workspaceId: WorkspaceId) => boolean
  readonly now: () => number
  /** What the process's daemon links hold and have in flight (POD-8714). */
  readonly links: DaemonLinkLedger
  private readonly buckets = new Map<WorkspaceId, Partial<Record<WorkspaceRateKind, TokenBucket>>>()
  /** What each limit refused (dropped, held, or answered 429) since the process started. */
  readonly refused: Record<RateLimitKind, number> = {
    clientFrames: 0,
    daemonFrames: 0,
    daemonBytes: 0,
    daemonWorkspaceBytes: 0,
    daemonHandlingMs: 0,
    daemonWorkspaceHandlingMs: 0,
    terminalInputBytes: 0,
    terminalOutputBytes: 0,
    machineQueries: 0,
    machineCommands: 0,
  }

  constructor(deps: WorkspaceRateLimiterDeps) {
    this.rates = deps.rates
    this.exemptOf = deps.exempt ?? (() => false)
    this.now = deps.now ?? Date.now
    this.links = new DaemonLinkLedger({
      processBytes: deps.linkMemoryBytes ?? resolveDaemonLinkMemoryBytes({}),
    })
  }

  exempt(workspaceId: WorkspaceId | string): boolean {
    return this.exemptOf(workspaceId as WorkspaceId)
  }

  /**
   * Take `amount` from the workspace's bucket of `kind`. True: go on. False: over the rate, and
   * counted. A workspace held permanently always passes.
   */
  admit(workspaceId: WorkspaceId | string, kind: WorkspaceRateKind, amount = 1): boolean {
    const bucket = this.workspaceBucket(workspaceId, kind)
    if (bucket === undefined || bucket.take(this.now(), amount)) return true
    this.refused[kind] += 1
    return false
  }

  /**
   * The workspace's bucket of `kind`, made full on first use; undefined for a workspace held
   * permanently. For a site that waits for its bucket rather than refusing (a daemon link's
   * frames): it reads the bucket again at each frame, so a bucket evicted and made again is
   * picked up.
   */
  workspaceBucket(
    workspaceId: WorkspaceId | string,
    kind: WorkspaceRateKind,
  ): TokenBucket | undefined {
    const id = workspaceId as WorkspaceId
    if (this.exemptOf(id)) return undefined
    const now = this.now()
    let entry = this.buckets.get(id)
    if (entry === undefined) {
      if (this.buckets.size >= MAX_RATED_WORKSPACES) this.evict(now)
      entry = {}
      this.buckets.set(id, entry)
    }
    let bucket = entry[kind]
    if (bucket === undefined) {
      bucket = bucketOf(this.rates[kind], now)
      entry[kind] = bucket
    }
    return bucket
  }

  /** A new bucket for one socket's frames (`clientFrames`) or one link's (`daemon…`). */
  socketBucket(
    kind: 'clientFrames' | 'daemonFrames' | 'daemonBytes' | 'daemonHandlingMs',
  ): TokenBucket {
    return bucketOf(this.rates[kind], this.now())
  }

  /** Count a refusal a socket's own bucket made. */
  countRefused(kind: RateLimitKind, n = 1): void {
    this.refused[kind] += n
  }

  /** Make room: drop full buckets' entries, else the oldest entry. */
  private evict(now: number): void {
    for (const [id, entry] of this.buckets) {
      if (Object.values(entry).every((bucket) => bucket?.full(now) !== false))
        this.buckets.delete(id)
    }
    if (this.buckets.size >= MAX_RATED_WORKSPACES) {
      const oldest = this.buckets.keys().next().value
      if (oldest !== undefined) this.buckets.delete(oldest)
    }
  }
}

/** Every rate effectively unlimited: what a process runs with before its start configures one. */
const UNLIMITED: WorkspaceRates = {
  clientFrames: Number.MAX_SAFE_INTEGER,
  daemonFrames: Number.MAX_SAFE_INTEGER,
  daemonBytes: Number.MAX_SAFE_INTEGER,
  daemonWorkspaceBytes: Number.MAX_SAFE_INTEGER,
  daemonHandlingMs: Number.MAX_SAFE_INTEGER,
  daemonWorkspaceHandlingMs: Number.MAX_SAFE_INTEGER,
  terminalInputBytes: Number.MAX_SAFE_INTEGER,
  terminalOutputBytes: Number.MAX_SAFE_INTEGER,
  machineQueries: Number.MAX_SAFE_INTEGER,
  machineCommands: Number.MAX_SAFE_INTEGER,
}

let limiter = new WorkspaceRateLimiter({ rates: UNLIMITED, exempt: () => true })

/** Install the process's limiter. Called once by the server at start; a test passes its own. */
export function configureWorkspaceRates(next: WorkspaceRateLimiter): void {
  limiter = next
}

/** Back to no limits (tests). */
export function resetWorkspaceRates(): void {
  limiter = new WorkspaceRateLimiter({ rates: UNLIMITED, exempt: () => true })
}

/** The process's limiter. */
export function workspaceRates(): WorkspaceRateLimiter {
  return limiter
}
