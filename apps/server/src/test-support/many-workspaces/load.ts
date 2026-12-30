/**
 * THE MULTI-PROCESS LOAD RUN (POD-8488; the runtime hardening plan POD-8431). Test support only.
 *
 *   PODIUM_DEVELOPMENT=1 bun --no-env-file --conditions=@podium/source \
 *     apps/server/src/test-support/many-workspaces/load.ts --out=/tmp/load-run
 *
 * The hosted shape of the many-workspace harness (POD-8183, proof.ts `startRig`) with pools: 2
 * api, 3 machine, 2 Sync and 2 worker-only processes on ONE Postgres database, the test router in
 * front. 500 workspaces are provisioned; 50 are ACTIVE and driven by load-worker.ts threads (two
 * machines with ten running sessions each, three client apps typing, prompts, mail, automations,
 * issue writes and renames through the api pool); the other 450 stay idle. Then, in order:
 *
 * 1. a warm-up, and ONE HOUR OF STEADY STATE;
 * 2. a write burst through the api pool with the wake-up signal on, then off (no `NOTIFY` is sent,
 *    process-hooks.ts `drop-wake-up-sends`), the readers left to their polls;
 * 3. a rolling deploy of each pool in turn (api, Sync, worker, machine: a new process, then the old
 *    one stopped with SIGTERM), a `kill -9` of one machine process, and a Postgres restart (the
 *    failover stand-in: every connection drops and comes back);
 * 4. the ledger: every write the driver had confirmed is read back from the database.
 *
 * POSTGRES. By default the run starts a Postgres 17 container of its own (`--pg-container`),
 * data on a disk volume, `pg_stat_statements` loaded and lock waits logged, so that its restart
 * touches nothing else on the host and its CPU is its own (the container's cgroup). The container
 * and its volume are removed at the end. `--pg-url=<admin url>` uses a server you started.
 * `--keep-pg` preserves the measured database (and the harness logs) for investigation after
 * every harness process has stopped; without it cleanup removes both.
 *
 * CPU. By default (`--no-pin` turns it off) the Postgres container gets cores 0-3, the server processes
 * 4-11 and the harness (router and driver threads) 12-15; `--cpus-*` change them.
 *
 * MEASURED (operator decision: time, statements and CPU, no memory figure): keystroke echo,
 * prompt and mail accept-to-daemon receipt, Sync delivery (api answer to each client app's feed),
 * automation due-to-daemon and job lag, every process's event-loop delay p99 and CPU, statements a
 * minute per active and per idle workspace, Postgres CPU, connections and lock waits on
 * `sync_feed`, and what each client app saw during each disruption. It prints `PASS`/`FAIL` and
 * `NUMBER` lines and writes `<out>/result.json` (figures.ts); the report is written from it.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { asMachineId, asSessionId, asUserId, type MachineId, type SessionId } from '@podium/model'
import { machinePublicKeyWire } from '@podium/runtime/machine-credential'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import { fixtureWriteScope } from '@podium/sync/testing'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { StoreDatabase, storeWakeUpOptions } from '../../store'
import { QUERY_TAGS_ENV } from '../../store/executor/query-tags'
import { connectPgTest, PG_TEST_URL_ENV, type PgTestClient } from '../pg-test-database'
import { seedSessionRow } from '../session-row-seed'
import type { HarnessProcess, ProcessKind } from './cluster'
import { check, number, operatorOf, percentile, round, versionOf, writeResult } from './figures'
import type {
  ClientEvent,
  FromLoadWorker,
  LoadCounts,
  LoadLedger,
  LoadMetrics,
  LoadRates,
  LoadSamples,
  LoadTrace,
  LoadWorkspace,
  ToLoadWorker,
  WorkspaceStatus,
} from './load-worker'
import type { WakeUpSendsDroppedAnswer } from './process-hooks'
import { flag, type Rig, startRig, stopRig } from './proof'
import type { ProvisionedWorkspace } from './provision'
import { FAULTS_ENV } from './server-root'

const run = promisify(execFile)

// ---- options --------------------------------------------------------------------------------

const intFlag = (name: string, fallback: number) => {
  const raw = flag(name)
  return raw === undefined ? fallback : Number(raw)
}
const ACTIVE = intFlag('active', 50)
const IDLE = intFlag('idle', 450)
const THREADS = Math.min(intFlag('threads', 10), ACTIVE)
const WARMUP_S = intFlag('warmup-s', 120)
const STEADY_S = intFlag('steady-s', 3600)
const BURST_S = intFlag('burst-s', 120)
const BURST_WRITERS = intFlag('burst-writers', 2 * ACTIVE)
const SETTLE_S = intFlag('settle-s', 120)
const SERVED_TIMEOUT_S = intFlag('served-timeout-s', 300)
const SKIP_DISRUPTIONS = process.argv.includes('--skip-disruptions')
const KEEP_PG = process.argv.includes('--keep-pg')
const PIN = !process.argv.includes('--no-pin')
const CPUS = {
  pg: flag('cpus-pg') ?? '0-3',
  servers: flag('cpus-servers') ?? '4-11',
  harness: flag('cpus-harness') ?? '12-15',
}
const PG_CONTAINER = flag('pg-container') ?? 'podium-loadrun-pg'
const PG_PORT = intFlag('pg-port', 56_600)
const PG_IMAGE = 'postgres:17-bookworm'
const PG_PASSWORD = 'podium-load-run'

const RATES: LoadRates = {
  promptEveryS: intFlag('prompt-every-s', 60),
  mailEveryS: intFlag('mail-every-s', 120),
  issueEveryS: intFlag('issue-every-s', 30),
  renameEveryS: intFlag('rename-every-s', 60),
  lineKeys: [15, 50],
  keyGapMs: [120, 280],
  linePauseS: [8, 25],
  // Due through the steady hour (each gets up to a minute of jitter): four per workspace.
  automationDueMs: [0.1, 0.35, 0.6, 0.85].map((at) =>
    Math.round((WARMUP_S + at * STEADY_S) * 1000),
  ),
}

// ---- Postgres of its own --------------------------------------------------------------------

const docker = async (...args: string[]) => (await run('docker', args)).stdout.trim()

interface OwnPostgres {
  readonly adminUrl: string
  restart(): Promise<number>
  /** Its cgroup's CPU time so far, seconds. */
  cpuSeconds(): number
  lockWaitLog(): Promise<LockWait[]>
  remove(): Promise<void>
  readonly settings: Record<string, string>
}

async function startOwnPostgres(): Promise<OwnPostgres> {
  const volume = `${PG_CONTAINER}-data`
  await docker('rm', '-f', PG_CONTAINER).catch(() => '')
  await docker('volume', 'rm', '-f', volume).catch(() => '')
  const settings: Record<string, string> = {
    shared_preload_libraries: 'pg_stat_statements',
    'pg_stat_statements.max': '10000',
    'pg_stat_statements.track': 'top',
    max_connections: '800',
    shared_buffers: '2GB',
    effective_cache_size: '6GB',
    work_mem: '16MB',
    log_lock_waits: 'on',
    // A lock wait's log line then carries its statement.
    log_min_error_statement: 'log',
    deadlock_timeout: '200ms',
    track_io_timing: 'on',
  }
  await docker(
    'run',
    '-d',
    '--name',
    PG_CONTAINER,
    ...(PIN ? ['--cpuset-cpus', CPUS.pg] : []),
    '-p',
    `127.0.0.1:${PG_PORT}:5432`,
    '-e',
    `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    '-v',
    `${volume}:/var/lib/postgresql/data`,
    PG_IMAGE,
    ...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${value}`]),
  )
  const adminUrl = `postgres://postgres:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/postgres`
  const ready = async () => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const client = connectPgTest(adminUrl)
      try {
        await client.unsafe('SELECT 1')
        return
      } catch {
        await delay(500)
      } finally {
        await client.close({ timeout: 1 }).catch(() => undefined)
      }
    }
    throw new Error(`${PG_CONTAINER} did not accept connections`)
  }
  await ready()
  let cgroupStat: string | undefined
  const findCgroup = async () => {
    const pid = await docker('inspect', '-f', '{{.State.Pid}}', PG_CONTAINER)
    const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('\n').at(-1) ?? ''
    cgroupStat = `/sys/fs/cgroup${line.split(':').at(-1)}/cpu.stat`
  }
  await findCgroup()
  let carried = 0
  let lastRead = 0
  const cpuSeconds = () => {
    try {
      const text = readFileSync(cgroupStat as string, 'utf8')
      const usec = Number(/usage_usec (\d+)/.exec(text)?.[1] ?? 0)
      lastRead = usec / 1e6
      return carried + lastRead
    } catch {
      return carried + lastRead
    }
  }
  return {
    adminUrl,
    settings,
    cpuSeconds,
    async restart() {
      const started = Date.now()
      // The official image stops with SIGINT, Postgres's fast shutdown: every connection is
      // ended at once, as at a failover.
      cpuSeconds()
      carried += lastRead
      lastRead = 0
      await docker('restart', '-t', '30', PG_CONTAINER)
      await ready()
      await findCgroup()
      return Date.now() - started
    },
    async lockWaitLog() {
      const { stdout, stderr } = await run('docker', ['logs', PG_CONTAINER], {
        maxBuffer: 256 * 1024 * 1024,
      })
      return lockWaits(`${stdout}\n${stderr}`.split('\n'))
    },
    async remove() {
      await docker('rm', '-f', PG_CONTAINER).catch(() => '')
      await docker('volume', 'rm', '-f', volume).catch(() => '')
    },
  }
}

