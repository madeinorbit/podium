/**
 * The Postgres test server and its template databases [POD-6980, POD-6958 design 2.10].
 *
 * The vitest `globalSetup` of the `server-store-pg` lane (`vitest.store-pg.config.ts`).
 * It runs once per lane, in vitest's main process, before any fork starts, and:
 *
 * 1. Finds the server. CI names its service container in `PODIUM_TEST_PG_URL`.
 *    Anywhere else the server is ONE container per host, `podium-test-pg`, shared by
 *    every worktree: Postgres 17 on Debian (glibc collation, as on PlanetScale), data
 *    on tmpfs, published on loopback only, with a fixed test password. The lane starts
 *    it when it is missing or stopped and leaves it running for the next lane.
 * 2. Sweeps dead runs and templates no live run owns.
 * 3. Reserves the workers' space and builds the current migration chain's template.
 * 4. Hands the forks the server URL, the template and a fresh run id.
 *
 * Steps 1 to 3 run under a HOST LOCK, a file under `~/.cache/podium/<host>/`, so lanes
 * in many worktrees share one container without two of them starting it, or building
 * one template, at once. It is a file and not a `podium lock` for the reason
 * `scripts/validation-admission.ts` gives for its slots: the holder is a process on
 * this host, `kill(pid, 0)` says whether it is alive, and no Podium server has to be up.
 * Once step 4 is reached the lock is released: runs never share a database, so lanes
 * run in parallel against the one server.
 *
 * The teardown drops every database of the run that a fork did not drop itself.
 */

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import postgres from 'postgres'
import type { DrizzleMigration } from '../migrations/index'
import { migratePg, PG_MIGRATIONS } from '../migrations/pg/index'
import {
  copySeedTables,
  PG_EARLIEST_ADMIN_SQL,
  PG_TEST_FIRST_ADMIN_ENV,
  type SeedTable,
  sqliteImageSeedTables,
} from './pg-template-seed'
import {
  connectPgTest,
  PG_TEST_RUN_ENV,
  PG_TEST_TEMPLATE_ENV,
  PG_TEST_URL_ENV,
  type PgTestClient,
  pgRunPrefix,
  pgUrlForDatabase,
  quotePgIdentifier,
  TEST_STORE_ENGINE_ENV,
} from './pg-test-database'
import { schemaFingerprint } from './pre-migrated-store.build'
import { buildSchemaImage } from './pre-migrated-store.image'

const run = promisify(execFile)

export const PG_TEST_CONTAINER = 'podium-test-pg'
export const PG_TEST_IMAGE = 'postgres:17-bookworm'
export const PG_TEST_PASSWORD = 'podium-test'
/** Loopback port of the host container. 55432 is commonly taken by other projects' dev databases. */
export const PG_TEST_DEFAULT_PORT = 56432
export const PG_TEST_PORT_ENV = 'PODIUM_TEST_PG_PORT'
/**
 * Bumped when the container's settings change. A container with another value is
 * refused rather than replaced, because replacing it would kill other lanes' runs.
 */
const CONTAINER_GENERATION = '1'

/**
 * THE DATA DIRECTORY'S SIZE, AND HOW MANY WORKERS IT HOLDS [POD-6994].
 *
 * The container's data directory is a tmpfs of {@link PG_TEST_TMPFS_MIB}. Each worker
 * holds the clones of the file it runs, about 13 MB each, until they are dropped (a test's
 * own at its end when nothing still uses them, the rest at the file's end). A whole-leg run
 * peaked at 1,246 MB at 4 workers (2026-11-18, agent VM, 293 files), about 300 MB per
 * worker; {@link PG_TEST_TMPFS_MIB_PER_WORKER} leaves room above that. So a lane on an
 * otherwise idle server runs at most 6 workers. Under the host lock, each run reserves
 * its full worker budget until teardown has dropped its databases. A new lane must fit
 * in the free space less every live reservation, even before those runs make clones.
 * This deliberately counts existing clones as well as their reservation: admission is
 * conservative when a busy run is near its peak, rather than borrowing its headroom.
 *
 * The size is part of the container's settings generation: a larger one is a new
 * {@link CONTAINER_GENERATION}. CI's service container has the same tmpfs (`ci.yml`, job `store-pg`).
 */
