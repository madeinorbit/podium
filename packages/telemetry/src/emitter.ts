/**
 * The emitter: counters, the daily jittered flush, and the POST.
 *
 * Only the SERVER constructs one (D10) — joined daemons and clients are covered
 * by the hub's decision and never emit. Everything ambient (clock, fetch,
 * config, timers, randomness) is injected so the whole thing is testable
 * without a network, a state dir, or a day passing.
 *
 * Three rules this file exists to enforce:
 *
 *  - **Nothing is collected while a tier is off** (D4). The counters
 *    short-circuit on a fresh consent read, so a tier that is off (explicitly,
 *    by its default, or killed by DO_NOT_TRACK) accumulates NOTHING — there is no local-collect mode to
 *    later turn into a backlog.
 *  - **Consent is read fresh at flush** (D9), never cached at boot, so
 *    `podium telemetry off` takes effect on a running server with no restart —
 *    including dropping reports already queued for a tier that is now off.
 *  - **Failure is silent and free.** No retry storms against air-gapped
 *    installs, no thrown errors, no user-visible effect. A telemetry problem
 *    the user can see is a worse bug than no telemetry at all.
 *
 * The counting WINDOW (counters + when the next flush is due) is persisted, not
 * held in memory — see `TelemetryWindow` in queue.ts for why "one report a day"
 * is otherwise false on any machine that restarts.
 */
import type { AgentKind } from '@podium/model'
import { type EnvSource, loadConfig, type PodiumConfig } from '@podium/runtime/config'
import { isTierOn, resolveTelemetryEndpoint } from './consent'
import {
  clearWindow,
  dropFromQueue,
  enqueueReport,
  readQueue,
  readWindow,
  recordLastSent,
  type TelemetryWindow,
  writeWindow,
} from './queue'
import {
  bucketInstallAge,
  bucketMachines,
  type CrashReport,
  normalizeArch,
  normalizeLabs,
  normalizeOs,
  normalizeVersion,
  TELEMETRY_SCHEMA_VERSION,
  type TelemetryFeature,
  type TelemetryLabsFlag,
  type TelemetryReport,
  type TelemetryStarEvent,
  type TelemetryStarSurface,
  tierOf,
  type UsageReport,
} from './schema'
import { crashSignature, scrubError } from './scrub'

/** Base flush interval (D: one report per day). */
export const FLUSH_INTERVAL_MS = 24 * 60 * 60 * 1000
/** Upper bound of the random jitter added to every interval, so a fleet that
 *  all updated on the same day doesn't hit the relay in the same second. */
export const FLUSH_JITTER_MS = 2 * 60 * 60 * 1000
/** Per-(errorType, top-frame) crash cooldown — a crash loop must not beacon. */
export const CRASH_SIGNATURE_COOLDOWN_MS = 24 * 60 * 60 * 1000
/** Absolute ceiling on crash reports queued per flush window, whatever their
 *  signatures — the backstop for a process finding many novel ways to die. */
export const MAX_CRASHES_PER_WINDOW = 5
/** Floor for the first flush after boot when the window is already due. Boot is
 *  the busiest moment a server has; telemetry waits its turn. */
export const BOOT_FLUSH_DELAY_MS = 60_000

/** Gauges the host reads at FLUSH time (never retained between flushes). */
export interface TelemetryGauges {
  /** Machines registered with this server; bucketed before it enters a payload. */
  machines: number
}

export interface EmitterDeps {
  /** Where the queue lives (`<state-dir>/telemetry/`). */
  stateDir: string
  /** Root of the Podium install — the containment test every stack frame must pass. */
  installRoot: string
  /** Baked-in app version; folded to the schema's alphabet ('dev' for source runs). */
  version?: string
  gauges: () => TelemetryGauges
  /** The Labs flag ids enabled right now, read when a report is built. Unknown
   *  ids are dropped; absent means the host does not report Labs flags. */
  labs?: () => readonly string[] | Promise<readonly string[]>
  env?: EnvSource
  /** The configuration consent is read from: per record and per flush, never held (D9). The
   *  server answers it from its settings row, so it may be a read. */
  loadConfig?: () => PodiumConfig | Promise<PodiumConfig>
  now?: () => number
  random?: () => number
  fetch?: typeof globalThis.fetch
  platform?: string
  arch?: string
  /** One debug line, at most, on failure. Default: silence. */
  log?: (message: string) => void
}

