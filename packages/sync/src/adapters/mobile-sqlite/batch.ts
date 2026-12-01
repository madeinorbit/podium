import type { SqlValue } from './sql'

/** At most 512 bindings for an eight-column entity row, below SQLite's old 999 limit. */
const MAX_ROWS = 64
/** Conservative UTF-8 bound (three bytes per UTF-16 code unit), apart from a single large row. */
const MAX_TEXT_BYTES = 128 * 1024

/** Bound one native prepare/execute/drain/finalize without splitting its caller's transaction. */
export function* sqliteInsertBatches<T>(
  rows: Iterable<T>,
  bind: (row: T) => SqlValue[],
  prefix: string,
  suffix = '',
): Generator<{ sql: string; params: SqlValue[] }> {
  let groups: string[] = []
  let params: SqlValue[] = []
  let bytes = 0
  for (const row of rows) {
    const values = bind(row)
    const size = values.reduce<number>(
      (total, value) => total + (typeof value === 'string' ? value.length * 3 : 8),
      0,
    )
    if (groups.length > 0 && (groups.length === MAX_ROWS || bytes + size > MAX_TEXT_BYTES)) {
      yield { sql: prefix + groups.join(',') + suffix, params }
      groups = []
      params = []
      bytes = 0
    }
    groups.push(`(${values.map(() => '?').join(',')})`)
    params.push(...values)
    bytes += size
  }
  if (groups.length > 0) yield { sql: prefix + groups.join(',') + suffix, params }
}