export const PG_TEST_TMPFS_MIB = 2048
export const PG_TEST_TMPFS_MIB_PER_WORKER = 320
const PG_TEST_DATA_DIR = '/var/lib/postgresql/data'

/**
 * CONNECTIONS THE SERVER MUST ALLOW [POD-9617]. A store a test leaves open keeps its pool until
 * its file ends (`dropPgTestScopedDatabases`), up to four connections each. Two workers of a
 * quarter of the leg peaked at 255, far past Postgres's default of 100. A full server refuses
 * whichever test connects next, in any file, and hundreds of unrelated tests fail. A new host
 * container is started with this limit (one started earlier keeps its 300); a configured server
 * is checked for it before any test runs.
 */
export const PG_TEST_MAX_CONNECTIONS = 500

/** Why a server allowing `allowed` connections cannot run the leg, or undefined when it can. */
export function connectionLimitProblem(allowed: number): string | undefined {
  if (allowed >= PG_TEST_MAX_CONNECTIONS) return undefined
  return (
    `postgres test harness: the server in ${PG_TEST_URL_ENV} allows ${allowed} connections and ` +
    `the leg needs ${PG_TEST_MAX_CONNECTIONS}. Start it with ` +
    `max_connections=${PG_TEST_MAX_CONNECTIONS}; see docs/agents/testing.md, Postgres store lane.`
  )
}

async function checkConnectionLimit(adminUrl: string): Promise<void> {
  const admin = connectPgTest(adminUrl)
  try {
    const [row] = await admin.unsafe<{ allowed: number }>(
      "SELECT current_setting('max_connections')::int AS allowed",
    )
    const problem = connectionLimitProblem(Number(row?.allowed))
    if (problem !== undefined) throw new Error(problem)
  } finally {
    await admin.close({ timeout: 5 })
  }
}

/** Why workers do not fit after live runs' reservations, or undefined when they do. */
export function tmpfsWorkerProblem(
  workers: number,
  freeMib: number,
  reservedMib = 0,
): string | undefined {
  const needed = workers * PG_TEST_TMPFS_MIB_PER_WORKER
  const available = Math.max(0, freeMib - reservedMib)
  if (needed <= available) return undefined
  const fit = Math.floor(available / PG_TEST_TMPFS_MIB_PER_WORKER)
  return (
    `postgres test harness: ${workers} worker(s) need about ${needed} MiB of the test ` +
    `server's ${PG_TEST_TMPFS_MIB} MiB tmpfs (${PG_TEST_TMPFS_MIB_PER_WORKER} MiB each), ` +
    `and ${freeMib} MiB is free, with ${reservedMib} MiB reserved by other runs` +
    `${fit > 0 ? `: run with PODIUM_TEST_WORKERS=${fit} or fewer` : ': wait for other runs to finish'}. ` +
    'Other lanes on this host share the server; see docs/agents/testing.md, Postgres store lane.'
  )
}

/** MiB free on the host container's data directory. */
async function tmpfsFreeMib(): Promise<number> {
  const out = await docker(['exec', PG_TEST_CONTAINER, 'df', '-Pk', PG_TEST_DATA_DIR])
  const fields = out.trim().split('\n').at(-1)?.trim().split(/\s+/) ?? []
  const availableKib = Number(fields[3])
  if (!Number.isFinite(availableKib)) {
    throw new Error(`postgres test harness: cannot read the free space of ${PG_TEST_DATA_DIR}`)
  }
  return Math.floor(availableKib / 1024)
}
const CONTAINER_LABEL = 'podium.test-pg.generation'
/** Grace period for abandoned databases from older harnesses without reservations. */
export const STALE_RUN_MS = 12 * 60 * 60 * 1000
const LOCK_TIMEOUT_MS = 10 * 60 * 1000
const READY_TIMEOUT_MS = 90 * 1000

/**
 * What the template holds, and the digest that names it.
 *
 * The Postgres migration chain (POD-6981): the template is a database migrated by the
 * real runner, so every clone starts at the head of the chain with its ledger, as the
 * SQLite image does. The digest is the chain's, every migration's name and SQL, so a
 * changed chain builds a new template the way the SQLite image follows
 * `schemaFingerprint`.
 */
export interface PgTemplateSource {
  readonly digest: string
  /** Build the template in the empty database `client` is connected to, at `url`. */
  build(client: PgTestClient, url: string): Promise<void>
}

