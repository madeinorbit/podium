import { createLogger } from '@podium/logger'
import { runTimeBudgetedJob, type TimeBudgetedJobMetrics } from '@podium/runtime/time-budget'
import type { EventsRepository } from '../../store/events'

const log = createLogger('server:events')

// podium_events retention (issue #61): pruned on a sparse timer — first run
// shortly after boot, then every 6h. Hardcoded (no settings knob yet); revisit
// as a setting when the steward goes always-on.
const EVENT_RETENTION_MAX_AGE_DAYS = 14
const EVENT_RETENTION_MAX_ROWS = 50_000
const EVENT_PRUNE_BATCH_ROWS = 500

export interface EventLogRetentionOptions {
  batchSize?: number
  /** Monotonic clock seam for deterministic slice tests. */
  now?: () => number
  onMetrics?: (metrics: TimeBudgetedJobMetrics) => void
}

/**
 * Event-log retention (issue #61), owned by the events aggregate: a one-shot
 * boot delay (off the boot hot path) that hands off to the 6h interval. Both
 * timers are unref'd so they never hold the process open; a broken prune is
 * logged, never thrown.
 */
export class EventLogRetention {
  private readonly shutdown = new AbortController()
  private pruneFlight: Promise<{ deleted: number; metrics: TimeBudgetedJobMetrics }> | undefined
  private pruneRerunRequested = false

  constructor(
    private readonly events: Pick<EventsRepository, 'planEventPrune' | 'pruneEventBatch'>,
    private readonly options: EventLogRetentionOptions = {},
  ) {}

  dispose(): void {
    this.pruneRerunRequested = false
    this.shutdown.abort()
  }

  /**
   * Request retention. Overlapping triggers share one flight and
   * coalesce into at most one follow-up pass, so timer/manual races cannot run
   * duplicate plans and deletes concurrently.
   */
  async pruneNow(): Promise<{ deleted: number; metrics: TimeBudgetedJobMetrics }> {
    if (this.pruneFlight) {
      this.pruneRerunRequested = true
      return this.pruneFlight
    }
    const flight = this.drainPruneRequests()
    this.pruneFlight = flight
    const clear = () => {
      if (this.pruneFlight === flight) this.pruneFlight = undefined
    }
    void flight.then(clear, clear)
    return flight
  }

  private async drainPruneRequests(): Promise<{
    deleted: number
    metrics: TimeBudgetedJobMetrics
  }> {
    let result!: { deleted: number; metrics: TimeBudgetedJobMetrics }
    let failed = false
    let failure: unknown
    do {
      this.pruneRerunRequested = false
      try {
        result = await this.runPruneJob()
      } catch (err) {
        if (!failed) failure = err
        failed = true
      }
    } while (this.pruneRerunRequested && !this.shutdown.signal.aborted)
    if (failed) throw failure
    return result
  }

  /** One complete pass; each DELETE is a bounded synchronous unit. */
  private async runPruneJob(): Promise<{ deleted: number; metrics: TimeBudgetedJobMetrics }> {
    const batchSize = this.options.batchSize ?? EVENT_PRUNE_BATCH_ROWS
    let deleted = 0
    let plan: Awaited<ReturnType<EventsRepository['planEventPrune']>> | undefined
    const metrics = await runTimeBudgetedJob(
      async () => {
        if (!plan) {
          plan = await this.events.planEventPrune({
            maxAgeDays: EVENT_RETENTION_MAX_AGE_DAYS,
            maxRows: EVENT_RETENTION_MAX_ROWS,
          })
          return 'continue'
        }
        const batchDeleted = await this.events.pruneEventBatch(plan, batchSize)
        deleted += batchDeleted
        return batchDeleted < batchSize ? 'done' : 'continue'
      },
      {
        signal: this.shutdown.signal,
        now: this.options.now,
        onMetrics: this.options.onMetrics,
      },
    )
    if (deleted > 0) {
      log.info('pruned event log rows', {
        deleted,
        durationMs: metrics.totalDurationMs,
        maxSliceMs: metrics.maxUninterruptedSliceMs,
      })
    }
    if (metrics.exceededPlacementThreshold) {
      log.warn('retention job exceeded the placement threshold — candidate for janitor placement', {
        durationMs: metrics.totalDurationMs,
      })
    }
    return { deleted, metrics }
  }

  /** Timer failures are logged, never thrown into the process. */
  private async schedulePrune(): Promise<void> {
    void this.pruneNow().catch((err) => {
      log.warn('event log prune failed', { err })
    })
  }
}
