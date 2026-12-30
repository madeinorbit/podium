/**
 * Session record write rate on Postgres (POD-7678 MEASURE FIRST). For an agent VM only:
 *
 *   bun --conditions=@podium/source scripts/measure-session-writes.ts --scenario=A [--minutes=5]
 *
 * One process per scenario: the real server on a fresh clone of the Postgres test template
 * (`podium-test-pg`, started if missing), and one real daemon in process. Agent sessions run
 * `scripts/fixtures/session-writes-claude-stand-in.cjs` in place of `claude`: it reports the
 * Claude hooks and writes the JSONL transcript the daemon's observer reads, nothing more.
 * The live instance is never touched: the state directory, HOME and database are all new.
 *
 * Scenarios:
 *   A  one agent session in one long turn (30 tool calls, 9 s apart);
 *   B  20 sessions doing A at the same time;
 *   C  20 agent sessions idle;
 *   D  one shell printing a line every second, nobody attached.
 *
 * Numbers per minute over the window: row writes of `sessions` (n_tup_upd), synced changes
 * (`sync_capture` inserts, and per kind through a counting trigger this script adds to its
 * own database), commits (xact_commit), the busiest tables, and machine reports per kind as
 * the server counted them. The last stdout line is `SESSION-WRITES-RESULT <json>`.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  agentLaunchCommand,
  type LaunchOptions,
  type LaunchSpec,
  shellCommand,
} from '@podium/harness'
import {
  type AgentKind,
  CLAUDE_CODE_HARNESS_KIND,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'

const argument = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const scenario = (argument('scenario') ?? 'A').toUpperCase()
if (!['A', 'B', 'C', 'D'].includes(scenario)) throw new Error('--scenario must be A, B, C or D')
const minutes = Number(argument('minutes') ?? 5)
const warmupMs = Number(argument('warmup-ms') ?? 30_000)
const sessionsWanted = scenario === 'B' || scenario === 'C' ? 20 : 1
const agentKind: AgentKind = scenario === 'D' ? 'shell' : CLAUDE_CODE_HARNESS_KIND

const STAND_IN = fileURLToPath(
  new URL('./fixtures/session-writes-claude-stand-in.cjs', import.meta.url),
)
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// The database first, while HOME is still the VM user's: the test host lock lives there.
const { bunPgTestDatabase } = await import('../apps/server/src/test-support/pg-test-host')
const database = await bunPgTestDatabase()

const stateDir = mkdtempSync(join(tmpdir(), 'podium-session-writes-'))
const home = join(stateDir, 'home')
const work = join(stateDir, 'work')
const settingsDir = join(stateDir, 'hooks')
const goFile = join(stateDir, 'go')
const standInLog = join(stateDir, 'stand-in.log')
for (const dir of [home, work, settingsDir]) mkdirSync(dir, { recursive: true })
process.env.HOME = home
process.env.PODIUM_STATE_DIR = stateDir
process.env.PODIUM_MODE = 'all-in-one'
writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))
const { DATABASE_URL_ENV } = await import('../apps/server/src/store')
process.env[DATABASE_URL_ENV] = database.url

// The inventory's version probe finds `claude` on PATH; the launch below runs the stand-in.
const binDir = join(stateDir, 'bin')
mkdirSync(binDir, { recursive: true })
writeFileSync(
  join(binDir, 'claude'),
  `#!/bin/sh\nexec '${process.execPath}' '${STAND_IN}' "$@"\n`,
  { mode: 0o755 },
)
process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`

const standInEnv: Record<string, string> = {
  HOME: home,
  STAND_IN_MODE: scenario === 'C' ? 'idle' : 'turn',
  STAND_IN_TOOLS: argument('tools') ?? '30',
  STAND_IN_GAP_MS: argument('gap-ms') ?? '9000',
  STAND_IN_GO_FILE: goFile,
  STAND_IN_LOG: standInLog,
  STAND_IN_SETTINGS_DIR: settingsDir,
}
const launch = (kind: AgentKind, requested: LaunchOptions): LaunchSpec => {
  if (kind === 'shell') {
    return shellCommand({
      cmd: '/bin/sh',
      args: ['-c', 'while :; do echo "line $(date +%s)"; sleep 1; done'],
      cwd: requested.cwd ?? work,
    }) as unknown as LaunchSpec
  }
  let args: string[] = []
  let env: Record<string, string> = {}
  let cwd = requested.cwd ?? work
  try {
    const real = agentLaunchCommand(kind, requested)
    args = [...real.args]
    env = { ...(real.env ?? {}) }
    cwd = real.cwd ?? cwd
  } catch (err) {
    console.error(`stand-in launch: the real command did not build (${String(err)}); no args`)
  }
  return shellCommand({
    cmd: process.execPath,
    args: [STAND_IN, ...args],
    cwd,
    env: { ...env, ...standInEnv },
  }) as unknown as LaunchSpec
}

const { startServer } = await import('../apps/server/src/test-support/enrolled-server')
const { startDaemon } = await import('../apps/daemon/src/daemon')
const { firstAdminMemberId } = await import('@podium/model')

const machineId = readOrCreateLocalMachineId() as MachineId
const server = await startServer({ port: 0 })
await server.registry.live.machines.changeAssignment(
  machineId,
  { server: true, agentExecution: true },
  'session-writes',
)
await server.registry.sessionStore.machines.setMachineOwner(
  machineId,
  await firstAdminMemberId(server.registry.sessionStore),
)
const daemon = await startDaemon({
  serverUrl: `ws://127.0.0.1:${server.port}`,
  machineToken: server.machineToken,
  machineId,
  hooks: { port: 0, settingsDir },
  agentRelay: { port: 0 },
  launch,
  discovery: { homeDir: home },
})

const { connectPgTest } = await import('../apps/server/src/test-support/pg-test-database')
const { RECORD_SOURCES, sourceTableName } = await import('../apps/server/src/sync/record-sources')
/** `kind/index` as the capture writes it, named `kind/table`. */
const sourceName = (key: string): string => {
  const [kind, index] = key.split('/')
  const source = (RECORD_SOURCES as Record<string, readonly unknown[]>)[kind ?? '']?.[Number(index)]
  return source === undefined ? key : `${kind}/${sourceTableName(source as never)}`
}
const sql = connectPgTest(database.url)
await sql.unsafe('CREATE TABLE measure_capture (kind text PRIMARY KEY, n bigint NOT NULL)')
await sql.unsafe(`CREATE FUNCTION measure_capture_count() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO measure_capture (kind, n) VALUES (NEW.kind || '/' || NEW.source, 1)
      ON CONFLICT (kind) DO UPDATE SET n = measure_capture.n + 1;
    RETURN NEW;
  END $$`)