export function chainTemplateSource(
  migrations: readonly DrizzleMigration[] = PG_MIGRATIONS,
  sqliteSeed: { readonly fingerprint: string; readonly tables: () => SeedTable[] } = {
    fingerprint: schemaFingerprint(),
    tables: () => sqliteImageSeedTables(buildSchemaImage()),
  },
): PgTemplateSource {
  // The SQLite chain is part of what the template holds: its fresh-database rows are
  // the template's starting rows (`pg-template-seed.ts`, POD-6994).
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        kind: 'pg-chain',
        migrations: migrations.map((m) => [m.name, m.sql]),
        sqliteSeed: sqliteSeed.fingerprint,
      }),
    )
    .digest('hex')
  return {
    digest,
    async build(_client, url) {
      const sql = postgres(url, { max: 1, onnotice: () => {} })
      try {
        await migratePg(sql, migrations)
        await copySeedTables(sql, sqliteSeed.tables())
      } finally {
        await sql.end({ timeout: 5 })
      }
    },
  }
}
export function templateName(digest: string): string {
  return `podium_tpl_${digest.slice(0, 16)}`
}

// ---------------------------------------------------------------------------
// The host lock
// ---------------------------------------------------------------------------

export function hostLockPath(): string {
  return join(homedir(), '.cache', 'podium', hostname(), 'test-pg.lock')
}

interface RunReservation {
  readonly runId: string
  readonly pid: number
  readonly template: string
  readonly workers: number
}

function reservationsPath(): string {
  return join(dirname(hostLockPath()), 'test-pg-runs.json')
}

/** Read and write only under the host lock. A corrupt ledger must fail closed. */
function readReservations(): RunReservation[] {
  let content: string
  try {
    content = readFileSync(reservationsPath(), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const rows: RunReservation[] = JSON.parse(content)
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        !row ||
        !/^[0-9a-z]+_[0-9a-f]{6}$/.test(row.runId) ||
        !/^podium_tpl_[0-9a-f]{16}$/.test(row.template) ||
        !Number.isInteger(row.pid) ||
        row.pid <= 0 ||
        !Number.isSafeInteger(row.workers) ||
        row.workers <= 0,
    )
  ) {
    throw new Error('postgres test harness: invalid run reservations; refusing unsafe admission')
  }
  return rows
}

