/**
 * The Postgres test harness, inside one worker [POD-6980]. The cross-worker half is
 * `pg-test-isolation-1.test.ts` with its partner.
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PG_MIGRATIONS } from '../migrations/pg/index'
import { openStoreDatabase, PostgresLocationError } from '../store-database'
import {
  clonePgTestDatabase,
  connectPgTest,
  dropPgTestDatabases,
  type PgTestDatabase,
  pgRunPrefix,
  pgTestDatabasesCreated,
  pgTestEnvironment,
  pgWorkerDatabase,
  quotePgIdentifier,
  testStoreEngine,
} from '../test-support/pg-test-database'
import {
  connectionLimitProblem,
  containerAdminUrl,
  containerRunArgs,
  PG_TEST_DEFAULT_PORT,
  PG_TEST_MAX_CONNECTIONS,
  PG_TEST_PORT_ENV,
  PG_TEST_TMPFS_MIB,
  type PgTemplateSource,
  type PgTestRun,
  preparePgTestServer,
  tmpfsWorkerProblem,
} from '../test-support/pg-test-host'

async function query<Row>(database: PgTestDatabase, sql: string): Promise<Row[]> {
  const client = connectPgTest(database.url)
  try {
    return await client.unsafe<Row>(sql)
  } finally {
    await client.close({ timeout: 5 })
    await untilUnused(database.name)
  }
}

/**
 * The server ends a session a moment after its client closed it. A database still listed as in
 * use at a test's end is kept until the file's end, by design, so a test about the drop waits.
 */
async function untilUnused(name: string): Promise<void> {
  const admin = connectPgTest(pgTestEnvironment().url)
  try {
    await vi.waitFor(
      async () =>
        expect(
          await admin.unsafe('SELECT pid FROM pg_stat_activity WHERE datname = $1', [name]),
        ).toEqual([]),
      { timeout: 10_000 },
    )
  } finally {
    await admin.close({ timeout: 5 })
  }
}

async function existing(names: readonly string[]): Promise<string[]> {
  const admin = connectPgTest(pgTestEnvironment().url)
  try {
    const rows = await admin.unsafe<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE datname = ANY($1::text[])',
      [names],
    )
    return rows.map((row) => row.datname)
  } finally {
    await admin.close({ timeout: 5 })
  }
}

describe.skipIf(testStoreEngine() !== 'pg')('postgres test databases', () => {
  let fileScoped: PgTestDatabase
  let testScoped: PgTestDatabase | undefined
  let madeInBeforeEach: PgTestDatabase[] = []

  beforeAll(async () => {
    fileScoped = await clonePgTestDatabase()
  })

  beforeEach(async () => {
    madeInBeforeEach.push(await clonePgTestDatabase())
  })

  it('gives the worker one database, cloned from the run template', async () => {
    const worker = await pgWorkerDatabase()
    expect(await pgWorkerDatabase()).toEqual(worker)
    // The template is the migrated Postgres chain (POD-6981): its ledger comes along.
    const [row] = await query<{ name: string; migrations: number }>(
      worker,
      'SELECT current_database() AS name, count(*)::int AS migrations FROM drizzle.__drizzle_migrations',
    )
    expect(row).toEqual({ name: worker.name, migrations: PG_MIGRATIONS.length })
  })

  it('clones a fresh database that shares no rows with the worker database', async () => {
    const worker = await pgWorkerDatabase()
    await query(worker, 'CREATE TABLE written_here (id integer)')
    testScoped = await clonePgTestDatabase()
    expect(testScoped.name).not.toBe(worker.name)
    const tables = await query<{ name: string }>(
      testScoped,
      "SELECT table_name AS name FROM information_schema.tables WHERE table_name = 'written_here'",
    )
    expect(tables).toEqual([])
  })

  it('drops a clone when the test that made it ends, and keeps file-scoped ones', async () => {
    const earlier = madeInBeforeEach.slice(0, -1).map((database) => database.name)
    const current = madeInBeforeEach.at(-1)?.name as string
    expect(earlier).toHaveLength(2)
    expect(await existing([...earlier, testScoped?.name as string])).toEqual([])
    const kept = [fileScoped.name, (await pgWorkerDatabase()).name, current]
    expect((await existing(kept)).sort()).toEqual([...kept].sort())
  })

  it('refuses a SQLite store open and names the list this file belongs on', async () => {
    await expect(openStoreDatabase(':memory:')).rejects.toThrow(
      /^apps\/server\/src\/store\/pg-test-database\.test\.ts opened a SQLite store \(:memory:\) .*Add the file to "pending" in apps\/server\/test-store-engines\.json/,
    )
  })

  it('refuses a Postgres URL at the SQLite opener before any test opener runs', async () => {
    // A URL is refused as a URL on every leg; a store on one opens through
    // StoreDatabase.open, which chooses the engine from the location.
    await expect(openStoreDatabase((await pgWorkerDatabase()).url)).rejects.toBeInstanceOf(
      PostgresLocationError,
    )
  })

  it('drops every database it made', async () => {
    madeInBeforeEach = []
    const made = pgTestDatabasesCreated()
    expect(made).toContain(fileScoped.name)
    await dropPgTestDatabases()
    expect(await existing(made)).toEqual([])
  })
})

