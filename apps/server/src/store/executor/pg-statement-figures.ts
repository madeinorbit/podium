/**
 * PREPARED STATEMENTS PER CONNECTION AND STATEMENT LATENCY, FOR A MEASUREMENT (POD-8545).
 *
 * postgres.js prepares one named statement per distinct text on each connection and keeps it
 * for the connection's life; nothing reports how many. The many-workspace harness turns this
 * collector on in its server processes (`MANY_WORKSPACES_STATEMENT_FIGURES=1`, server-root.ts)
 * to compare the statement tag variants: the Postgres driver (pg-driver.ts) notes each text a
 * connection runs and each pipeline's wall time while it is on. Off, it costs one boolean
 * check per pipeline.
 *
 * THE TEXTS COME FROM postgres.js's `debug` HOOK, called with the connection's id for every
 * query it builds. Not from `onexecute`: postgres.js skips that callback for a query that must
 * be described first, which is every parameterised text's first run on a connection, so a
 * text run once per connection would never be counted (the first measurement of POD-8545
 * undercounted exactly the statements a workspace in the text adds).
 */

let collecting = false
/** Measurement only, so a plain Map: the connections of one run, never released. */
const textsByConnection = new Map<string, Set<string>>()
let pools = 0
let durations: number[] = []

/** Turn the collector on for the rest of the process. */
export function collectPgStatementFigures(): void {
  collecting = true
}

export function pgStatementFiguresCollecting(): boolean {
  return collecting
}

/**
 * A pool's postgres.js `debug` option: notes each text under the pool and the connection's id
 * (ids start at 1 in every pool). A connection that reconnects keeps its id and loses its
 * prepared statements, so a count is an upper bound over a run with reconnects.
 */
export function pgStatementTextNoter(): (connection: number, sql: string) => void {
  const pool = ++pools
  return (connection, sql) => {
    const key = `${pool}:${connection}`
    let texts = textsByConnection.get(key)
    if (texts === undefined) {
      texts = new Set()
      textsByConnection.set(key, texts)
    }
    texts.add(sql)
  }
}

/** A pipeline that carried at least one caller statement took `ms`. */
export function notePgStatementPipeline(ms: number): void {
  durations.push(ms)
}

export interface PgStatementFigures {
  readonly connections: number
  /** Distinct statement texts per connection: what postgres.js has prepared on it. */
  readonly preparedPerConnection: { readonly max: number; readonly mean: number }
  readonly preparedTotal: number
  readonly pipelines: number
  readonly p50Ms: number
  readonly p95Ms: number
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return Number.NaN
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] as number
}

/** The figures so far. `reset` starts the latency samples over (the counts are the connections'). */
export function pgStatementFigures(reset = false): PgStatementFigures {
  const counts = [...textsByConnection.values()].map((texts) => texts.size)
  const total = counts.reduce((sum, count) => sum + count, 0)
  const sorted = [...durations].sort((a, b) => a - b)
  if (reset) durations = []
  return {
    connections: counts.length,
    preparedPerConnection: {
      max: counts.length === 0 ? 0 : Math.max(...counts),
      mean: counts.length === 0 ? 0 : Math.round((total / counts.length) * 10) / 10,
    },
    preparedTotal: total,
    pipelines: sorted.length,
    p50Ms: Math.round(percentile(sorted, 0.5) * 1000) / 1000,
    p95Ms: Math.round(percentile(sorted, 0.95) * 1000) / 1000,
  }
}