function writeReservations(rows: readonly RunReservation[]): void {
  const path = reservationsPath()
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(rows))
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Run `fn` holding the host lock; a holder whose process is gone is taken over. */
export async function withHostLock<T>(fn: () => Promise<T>, path = hostLockPath()): Promise<T> {
  mkdirSync(dirname(path), { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let reported: number | undefined
  for (;;) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: 'wx' })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    let holder = Number.NaN
    try {
      holder = Number.parseInt(readFileSync(path, 'utf8'), 10)
    } catch {}
    if (!Number.isInteger(holder) || !processIsAlive(holder)) {
      rmSync(path, { force: true })
      continue
    }
    if (Date.now() > deadline) {
      throw new Error(`postgres test harness: ${path} is still held by pid ${holder}`)
    }
    if (reported !== holder) {
      console.error(`postgres test harness: waiting for ${path} (held by pid ${holder})`)
      reported = holder
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  try {
    return await fn()
  } finally {
    try {
      if (readFileSync(path, 'utf8').trim() === String(process.pid)) rmSync(path, { force: true })
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// The container
// ---------------------------------------------------------------------------

function testPort(env: Record<string, string | undefined>): number {
  const configured = env[PG_TEST_PORT_ENV]
  if (!configured) return PG_TEST_DEFAULT_PORT
  const port = Number(configured)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${PG_TEST_PORT_ENV} must be a TCP port, got "${configured}"`)
  }
  return port
}

export function containerAdminUrl(port: number): string {
  return `postgres://postgres:${PG_TEST_PASSWORD}@127.0.0.1:${port}/postgres`
}

async function docker(args: string[]): Promise<string> {
  try {
    const { stdout } = await run('docker', args, { maxBuffer: 16 * 1024 * 1024 })
    return stdout.trim()
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string }
    if (failure.code === 'ENOENT') {
      throw new Error(
        'postgres test harness: `docker` is not on PATH. Install Docker, or point ' +
          `${PG_TEST_URL_ENV} at a Postgres 17 server whose maintenance database it names.`,
      )
    }
    throw new Error(`docker ${args[0]} failed: ${failure.stderr?.trim() || failure.message}`)
  }
}

interface ContainerState {
  readonly running: boolean
  readonly generation: string | undefined
  readonly port: string | undefined
}

async function inspectContainer(): Promise<ContainerState | undefined> {
  let raw: string
  try {
    raw = await docker(['container', 'inspect', PG_TEST_CONTAINER])
  } catch (error) {
    if (/no such (container|object)/i.test(String(error))) return undefined
    throw error
  }
  const [info] = JSON.parse(raw) as {
    State: { Running: boolean }
    Config: { Labels?: Record<string, string> }
    HostConfig: { PortBindings?: Record<string, { HostPort: string }[] | null> }
  }[]
  if (info === undefined) return undefined
  return {
    running: info.State.Running,
    generation: info.Config.Labels?.[CONTAINER_LABEL],
    port: info.HostConfig.PortBindings?.['5432/tcp']?.[0]?.HostPort,
  }
}

/** `docker run` arguments for the host container. Exported for the lane test. */
export function containerRunArgs(port: number): string[] {
  return [
    'run',
    '--detach',
    '--name',
    PG_TEST_CONTAINER,
    '--label',
    `${CONTAINER_LABEL}=${CONTAINER_GENERATION}`,
    '--publish',
    `127.0.0.1:${port}:5432`,
    // The data directory lives in memory: nothing here outlives the container, and
    // every write skips the disk. The cap bounds what leaked clones can cost the host.
    '--tmpfs',
    `${PG_TEST_DATA_DIR}:rw,size=${PG_TEST_TMPFS_MIB}m`,
    // Docker's 64 MB default /dev/shm is too small for Postgres's parallel workers.
    '--shm-size',
    '256m',
    '--env',
    `POSTGRES_PASSWORD=${PG_TEST_PASSWORD}`,
    PG_TEST_IMAGE,
    // Durability settings only: they change nothing a query can observe, and a
    // tmpfs data directory has nothing to be durable on.
    '-c',
    'fsync=off',
    '-c',
    'synchronous_commit=off',
    '-c',
    'full_page_writes=off',
    // Lanes in several worktrees, each with its workers' store pools, share this server.
    '-c',
    `max_connections=${PG_TEST_MAX_CONNECTIONS}`,
  ]
}

async function ensureContainer(port: number): Promise<void> {
  const state = await inspectContainer()
  if (state !== undefined && state.generation !== CONTAINER_GENERATION) {
    throw new Error(
      `postgres test harness: container ${PG_TEST_CONTAINER} has settings generation ` +
        `${state.generation ?? '(none)'}, this checkout expects ${CONTAINER_GENERATION}. ` +
        `When no lane is using it, remove it with \`docker rm -f ${PG_TEST_CONTAINER}\`.`,
    )
  }
  if (state !== undefined && state.port !== String(port)) {
    throw new Error(
      `postgres test harness: container ${PG_TEST_CONTAINER} publishes port ${state.port}, ` +
        `this lane expects ${port} (${PG_TEST_PORT_ENV}).`,
    )
  }
  if (state === undefined) {
    console.error(`postgres test harness: starting ${PG_TEST_CONTAINER} (${PG_TEST_IMAGE})`)
    await docker(containerRunArgs(port))
  } else if (!state.running) {
    console.error(`postgres test harness: restarting ${PG_TEST_CONTAINER}`)
    await docker(['start', PG_TEST_CONTAINER])
  }
}

/**
 * Wait until the server answers on TCP. The image's first start runs initdb on a
 * socket-only server and then restarts, so the TCP port answering is the ready signal.
 */
async function waitUntilReady(url: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let last: unknown
  while (Date.now() < deadline) {
    const client = connectPgTest(url)
    try {
      await client.unsafe('SELECT 1')
      return
    } catch (error) {
      last = error
    } finally {
      await client.close({ timeout: 1 }).catch(() => {})
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`postgres test harness: ${url} did not answer within 90 s: ${String(last)}`)
}

// ---------------------------------------------------------------------------
// Template and sweep
// ---------------------------------------------------------------------------

/**
 * Make sure the template for `source` exists and return its name.
 *
 * It is built under a temporary name and renamed into place, so a lane that dies
 * mid-build leaves no half-built template under the real name, and two lanes that
 * race (in CI there is no host lock) both end up cloning one complete template.
 */
export async function ensureTemplate(adminUrl: string, source: PgTemplateSource): Promise<string> {
  const name = templateName(source.digest)
  const admin = connectPgTest(adminUrl)
  try {
    const existing = await admin.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [name])
    if (existing.length > 0) return name
    const building = `podium_tpl_build_${randomBytes(4).toString('hex')}`
    await admin.unsafe(`CREATE DATABASE ${quotePgIdentifier(building)} TEMPLATE template0`)
    const buildingUrl = pgUrlForDatabase(adminUrl, building)
    const target = connectPgTest(buildingUrl)
    try {
      await source.build(target, buildingUrl)
    } finally {
      await target.close({ timeout: 5 })
    }
    try {
      await admin.unsafe(
        `ALTER DATABASE ${quotePgIdentifier(building)} RENAME TO ${quotePgIdentifier(name)}`,
      )
    } catch (error) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${quotePgIdentifier(building)} WITH (FORCE)`)
      const raced = await admin.unsafe('SELECT 1 FROM pg_database WHERE datname = $1', [name])
      if (raced.length > 0) return name
      throw error
    }
    // A template nobody connects to: CREATE DATABASE refuses to copy a source that
    // has other sessions, so no stray connection may ever reach it.
    await admin.unsafe(
      `ALTER DATABASE ${quotePgIdentifier(name)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
    )
    return name
  } finally {
    await admin.close({ timeout: 5 })
  }
}

/** A new run id: base-36 seconds, then randomness. Its prefix sorts runs by age. */
export function newRunId(now = Date.now()): string {
  return `${Math.floor(now / 1000).toString(36)}_${randomBytes(3).toString('hex')}`
}

/** When run `name` (a `t_…` database) started, or undefined for a name that is not a run's. */
export function runStartedAt(name: string): number | undefined {
  const match = /^t_([0-9a-z]+)_/.exec(name)
  if (match === null) return undefined
  const seconds = Number.parseInt(match[1] as string, 36)
  return Number.isFinite(seconds) ? seconds * 1000 : undefined
}

/** Ordinary worker and standalone Bun clone names both carry the creating pid. */
function databaseWorkerIsAlive(name: string): boolean | undefined {
  const pid = /^t_[0-9a-z]+_[0-9a-f]{6}_(?:[0-9]+_|bun_)([0-9]+)(?:_[0-9]+)?$/.exec(name)?.[1]
  return pid === undefined ? undefined : processIsAlive(Number(pid))
}

async function dropWhere(adminUrl: string, keep: (name: string) => boolean): Promise<number> {
  const admin = connectPgTest(adminUrl)
  try {
    const rows = await admin.unsafe<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, 't_') OR starts_with(datname, 'podium_tpl_build_')",
    )
    let dropped = 0
    for (const { datname } of rows) {
      if (keep(datname)) continue
      await admin.unsafe(`DROP DATABASE IF EXISTS ${quotePgIdentifier(datname)} WITH (FORCE)`)
      dropped += 1
    }
    return dropped
  } finally {
    await admin.close({ timeout: 5 })
  }
}

/**
 * Reclaim dead owners before measuring space. Live owners never expire with age.
 * Older harnesses have no ledger: keep their templates and refuse admission while
 * any of their databases may still be in use, rather than deleting another lane's work.
 */
async function sweepStale(adminUrl: string, currentTemplate: string): Promise<RunReservation[]> {
  const reservations = readReservations()
  const admin = connectPgTest(adminUrl)
  try {
    const databases = await admin.unsafe<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, 't_') OR starts_with(datname, 'podium_tpl_')",
    )
    const busy = new Set(
      (
        await admin.unsafe<{ datname: string }>('SELECT DISTINCT datname FROM pg_stat_activity')
      ).map(({ datname }) => datname),
    )
    const live = reservations.filter(
      (row) =>
        processIsAlive(row.pid) ||
        [...busy].some((name) => name?.startsWith(pgRunPrefix(row.runId))) ||
        databases.some(
          ({ datname }) =>
            datname.startsWith(pgRunPrefix(row.runId)) && databaseWorkerIsAlive(datname),
        ),
    )
    let swept = 0
    let untracked = false
    const drop = async (name: string): Promise<boolean> => {
      // No FORCE: an orphaned worker connecting since the snapshot must survive.
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${quotePgIdentifier(name)}`)
        swept += 1
        return true
      } catch (error) {
        const { errno, code } = error as { errno?: string; code?: string }
        if (errno === '55006' || code === '55006') return false
        throw error
      }
    }
    for (const { datname } of databases) {
      if (!datname.startsWith('t_')) continue
      const owner = reservations.find((row) => datname.startsWith(pgRunPrefix(row.runId)))
      if (owner && live.includes(owner)) continue
      const started = runStartedAt(datname)
      const mayBeLive =
        owner === undefined &&
        (databaseWorkerIsAlive(datname) ??
          (started === undefined || Date.now() - started < STALE_RUN_MS))
      if (busy.has(datname) || mayBeLive || !(await drop(datname))) {
        if (owner) {
          if (!live.includes(owner)) live.push(owner)
        } else untracked = true
      }
    }
    writeReservations(live)
    if (untracked) {
      throw new Error(
        'postgres test harness: databases from an unreserved run may still be in use; ' +
          'wait for that run to finish before admitting another lane or pruning templates.',
      )
    }
    const keep = new Set([currentTemplate, ...live.map((row) => row.template)])
    for (const { datname } of databases) {
      if (keep.has(datname) || busy.has(datname)) continue
      if (/^podium_tpl_[0-9a-f]{16}$/.test(datname)) {
        await admin.unsafe(`ALTER DATABASE ${quotePgIdentifier(datname)} WITH IS_TEMPLATE false`)
        await drop(datname)
      } else if (/^podium_tpl_build_[0-9a-f]{8}$/.test(datname)) {
        await drop(datname)
      }
    }
    if (swept > 0) console.error(`postgres test harness: dropped ${swept} stale database(s)`)
    return live
  } finally {
    await admin.close({ timeout: 5 })
  }
}

// ---------------------------------------------------------------------------
// globalSetup
// ---------------------------------------------------------------------------

/** A run owns its template and worker reservation until its databases are dropped. */
export interface PgTestRun {
  readonly adminUrl: string
  readonly template: string
  readonly runId: string
  drop(): Promise<void>
}

/** Find/start the server, reclaim unused space, and atomically admit one run. */
export async function preparePgTestServer(
  env: Record<string, string | undefined> = process.env,
  source: PgTemplateSource = chainTemplateSource(),
  workers = 1,
): Promise<PgTestRun> {
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new Error(`postgres test harness: invalid worker count ${workers}`)
  }
  const runId = newRunId()
  const dropRun = (adminUrl: string) =>
    dropWhere(adminUrl, (name) => !name.startsWith(pgRunPrefix(runId)))
  const configured = env[PG_TEST_URL_ENV]
  if (configured) {
    await waitUntilReady(configured)
    await checkConnectionLimit(configured)
    return {
      adminUrl: configured,
      template: await ensureTemplate(configured, source),
      runId,
      async drop() {
        await dropRun(configured)
      },
    }
  }
  const port = testPort(env)
  const adminUrl = containerAdminUrl(port)
  return withHostLock(async () => {
    await ensureContainer(port)
    await waitUntilReady(adminUrl)
    const reservations = await sweepStale(adminUrl, templateName(source.digest))
    const reservedMib = reservations.reduce(
      (sum, row) => sum + row.workers * PG_TEST_TMPFS_MIB_PER_WORKER,
      0,
    )
    const checkSpace = async () => {
      const problem = tmpfsWorkerProblem(workers, await tmpfsFreeMib(), reservedMib)
      if (problem !== undefined) throw new Error(problem)
    }
    // Check before building (do not consume another run's headroom) and after it
    // (the new template also occupies the shared volume).
    await checkSpace()
    const template = await ensureTemplate(adminUrl, source)
    await checkSpace()
    writeReservations([...reservations, { runId, pid: process.pid, template, workers }])
    return {
      adminUrl,
      template,
      runId,
      async drop() {
        await withHostLock(async () => {
          // Keep the reservation until cleanup succeeds, including setup failures.
          await dropRun(adminUrl)
          writeReservations(readReservations().filter((row) => row.runId !== runId))
        })
      },
    }
  })
}

/**
 * The first admin a clone of `template` holds, read from a throwaway clone (the template
 * itself takes no connections). Named under the run's prefix, so teardown drops it even if
 * this does not.
 */
async function templateFirstAdmin(
  adminUrl: string,
  template: string,
  runId: string,
): Promise<string | undefined> {
  const probe = `${pgRunPrefix(runId)}first_admin`
  const admin = connectPgTest(adminUrl)
  try {
    await admin.unsafe(
      `CREATE DATABASE ${quotePgIdentifier(probe)} TEMPLATE ${quotePgIdentifier(template)} STRATEGY FILE_COPY`,
    )
    const clone = connectPgTest(pgUrlForDatabase(adminUrl, probe))
    try {
      const [row] = await clone.unsafe<{ id: string }>(PG_EARLIEST_ADMIN_SQL)
      return row?.id
    } finally {
      await clone.close({ timeout: 5 })
    }
  } finally {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${quotePgIdentifier(probe)} WITH (FORCE)`)
    await admin.close({ timeout: 5 })
  }
}