describe('the test server connection limit (POD-9617)', () => {
  it("refuses a server at Postgres's default and names the setting", () => {
    expect(connectionLimitProblem(100)).toMatch(
      `allows 100 connections and the leg needs ${PG_TEST_MAX_CONNECTIONS}`,
    )
    expect(connectionLimitProblem(PG_TEST_MAX_CONNECTIONS)).toBeUndefined()
  })

  it('starts the container with the limit the leg needs', () => {
    expect(containerRunArgs(PG_TEST_DEFAULT_PORT)).toContain(
      `max_connections=${PG_TEST_MAX_CONNECTIONS}`,
    )
  })
})

describe('the test server tmpfs and the lane workers (POD-6994)', () => {
  it('admits the workers that fit and names the count that does when they do not', () => {
    const fresh = PG_TEST_TMPFS_MIB - 60
    expect(tmpfsWorkerProblem(6, fresh)).toBeUndefined()
    expect(tmpfsWorkerProblem(10, fresh)).toMatch(
      /10 worker\(s\) need about 3200 MiB .*run with PODIUM_TEST_WORKERS=6 or fewer/,
    )
    expect(tmpfsWorkerProblem(1, 100)).not.toMatch(/PODIUM_TEST_WORKERS=/)
  })

  it('sizes the container tmpfs from the stated size', () => {
    expect(containerRunArgs(5432)).toContain(
      `/var/lib/postgresql/data:rw,size=${PG_TEST_TMPFS_MIB}m`,
    )
  })

  it('reserves idle runs before they create any clones', () => {
    expect(tmpfsWorkerProblem(3, 1900, 3 * 320)).toMatch(
      /960 MiB reserved by other runs.*PODIUM_TEST_WORKERS=2 or fewer/,
    )
    expect(tmpfsWorkerProblem(1, 960, 640)).toBeUndefined()
    expect(tmpfsWorkerProblem(1, 959, 640)).toMatch(/wait for other runs to finish/)
  })

  it('refuses an unknown worker budget instead of charging a single worker', async () => {
    await expect(preparePgTestServer({}, undefined, Number.NaN)).rejects.toThrow(
      'invalid worker count',
    )
  })
})

const localEnv = { [PG_TEST_PORT_ENV]: process.env[PG_TEST_PORT_ENV] }
const localUrl = containerAdminUrl(Number(localEnv[PG_TEST_PORT_ENV] ?? PG_TEST_DEFAULT_PORT))

function smallTemplate(): PgTemplateSource {
  return {
    digest: randomBytes(16).toString('hex'),
    async build(client) {
      await client.unsafe('CREATE TABLE admission_probe (id integer)')
    },
  }
}