await sql.unsafe(
  'CREATE TRIGGER measure_capture_count AFTER INSERT ON sync_capture FOR EACH ROW EXECUTE FUNCTION measure_capture_count()',
)

const sessionIds: SessionId[] = []
for (let i = 0; i < sessionsWanted; i++) {
  const cwd = join(work, `s${i}`)
  mkdirSync(cwd, { recursive: true })
  let lastError: unknown
  // The first spawn waits for the daemon's inventory report (its harness probes).
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      const { sessionId } = await server.registry.live.sessions.createSession({
        agentKind,
        cwd,
        machineId,
        title: `write rate ${scenario}${i}`,
      })
      sessionIds.push(sessionId)
      lastError = undefined
      break
    } catch (err) {
      lastError = err
      if (attempt % 20 === 0) console.error(`session ${i}: not yet (${String(err)})`)
      await wait(500)
    }
  }
  if (lastError) throw new Error(`session ${i} did not start: ${String(lastError)}`)
}
console.error(`scenario ${scenario}: ${sessionIds.length} sessions; warming ${warmupMs} ms`)
await wait(warmupMs)

interface Snapshot {
  at: number
  sessionUpdates: number
  captureInserts: number
  commits: number
  tables: Record<string, { ins: number; upd: number; del: number }>
  captureKinds: Record<string, number>
  captureSources: Record<string, number>
  reports: Record<string, number>
}
async function snapshot(): Promise<Snapshot> {
  await wait(1_500) // other backends flush their statistics at most once a second
  await sql.unsafe('SELECT pg_stat_clear_snapshot()')
  const tables = await sql.unsafe<{ relname: string; ins: string; upd: string; del: string }>(
    'SELECT relname, n_tup_ins AS ins, n_tup_upd AS upd, n_tup_del AS del FROM pg_stat_user_tables',
  )
  const [db] = await sql.unsafe<{ commits: string }>(
    'SELECT xact_commit AS commits FROM pg_stat_database WHERE datname = current_database()',
  )
  const kinds = await sql.unsafe<{ kind: string; n: string }>('SELECT kind, n FROM measure_capture')
  const byName = Object.fromEntries(
    tables.map((t) => [t.relname, { ins: Number(t.ins), upd: Number(t.upd), del: Number(t.del) }]),
  )
  const counters = server.registry.machineReports.counters().kinds
  return {
    at: Date.now(),
    sessionUpdates: byName.sessions?.upd ?? 0,
    captureInserts: byName.sync_capture?.ins ?? 0,
    commits: Number(db?.commits ?? 0),
    tables: byName,
    captureKinds: kinds.reduce<Record<string, number>>((byKind, k) => {
      const kind = k.kind.split('/')[0] ?? k.kind
      byKind[kind] = (byKind[kind] ?? 0) + Number(k.n)
      return byKind
    }, {}),
    captureSources: kinds.reduce<Record<string, number>>((bySource, k) => {
      const name = sourceName(k.kind)
      bySource[name] = (bySource[name] ?? 0) + Number(k.n)
      return bySource
    }, {}),
    reports: Object.fromEntries(Object.entries(counters).map(([kind, c]) => [kind, c.received])),
  }
}
const delta = (a: Record<string, number>, b: Record<string, number>): Record<string, number> =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .map((k) => [k, (b[k] ?? 0) - (a[k] ?? 0)] as const)
      .filter(([, v]) => v !== 0),
  )