/**
 * ONE DATABASE FOR A `bun test` FILE [POD-6994]. Such a file runs outside vitest, so no
 * globalSetup has started the server or built the template: this does both (under the
 * host lock, as a lane does), then clones the template once. `drop()` removes the clone;
 * one a killed run leaves is swept by the next lane, by its run prefix.
 */
export async function bunPgTestDatabase(): Promise<{
  readonly url: string
  drop(): Promise<void>
}> {
  const prepared = await preparePgTestServer()
  const { adminUrl, template, runId } = prepared
  const name = `${pgRunPrefix(runId)}bun_${process.pid}`
  const admin = connectPgTest(adminUrl)
  try {
    await admin.unsafe(
      `CREATE DATABASE ${quotePgIdentifier(name)} TEMPLATE ${quotePgIdentifier(template)} STRATEGY FILE_COPY`,
    )
  } catch (error) {
    await prepared.drop()
    throw error
  } finally {
    await admin.close({ timeout: 5 })
  }
  return {
    url: pgUrlForDatabase(adminUrl, name),
    drop: () => prepared.drop(),
  }
}

/**
 * THE POSTGRES LEG FOR A `bun test` FILE [POD-6994]. With `PODIUM_TEST_STORE_ENGINE=pg`
 * (and no lane's globalSetup before it), do what the vitest leg's globalSetup does: start
 * the server, build the template and name both in the environment, so `openTestStore`
 * opens its stores on clones. Returns the teardown (drop this run's databases), which the
 * file runs in `afterAll`; on SQLite, and when a setup already ran, a no-op.
 */
