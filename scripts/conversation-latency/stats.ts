/**
 * Percentiles and the pass rule of the conversation latency check (POD-9062).
 *
 * Nearest rank: p of n sorted samples is the ceil(p * n)-th. A cell passes when its p75 and p95
 * are both at or under the target's.
 */
export interface Target {
  readonly p75: number
  readonly p95: number
}

export interface Summary {
  readonly n: number
  readonly failed: number
  readonly p50: number
  readonly p75: number
  readonly p95: number
  readonly max: number
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  const rank = Math.max(1, Math.ceil(p * sorted.length))
  return sorted[Math.min(sorted.length, rank) - 1]!
}

/** `failed` samples (timeouts) count as worse than every measured one. */
export function summarize(samples: readonly number[], failed = 0): Summary {
  const sorted = [...samples, ...Array<number>(failed).fill(Number.POSITIVE_INFINITY)].sort(
    (a, b) => a - b,
  )
  return {
    n: samples.length,
    failed,
    p50: percentile(sorted, 0.5),
    p75: percentile(sorted, 0.75),
    p95: percentile(sorted, 0.95),
    max: sorted.at(-1) ?? Number.NaN,
  }
}

export function passes(summary: Summary, target: Target): boolean {
  return summary.p75 <= target.p75 && summary.p95 <= target.p95
}

/** Two runs' p95 differ by more than 20 % of the smaller: a third run is due. */
export function needsThirdRun(a: Summary, b: Summary): boolean {
  const low = Math.min(a.p95, b.p95)
  const high = Math.max(a.p95, b.p95)
  if (!Number.isFinite(high)) return Number.isFinite(low)
  return low > 0 && (high - low) / low > 0.2
}

export function ms(value: number): string {
  if (!Number.isFinite(value)) return '∞'
  return value >= 10_000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)}`
}