/** Real processes, sharing the host lock/ledger but making no clones before admission. */
function admissionProcess() {
  const modulePath = fileURLToPath(new URL('../test-support/pg-test-host.ts', import.meta.url))
  const source = smallTemplate()
  const child = spawn(
    process.execPath,
    [
      '--conditions=@podium/source',
      '--eval',
      `
    import { preparePgTestServer } from ${JSON.stringify(modulePath)}
    try {
      const prepared = await preparePgTestServer(${JSON.stringify(localEnv)}, {
        digest: ${JSON.stringify(source.digest)},
        async build(client) { await client.unsafe('CREATE TABLE admission_probe (id integer)') },
      }, 3)
      console.log(JSON.stringify({ admitted: true, runId: prepared.runId, template: prepared.template }))
      await new Promise(resolve => process.stdin.once('data', resolve))
      await prepared.drop()
    } catch (error) {
      console.log(JSON.stringify({ admitted: false, error: String(error) }))
      process.exitCode = 1
    }
  `,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  child.stdin.on('error', () => {})
  let stderr = ''
  child.stderr.on('data', (data) => {
    stderr += String(data)
  })
  const exited = new Promise<number | null>((resolve) => child.once('close', resolve))
  const outcome = new Promise<{
    admitted: boolean
    runId?: string
    template?: string
    error?: string
  }>((resolve, reject) => {
    let stdout = ''
    child.stdout.on('data', (data) => {
      stdout += String(data)
      if (stdout.includes('\n')) {
        try {
          resolve(JSON.parse(stdout.trim().split('\n')[0] as string))
        } catch (error) {
          reject(error)
        }
      }
    })
    child.once('error', reject)
    child.once('close', () => reject(new Error(`admission child exited: ${stderr}`)))
  })
  return { child, outcome, exited }
}

// External URLs (including CI's service) intentionally skip the host's reservation
// protocol and pruning. These probes also need headroom beside the outer lane:
// run them locally with at most two workers, so one three-worker child can fit.
describe.skipIf(
  testStoreEngine() !== 'pg' ||
    process.env.PODIUM_TEST_PG_URL !== localUrl ||
    Number(process.env.PODIUM_TEST_WORKERS ?? 2) > 2,
)('shared Postgres volume admission', () => {
  const runs: PgTestRun[] = []
  const children: ReturnType<typeof admissionProcess>[] = []
  afterEach(async () => {
    for (const { child, exited } of children.splice(0)) {
      child.stdin.end('release\n')
      child.kill('SIGKILL')
      await exited
    }
    for (const run of runs.splice(0)) await run.drop()
  })

  it('admits only one of two simultaneous runs whose combined budgets do not fit', async () => {
    const first = admissionProcess()
    const second = admissionProcess()
    children.push(first, second)
    const outcomes = await Promise.all([first.outcome, second.outcome])
    expect(outcomes.filter((result) => result.admitted)).toHaveLength(1)
    expect(outcomes.find((result) => !result.admitted)?.error).toMatch(/reserved by other runs/)
    for (const [index, process] of [first, second].entries()) {
      if (outcomes[index]?.admitted) process.child.stdin.end('release\n')
      expect(await process.exited).toBe(outcomes[index]?.admitted ? 0 : 1)
    }
    children.length = 0
    // Teardown returned the capacity; a new run of the same size fits again.
    runs.push(await preparePgTestServer(localEnv, smallTemplate(), 3))
  })

  it('reclaims a killed owner and its clones before admitting another run', async () => {
    const process = admissionProcess()
    children.push(process)
    const outcome = await process.outcome
    expect(outcome.admitted).toBe(true)
    const name = `${pgRunPrefix(outcome.runId as string)}0_${process.child.pid}_1`
    const admin = connectPgTest(localUrl)
    try {
      await admin.unsafe(
        `CREATE DATABASE ${quotePgIdentifier(name)} TEMPLATE ${quotePgIdentifier(outcome.template as string)} STRATEGY FILE_COPY`,
      )
    } finally {
      await admin.close({ timeout: 5 })
    }
    process.child.kill('SIGKILL')
    await process.exited
    children.length = 0
    runs.push(await preparePgTestServer(localEnv, smallTemplate(), 3))
    expect(await existing([name, outcome.template as string])).toEqual([])
  })

  it('keeps a live template and clone, then prunes the template after release', async () => {
    const first = await preparePgTestServer(localEnv, smallTemplate())
    runs.push(first)
    const name = `${pgRunPrefix(first.runId)}0_${process.pid}_1`
    const admin = connectPgTest(localUrl)
    try {
      await admin.unsafe(
        `CREATE DATABASE ${quotePgIdentifier(name)} TEMPLATE ${quotePgIdentifier(first.template)} STRATEGY FILE_COPY`,
      )
    } finally {
      await admin.close({ timeout: 5 })
    }
    const second = await preparePgTestServer(localEnv, smallTemplate())
    runs.push(second)
    expect((await existing([first.template, name])).sort()).toEqual([first.template, name].sort())
    await first.drop()
    runs.push(await preparePgTestServer(localEnv, smallTemplate()))
    expect(await existing([first.template, name])).toEqual([])
    expect(await existing([second.template])).toEqual([second.template])
  })

  it('does not strand capacity after a template build fails', async () => {
    const failed = {
      ...smallTemplate(),
      async build() {
        throw new Error('injected build failure')
      },
    }
    await expect(preparePgTestServer(localEnv, failed, 3)).rejects.toThrow('injected build failure')
    runs.push(await preparePgTestServer(localEnv, smallTemplate(), 3))
  })
})