export async function pgBunTestRun(): Promise<() => Promise<void>> {
  if (process.env[TEST_STORE_ENGINE_ENV] !== 'pg' || process.env[PG_TEST_TEMPLATE_ENV]) {
    return async () => {}
  }
  return await setup()
}

/**
 * The lane's globalSetup. `project` is vitest's: its resolved worker cap is what the
 * reservation counts; a Bun suite (`pgBunTestRun`) is one process.
 */
export default async function setup(project?: {
  readonly config?: { readonly maxWorkers?: number | string }
}): Promise<() => Promise<void>> {
  // Vitest supplies its resolved numeric worker cap, including for `auto`. Do not
  // silently charge one worker for an unrecognised value.
  const workers = Number(project?.config?.maxWorkers ?? 1)
  const prepared = await preparePgTestServer(process.env, chainTemplateSource(), workers)
  const { adminUrl, template, runId } = prepared
  // The template's rows are a fresh SQLite store's (`pg-template-seed.ts`), its first
  // admin included; the forks prime it before a test file is imported.
  let firstAdmin: string | undefined
  try {
    firstAdmin = await templateFirstAdmin(adminUrl, template, runId)
  } catch (error) {
    await prepared.drop()
    throw error
  }
  if (firstAdmin === undefined) delete process.env[PG_TEST_FIRST_ADMIN_ENV]
  else process.env[PG_TEST_FIRST_ADMIN_ENV] = firstAdmin
  // Forks inherit the environment; `inject()` would not reach the synchronous
  // module-scope reads the store fixtures make.
  process.env[TEST_STORE_ENGINE_ENV] = 'pg'
  process.env[PG_TEST_URL_ENV] = adminUrl
  process.env[PG_TEST_TEMPLATE_ENV] = template
  process.env[PG_TEST_RUN_ENV] = runId
  return () => prepared.drop()
}