/** One lock wait Postgres logged (`log_lock_waits`, past `deadlock_timeout`). */
interface LockWait {
  readonly pid: string
  readonly relation: string | undefined
  readonly statement: string | undefined
  acquiredMs: number | undefined
}

/**
 * The waits in Postgres's log: each `still waiting for` line, the relation of its `CONTEXT`
 * line (a row lock names its table there), its `STATEMENT`, and how long until `acquired`.
 */
function lockWaits(lines: readonly string[]): LockWait[] {
  const waits: LockWait[] = []
  const open = new Map<string, LockWait>()
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] as string
    const waiting = /process (\d+) still waiting for/.exec(line)
    if (waiting) {
      let relation: string | undefined
      let statement: string | undefined
      for (let next = index + 1; next < Math.min(lines.length, index + 8); next++) {
        const follow = lines[next] as string
        if (/\bLOG:/.test(follow)) break
        relation ??= /relation "([^"]+)"/.exec(follow)?.[1]
        statement ??= /STATEMENT:\s+(.*)$/.exec(follow)?.[1]?.replace(/\s+/g, ' ')
      }
      const wait: LockWait = {
        pid: waiting[1] as string,
        relation,
        statement,
        acquiredMs: undefined,
      }
      waits.push(wait)
      open.set(wait.pid, wait)
      continue
    }
    const acquired = /process (\d+) acquired .* after ([\d.]+) ms/.exec(line)
    if (acquired) {
      const wait = open.get(acquired[1] as string)
      if (wait) {
        wait.acquiredMs = Number(acquired[2])
        open.delete(acquired[1] as string)
      }
    }
  }
  return waits
}

// ---- seeding the active workspaces ----------------------------------------------------------

const SESSIONS_PER_MACHINE = 10

/** Enroll each active workspace's second machine and its twenty running sessions. */
async function seedActive(
  databaseUrl: string,
  vaultKeyFile: string,
  workspaces: readonly ProvisionedWorkspace[],
): Promise<LoadWorkspace[]> {
  const database = await StoreDatabase.open(databaseUrl, null, {
    vaultKeyFile,
    wakeUp: storeWakeUpOptions(),
  })
  const out: LoadWorkspace[] = []
  try {
    for (const workspace of workspaces) {
      const store = await database.workspace(workspace.id)
      await store.attachChangeLog()
      composeWorkspaceLedger(store, { now: Date.now })
      const owner = await store.users.byEmail(workspace.email)
      if (!owner) throw new Error(`no member ${workspace.email}`)
      const key = mintSigningKeyPair()
      const machineId = asMachineId(`${workspace.marker}machine-2`)
      await store.machines.enrollMachine({
        id: machineId,
        name: `${workspace.marker}box-2`,
        hostname: `${workspace.marker}host-2`,
        tokenHash: '',
        credentialKind: 'ed25519',
        publicKey: machinePublicKeyWire(key),
        ownerUserId: asUserId(owner.id),
        podiumManaged: false,
        assignment: { server: false, agentExecution: true },
        assignmentEvidence: {
          version: 1,
          source: 'enrollment',
          requestId: `${workspace.marker}e2`,
        },
      })
      const held: [SessionId[], SessionId[]] = [[workspace.sessionId], []]
      for (let index = 1; index < 2 * SESSIONS_PER_MACHINE; index++) {
        const on: MachineId = index < SESSIONS_PER_MACHINE ? workspace.machineId : machineId
        const id = asSessionId(`${workspace.marker}session-${String(index).padStart(3, '0')}`)
        const now = new Date().toISOString()
        await seedSessionRow(store, fixtureWriteScope(), {
          id,
          ownerUserId: asUserId(owner.id),
          agentKind: 'shell',
          cwd: `${workspace.cwd}-${String(index).padStart(3, '0')}`,
          title: `${workspace.marker}title-${index}`,
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: `podium-${id}`,
          createdAt: now,
          finalActivityAt: now,
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId: on,
        })
        held[index < SESSIONS_PER_MACHINE ? 0 : 1].push(id)
      }
      await database.releaseWorkspace(workspace.id)
      out.push({
        workspace,
        second: { machineId, key },
        held,
        // One typed session per client app: two on the first machine, one on the second.
        typed: [held[0][0] as SessionId, held[1][0] as SessionId, held[0][1] as SessionId],
      })
    }
  } finally {
    await database.close()
  }
  return out
}

// ---- the driver threads ---------------------------------------------------------------------

type Batch = LoadMetrics

class Driver {
  private readonly threads: Worker[] = []
  readonly batches: Batch[] = []
  readonly ledgers: LoadLedger[] = []
  readonly failures: string[] = []
  private readonly waiting = new Map<string, Set<(message: FromLoadWorker) => void>>()

  constructor(count: number) {
    for (let thread = 0; thread < count; thread++) {
      const worker = new Worker(new URL('./load-worker.ts', import.meta.url).href)
      worker.onmessage = (event: MessageEvent<FromLoadWorker>) => this.receive(event.data)
      worker.onerror = (event) => {
        this.failures.push(`thread ${thread}: ${event.message}`)
      }
      this.threads.push(worker)
    }
  }

  private receive(message: FromLoadWorker): void {
    if (message.type === 'metrics') this.batches.push(message)
    else if (message.type === 'ledger') this.ledgers.push(message)
    else if (message.type === 'failed') {
      this.failures.push(`thread ${message.thread}: ${message.error.slice(0, 1000)}`)
      console.log(`DRIVER FAILED thread ${message.thread}: ${message.error.slice(0, 1000)}`)
    }
    for (const wake of this.waiting.get(message.type) ?? []) wake(message)
  }

  private collect<T extends FromLoadWorker>(type: T['type'], timeoutMs: number): Promise<T[]> {
    return new Promise<T[]>((resolve, reject) => {
      const got: T[] = []
      const listeners = this.waiting.get(type) ?? new Set()
      this.waiting.set(type, listeners)
      const timer = setTimeout(() => {
        listeners.delete(wake)
        reject(new Error(`driver: ${got.length}/${this.threads.length} answered ${type}`))
      }, timeoutMs)
      const wake = (message: FromLoadWorker) => {
        got.push(message as T)
        if (got.length < this.threads.length) return
        clearTimeout(timer)
        listeners.delete(wake)
        resolve(got)
      }
      listeners.add(wake)
    })
  }

  private send(message: ToLoadWorker, thread?: number): void {
    if (thread !== undefined) this.threads[thread]?.postMessage(message)
    else for (const worker of this.threads) worker.postMessage(message)
  }

  async start(
    routerUrl: string,
    workspaces: readonly LoadWorkspace[],
    trace: LoadTrace,
    dueFrom: number,
  ): Promise<string[]> {
    const ready = this.collect<Extract<FromLoadWorker, { type: 'ready' }>>('ready', 20 * 60_000)
    for (let thread = 0; thread < this.threads.length; thread++) {
      this.send(
        {
          type: 'start',
          thread,
          routerUrl,
          workspaces: workspaces.filter((_, index) => index % this.threads.length === thread),
          trace,
          rates: RATES,
          dueFrom,
        },
        thread,
      )
    }
    return (await ready).flatMap((answer) => answer.failures)
  }

  phase(name: string): void {
    this.send({ type: 'phase', name })
  }