const GITHUB_STAR_COUNT_CAP = 1_000

export class TelemetryEmitter {
  private crashSignatures = new Map<string, number>()
  private crashesThisWindow = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly deps: Required<Omit<EmitterDeps, 'version' | 'labs'>> & {
    version: string
    labs: EmitterDeps['labs']
  }

  constructor(deps: EmitterDeps) {
    this.deps = {
      stateDir: deps.stateDir,
      installRoot: deps.installRoot,
      version: normalizeVersion(deps.version),
      gauges: deps.gauges,
      labs: deps.labs,
      env: deps.env ?? process.env,
      loadConfig: deps.loadConfig ?? (() => loadConfig()),
      now: deps.now ?? (() => Date.now()),
      random: deps.random ?? Math.random,
      fetch: deps.fetch ?? globalThis.fetch,
      platform: deps.platform ?? process.platform,
      arch: deps.arch ?? process.arch,
      log: deps.log ?? (() => {}),
    }
  }

  /** Fresh read — never a boot-time cache (D9). */
  private async tierOn(tier: 'usage' | 'crash'): Promise<boolean> {
    try {
      return isTierOn(tier, await this.deps.loadConfig(), this.deps.env)
    } catch {
      // An unreadable/corrupt config means we do not know we have consent,
      // and "we don't know" resolves to "no".
      return false
    }
  }

  /** The window, loaded from disk (or a fresh one). Never created while a tier
   *  is off — callers gate on `tierOn` first. */
  private window(): TelemetryWindow {
    return (
      readWindow(this.deps.stateDir) ?? {
        nextFlushAt: this.nextFlushAt(),
        sessions: {},
        features: [],
      }
    )
  }

  private nextFlushAt(): number {
    return this.deps.now() + FLUSH_INTERVAL_MS + Math.floor(this.deps.random() * FLUSH_JITTER_MS)
  }

  /**
   * A session was created. Counted only while `usage` is on — the config read
   * per call is deliberate (D4/D9: no cached consent, no collection while off)
   * and sessions are human-paced, so it costs nothing that matters.
   */
  async recordSession(kind: AgentKind): Promise<void> {
    if (!(await this.tierOn('usage'))) return
    const window = this.window()
    window.sessions[kind] = (window.sessions[kind] ?? 0) + 1
    writeWindow(this.deps.stateDir, window)
  }

  /** A feature surface was touched this window. Idempotent per window, so a
   *  chatty caller (every issue mutation) costs one write per window, not one
   *  per event — the read short-circuits before any config or disk write. */
  async markFeature(feature: TelemetryFeature): Promise<void> {
    if (this.window().features.includes(feature)) return
    if (!(await this.tierOn('usage'))) return
    // Read again after the consent read: a record in between wrote the window.
    const window = this.window()
    if (window.features.includes(feature)) return
    window.features.push(feature)
    writeWindow(this.deps.stateDir, window)
  }

  /** The GitHub star card appeared or was clicked. Human-paced: once per account. */
  async recordGithubStar(event: TelemetryStarEvent, surface: TelemetryStarSurface): Promise<void> {
    if (!(await this.tierOn('usage'))) return
    const window = this.window()
    const star = (window.githubStar ??= { shown: {}, clicked: {} })
    // The card shows once per person. Any member can call this, so stay far below
    // the schema's cap: one count over it would fail the whole day's report.
    star[event][surface] = Math.min((star[event][surface] ?? 0) + 1, GITHUB_STAR_COUNT_CAP)
    writeWindow(this.deps.stateDir, window)
  }

