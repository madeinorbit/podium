/** Process totals only. No workspace keys, stored rows, timers or placement decisions. */
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { createLogger } from '@podium/logger'

const log = createLogger('server:runtime')
const MINUTE_MS = 60_000
const LATENCY_SAMPLES = 1024

export interface LatencyFigures {
  readonly count: number
  readonly totalMs: number
  readonly maxMs: number
  /** Nearest-rank p99 of the most recent 1024 observations. */
  readonly p99Ms: number
}

export const boundsMs = [5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000, 10000, 30000]

/** Cumulative Prometheus buckets. Keep the underlying observations in runtime units. */
export class DurationHistogram {
  count = 0
  totalMs = 0
  readonly buckets = boundsMs.map(() => 0)

  record(ms: number): void {
    this.count++
    this.totalMs += ms
    for (const [i, bound] of boundsMs.entries()) {
      if (ms <= bound) this.buckets[i] = (this.buckets[i] ?? 0) + 1
    }
  }

  /** perf_hooks exposes ranks, not raw samples. Invert ranks at each bucket edge.
   * Include the current native window without resetting it on a scrape. */
  withNative(delay: ReturnType<typeof monitorEventLoopDelay>): DurationHistogram {
    const next = new DurationHistogram()
    const n = delay.count
    next.count = this.count + n
    next.totalMs = this.totalMs + (n ? (n * delay.mean) / 1e6 : 0)
    for (const [i, bound] of boundsMs.entries()) {
      let lo = 0
      let hi = n
      while (lo < hi) {
        const rank = Math.ceil((lo + hi) / 2)
        if (delay.percentile((100 * rank) / n) <= bound * 1e6) lo = rank
        else hi = rank - 1
      }
      next.buckets[i] = (this.buckets[i] ?? 0) + lo
    }
    return next
  }
}

class Latency extends DurationHistogram {
  private maxMs = 0
  private readonly samples = new Float64Array(LATENCY_SAMPLES)

  override record(ms: number): void {
    const elapsed = Math.max(0, ms)
    this.samples[this.count % LATENCY_SAMPLES] = elapsed
    super.record(elapsed)
    this.maxMs = Math.max(this.maxMs, elapsed)
  }

  figures(): LatencyFigures {
    const sorted = Array.from(this.samples.slice(0, Math.min(this.count, LATENCY_SAMPLES))).sort(
      (a, b) => a - b,
    )
    return {
      count: this.count,
      totalMs: this.totalMs,
      maxMs: this.maxMs,
      p99Ms: sorted[Math.max(0, Math.ceil(sorted.length * 0.99) - 1)] ?? 0,
    }
  }
}

export type HolderRefusalReason = 'workspace_held_elsewhere' | 'holder_not_answering'
export type HolderTakeoverReason = 'left-over' | 'gone' | 'not-answering'

/** Fixed-size counters at the delivery, holder and pipe sources; lost on process restart. */
export class RuntimeCounters {
  readonly wakeUpLatency = new Latency()
  readonly poolWait = new DurationHistogram()
  poolInUse = 0
  private pollHealedDeliveries = 0
  private readonly pipeLatency = new Latency()
  private pipeBusy = 0
  private pipeTimeouts = 0
  private readonly refusals: Record<HolderRefusalReason, number> = {
    workspace_held_elsewhere: 0,
    holder_not_answering: 0,
  }
  private readonly takeovers: Record<HolderTakeoverReason, number> = {
    'left-over': 0,
    gone: 0,
    'not-answering': 0,
  }

  delivered(committedAt: number, pollHealed: boolean, now = Date.now()): void {
    this.wakeUpLatency.record(now - committedAt)
    if (pollHealed) this.pollHealedDeliveries += 1
  }

  pipeCall(elapsedMs: number, outcome: 'answer' | 'busy' | 'timeout' | 'error'): void {
    this.pipeLatency.record(elapsedMs)
    if (outcome === 'busy') this.pipeBusy += 1
    if (outcome === 'timeout') this.pipeTimeouts += 1
  }

  holderRefused(reason: HolderRefusalReason): void {
    this.refusals[reason] += 1
  }

  holderTakenOver(reason: HolderTakeoverReason): void {
    this.takeovers[reason] += 1
  }

  figures() {
    return {
      wakeUps: {
        latencyMs: this.wakeUpLatency.figures(),
        pollHealedDeliveries: this.pollHealedDeliveries,
      },
      pipe: {
        latencyMs: this.pipeLatency.figures(),
        busy: this.pipeBusy,
        timeouts: this.pipeTimeouts,
      },
      holderChecks: { refusals: { ...this.refusals }, takeovers: { ...this.takeovers } },
    }
  }
}

export const runtimeCounters = new RuntimeCounters()

export interface JobLagFigures {
  readonly lane: string
  readonly kind: string
  readonly lagMs: number
  readonly depth: number
}

export interface CommandAgeFigures {
  readonly kind: string
  readonly oldestUndeliveredAgeMs: number
  readonly undelivered: number
  readonly waitingForOfflineMachine: number
}

export interface ProcessLoad {
  readonly liveWorkspaces: number
  readonly sessionsInMemory: number
  readonly busyMsLastMinute: number
  readonly eventLoopDelayP99Ms: number
  /** Dimensionless; inputs remain available so placement can apply its own policy. */
  readonly score: number
}