  burst(writers: number): void {
    for (let thread = 0; thread < this.threads.length; thread++) {
      const share =
        Math.floor(writers / this.threads.length) + (thread < writers % this.threads.length ? 1 : 0)
      this.send({ type: 'burst', writers: writers === 0 ? 0 : share }, thread)
    }
  }

  async status(): Promise<WorkspaceStatus[]> {
    const answers = this.collect<Extract<FromLoadWorker, { type: 'status' }>>('status', 10_000)
    this.send({ type: 'status' })
    return (await answers).flatMap((answer) => answer.workspaces)
  }

  async stop(): Promise<void> {
    const ledgers = this.collect<LoadLedger>('ledger', 5 * 60_000)
    this.send({ type: 'stop' })
    await ledgers
    for (const worker of this.threads) worker.terminate()
  }
}

// ---- figures of the processes, Postgres and the host ----------------------------------------

/** User + system CPU of a process so far, seconds (all its threads). */
function cpuOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return (Number(fields[11]) + Number(fields[12])) / 100
  } catch {
    return undefined
  }
}

interface ProcessSample {
  readonly name: string
  readonly kind: ProcessKind
  readonly cpuPct: number | undefined
  readonly loopP99Ms: number | undefined
  readonly jobLagMaxMs: number | undefined
  readonly jobLag: Record<string, number>
  readonly wakeUpP99Ms: number | undefined
  readonly wakeUpCount: number | undefined
  readonly pollHealed: number | undefined
  readonly liveWorkspaces: number | undefined
  readonly sessionsInMemory: number | undefined
  readonly pipeP99Ms: number | undefined
  readonly versionMs: number | undefined
}

interface Sample {
  readonly at: number
  readonly phase: string
  readonly processes: ProcessSample[]
  readonly harnessCpuPct: number | undefined
  readonly pgCpuPct: number | undefined
  readonly pgConnections: Record<string, number>
  readonly pgCommitsPerS: number | undefined
  readonly pgStatementsPerS: number | undefined
  readonly pgNotifyPerS: number | undefined
}

interface LockSample {
  readonly at: number
  readonly phase: string
  readonly syncFeed: number
  readonly all: number
}

interface StatementMinute {
  readonly at: number
  readonly phase: string
  readonly byWorkspace: Record<string, number>
  readonly loopMsByWorkspace: Record<string, number>
}

interface Marker {
  readonly name: string
  readonly at: number
  readonly detail?: Record<string, unknown>
}

class Sampler {
  readonly samples: Sample[] = []
  readonly locks: LockSample[] = []
  readonly statements: StatementMinute[] = []
  readonly marks: Marker[] = []
  phase = 'setup'
  private lastCpu = new Map<number, { at: number; cpu: number }>()
  private lastPg: { at: number; cpu: number } | undefined
  private lastDb: { at: number; commits: number; calls: number; notify: number } | undefined
  private running = true
  private readonly loops: Promise<void>[] = []
  readonly sql: PgTestClient

  constructor(
    private readonly rig: Rig,
    private readonly pg: OwnPostgres | undefined,
    private readonly databaseName: string,
  ) {
    this.sql = connectPgTest(rig.database.url, 3)
  }

  mark(name: string, detail?: Record<string, unknown>): void {
    this.marks.push({ name, at: Date.now(), ...(detail ? { detail } : {}) })
    console.log(`MARK ${new Date().toISOString()} ${name} ${detail ? JSON.stringify(detail) : ''}`)
  }

  start(): void {
    const every = (ms: number, work: () => Promise<void>) =>
      this.loops.push(
        (async () => {
          while (this.running) {
            const started = Date.now()
            await work().catch(() => undefined)
            await delay(Math.max(0, ms - (Date.now() - started)))
          }
        })(),
      )
    every(15_000, () => this.sample())
    every(1_000, () => this.sampleLocks())
    every(60_000, () => this.sampleStatements())
  }

  async stop(): Promise<void> {
    this.running = false
    await Promise.allSettled(this.loops)
  }

  private cpuPct(pid: number, now: number): number | undefined {
    const cpu = cpuOf(pid)
    if (cpu === undefined) return undefined
    const last = this.lastCpu.get(pid)
    this.lastCpu.set(pid, { at: now, cpu })
    if (!last) return undefined
    return round((100 * (cpu - last.cpu)) / ((now - last.at) / 1000))
  }

  async sample(): Promise<void> {
    const now = Date.now()
    const processes = await Promise.all(
      this.rig.cluster.processes
        .filter((entry) => entry.running())
        .map(async (entry): Promise<ProcessSample> => {
          const started = performance.now()
          const version = await Promise.race([
            versionOf(entry).catch(() => undefined),
            delay(5_000).then(() => undefined),
          ])
          const versionMs = version ? round(performance.now() - started) : undefined
          const runtime = (version as unknown as { runtime?: RuntimeFigures } | undefined)?.runtime
          const load = (version as unknown as { process?: { load?: LoadFigures } } | undefined)
            ?.process?.load
          const jobLag: Record<string, number> = {}
          for (const lag of runtime?.jobLag ?? []) jobLag[`${lag.lane}:${lag.kind}`] = lag.lagMs
          const lags = Object.values(jobLag)
          return {
            name: entry.name,
            kind: entry.kind,
            cpuPct: this.cpuPct(entry.pid, now),
            loopP99Ms: runtime?.eventLoopDelayP99Ms,
            jobLagMaxMs: lags.length ? maxOf(lags) : undefined,
            jobLag,
            wakeUpP99Ms: runtime?.wakeUps?.latencyMs?.p99Ms,
            wakeUpCount: runtime?.wakeUps?.latencyMs?.count,
            pollHealed: runtime?.wakeUps?.pollHealedDeliveries,
            liveWorkspaces: load?.liveWorkspaces,
            sessionsInMemory: load?.sessionsInMemory,
            pipeP99Ms: runtime?.pipe?.latencyMs?.p99Ms,
            versionMs,
          }
        }),
    )
    let pgCpuPct: number | undefined
    if (this.pg) {
      const cpu = this.pg.cpuSeconds()
      if (this.lastPg)
        pgCpuPct = round((100 * (cpu - this.lastPg.cpu)) / ((now - this.lastPg.at) / 1000))
      this.lastPg = { at: now, cpu }
    }
    const pgConnections: Record<string, number> = {}
    let pgCommitsPerS: number | undefined
    let pgStatementsPerS: number | undefined
    let pgNotifyPerS: number | undefined
    try {
      for (const row of await this.sql.unsafe<{ state: string | null; n: string | number }>(
        `SELECT coalesce(state, 'none') AS state, count(*) AS n FROM pg_stat_activity
         WHERE datname = $1 GROUP BY 1`,
        [this.databaseName],
      )) {
        pgConnections[String(row.state)] = Number(row.n)
      }
      const [db] = await this.sql.unsafe<{ commits: string | number }>(
        'SELECT xact_commit AS commits FROM pg_stat_database WHERE datname = $1',
        [this.databaseName],
      )
      const [calls] = await this.sql.unsafe<{ calls: string | number; notify: string | number }>(
        `SELECT coalesce(sum(calls), 0) AS calls,
                coalesce(sum(calls) FILTER (WHERE query ILIKE '%pg_notify%'), 0) AS notify
         FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
         WHERE d.datname = $1 AND query NOT ILIKE '%pg_stat%' AND query NOT ILIKE '%pg_locks%'`,
        [this.databaseName],
      )
      const current = {
        at: now,
        commits: Number(db?.commits ?? 0),
        calls: Number(calls?.calls ?? 0),
        notify: Number(calls?.notify ?? 0),
      }
      const last = this.lastDb
      if (last && current.calls >= last.calls && current.commits >= last.commits) {
        const seconds = (now - last.at) / 1000
        pgCommitsPerS = round((current.commits - last.commits) / seconds)
        pgStatementsPerS = round((current.calls - last.calls) / seconds)
        pgNotifyPerS = round((current.notify - last.notify) / seconds)
      }
      this.lastDb = current
    } catch {
      // Postgres restarting: no figure for this sample.
    }
    this.samples.push({
      at: now,
      phase: this.phase,
      processes,
      harnessCpuPct: this.cpuPct(process.pid, now),
      pgCpuPct,
      pgConnections,
      pgCommitsPerS,
      pgStatementsPerS,
      pgNotifyPerS,
    })
  }