  /**
   * Record a crash for the `crash` tier. The error's MESSAGE is not accepted,
   * stored, or reachable — `scrubError` takes the throwable and returns only a
   * closed-enum type plus Podium-relative frames.
   *
   * A report with no surviving frames is dropped entirely: an errorType alone
   * cannot be actioned and still costs a request.
   */
  async recordCrash(err: unknown): Promise<void> {
    // Scrubbed before any await: the stack is read where the crash was recorded.
    const scrubbed = scrubError(err, this.deps.installRoot)
    if (scrubbed.frames.length === 0) return
    if (!(await this.tierOn('crash'))) return
    if (this.crashesThisWindow >= MAX_CRASHES_PER_WINDOW) return
    const signature = crashSignature(scrubbed)
    const now = this.deps.now()
    const last = this.crashSignatures.get(signature)
    if (last !== undefined && now - last < CRASH_SIGNATURE_COOLDOWN_MS) return
    const identity = await this.identity()
    if (!identity) return
    const report: CrashReport = {
      schema: TELEMETRY_SCHEMA_VERSION,
      ...identity,
      errorType: scrubbed.errorType,
      frames: scrubbed.frames,
    }
    if (!enqueueReport(this.deps.stateDir, report)) return
    this.crashSignatures.set(signature, now)
    this.crashesThisWindow += 1
  }

  /** The identity fields both reports share, or undefined when we have no
   *  installId — the server mints one once a tier is on, so none means nothing
   *  may be built. */
  private async identity(): Promise<
    | {
        installId: string
        version: string
        os: ReturnType<typeof normalizeOs>
        arch: ReturnType<typeof normalizeArch>
        labs?: TelemetryLabsFlag[]
      }
    | undefined
  > {
    const installId = (await this.deps.loadConfig()).telemetry?.installId
    if (!installId) return undefined
    return {
      installId,
      version: this.deps.version,
      os: normalizeOs(this.deps.platform),
      arch: normalizeArch(this.deps.arch),
      ...(await this.labs()),
    }
  }

  /** The enabled Labs flags, or nothing when the host does not say or its read
   *  fails: a broken read must cost the field, never the report. */
  private async labs(): Promise<{ labs?: TelemetryLabsFlag[] }> {
    if (!this.deps.labs) return {}
    try {
      return { labs: normalizeLabs(await this.deps.labs()) }
    } catch {
      return {}
    }
  }

  /**
   * Build the usage report from the current counters + flush-time gauges.
   * Public so `telemetry.preview` / `podium telemetry show` render the REAL
   * thing rather than a hand-written example that can drift from the code.
   */
  async buildUsageReport(): Promise<UsageReport | undefined> {
    const identity = await this.identity()
    if (!identity) return undefined
    const config = await this.deps.loadConfig()
    const since = config.telemetry?.since ?? this.deps.now()
    const window = this.window()
    const sessions: Partial<Record<AgentKind, number>> = { ...window.sessions }
    const features: Partial<Record<TelemetryFeature, boolean>> = {}
    for (const feature of window.features) features[feature] = true
    let machines = 1
    try {
      machines = this.deps.gauges().machines
    } catch {
      // a gauge that throws must not break the flush
    }
    return {
      schema: TELEMETRY_SCHEMA_VERSION,
      ...identity,
      installAge: bucketInstallAge(Math.max(0, this.deps.now() - since)),
      machines: bucketMachines(machines),
      sessions,
      features,
      ...(window.githubStar ? { githubStar: window.githubStar } : {}),
    }
  }

  /**
   * Start the daily jittered flush. The timer is unref'd — telemetry must never
   * be the reason a process refuses to exit.
   *
   * The delay honours the PERSISTED `nextFlushAt`, so restarting the server does
   * not restart the day: a box that reboots (or redeploys) more often than once
   * a day would otherwise never reach a flush at all. A due-in-the-past window
   * fires on a short delay rather than immediately — boot is busy, and this is
   * the least important thing happening.
   *
   * No persisted window while `usage` is on means this is the FIRST window (a
   * fresh install, or usage just turned on): report on the boot delay instead of
   * a day later, so an install is visible the day it happens. That flush arms the
   * persisted daily clock, so later boots go back to honouring `nextFlushAt`.
   * Only with an install id: a flush that cannot build the report still ends the
   * window, so taking the early path without one (a recovery boot, a failed mint)
   * would push the first report a day out instead of pulling it in.
   */
  async start(): Promise<void> {
    if (this.timer || this.starting) return
    this.starting = true
    try {
      const delay = (await this.isFirstReportableWindow())
        ? BOOT_FLUSH_DELAY_MS
        : Math.max(this.window().nextFlushAt - this.deps.now(), BOOT_FLUSH_DELAY_MS)
      if (!this.stopped) this.scheduleNext(delay)
    } finally {
      this.starting = false
    }
  }