export interface RuntimeHealthSources {
  jobLag(): Promise<readonly JobLagFigures[]>
  commandAge(): Promise<readonly CommandAgeFigures[]>
  live(): { liveWorkspaces: number; sessionsInMemory: number }
  counters?: RuntimeCounters
  now?: () => number
  cpuUsage?: () => { user: number; system: number }
}

/**
 * Native delay histogram, read on demand and reset at the existing minute summary. It adds
 * no JavaScript timer. Summary calls from multiple runners and reads coalesce per process.
 */
export class ProcessRuntimeHealth {
  /** One process-wide diagnostic sample; no workspace keys or stored rows. Expires after 5 s. */
  private diagnosticSample?: { until: number; value: Promise<RuntimeHealthSnapshot> }
  private elapsed = new DurationHistogram()
  private readonly delay = monitorEventLoopDelay({ resolution: 20 })
  private readonly now: () => number
  private lastSummary: number
  private summarizing = false
  private readonly cpuUsage: () => { user: number; system: number }
  private cpu: { user: number; system: number }
  private cpuAt: number
  private readonly cpuSeconds = new Float64Array(60).fill(-1)
  private readonly cpuMs = new Float64Array(60)

  constructor(private readonly sources: RuntimeHealthSources) {
    this.now = sources.now ?? Date.now
    this.lastSummary = this.now()
    this.cpuUsage = sources.cpuUsage ?? (() => process.cpuUsage())
    this.cpu = this.cpuUsage()
    this.cpuAt = this.lastSummary
    this.delay.enable()
  }

  metrics() {
    return {
      counters: this.sources.counters ?? runtimeCounters,
      delay: this.elapsed.withNative(this.delay),
      live: this.sources.live().liveWorkspaces,
    }
  }

  async snapshot() {
    const [jobs, commands] = await Promise.allSettled([
      this.sources.jobLag(),
      this.sources.commandAge(),
    ])
    const eventLoopDelayP99Ms = this.delay.count === 0 ? 0 : this.delay.percentile(99) / 1e6
    const { liveWorkspaces, sessionsInMemory } = this.sources.live()
    const busyMsLastMinute = this.busyMs()
    const load: ProcessLoad = {
      liveWorkspaces,
      sessionsInMemory,
      busyMsLastMinute,
      eventLoopDelayP99Ms,
      score: liveWorkspaces + sessionsInMemory + busyMsLastMinute / 1000 + eventLoopDelayP99Ms / 20,
    }
    return {
      load,
      runtime: {
        jobLag: jobs.status === 'fulfilled' ? jobs.value : [],
        machineCommands: commands.status === 'fulfilled' ? commands.value : [],
        readErrors: {
          jobLag: jobs.status === 'rejected',
          machineCommands: commands.status === 'rejected',
        },
        ...(this.sources.counters ?? runtimeCounters).figures(),
        eventLoopDelayP99Ms,
      },
    }
  }

  /** Reuse the expensive aggregate reads for operator probes, including simultaneous reads. */
  async diagnostics(): Promise<RuntimeHealthSnapshot> {
    if (this.diagnosticSample && this.now() < this.diagnosticSample.until)
      return await this.diagnosticSample.value
    const sample = { until: Number.POSITIVE_INFINITY, value: this.snapshot() }
    this.diagnosticSample = sample
    try {
      const answer = await sample.value
      sample.until = this.now() + 5000
      return answer
    } catch (error) {
      this.diagnosticSample = undefined
      throw error
    }
  }

  /** Called by an existing process cadence; never starts a timer. */
  async summary(snapshot?: RuntimeHealthSnapshot): Promise<void> {
    const now = this.now()
    if (this.summarizing || now - this.lastSummary < MINUTE_MS) return
    this.summarizing = true
    this.lastSummary = now
    try {
      const { load, runtime } = snapshot ?? (await this.snapshot())
      log.info('runtime health', { process: { load }, runtime })
      if (process.env.PODIUM_METRICS === '1') this.elapsed = this.elapsed.withNative(this.delay)
      this.delay.reset()
    } catch (err) {
      log.warn('runtime health summary failed', { err })
    } finally {
      this.summarizing = false
    }
  }

  close(): void {
    this.diagnosticSample = undefined
    this.delay.disable()
  }

  /** CPU deltas sampled only on reads/summaries, apportioned across their elapsed seconds. */
  private busyMs(): number {
    const now = this.now()
    const second = Math.floor(now / 1000)
    if (now > this.cpuAt) {
      const cpu = this.cpuUsage()
      const elapsedMs = Math.max(0, cpu.user + cpu.system - this.cpu.user - this.cpu.system) / 1000
      for (let at = Math.max(second - 59, Math.floor(this.cpuAt / 1000)); at <= second; at += 1) {
        const slot = ((at % 60) + 60) % 60
        if (this.cpuSeconds[slot] !== at) {
          this.cpuSeconds[slot] = at
          this.cpuMs[slot] = 0
        }
        const overlap = Math.max(
          0,
          Math.min(now, (at + 1) * 1000) - Math.max(this.cpuAt, at * 1000),
        )
        this.cpuMs[slot] = (this.cpuMs[slot] ?? 0) + (elapsedMs * overlap) / (now - this.cpuAt)
      }
      this.cpu = cpu
      this.cpuAt = now
    }
    let ms = 0
    for (let slot = 0; slot < 60; slot += 1) {
      const at = this.cpuSeconds[slot] ?? -1
      if (at > second - 60 && at <= second) ms += this.cpuMs[slot] ?? 0
    }
    return ms
  }
}

export type RuntimeHealthSnapshot = Awaited<ReturnType<ProcessRuntimeHealth['snapshot']>>