  async sampleLocks(): Promise<void> {
    const [row] = await this.sql.unsafe<{ feed: string | number; n: string | number }>(
      `SELECT count(*) FILTER (WHERE query ILIKE '%sync_feed%') AS feed, count(*) AS n
       FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
      [this.databaseName],
    )
    this.locks.push({
      at: Date.now(),
      phase: this.phase,
      syncFeed: Number(row?.feed ?? 0),
      all: Number(row?.n ?? 0),
    })
  }

  async sampleStatements(): Promise<void> {
    const byWorkspace: Record<string, number> = {}
    const loopMsByWorkspace: Record<string, number> = {}
    await Promise.all(
      this.rig.cluster.processes
        .filter((entry) => entry.running())
        .map(async (entry) => {
          const view = await operatorOf(entry, this.rig.token).catch(() => undefined)
          for (const figures of view?.workspaces ?? []) {
            byWorkspace[figures.workspaceId] =
              (byWorkspace[figures.workspaceId] ?? 0) + figures.statementsLastMinute
            loopMsByWorkspace[figures.workspaceId] =
              (loopMsByWorkspace[figures.workspaceId] ?? 0) + figures.loopMsLastMinute
          }
        }),
    )
    this.statements.push({ at: Date.now(), phase: this.phase, byWorkspace, loopMsByWorkspace })
  }

  /** The heaviest statements since the last reset (pg_stat_statements), by total time. */
  async topStatements(limit = 25): Promise<Record<string, unknown>[]> {
    const rows = await this.sql.unsafe<Record<string, unknown>>(
      `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query, calls,
              round(total_exec_time::numeric, 1) AS total_ms,
              round(mean_exec_time::numeric, 3) AS mean_ms,
              round(max_exec_time::numeric, 1) AS max_ms, rows
       FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
       WHERE d.datname = $1 AND query NOT ILIKE '%pg_stat%' AND query NOT ILIKE '%pg_locks%'
       ORDER BY total_exec_time DESC LIMIT ${limit}`,
      [this.databaseName],
    )
    return rows.map((row) => ({
      ...row,
      calls: Number(row.calls),
      total_ms: Number(row.total_ms),
      mean_ms: Number(row.mean_ms),
      max_ms: Number(row.max_ms),
      rows: Number(row.rows),
    }))
  }

  /**
   * The selects of `grants` and `machines` since the last reset (pg_stat_statements), by calls:
   * the live drive check read both once per keystroke before POD-8862.
   */
  async grantsAndMachinesSelects(): Promise<
    { query: string; calls: number; table: string; actingGrants: boolean }[]
  > {
    // Classified on the whole text; the query shown is its start.
    const rows = await this.sql.unsafe<{
      query: string
      calls: string
      grants: boolean
      acting: boolean
    }>(
      `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 200) AS query, calls,
              query ILIKE '%from "grants"%' AS grants,
              query ILIKE '%from "grants"%' AND query ILIKE '%not exists%' AS acting
       FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
       WHERE d.datname = $1 AND query ILIKE 'select%'
         AND (query ILIKE '%from "grants"%' OR query ILIKE '%from "machines"%')
       ORDER BY calls DESC LIMIT 20`,
      [this.databaseName],
    )
    return rows.map((row) => ({
      query: row.query,
      calls: Number(row.calls),
      table: row.grants ? 'grants' : 'machines',
      actingGrants: row.acting,
    }))
  }

  /** The statements touching `sync_feed` (pg_stat_statements), by total time. */
  async syncFeedStatements(): Promise<Record<string, unknown>[]> {
    const rows = await this.sql.unsafe<Record<string, unknown>>(
      `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query, calls,
              round(total_exec_time::numeric, 1) AS total_ms,
              round(mean_exec_time::numeric, 3) AS mean_ms,
              round(max_exec_time::numeric, 1) AS max_ms
       FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
       WHERE d.datname = $1 AND query ILIKE '%sync_feed%'
       ORDER BY total_exec_time DESC LIMIT 15`,
      [this.databaseName],
    )
    return rows.map((row) => ({
      ...row,
      calls: Number(row.calls),
      total_ms: Number(row.total_ms),
      mean_ms: Number(row.mean_ms),
      max_ms: Number(row.max_ms),
    }))
  }
}

interface RuntimeFigures {
  eventLoopDelayP99Ms?: number
  jobLag?: { lane: string; kind: string; lagMs: number }[]
  wakeUps?: { latencyMs?: { count: number; p99Ms: number }; pollHealedDeliveries?: number }
  pipe?: { latencyMs?: { p99Ms: number } }
}
interface LoadFigures {
  liveWorkspaces?: number
  sessionsInMemory?: number
}

// ---- pinning --------------------------------------------------------------------------------

async function pin(pid: number, cpus: string): Promise<void> {
  if (!PIN) return
  await run('taskset', ['-a', '-p', '-c', cpus, String(pid)]).catch((error: Error) =>
    console.log(`taskset ${pid} ${cpus}: ${error.message}`),
  )
}

async function pinServers(rig: Rig): Promise<void> {
  for (const entry of rig.cluster.processes) if (entry.running()) await pin(entry.pid, CPUS.servers)
}

// ---- the phases -----------------------------------------------------------------------------

/** The first error line of a process's log that is not a JSON record (an uncaught throw). */
function crashLine(logFile: string): string | undefined {
  try {
    const lines = readFileSync(logFile, 'utf8').split('\n')
    return lines
      .filter((line) => !line.startsWith('{') && /Error/.test(line))
      .at(-1)
      ?.slice(0, 300)
  } catch {
    return undefined
  }
}

async function waitServed(
  driver: Driver,
  timeoutMs: number,
): Promise<{ ms: number; unserved: WorkspaceStatus[] }> {
  const started = Date.now()
  let last: WorkspaceStatus[] = []
  while (Date.now() - started < timeoutMs) {
    last = await driver.status().catch(() => last)
    const unserved = last.filter(
      (entry) => entry.daemonsLinked < 2 || entry.appsAttached < 3 || entry.feedsOpen < 3,
    )
    if (last.length > 0 && unserved.length === 0) return { ms: Date.now() - started, unserved: [] }
    await delay(1_000)
  }
  const unserved = last.filter(
    (entry) => entry.daemonsLinked < 2 || entry.appsAttached < 3 || entry.feedsOpen < 3,
  )
  for (const entry of unserved) {
    unservedSeen.push({ at: Date.now(), id: entry.id, detail: entry.detail })
    console.log(`UNSERVED ${entry.id}: ${entry.detail}`)
  }
  return { ms: Number.NaN, unserved }
}

/** Workspaces a disruption left unserved past `--served-timeout-s`: each is a finding. */
const unservedSeen: { at: number; id: string; detail: string }[] = []

async function setPhase(
  sampler: Sampler,
  driver: Driver,
  name: string,
  detail?: Record<string, unknown>,
) {
  sampler.phase = name
  driver.phase(name)
  sampler.mark(name, detail)
}

/** Each pool's process replaced in turn: a new one, then the old one stopped (SIGTERM). */
async function rollingDeploy(
  rig: Rig,
  sampler: Sampler,
  driver: Driver,
  kind: 'api' | 'sync' | 'worker' | 'machine',
): Promise<Record<string, unknown>> {
  const old = rig.cluster.of(kind)
  const steps: Record<string, unknown>[] = []
  for (const previous of old) {
    const started = Date.now()
    const fresh =
      kind === 'machine'
        ? await rig.startMachine()
        : await rig.cluster.start(kind, { env: { [FAULTS_ENV]: '1' } })
    await pinServers(rig)
    await rig.refreshPools()
    // SIGTERM: the old process drains and exits; the router drops it once it has gone (a
    // refused request or a closed socket meanwhile is retried by the client app or daemon).
    const stopAt = Date.now()
    const end = await previous.stop()
    const stoppedAt = Date.now()
    await rig.refreshPools()
    const served = await waitServed(driver, SERVED_TIMEOUT_S * 1000)
    steps.push({
      old: previous.name,
      fresh: fresh.name,
      freshStartMs: Math.round(fresh.spawnToReadyMs),
      stopMs: stoppedAt - stopAt,
      exit: end.code,
      killed: end.killed,
      allServedAfterStopMs: served.ms,
      unserved: served.unserved.map((entry) => entry.id),
      totalMs: Date.now() - started,
    })
    sampler.mark(`deploy-${kind} ${previous.name}->${fresh.name}`, steps.at(-1))
  }
  return { kind, steps }
}

// ---- summaries ------------------------------------------------------------------------------

/** The largest value, without spreading (a million samples overflow the stack). */
function maxOf(values: readonly number[]): number {
  let max = Number.NEGATIVE_INFINITY
  for (const value of values) if (value > max) max = value
  return max
}

const pct = (values: readonly number[]) => ({
  n: values.length,
  p50: round(percentile(values, 50)),
  p95: round(percentile(values, 95)),
  p99: round(percentile(values, 99)),
  max: values.length ? round(maxOf(values)) : Number.NaN,
})

function samplesIn(batches: readonly Batch[], test: (batch: Batch) => boolean): LoadSamples {
  const out: LoadSamples = {
    echo: [],
    echoQueued: [],
    echoFromSend: [],
    inputAnswer: [],
    promptToDaemon: [],
    mailToDaemon: [],
    automationToDaemon: [],
    syncFromAnswer: [],
    syncFromSend: [],
    apiWrite: [],
    burstWrite: [],
    reportAck: [],
  }
  for (const batch of batches) {
    if (!test(batch)) continue
    for (const key of Object.keys(out) as (keyof LoadSamples)[]) {
      for (const value of batch.samples[key] ?? []) out[key].push(value)
    }
  }
  return out
}

function countsIn(batches: readonly Batch[], test: (batch: Batch) => boolean): LoadCounts {
  const out = {} as Record<string, number>
  for (const batch of batches) {
    if (!test(batch)) continue
    for (const [key, value] of Object.entries(batch.counts)) out[key] = (out[key] ?? 0) + value
  }
  return out as unknown as LoadCounts
}

function latencySummary(samples: LoadSamples) {
  return {
    keystrokeEchoMs: pct(samples.echo),
    // POD-8862: the echo split at the client app's first send, and the daemon's answer.
    keystrokeQueuedMs: pct(samples.echoQueued ?? []),
    keystrokeEchoFromSendMs: pct(samples.echoFromSend ?? []),
    keystrokeAnswerMs: pct(samples.inputAnswer ?? []),
    promptAcceptToDaemonMs: pct(samples.promptToDaemon),
    mailAcceptToDaemonMs: pct(samples.mailToDaemon),
    automationDueToDaemonMs: pct(samples.automationToDaemon),
    syncDeliveryFromAnswerMs: pct(samples.syncFromAnswer),
    syncDeliveryFromSendMs: pct(samples.syncFromSend),
    apiWriteMs: pct(samples.apiWrite),
    burstWriteMs: pct(samples.burstWrite),
    reportAckMs: pct(samples.reportAck),
  }
}

function processSummary(samples: readonly Sample[]) {
  const by = new Map<string, ProcessSample[]>()
  for (const sample of samples) {
    for (const entry of sample.processes) {
      const list = by.get(entry.name) ?? []
      list.push(entry)
      by.set(entry.name, list)
    }
  }
  const nums = (list: (number | undefined)[]) =>
    list.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return Object.fromEntries(
    [...by].map(([name, list]) => {
      const cpu = nums(list.map((entry) => entry.cpuPct))
      const loopP99 = nums(list.map((entry) => entry.loopP99Ms))
      const lag = nums(list.map((entry) => entry.jobLagMaxMs))
      const wake = nums(list.map((entry) => entry.wakeUpP99Ms))
      return [
        name,
        {
          kind: list[0]?.kind,
          samples: list.length,
          cpuPctMean: cpu.length ? round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null,
          cpuPctMax: cpu.length ? round(maxOf(cpu)) : null,
          loopDelayP99MsMedian: loopP99.length ? round(percentile(loopP99, 50)) : null,
          loopDelayP99MsMax: loopP99.length ? round(maxOf(loopP99)) : null,
          jobLagMsMax: lag.length ? round(maxOf(lag)) : null,
          wakeUpDeliveryP99MsMax: wake.length ? round(maxOf(wake)) : null,
          liveWorkspacesLast: list.at(-1)?.liveWorkspaces ?? null,
          sessionsInMemoryLast: list.at(-1)?.sessionsInMemory ?? null,
          versionAnswerMsMax: nums(list.map((entry) => entry.versionMs)).reduce(
            (a, b) => Math.max(a, b),
            0,
          ),
        },
      ]
    }),
  )
}

function databaseSummary(samples: readonly Sample[], locks: readonly LockSample[]) {
  const nums = (list: (number | undefined)[]) =>
    list.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const cpu = nums(samples.map((sample) => sample.pgCpuPct))
  const statements = nums(samples.map((sample) => sample.pgStatementsPerS))
  const commits = nums(samples.map((sample) => sample.pgCommitsPerS))
  const notify = nums(samples.map((sample) => sample.pgNotifyPerS))
  const connections = samples.map((sample) =>
    Object.values(sample.pgConnections).reduce((a, b) => a + b, 0),
  )
  const active = samples.map((sample) => sample.pgConnections.active ?? 0)
  const mean = (list: number[]) =>
    list.length ? round(list.reduce((a, b) => a + b, 0) / list.length) : null
  return {
    cpuPctMean: mean(cpu),
    cpuPctMax: cpu.length ? round(maxOf(cpu)) : null,
    connectionsMean: mean(connections),
    connectionsMax: connections.length ? maxOf(connections) : null,
    activeConnectionsMax: active.length ? maxOf(active) : null,
    statementsPerSMean: mean(statements),
    commitsPerSMean: mean(commits),
    notifyPerSMean: mean(notify),
    lockWaitSamples: locks.length,
    syncFeedLockWaiterSeconds: locks.reduce((sum, lock) => sum + lock.syncFeed, 0),
    allLockWaiterSeconds: locks.reduce((sum, lock) => sum + lock.all, 0),
    syncFeedLockWaitersMax: locks.reduce((max, lock) => Math.max(max, lock.syncFeed), 0),
  }
}

function statementSummary(
  minutes: readonly StatementMinute[],
  active: Set<string>,
  idle: Set<string>,
) {
  const perMinute = (set: Set<string>) =>
    minutes.map((minute) => {
      let sum = 0
      for (const id of set) sum += minute.byWorkspace[id] ?? 0
      return sum / Math.max(1, set.size)
    })
  const loopPerMinute = (set: Set<string>) =>
    minutes.map((minute) => {
      let sum = 0
      for (const id of set) sum += minute.loopMsByWorkspace[id] ?? 0
      return sum / Math.max(1, set.size)
    })
  const mean = (list: number[]) =>
    list.length ? round(list.reduce((a, b) => a + b, 0) / list.length) : null
  const activeMax = minutes.flatMap((minute) =>
    [...active].map((id) => minute.byWorkspace[id] ?? 0),
  )
  const idleAny = minutes.flatMap((minute) => [...idle].map((id) => minute.byWorkspace[id] ?? 0))
  return {
    minutes: minutes.length,
    perActiveWorkspacePerMinute: mean(perMinute(active)),
    perActiveWorkspacePerMinuteMax: activeMax.length ? maxOf(activeMax) : null,
    perIdleWorkspacePerMinute: mean(perMinute(idle)),
    idleWorkspacesWithAnyStatement: new Set(
      minutes.flatMap((minute) => [...idle].filter((id) => (minute.byWorkspace[id] ?? 0) > 0)),
    ).size,
    idleStatementsMaxInAMinute: idleAny.length ? maxOf(idleAny) : null,
    loopMsPerActiveWorkspacePerMinute: mean(loopPerMinute(active)),
  }
}

function clientView(events: readonly ClientEvent[], counts: LoadCounts) {
  const byKind: Record<string, number> = {}
  const byKindAndCode: Record<string, number> = {}
  const workspaces = new Set<string>()
  for (const entry of events) {
    byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1
    const code = /^(\d{3,4}|feed\w+)/.exec(entry.detail)?.[1] ?? ''
    const key = `${entry.kind}${code ? ` ${code}` : ''}`
    byKindAndCode[key] = (byKindAndCode[key] ?? 0) + 1
    workspaces.add(entry.workspace)
  }
  return {
    workspacesWithAnEvent: workspaces.size,
    events: byKind,
    eventsByCode: byKindAndCode,
    keystrokes: counts.keystrokes ?? 0,
    keystrokesUnsent: counts.keystrokesUnsent ?? 0,
    keystrokesLost: counts.keystrokesLost ?? 0,
    apiCalls: counts.apiCalls ?? 0,
    apiFailed: counts.apiFailed ?? 0,
    syncMissing: counts.syncMissing ?? 0,
    syncSuperseded: counts.syncSuperseded ?? 0,
    examples: events
      .filter((entry) => entry.kind !== 'feed-resume' && entry.kind !== 'feed-heal')
      .slice(0, 12),
  }
}

// ---- the ledger -----------------------------------------------------------------------------

async function readBackLedger(sql: PgTestClient, ledgers: readonly LoadLedger[], endAt: number) {
  const ids = [
    ...new Set(ledgers.flatMap((ledger) => ledger.reports.map((entry) => entry.workspaceId))),
  ]
  const missing: string[] = []
  const tally: Record<string, number> = {}
  const add = (key: string, n = 1) => {
    tally[key] = (tally[key] ?? 0) + n
  }
  const sessions = await sql.unsafe<{ workspace_id: string; id: string; name: string | null }>(
    'SELECT workspace_id, id, name FROM sessions WHERE workspace_id = ANY($1)',
    [ids],
  )
  const names = new Map(sessions.map((row) => [`${row.workspace_id}/${row.id}`, row.name]))
  for (const entry of ledgers.flatMap((ledger) => ledger.renames)) {
    if (entry.last === undefined) continue
    add('renames')
    const name = names.get(`${entry.workspaceId}/${entry.sessionId}`) ?? null
    if (name !== entry.last && !entry.triedAfter.includes(name ?? '')) {
      missing.push(
        `rename ${entry.workspaceId}/${entry.sessionId}: confirmed ${entry.last}, row ${name}`,
      )
    }
  }
  const issues = await sql.unsafe<{ workspace_id: string; id: string; title: string }>(
    'SELECT workspace_id, id, title FROM issues WHERE workspace_id = ANY($1)',
    [ids],
  )
  const titles = new Map(issues.map((row) => [`${row.workspace_id}/${row.id}`, row.title]))
  const comments = await sql.unsafe<{ workspace_id: string; issue_id: string; n: string | number }>(
    'SELECT workspace_id, issue_id, count(*) AS n FROM issue_comments WHERE workspace_id = ANY($1) GROUP BY 1, 2',
    [ids],
  )
  const commentCount = new Map(
    comments.map((row) => [`${row.workspace_id}/${row.issue_id}`, Number(row.n)]),
  )
  for (const entry of ledgers.flatMap((ledger) => ledger.issues)) {
    add('issues')
    add('comments', entry.comments)
    const key = `${entry.workspaceId}/${entry.issueId}`
    const title = titles.get(key)
    if (title === undefined) missing.push(`issue ${key}: confirmed, no row`)
    else if (title !== entry.title && !entry.triedAfter.includes(title)) {
      missing.push(`issue ${key}: title ${entry.title} confirmed, row ${title}`)
    }
    if ((commentCount.get(key) ?? 0) < entry.comments) {
      missing.push(
        `issue ${key}: ${entry.comments} comments confirmed, ${commentCount.get(key) ?? 0} rows`,
      )
    }
  }
  const heads = await sql.unsafe<{
    workspace_id: string
    machine_id: string
    saved_through: string | number
  }>(
    'SELECT workspace_id, machine_id, saved_through FROM machine_report_heads WHERE workspace_id = ANY($1)',
    [ids],
  )
  const saved = new Map(
    heads.map((row) => [`${row.workspace_id}/${row.machine_id}`, Number(row.saved_through)]),
  )
  for (const entry of ledgers.flatMap((ledger) => ledger.reports)) {
    add('reportsThrough', entry.through)
    const key = `${entry.workspaceId}/${entry.machineId}`
    if ((saved.get(key) ?? 0) < entry.through) {
      missing.push(
        `reports ${key}: ${entry.through} confirmed, saved through ${saved.get(key) ?? 0}`,
      )
    }
  }
  const messages = await sql.unsafe<{ body: string }>(
    'SELECT body FROM messages WHERE workspace_id = ANY($1)',
    [ids],
  )
  const bodies = messages.map((row) => row.body).join('\n')
  for (const [what, list] of [
    ['prompt', ledgers.flatMap((ledger) => ledger.prompts)],
    ['mail', ledgers.flatMap((ledger) => ledger.mails)],
  ] as const) {
    for (const entry of list) {
      add(`${what}s`)
      if (!bodies.includes(entry.token))
        missing.push(
          `${what} ${entry.workspaceId}/${entry.sessionId}: ${entry.token} has no messages row`,
        )
    }
  }
  const runs = await sql.unsafe<{ workspace_id: string; automation_id: string; outcome: string }>(
    'SELECT workspace_id, automation_id, outcome FROM automation_runs WHERE workspace_id = ANY($1)',
    [ids],
  )
  const outcomes = new Map<string, string[]>()
  for (const row of runs) {
    const key = `${row.workspace_id}/${row.automation_id}`
    outcomes.set(key, [...(outcomes.get(key) ?? []), row.outcome])
  }
  for (const entry of ledgers.flatMap((ledger) => ledger.automations)) {
    if (entry.dueAt > endAt - 120_000) continue
    add('automationsDue')
    const key = `${entry.workspaceId}/${entry.automationId}`
    const seen = outcomes.get(key) ?? []
    if (!seen.includes('spawned'))
      missing.push(`automation ${key}: due, runs ${JSON.stringify(seen)}`)
  }
  add('automationStarts', ledgers.flatMap((ledger) => ledger.automationStarts).length)
  return { tally, missing }
}

/** What the run measured, as written to `<out>/raw.json`. */
interface LoadRaw {
  readonly steadyFrom: number
  readonly steadyTo: number
  readonly arms: Record<'on' | 'off', { from: number; to: number }>
  readonly disruptions: Record<string, unknown>[]
  readonly active: string[]
  readonly idle: string[]
  readonly batches: Batch[]
  readonly samples: Sample[]
  readonly locks: LockSample[]
  readonly statements: StatementMinute[]
  readonly marks: Marker[]
  readonly topStatements: Record<string, unknown>[]
  /** POD-8862: the steady window's selects of `grants` and `machines`, by calls. */
  readonly grantsAndMachinesSelects?: {
    query: string
    calls: number
    table?: string
    actingGrants?: boolean
  }[]
  readonly syncFeedStatements: Record<string, unknown>[]
  readonly lockWaits: LockWait[]
}

/** The figures, by phase, from what the run measured. */
function summarize(raw: LoadRaw): void {
  const active = new Set(raw.active)
  const idle = new Set(raw.idle)
  const phases = [...new Set(raw.samples.map((sample) => sample.phase))]
  const batches = raw.batches
  const steadyBatches = (batch: Batch) => batch.phase === 'steady'
  number('steady', {
    fromIso: new Date(raw.steadyFrom).toISOString(),
    minutes: round((raw.steadyTo - raw.steadyFrom) / 60_000),
    latency: latencySummary(samplesIn(batches, steadyBatches)),
    counts: countsIn(batches, steadyBatches),
    processes: processSummary(raw.samples.filter((sample) => sample.phase === 'steady')),
    database: databaseSummary(
      raw.samples.filter((sample) => sample.phase === 'steady'),
      raw.locks.filter((lock) => lock.phase === 'steady'),
    ),
    statements: statementSummary(
      raw.statements.filter((minute) => minute.phase === 'steady'),
      active,
      idle,
    ),
    driverLoop: {
      p99MsMax: round(maxOf(batches.filter(steadyBatches).map((batch) => batch.loopP99Ms))),
      p99MsMedian: round(
        percentile(
          batches.filter(steadyBatches).map((batch) => batch.loopP99Ms),
          50,
        ),
      ),
    },
    harnessCpuPctMean: round(
      percentile(
        raw.samples
          .filter((sample) => sample.phase === 'steady' && sample.harnessCpuPct !== undefined)
          .map((sample) => sample.harnessCpuPct as number),
        50,
      ),
    ),
    topStatements: raw.topStatements,
    syncFeedStatements: raw.syncFeedStatements,
  })
  // POD-8862: the selects of `grants` and `machines` per keystroke in the steady window (the
  // drive check read one of each per keystroke before its cache); every such select is counted.
  const steadyKeystrokes = countsIn(batches, steadyBatches).keystrokes ?? 0
  const selects = raw.grantsAndMachinesSelects ?? []
  const callsOf = (table: string) =>
    selects.filter((row) => row.table === table).reduce((sum, row) => sum + row.calls, 0)
  const perKeystroke = (calls: number) =>
    steadyKeystrokes ? Math.round((calls / steadyKeystrokes) * 1000) / 1000 : null
  number('steady_drive_check_selects', {
    keystrokes: steadyKeystrokes,
    grantsSelects: callsOf('grants'),
    machinesSelects: callsOf('machines'),
    grantsPerKeystroke: perKeystroke(callsOf('grants')),
    machinesPerKeystroke: perKeystroke(callsOf('machines')),
    selects,
  })
  for (const arm of ['on', 'off'] as const) {
    const name = `burst-signal-${arm}`
    const inArm = (batch: Batch) => batch.phase === name
    const counts = countsIn(batches, inArm)
    const window = raw.arms[arm]
    number(`burst_${arm}`, {
      seconds: round((window.to - window.from) / 1000),
      confirmedWritesPerS: round((counts.burstWrites ?? 0) / ((window.to - window.from) / 1000)),
      failed: counts.burstFailed ?? 0,
      // POD-8862: whether typing was resent or answered `retry` in this arm.
      keystrokes: {
        sent: counts.keystrokes ?? 0,
        resent: counts.keystrokesResent ?? 0,
        retries: counts.inputRetries ?? 0,
        lost: counts.keystrokesLost ?? 0,
      },
      latency: latencySummary(samplesIn(batches, inArm)),
      database: databaseSummary(
        raw.samples.filter((sample) => sample.phase === name),
        raw.locks.filter((lock) => lock.phase === name),
      ),
      processes: processSummary(raw.samples.filter((sample) => sample.phase === name)),
    })
  }
  for (const name of phases.filter((phase) => /^(deploy-|kill-|pg-)/.test(phase))) {
    const inPhase = (batch: Batch) => batch.phase === name
    const events = batches.filter(inPhase).flatMap((batch) => batch.events)
    number(`disruption_${name}`, {
      detail:
        raw.disruptions.find((entry) => entry.kind === name.replace(/^deploy-/, '')) ??
        raw.disruptions.find((entry) => entry.kind === name),
      clientView: clientView(events, countsIn(batches, inPhase)),
      latency: latencySummary(samplesIn(batches, inPhase)),
      processes: processSummary(raw.samples.filter((sample) => sample.phase === name)),
      database: databaseSummary(
        raw.samples.filter((sample) => sample.phase === name),
        raw.locks.filter((lock) => lock.phase === name),
      ),
    })
  }
  // Automations fall due through the whole run; their lag is read over all of it.
  number('whole_run_latency', latencySummary(samplesIn(batches, () => true)))
  number(
    'whole_run_client_view',
    clientView(
      batches.flatMap((batch) => batch.events),
      countsIn(batches, () => true),
    ),
  )
  {
    const waits = raw.lockWaits
    const tally = (key: (wait: LockWait) => string) => {
      const out: Record<string, number> = {}
      for (const wait of waits) out[key(wait)] = (out[key(wait)] ?? 0) + 1
      return Object.fromEntries(
        Object.entries(out)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8),
      )
    }
    const acquired = waits.flatMap((wait) =>
      wait.acquiredMs === undefined ? [] : [wait.acquiredMs],
    )
    number('pg_lock_wait_log', {
      waitsOver200Ms: waits.length,
      byRelation: tally((wait) => wait.relation ?? '(transaction)'),
      byStatement: tally((wait) => wait.statement?.slice(0, 120) ?? '-'),
      acquiredAfterMs: pct(acquired),
      neverAcquired: waits.length - acquired.length,
    })
  }
  number('marks', raw.marks)
  number(
    'timeline',
    raw.samples.map((sample) => ({
      at: new Date(sample.at).toISOString(),
      phase: sample.phase,
      pgCpuPct: sample.pgCpuPct,
      pgStatementsPerS: sample.pgStatementsPerS,
      pgConnections: sample.pgConnections,
      harnessCpuPct: sample.harnessCpuPct,
      processes: Object.fromEntries(
        sample.processes.map((entry) => [
          entry.name,
          [entry.cpuPct, entry.loopP99Ms, entry.jobLagMaxMs, entry.liveWorkspaces],
        ]),
      ),
    })),
  )
}

// ---- the run --------------------------------------------------------------------------------

async function main(): Promise<boolean> {
  const out = flag('out') ?? mkdtempSync(join(tmpdir(), 'load-run-'))
  mkdirSync(out, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'mwl-'))
  if (PIN) await pin(process.pid, CPUS.harness)
  const trace = JSON.parse(
    readFileSync(new URL('./load-trace.json', import.meta.url), 'utf8'),
  ) as LoadTrace & { about: string }
  number('trace', { about: trace.about, capture: trace.capture, durationS: trace.durationS })
  number('shape', {
    active: ACTIVE,
    idle: IDLE,
    machinesPerActive: 2,
    sessionsPerActive: 2 * SESSIONS_PER_MACHINE,
    clientAppsPerActive: 3,
    threads: THREADS,
    steadyS: STEADY_S,
    burstS: BURST_S,
    burstWriters: BURST_WRITERS,
    rates: RATES,
    pin: PIN ? CPUS : 'off',
  })
  const pgUrl = flag('pg-url')
  const pg = pgUrl ? undefined : await startOwnPostgres()
  process.env[PG_TEST_URL_ENV] = pgUrl ?? pg?.adminUrl
  // Hosted processes tag their statements (POD-8545): the run measures that shape.
  process.env[QUERY_TAGS_ENV] = '1'
  if (pg)
    number('postgres', { image: PG_IMAGE, settings: pg.settings, cpus: PIN ? CPUS.pg : 'all' })
  let rig: Rig | undefined
  let driver: Driver | undefined
  let sampler: Sampler | undefined
  let loads: LoadWorkspace[] = []
  let crashed: unknown
  const started = Date.now()
  try {
    rig = await startRig({
      workspaces: ACTIVE + IDLE,
      machines: 3,
      apis: 2,
      syncs: 2,
      workers: 2,
      root,
      visit: 0,
      machineEnv: { [FAULTS_ENV]: '1' },
      envOf: () => ({ [FAULTS_ENV]: '1' }),
      beforeProcesses: async ({ databaseUrl, vaultKeyFile, workspaces }) => {
        const seedStart = Date.now()
        loads = await seedActive(databaseUrl, vaultKeyFile, workspaces.slice(0, ACTIVE))
        number('seed_active_ms', Date.now() - seedStart)
      },
    })
    await pinServers(rig)
    const databaseName = new URL(rig.database.url).pathname.slice(1)
    const admin = connectPgTest(rig.database.url)
    await admin.unsafe('CREATE EXTENSION IF NOT EXISTS pg_stat_statements')
    await admin.close({ timeout: 5 })
    sampler = new Sampler(rig, pg, databaseName)
    sampler.start()
    driver = new Driver(THREADS)
    const visitStart = Date.now()
    const dueFrom = Date.now() + 5 * 60_000
    const failures = await driver.start(rig.router.url, loads, trace, dueFrom)
    check(
      'load-setup',
      failures.length === 0,
      `${loads.length - failures.length}/${loads.length} active workspaces linked (2 machines), ` +
        `signed in (3 client apps), attached and controlled, with their automations, in ` +
        `${Date.now() - visitStart} ms` +
        (failures.length ? `; failed: ${failures.slice(0, 3).join(' | ')}` : ''),
    )
    const active = new Set(loads.map((load) => load.workspace.id as string))
    const idle = new Set(rig.workspaces.map((w) => w.id as string).filter((id) => !active.has(id)))

    // 1. warm-up and steady state
    await setPhase(sampler, driver, 'warmup')
    await delay(WARMUP_S * 1000)
    await sampler.sql.unsafe('SELECT pg_stat_statements_reset()').catch(() => undefined)
    await setPhase(sampler, driver, 'steady')
    const steadyFrom = Date.now()
    await delay(STEADY_S * 1000)
    const steadyTo = Date.now()
    const topStatements = await sampler.topStatements().catch(() => [])
    const grantsAndMachinesSelects = await sampler.grantsAndMachinesSelects().catch(() => [])
    const syncFeedStatements = await sampler.syncFeedStatements().catch(() => [])

    // 2. write throughput with the wake-up signal on, then off
    const arms: Record<string, unknown> = {}
    for (const arm of ['on', 'off'] as const) {
      const signalOff = arm === 'off'
      const answers = await Promise.all(
        rig.cluster.processes
          .filter((entry) => entry.running())
          .map((entry) =>
            entry
              .ask<WakeUpSendsDroppedAnswer>(
                { type: 'drop-wake-up-sends', on: signalOff } as { type: string },
                'wake-up-sends-dropped',
              )
              .catch(() => undefined),
          ),
      )
      await setPhase(sampler, driver, `burst-signal-${arm}`, {
        processesAnswered: answers.filter(Boolean).length,
      })
      const from = Date.now()
      driver.burst(BURST_WRITERS)
      await delay(BURST_S * 1000)
      driver.burst(0)
      const to = Date.now()
      await delay(10_000)
      arms[arm] = { from, to }
    }
    const restored = await Promise.all(
      rig.cluster.processes
        .filter((entry) => entry.running())
        .map((entry) =>
          entry
            .ask<WakeUpSendsDroppedAnswer>(
              { type: 'drop-wake-up-sends', on: false } as { type: string },
              'wake-up-sends-dropped',
            )
            .then((answer) => answer.count)
            .catch(() => undefined),
        ),
    )
    number(
      'burst_signal_off_sends_dropped',
      restored.reduce<number>((sum, n) => sum + (n ?? 0), 0),
    )
    await setPhase(sampler, driver, 'after-burst')
    await delay(60_000)

    // 3. disruptions
    const disruptions: Record<string, unknown>[] = []
    if (!SKIP_DISRUPTIONS) {
      for (const kind of ['api', 'sync', 'worker', 'machine'] as const) {
        await setPhase(sampler, driver, `deploy-${kind}`)
        disruptions.push(await rollingDeploy(rig, sampler, driver, kind))
        await delay(SETTLE_S * 1000)
      }
      await setPhase(sampler, driver, 'kill-machine')
      {
        const table = rig.router.table()
        const machines = rig.cluster.of('machine')
        const holding = (name: string) => [...active].filter((id) => table.get(id) === name).length
        const victim = [...machines].sort(
          (a, b) => holding(b.name) - holding(a.name),
        )[0] as HarnessProcess
        const killAt = Date.now()
        const workspacesOn = holding(victim.name)
        victim.killIntentionally('load disruption: machine failover')
        await victim.exited
        await rig.refreshPools()
        const served = await waitServed(driver, SERVED_TIMEOUT_S * 1000)
        const detail = {
          killed: victim.name,
          activeWorkspacesOnIt: workspacesOn,
          allServedAfterKillMs: served.ms,
          unserved: served.unserved.map((entry) => entry.id),
          sinceKillMs: Date.now() - killAt,
        }
        disruptions.push({ kind: 'kill-machine', ...detail })
        sampler.mark('killed', detail)
        await delay(SETTLE_S * 1000)
        // The pool is made whole again before the next disruption.
        const replacement = await rig.startMachine()
        await pinServers(rig)
        await rig.refreshPools()
        sampler.mark('replacement machine', { name: replacement.name })
        await delay(30_000)
      }
      if (pg) {
        await setPhase(sampler, driver, 'pg-restart')
        const restartAt = Date.now()
        const before = rig.cluster.processes.filter((entry) => entry.running())
        const restartMs = await pg.restart()
        // A process that exits is started again, as the platform's restart policy does
        // (POD-8861: a Postgres restart can crash them); each crash is recorded.
        await delay(10_000)
        const crashed = await Promise.all(
          before
            .filter((entry) => !entry.running())
            .map(async (entry) => ({
              name: entry.name,
              kind: entry.kind,
              exit: await entry.exited,
              error: crashLine(entry.logFile),
            })),
        )
        check(
          'pg-restart-processes',
          crashed.length === 0,
          `${before.length - crashed.length}/${before.length} processes survived the Postgres restart` +
            (crashed.length ? `; crashed: ${JSON.stringify(crashed)}` : ''),
        )
        for (const entry of crashed) {
          if (entry.kind === 'machine') await rig.startMachine()
          else await rig.cluster.start(entry.kind, { env: { [FAULTS_ENV]: '1' } })
        }
        if (crashed.length) {
          await pinServers(rig)
          await rig.refreshPools()
          sampler.mark('restarted crashed processes', { crashed })
        }
        const served = await waitServed(driver, SERVED_TIMEOUT_S * 1000)
        const versions = await Promise.all(
          rig.cluster.of('machine').map((entry) =>
            versionOf(entry).then(
              () => true,
              () => false,
            ),
          ),
        )
        const detail = {
          restartMs,
          allServedAfterRestartMs: served.ms,
          unserved: served.unserved.map((entry) => entry.id),
          machineProcessesAnswering: versions.filter(Boolean).length,
          processesCrashed: crashed.length,
          crashed,
          processesRunning: rig.cluster.processes.filter((entry) => entry.running()).length,
          sinceRestartMs: Date.now() - restartAt,
        }
        disruptions.push({ kind: 'pg-restart', ...detail })
        sampler.mark('pg restarted', detail)
        await delay(SETTLE_S * 1000)
      }
    }
    await setPhase(sampler, driver, 'cooldown')
    await delay(30_000)

    // 4. stop and read every confirmed write back
    const endAt = Date.now()
    await driver.stop()
    await sampler.stop()
    const ledger = await readBackLedger(sampler.sql, driver.ledgers, endAt)
    number('ledger', ledger.tally)
    check(
      'ledger',
      ledger.missing.length === 0,
      `every write the driver had confirmed is in the database: ${JSON.stringify(ledger.tally)}; ` +
        `missing: ${ledger.missing.length}` +
        (ledger.missing.length ? ` (${ledger.missing.slice(0, 8).join('; ')})` : ''),
    )
    if (ledger.missing.length) number('ledger_missing', ledger.missing.slice(0, 200))
    check(
      'served',
      unservedSeen.length === 0,
      `every active workspace served again (both machines linked, three client apps attached, ` +
        `three feeds open) within ${SERVED_TIMEOUT_S} s of each disruption` +
        (unservedSeen.length
          ? `; not: ${unservedSeen
              .slice(0, 4)
              .map((entry) => `${entry.id} ${entry.detail}`)
              .join(' || ')}`
          : ''),
    )
    if (unservedSeen.length) number('unserved', unservedSeen)
    check(
      'driver',
      driver.failures.length === 0,
      `driver threads without a failure: ${THREADS - driver.failures.length}/${THREADS}` +
        (driver.failures.length ? ` (${driver.failures.slice(0, 2).join(' | ')})` : ''),
    )

    // Everything measured goes to disk first: the figures below are computed from it, and
    // `--summarize=<out>` computes them again from the file alone.
    const raw: LoadRaw = {
      steadyFrom,
      steadyTo,
      arms: arms as LoadRaw['arms'],
      disruptions,
      active: [...active],
      idle: [...idle],
      batches: driver.batches,
      samples: sampler.samples,
      locks: sampler.locks,
      statements: sampler.statements,
      marks: sampler.marks,
      topStatements,
      grantsAndMachinesSelects,
      syncFeedStatements,
      lockWaits: pg ? await pg.lockWaitLog().catch(() => [] as LockWait[]) : [],
    }
    writeFileSync(join(out, 'raw.json'), JSON.stringify(raw))
    try {
      summarize(raw)
    } catch (error) {
      check('figures', false, `computing the figures: ${(error as Error).stack ?? String(error)}`)
    }
  } catch (error) {
    crashed = error
    check('load', false, `the run stopped: ${(error as Error).stack ?? String(error)}`)
  } finally {
    await sampler?.stop().catch(() => undefined)
    if (rig)
      await stopRig(rig, { retainDatabase: KEEP_PG }).catch((error: Error) =>
        check('end', false, `stop: ${error.message}`),
      )
    if (pg && !KEEP_PG) await pg.remove()
  }
  if (KEEP_PG) {
    number('kept_database', {
      name: rig ? new URL(rig.database.url).pathname.slice(1) : null,
      container: pg ? PG_CONTAINER : null,
      logs: root,
    })
  }
  number('run_ms', Date.now() - started)
  const passed = writeResult(out, 'load')
  const ok = crashed === undefined && passed
  if (ok && !KEEP_PG) rmSync(root, { recursive: true, force: true })
  else console.log(`logs kept in ${root}`)
  console.log(`${ok ? 'ALL PASSED' : 'FAILED'}: load run; result in ${join(out, 'result.json')}`)
  return ok
}

/** `--summarize=<out>`: the figures again, from `<out>/raw.json`, into `<out>/summary/result.json`. */
function summarizeAgain(out: string): boolean {
  const raw = JSON.parse(readFileSync(join(out, 'raw.json'), 'utf8')) as LoadRaw
  summarize(raw)
  const into = join(out, 'summary')
  mkdirSync(into, { recursive: true })
  writeResult(into, 'load-summary')
  console.log(`figures in ${join(into, 'result.json')}`)
  return true
}

if (import.meta.main) {
  const again = flag('summarize')
  const ok = again ? summarizeAgain(again) : await main()
  process.exit(ok ? 0 : 1)
}
