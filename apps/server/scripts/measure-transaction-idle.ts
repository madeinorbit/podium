/**
 * How long server transactions sit idle between statements, measured from Postgres
 * itself [POD-7899]. The number `idle_in_transaction_session_timeout` has to stay above.
 *
 * Runs a load command and, until it exits, polls `pg_stat_activity` on the Postgres
 * server at `--url` every `--interval-ms` (default 5). For every open transaction it
 * keeps the longest gap seen while it was `idle in transaction` (now - state_change) and
 * its age (now - xact_start). Prints one MEASURE-TRANSACTION-IDLE JSON line: the longest
 * gaps and the oldest transactions, each with its database, application name and last
 * statement. Agent VMs only, against the disposable test container:
 *
 *   bun apps/server/scripts/measure-transaction-idle.ts \
 *     --url postgres://postgres:podium-test@127.0.0.1:56432/postgres -- <load command...>
 *
 * A gap shorter than the interval can be missed; a reported gap is at most one interval
 * short of the true one. The connection needs to see other roles' sessions (a superuser
 * or pg_read_all_stats, as the test container's `postgres` is).
 */
import { spawn } from 'node:child_process'
import postgres from 'postgres'

interface Sample {
  readonly pid: number
  readonly datname: string | null
  readonly application_name: string
  readonly state: string | null
  readonly xact_start: Date
  readonly idle_ms: number | null
  readonly age_ms: number
  readonly query: string
}

interface Transaction {
  pid: number
  database: string | null
  application: string
  startedAt: string
  maxIdleMs: number
  idleAfter: string
  ageMs: number
  lastQuery: string
}

const argument = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}

const separator = process.argv.indexOf('--')
const command = separator === -1 ? [] : process.argv.slice(separator + 1)
const url = argument('url')
const intervalMs = Number(argument('interval-ms') ?? 5)
const top = Number(argument('top') ?? 15)
if (!url || command.length === 0 || !(intervalMs > 0)) {
  console.error(
    'usage: measure-transaction-idle.ts --url <admin url> [--interval-ms 5] -- <cmd...>',
  )
  process.exit(2)
}

const sql = postgres(url, { max: 1, onnotice: () => {} })
const transactions = new Map<string, Transaction>()
let samples = 0
let slowestSampleMs = 0

async function sample(): Promise<void> {
  const started = performance.now()
  const rows = await sql<Sample[]>`
    SELECT pid, datname, application_name, state, xact_start,
      CASE WHEN state LIKE 'idle in transaction%'
        THEN extract(epoch FROM clock_timestamp() - state_change) * 1000 END AS idle_ms,
      extract(epoch FROM clock_timestamp() - xact_start) * 1000 AS age_ms,
      left(query, 240) AS query
    FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND backend_type = 'client backend' AND xact_start IS NOT NULL`
  samples++
  slowestSampleMs = Math.max(slowestSampleMs, performance.now() - started)
  for (const row of rows) {
    const key = `${row.pid}@${row.xact_start.toISOString()}`
    let entry = transactions.get(key)
    if (!entry) {
      entry = {
        pid: row.pid,
        database: row.datname,
        application: row.application_name,
        startedAt: row.xact_start.toISOString(),
        maxIdleMs: 0,
        idleAfter: '',
        ageMs: 0,
        lastQuery: '',
      }
      transactions.set(key, entry)
    }
    const idle = Number(row.idle_ms ?? 0)
    if (idle > entry.maxIdleMs) {
      entry.maxIdleMs = idle
      entry.idleAfter = row.query
    }
    entry.ageMs = Math.max(entry.ageMs, Number(row.age_ms))
    entry.lastQuery = row.query
  }
}

const child = spawn(command[0] as string, command.slice(1), { stdio: 'inherit' })
let running = true
const exited = new Promise<number | null>((resolve) =>
  child.once('exit', (code, signal) => {
    running = false
    resolve(signal ? 128 : code)
  }),
)
const wallStarted = performance.now()
while (running) {
  await sample()
  await new Promise((resolve) => setTimeout(resolve, intervalMs))
}
const exitCode = await exited
await sql.end({ timeout: 5 })

const all = [...transactions.values()]
const byIdle = [...all].sort((a, b) => b.maxIdleMs - a.maxIdleMs)
const byAge = [...all].sort((a, b) => b.ageMs - a.ageMs)
const percentile = (values: number[], p: number): number =>
  values.length === 0
    ? 0
    : (values[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0)
const idles = all.map((entry) => entry.maxIdleMs).sort((a, b) => a - b)
const round = (entry: Transaction) => ({
  ...entry,
  maxIdleMs: Math.round(entry.maxIdleMs * 10) / 10,
  ageMs: Math.round(entry.ageMs * 10) / 10,
})
console.log(
  `MEASURE-TRANSACTION-IDLE ${JSON.stringify({
    command: command.join(' '),
    exitCode,
    wallMs: Math.round(performance.now() - wallStarted),
    samples,
    intervalMs,
    slowestSampleMs: Math.round(slowestSampleMs * 10) / 10,
    transactionsSeen: all.length,
    maxIdleMs: {
      p50: percentile(idles, 0.5),
      p99: percentile(idles, 0.99),
      max: idles.at(-1) ?? 0,
    },
    longestIdle: byIdle.slice(0, top).map(round),
    oldest: byAge.slice(0, top).map(round),
  })}`,
)
process.exit(exitCode ?? 1)