const before = await snapshot()
writeFileSync(goFile, '')
await wait(minutes * 60_000)
const after = await snapshot()
const perMinute = (n: number): number =>
  Math.round((n / ((after.at - before.at) / 60_000)) * 10) / 10
const busiest = Object.entries(after.tables)
  .map(([name, t]) => {
    const was = before.tables[name] ?? { ins: 0, upd: 0, del: 0 }
    return { name, ins: t.ins - was.ins, upd: t.upd - was.upd, del: t.del - was.del }
  })
  .filter((t) => t.ins + t.upd + t.del > 0)
  .sort((a, b) => b.ins + b.upd + b.del - (a.ins + a.upd + a.del))
  .slice(0, 12)
  .map((t) => ({ ...t, ins: perMinute(t.ins), upd: perMinute(t.upd), del: perMinute(t.del) }))
const captureKinds = delta(before.captureKinds, after.captureKinds)
const captureSources = delta(before.captureSources, after.captureSources)
const reports = delta(before.reports, after.reports)
const sessionRows = await sql.unsafe<{
  id: string
  status: string
  final_activity_at: string | null
}>('SELECT id, status, final_activity_at FROM sessions')
let standIn = ''
try {
  standIn = readFileSync(standInLog, 'utf8').split('\n').slice(0, 6).join('\n')
} catch {}
const result = {
  scenario,
  sessions: sessionIds.length,
  minutes: Math.round(((after.at - before.at) / 60_000) * 100) / 100,
  perMinute: {
    sessionRowWrites: perMinute(after.sessionUpdates - before.sessionUpdates),
    syncedChanges: perMinute(after.captureInserts - before.captureInserts),
    syncedSessionChanges: perMinute(captureKinds.session ?? 0),
    commits: perMinute(after.commits - before.commits),
    captureKinds: Object.fromEntries(
      Object.entries(captureKinds).map(([k, v]) => [k, perMinute(v)]),
    ),
    captureSources: Object.fromEntries(
      Object.entries(captureSources).map(([k, v]) => [k, perMinute(v)]),
    ),
    reports: Object.fromEntries(Object.entries(reports).map(([k, v]) => [k, perMinute(v)])),
  },
  busiestTablesPerMinute: busiest,
  sessionRows: sessionRows.map((r) => ({ status: r.status, finalActivityAt: r.final_activity_at })),
  standInLogHead: standIn,
}
console.log(`SESSION-WRITES-RESULT ${JSON.stringify(result)}`)

await sql.close({ timeout: 5 })
await daemon.close({ reapSessions: true }).catch(() => {})
await server.close().catch(() => {})
await database.drop().catch(() => {})
process.exit(0)