  /** A {@link start} is reading consent and has not armed its timer yet. */
  private starting = false

  private async isFirstReportableWindow(): Promise<boolean> {
    if (readWindow(this.deps.stateDir) !== undefined || !(await this.tierOn('usage'))) return false
    try {
      return (await this.identity()) !== undefined
    } catch {
      return false
    }
  }

  private scheduleNext(delayMs = this.nextFlushAt() - this.deps.now()): void {
    const delay = Math.max(delayMs, 0)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush().finally(() => {
        // Only re-arm if stop() hasn't run in the meantime.
        if (this.stopped) return
        this.scheduleNext()
      })
    }, delay)
    this.timer.unref?.()
  }

  private stopped = false

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /**
   * Flush: enqueue the window's usage report (if `usage` is on), then send
   * everything pending whose tier is STILL on. Never throws.
   *
   * A queued report for a tier the user has since turned off is DROPPED, not
   * held: "off" means the data stops leaving, including data we already
   * gathered while it was on.
   */
  async flush(): Promise<void> {
    try {
      await this.flushInner()
    } catch (err) {
      this.deps.log(`[podium:telemetry] flush failed: ${(err as Error)?.message ?? 'unknown'}`)
    }
  }

  private async flushInner(): Promise<void> {
    const usageOn = await this.tierOn('usage')
    if (usageOn) {
      const report = await this.buildUsageReport()
      if (report) enqueueReport(this.deps.stateDir, report)
    }
    // The window is over either way: counters reset even when the report could
    // not be built, so a missing installId can't make them accumulate forever.
    await this.resetWindow()

    const pending = readQueue(this.deps.stateDir)
    if (pending.length === 0) return
    const config = await this.deps.loadConfig()
    const endpoint = resolveTelemetryEndpoint(config, this.deps.env)

    // Walk from the front; the queue is FIFO and dropFromQueue removes a prefix.
    let settled = 0
    for (const report of pending) {
      if (!isTierOn(tierOf(report), config, this.deps.env)) {
        settled += 1 // consent revoked → drop it, don't send it
        continue
      }
      const sent = await this.post(endpoint, report)
      if (!sent) break // leave this and everything after it queued for next time
      recordLastSent(this.deps.stateDir, report, new Date(this.deps.now()))
      settled += 1
    }
    dropFromQueue(this.deps.stateDir, settled)
  }

  /**
   * End the window: drop the persisted counters and start the next day's clock.
   * Clearing (rather than zeroing in place) is also what reaps counters gathered
   * while a tier was on after the user turns it off — local data from a decision
   * they reversed does not get to sit around.
   */
  private async resetWindow(): Promise<void> {
    clearWindow(this.deps.stateDir)
    this.crashesThisWindow = 0
    if (await this.tierOn('usage')) {
      writeWindow(this.deps.stateDir, {
        nextFlushAt: this.nextFlushAt(),
        sessions: {},
        features: [],
      })
    }
  }

  /** One POST, one timeout, no retry. Any failure = false, silently. */
  private async post(endpoint: string, report: TelemetryReport): Promise<boolean> {
    try {
      const res = await this.deps.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(10_000),
      })
      // A 4xx means the relay refused this body — retrying it forever would be
      // a beacon. Treat it as settled (drop); only transport/5xx keeps it.
      if (res.status >= 500) return false
      return true
    } catch (err) {
      this.deps.log(`[podium:telemetry] post failed: ${(err as Error)?.message ?? 'unknown'}`)
      return false
    }
  }
}
