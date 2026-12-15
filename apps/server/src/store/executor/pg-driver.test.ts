/**
 * The Postgres store driver [POD-6979, POD-6958 design 2.4].
 *
 * Runs on the `server-store-pg` lane against a fresh database cloned from the run's
 * template. Each test makes the tables it needs; the workspace lock reads `sync_feed`.
 *
 * Round trips are counted ON THE WIRE, by a TCP proxy between the pool and the server:
 * a round trip is the client sending after the server last spoke. A count the driver
 * kept itself would only restate its own design.
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createServer, type Server, type Socket, connect as tcpConnect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { asWorkspaceId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { sql } from 'drizzle-orm'
import { pgTable, text as pgText } from 'drizzle-orm/pg-core'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  openPgStoreDriver,
  openStoreDatabase,
  PostgresLocationError,
  storeEngineFor,
} from '../../store-database'
import {
  connectPgTest,
  emptyPgTestDatabase,
  type PgTestClient,
  testStoreEngine,
} from '../../test-support/pg-test-database'
import { createBunStoreExecutor } from './bun-driver'
import { runRootStatementIn } from './context'
import type { DriverSession, QueryClient, StoreDriver } from './driver'
import { createStoreExecutor, type RootStoreExecutor, workspaceContext } from './executor'
import { barrier, settle } from './harness'
import { captureDetachedDriver } from './pg-capture-detached'
import {
  createPgStoreDriver,
  createPgStoreExecutor,
  type PgDriverOptions,
  PgPoolTimeoutError,
  PgTransactionAbortedError,
  PgWriteTimeoutError,
  WorkspaceFeedRowMissingError,
} from './pg-driver'
import { buildPgStoreDrizzle, type StorePgPreparedQuery } from './pg-drizzle'
import { QUERY_TAGS_ENV, runWithQueryRoute } from './query-tags'
import { instrumentDriver, statementProbeHubFor } from './statement-probe'
import { executeRaw, prepared, preparedGlobal, workspaceQueries } from './sync-drizzle'
import { type WorkspaceWriteObservation, workspaceWriteMetrics } from './workspace-write-metrics'

const liteNotes = sqliteTable('notes', { id: text('id').primaryKey(), body: text('body') })
const pgNotes = pgTable('notes', { id: pgText('id').primaryKey(), body: pgText('body') })
type NoteTables = { readonly notes: typeof liteNotes }

/** A workspace definition and a global one over the test's notes table. */
const insertWorkspaceNote = prepared((db, t) =>
  db
    .insert((t as unknown as NoteTables).notes)
    .values({ id: sql.placeholder('id'), body: sql.placeholder('body') })
    .prepare(),
)
/** A raw SELECT through a workspace handle, as the collection fetch runs its rules (POD-7118). */
const rawNoteIds = prepared((db) => db.all<{ id: string }>(sql`SELECT id FROM notes ORDER BY id`))
const insertGlobalNote = preparedGlobal((db, t) =>
  db
    .insert((t as unknown as NoteTables).notes)
    .values({ id: sql.placeholder('id'), body: sql.placeholder('body') })
    .prepare(),
)

const WS_A = workspaceContext(asWorkspaceId('ws_a'))
const WS_B = workspaceContext(asWorkspaceId('ws_b'))
const WS_MISSING = workspaceContext(asWorkspaceId('ws_missing'))

const SCHEMA = [
  'CREATE TABLE sync_feed (workspace_id text COLLATE "C" PRIMARY KEY, head_seq bigint NOT NULL DEFAULT 0, suspended_level text)',
  "INSERT INTO sync_feed (workspace_id) VALUES ('ws_a'), ('ws_b')",
  'CREATE TABLE notes (id text COLLATE "C" PRIMARY KEY, body text)',
]

interface WireProxy {
  readonly url: string
  /** Round trips so far: the client sent after the server had last spoken. */
  roundTrips(): number
  close(): Promise<void>
}

/** A TCP proxy to the database at `target` that counts round trips per connection. */
async function wireProxy(target: string): Promise<WireProxy> {
  const upstreamUrl = new URL(target)
  let roundTrips = 0
  const sockets = new Set<Socket>()
  const server: Server = createServer((client) => {
    let spoke: 'client' | 'server' | undefined
    const upstream = tcpConnect(Number(upstreamUrl.port), upstreamUrl.hostname)
    sockets.add(client)
    sockets.add(upstream)
    client.on('data', (chunk) => {
      if (spoke !== 'client') roundTrips += 1
      spoke = 'client'
      upstream.write(chunk)
    })
    upstream.on('data', (chunk) => {
      spoke = 'server'
      client.write(chunk)
    })
    const end = (): void => {
      client.destroy()
      upstream.destroy()
    }
    client.on('close', end)
    upstream.on('close', end)
    client.on('error', end)
    upstream.on('error', end)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('proxy has no port')
  const url = new URL(target)
  url.hostname = '127.0.0.1'
  url.port = String(address.port)
  return {
    url: url.toString(),
    roundTrips: () => roundTrips,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

/** Wait until `condition` holds or `ms` pass; true when it held. */
async function eventually(condition: () => boolean, ms = 2_000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return condition()
}

describe('Postgres store driver, without a database', () => {
  // Nothing connects: a postgres.js pool opens connections on first use.
  const nowhere = 'postgres://podium@127.0.0.1:9/nowhere'

  it('splits the pool: half to workspace write slots, the rest to reads, unless set', async () => {
    const drivers = [
      createPgStoreDriver({ url: nowhere, poolSize: 4 }),
      createPgStoreDriver({ url: nowhere, poolSize: 4, readConcurrency: 0 }),
      createPgStoreDriver({ url: nowhere, poolSize: 10, writeSlots: 1 }),
      createPgStoreDriver({ url: nowhere, poolSize: 10, writeSlots: 3, readConcurrency: 5 }),
      createPgStoreDriver({ url: nowhere, poolSize: 1 }),
    ]
    expect(drivers.map(({ lanes }) => [lanes.workspaceWrites, lanes.readConcurrency])).toEqual([
      [2, 2],
      [2, 0],
      [1, 9],
      [3, 5],
      [1, 0],
    ])
    expect(drivers.every((driver) => driver.dialect === 'pg' && driver.openReader)).toBe(true)
    for (const driver of drivers) await driver.close()
  })

  it('refuses write slots and reads that need more connections than the pool', () => {
    // A lease past the pool would wait in postgres.js's queue and then fail as busy,
    // under load; the split is refused when the driver is made instead.
    expect(() => createPgStoreDriver({ url: nowhere, poolSize: 4, readConcurrency: 9 })).toThrow(
      /2 write slots and 9 concurrent reads need 11 connections, more than the pool of 4/,
    )
    expect(() => createPgStoreDriver({ url: nowhere, poolSize: 4, writeSlots: 5 })).toThrow(
      /more than the pool of 4/,
    )
    expect(() =>
      createPgStoreDriver({ url: nowhere, poolSize: 4, writeSlots: 2, readConcurrency: 3 }),
    ).toThrow(/more than the pool of 4/)
    expect(() => createPgStoreDriver({ url: nowhere, writeSlots: 0 })).toThrow(
      /writeSlots must be a positive integer/,
    )
  })

  it('refuses a write budget Postgres cannot take as an idle-in-transaction timeout', () => {
    for (const writeBudgetMs of [0, 1.5, Number.POSITIVE_INFINITY, 2 ** 31]) {
      expect(() => createPgStoreDriver({ url: nowhere, writeBudgetMs })).toThrow(
        /writeBudgetMs must be a whole number of milliseconds/,
      )
    }
  })

  it('only a hosted pool reserves a sixth slot and takes its budget from the environment', async () => {
    try {
      vi.stubEnv('PODIUM_WRITE_BUDGET_MS', undefined)
      const hosted = createPgStoreDriver({ url: nowhere, hostedWrites: true })
      expect(hosted.limits.writeBudgetMs).toBe(10_000)
      expect(hosted.lanes).toEqual({
        workspaceWrites: 6,
        reserveWriteAfterMs: 1_000,
        readConcurrency: 4,
      })
      await hosted.close()
      vi.stubEnv('PODIUM_WRITE_BUDGET_MS', '500')
      const self = createPgStoreDriver({ url: nowhere })
      expect(self.limits.writeBudgetMs).toBe(60_000)
      expect(self.lanes).toEqual({ workspaceWrites: 5, readConcurrency: 5 })
      await self.close()
      for (const bad of ['0', '1.2', '-1', '2s', '2147483648']) {
        vi.stubEnv('PODIUM_WRITE_BUDGET_MS', bad)
        expect(() => createPgStoreDriver({ url: nowhere, hostedWrites: true })).toThrow(
          /PODIUM_WRITE_BUDGET_MS/,
        )
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('classifies as busy only what it marked busy while acquiring', async () => {
    const driver = createPgStoreDriver({ url: nowhere })
    expect(driver.classify(new PgPoolTimeoutError(5))).toBe('fatal')
    expect(driver.classify(Object.assign(new Error('lock'), { code: '55P03' }))).toBe('fatal')
    expect(driver.classify('not an error')).toBe('fatal')
    await driver.close()
  })

  it('chooses the engine from the store location', async () => {
    expect(storeEngineFor('postgres://u@h/db')).toBe('pg')
    expect(storeEngineFor('postgresql://u@h:6432/db?sslmode=require')).toBe('pg')
    expect(storeEngineFor('POSTGRES://u@h/db')).toBe('pg')
    expect(storeEngineFor(':memory:')).toBe('sqlite')
    expect(storeEngineFor('/var/lib/podium/podium.db')).toBe('sqlite')
    expect(storeEngineFor('postgres.db')).toBe('sqlite')
    await expect(openStoreDatabase('postgres://u@h/db')).rejects.toBeInstanceOf(
      PostgresLocationError,
    )
    await expect(openPgStoreDriver('/tmp/podium.db')).rejects.toThrow(/postgres:\/\/ URL/)
    const driver = await openPgStoreDriver(nowhere)
    expect(driver.dialect).toBe('pg')
    await driver.close()
  })
})

describe('statement tags on SQLite (POD-8545)', () => {
  it('never tags: the bun driver prepares the text as written, whatever the setting', async () => {
    const previous = process.env[QUERY_TAGS_ENV]
    process.env[QUERY_TAGS_ENV] = '1'
    try {
      const database = openDatabase(':memory:')
      const prepared: string[] = []
      const prepare = database.prepare.bind(database)
      database.prepare = ((text: string) => {
        prepared.push(text)
        return prepare(text)
      }) as typeof database.prepare
      const lite = createBunStoreExecutor({ database, startOpen: true })
      try {
        await runWithQueryRoute('api', 'trpc.probe', async () => {
          expect(await lite.drizzle.get('SELECT 1 AS one')).toEqual({ one: 1 })
        })
      } finally {
        await lite.close()
      }
      expect(prepared).toContain('SELECT 1 AS one')
      expect(prepared.filter((text) => text.includes('/*'))).toEqual([])
    } finally {
      if (previous === undefined) delete process.env[QUERY_TAGS_ENV]
      else process.env[QUERY_TAGS_ENV] = previous
    }
  })
})

describe.runIf(testStoreEngine() === 'pg')('Postgres store driver', () => {
  let url: string
  let admin: PgTestClient
  const opened: { close(): Promise<void> }[] = []

  beforeAll(async () => {
    url = (await emptyPgTestDatabase('file')).url
    admin = connectPgTest(url, 1)
    for (const statement of SCHEMA) await admin.unsafe(statement)
  })

  afterEach(async () => {
    for (const store of opened.splice(0).reverse()) await store.close()
    await admin.unsafe('DELETE FROM notes')
  })

  afterAll(async () => {
    await admin?.close({ timeout: 5 })
  })

  function openStore(
    options: Partial<PgDriverOptions> = {},
    wrap: (driver: StoreDriver<QueryClient>) => StoreDriver<QueryClient> = (driver) => driver,
  ): RootStoreExecutor<QueryClient> {
    const executor = createStoreExecutor<QueryClient>({
      driver: wrap(createPgStoreDriver({ url, strictTimestamps: true, ...options })),
      startOpen: true,
    })
    opened.push(executor)
    return executor
  }

  async function bodies(): Promise<string[]> {
    const rows = await admin.unsafe<{ id: string }>('SELECT id FROM notes ORDER BY id')
    return rows.map((row) => row.id)
  }

  describe('connection loss during a prepared batch', () => {
    it.each([
      'read',
      'write',
    ] as const)('settles a %s transaction and returns its lease after the backend is terminated', async (lane) => {
      const driver = createPgStoreDriver({ url, poolSize: 1 })
      const session = await driver.open(lane)
      try {
        const backend = await session.execute({
          sql: 'SELECT pg_backend_pid() AS pid',
          params: [],
          method: 'get',
          intent: 'read',
        })
        const pid = (backend.rows[0] as { pid: number }).pid
        await session.begin(lane)
        let settled = false
        const batch = session
          .executeBatch([
            // A new parameterized query pauses postgres.js's reserved queue for Prepare.
            // Its following statement stays in that private queue when the backend dies.
            { sql: 'SELECT pg_sleep($1)', params: [30], method: 'all', intent: 'read' },
            { sql: 'SELECT $1::int AS answer', params: [42], method: 'all', intent: 'read' },
          ])
          .then(
            () => {
              settled = true
              return undefined
            },
            (error: unknown) => {
              settled = true
              return error
            },
          )
        const deadline = Date.now() + 5_000
        for (;;) {
          const [backend] = await admin.unsafe<{ sleeping: boolean }>(
            "SELECT wait_event = 'PgSleep' AS sleeping FROM pg_stat_activity WHERE pid = $1",
            [pid],
          )
          if (backend?.sleeping) break
          if (Date.now() >= deadline) throw new Error('the prepared batch never reached Postgres')
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        await admin.unsafe('SELECT pg_terminate_backend($1)', [pid])
        expect(await eventually(() => settled)).toBe(true)
        expect(await batch).toBeInstanceOf(Error)
        await session.rollback()
        await session.close()

        // A lost reservation must neither keep shutdown waiting nor release a successor's.
        const next = await driver.open('read')
        try {
          expect(
            (
              await next.execute({
                sql: 'SELECT 1 AS one',
                params: [],
                method: 'all',
                intent: 'read',
              })
            ).rows,
          ).toEqual([{ one: 1 }])
        } finally {
          await next.close()
        }
      } finally {
        await session.close()
        await driver.close()
      }
    })
  })

  describe('round trips', () => {
    let proxy: WireProxy
    beforeAll(async () => {
      proxy = await wireProxy(url)
    })
    afterAll(async () => {
      await proxy?.close()
    })

    /** Round trips `work` costs, on a warm single-connection pool behind the proxy. */
    async function measure(work: () => Promise<void>) {
      const before = proxy.roundTrips()
      await work()
      return proxy.roundTrips() - before
    }

    it('costs one round trip before a workspace write body runs, and one per statement after', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1 })
      const insert = 'INSERT INTO notes (id, body) VALUES ($1, $2)'
      // Warm: the connection, and each statement prepared once on it.
      await store.transact(async (tx) => {
        await tx.drizzle.run(insert, 'warm', 'w')
      }, WS_A)
      const marks: number[] = []
      const before = proxy.roundTrips()
      await store.transact(async (tx) => {
        marks.push(proxy.roundTrips() - before)
        await tx.drizzle.run(insert, 'first', 'f')
        marks.push(proxy.roundTrips() - before)
        await tx.drizzle.run(insert, 'second', 's')
        marks.push(proxy.roundTrips() - before)
      }, WS_A)
      const total = proxy.roundTrips() - before
      // BEGIN, the two SET LOCALs and the lock, as one round trip.
      expect(marks).toEqual([1, 2, 3])
      // ...and the COMMIT.
      expect(total).toBe(4)
      expect(await bodies()).toEqual(['first', 'second', 'warm'])
    })

    it('records the same four wire round trips and two statements while metrics are read', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1 })
      const insert = 'INSERT INTO notes (id, body) VALUES ($1, $2)'
      await store.transact(async (tx) => {
        await tx.drizzle.run(insert, 'warm', 'w')
      }, WS_A)
      const samples: WorkspaceWriteObservation[] = []
      const stop = workspaceWriteMetrics.probe((sample) => {
        samples.push(sample)
      })
      try {
        const before = proxy.roundTrips()
        await store.transact(async (tx) => {
          await tx.drizzle.run(insert, 'a', 'a')
          await tx.drizzle.run(insert, 'b', 'b')
        }, WS_A)
        expect(proxy.roundTrips() - before).toBe(4)
        expect(samples).toHaveLength(1)
        expect(samples[0]).toMatchObject({
          workspaceId: 'ws_a',
          outcome: 'committed',
          roundTrips: 4,
          statements: 2,
        })
        expect(samples[0]?.waitMs).toBeDefined()
        expect(workspaceWriteMetrics.snapshot().byWorkspace.ws_a?.committed).toBeGreaterThan(0)
      } finally {
        stop()
      }
    })

    it('pipelines a read body BEGIN with its first statement', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1 })
      const select = 'SELECT count(*) AS n FROM notes WHERE body = $1'
      await store.read(async (tx) => {
        await tx.drizzle.get(select, 'x')
      })
      const marks: number[] = []
      const before = proxy.roundTrips()
      await store.read(async (tx) => {
        marks.push(proxy.roundTrips() - before)
        expect(await tx.drizzle.get(select, 'x')).toEqual({ n: 0 })
        marks.push(proxy.roundTrips() - before)
      })
      expect(marks).toEqual([0, 1])
      expect(proxy.roundTrips() - before).toBe(2)
    })

    it('pipelines a global write BEGIN with its first statement', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1 })
      const insert = 'INSERT INTO notes (id, body) VALUES ($1, $2)'
      await store.transact(async (tx) => {
        await tx.drizzle.run(insert, 'warm', 'w')
      })
      const cost = await measure(async () => {
        await store.transact(async (tx) => {
          await tx.drizzle.run(insert, 'global', 'g')
        })
      })
      expect(cost).toBe(2)
    })

    it('runs a root batch as one round trip, and a batch inside a transaction as one', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1 })
      const insert = 'INSERT INTO notes (id, body) VALUES ($1, $2)'
      const batch = (ids: string[]) =>
        ids.map((id) => ({
          sql: insert,
          params: [id, id],
          method: 'run' as const,
          intent: 'write' as const,
        }))
      await store.drizzle.batch(batch(['w1', 'w2']))
      expect(await measure(async () => void (await store.drizzle.batch(batch(['r1', 'r2']))))).toBe(
        1,
      )
      const inside: number[] = []
      await store.transact(async (tx) => {
        await tx.drizzle.run(insert, 't0', 't0')
        const before = proxy.roundTrips()
        await tx.drizzle.batch(batch(['t1', 't2']))
        inside.push(proxy.roundTrips() - before)
      }, WS_A)
      expect(inside).toEqual([1])
    })

    it('prepares a repeated statement once per connection', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1 })
      const select = 'SELECT body FROM notes WHERE id = $1'
      for (let i = 0; i < 3; i++) await store.drizzle.get(select, `n${i}`)
      await store.transact(async (tx) => {
        await tx.drizzle.get(select, 'inside')
      }, WS_A)
      const prepared = (await store.drizzle.all(
        'SELECT statement FROM pg_prepared_statements WHERE statement = $1',
        select,
      )) as { statement: string }[]
      expect(prepared).toHaveLength(1)
    })

    it('re-plans a growing write transaction without a round trip of its own (POD-7587)', async () => {
      const store = openStore({ url: proxy.url, poolSize: 1, replanRowsWritten: 4 })
      const insert = 'INSERT INTO notes (id, body) VALUES ($1, $2)'
      // Prepared first: a statement's first use describes its parameters, a round trip.
      await store.transact(async (tx) => void (await tx.drizzle.run(insert, 'p-warm', 'x')), WS_A)
      const trips: number[] = []
      await store.transact(async (tx) => {
        for (let n = 0; n < 12; n++) {
          const before = proxy.roundTrips()
          await tx.drizzle.run(insert, `p${n}`, 'x')
          trips.push(proxy.roundTrips() - before)
        }
      }, WS_A)
      // Re-planned before the 5th and the 9th insert, each still one round trip.
      expect(trips).toEqual(Array.from({ length: 12 }, () => 1))
    })
  })

  describe('root writes through query handles', () => {
    function openQueries() {
      const store = createPgStoreExecutor({ url, startOpen: true, pgTables: { notes: pgNotes } })
      opened.push(store)
      return { store, queries: store.queries }
    }

    it('builds the store queries on Postgres', () => {
      const { queries } = openQueries()
      const statement = insertGlobalNote(queries.db) as unknown as StorePgPreparedQuery
      expect(statement.getQuery().sql).toBe('insert into "notes" ("id", "body") values ($1, $2)')
    })

    it("takes the workspace's lock for a root write through its handle, and none through the global handle", async () => {
      const { queries } = openQueries()
      const holder = openStore()
      const held = barrier()
      const entered = barrier()
      const holding = holder.transact(async () => {
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()

      // Global handle: no workspace, no lock, so it does not wait for ws_a's holder.
      await insertGlobalNote(queries.db).run({ id: 'global', body: 'g' })
      // Another workspace's handle waits only for its own lock.
      await insertWorkspaceNote(workspaceQueries(queries, asWorkspaceId('ws_b')).db).run({
        id: 'ws_b',
        body: 'b',
      })
      expect(await bodies()).toEqual(['global', 'ws_b'])

      // ws_a's handle waits for the holder: its root write took ws_a's lock.
      let landed = false
      const waiting = insertWorkspaceNote(workspaceQueries(queries, asWorkspaceId('ws_a')).db)
        .run({ id: 'ws_a', body: 'a' })
        .then(() => {
          landed = true
        })
      expect(await eventually(() => landed, 300)).toBe(false)
      held.release()
      await Promise.all([holding, waiting])
      expect(await bodies()).toEqual(['global', 'ws_a', 'ws_b'])
    })

    it('reads a raw SELECT through a workspace handle: it waits for no workspace lock and records no workspace write', async () => {
      const { queries } = openQueries()
      await insertGlobalNote(queries.db).run({ id: 'seen', body: 's' })
      const holder = openStore()
      const held = barrier()
      const entered = barrier()
      const holding = holder.transact(async () => {
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()
      const samples: WorkspaceWriteObservation[] = []
      const stop = workspaceWriteMetrics.probe((sample) => {
        samples.push(sample)
      })
      try {
        // ws_a's lock is held, so a raw SELECT that took the write path would wait here.
        const db = workspaceQueries(queries, asWorkspaceId('ws_a')).db
        const rows = await executeRaw(rawNoteIds(db), {})
        expect(rows.map((row) => row.id)).toEqual(['seen'])
        expect(samples).toEqual([])
      } finally {
        stop()
        held.release()
        await holding
      }
    })

    it('refuses a root write through a workspace handle that has no feed row', async () => {
      const { queries } = openQueries()
      await expect(
        insertWorkspaceNote(workspaceQueries(queries, asWorkspaceId('ws_missing')).db).run({
          id: 'missing',
          body: 'm',
        }),
      ).rejects.toBeInstanceOf(WorkspaceFeedRowMissingError)
      expect(await bodies()).toEqual([])
    })
  })

  describe('re-planning as a write transaction grows (POD-7587)', () => {
    const insert = 'INSERT INTO notes (id, body) VALUES ($1, $2)'
    const lookup = 'SELECT body FROM notes WHERE id = $1'
    /** A plan that reads the lookup's row through the primary key's index. */
    const THROUGH_THE_INDEX = ['Index Scan', 'Index Only Scan', 'Bitmap Heap Scan']

    beforeAll(async () => {
      // No ANALYZE behind a test's back: only the driver may change the plans here.
      await admin.unsafe('ALTER TABLE notes SET (autovacuum_enabled = false)')
    })
    afterAll(async () => {
      await admin.unsafe('ALTER TABLE notes RESET (autovacuum_enabled)')
    })

    /**
     * A store whose lookup has its generic plan for a table of four analyzed rows: a
     * sequential scan, as every key lookup is planned for a table that small.
     */
    async function storeWithSmallTablePlans(options: Partial<PgDriverOptions>) {
      // TRUNCATE, not the shared DELETE: without autovacuum a deleted row's page stays, and
      // the statistics would describe four rows over an earlier test's pages.
      await admin.unsafe('TRUNCATE notes')
      for (let n = 0; n < 4; n++) await admin.unsafe(insert, [`s${n}`, 'small'])
      await admin.unsafe('ANALYZE notes')
      const store = openStore({ poolSize: 1, ...options })
      for (let n = 0; n < 8; n++) await store.drizzle.get(lookup, `s${n % 4}`)
      return store
    }

    /** The plan the lookup's prepared statement runs now, on the transaction's connection. */
    async function lookupPlan(tx: RootStoreExecutor<QueryClient>['drizzle']): Promise<string> {
      const [statement] = (await tx.all(
        'SELECT name FROM pg_prepared_statements WHERE statement = $1',
        lookup,
      )) as { name: string }[]
      if (statement === undefined) throw new Error('the lookup is not prepared')
      const [row] = (await tx.all(`EXPLAIN (FORMAT JSON) EXECUTE "${statement.name}"('s0')`)) as {
        'QUERY PLAN': unknown
      }[]
      // `json` comes back as its text on this driver.
      const value = row?.['QUERY PLAN']
      const plan = (typeof value === 'string' ? JSON.parse(value) : value) as [
        { Plan: { 'Node Type': string } },
      ]
      return plan[0].Plan['Node Type']
    }

    it('plans a growing transaction for the table as it is, once it has written enough rows', async () => {
      const store = await storeWithSmallTablePlans({ replanRowsWritten: 128 })
      const plans = await store.transact(async (tx) => {
        const before = await lookupPlan(tx.drizzle)
        for (let n = 0; n < 2_000; n++) await tx.drizzle.run(insert, `g${n}`, `body ${n}`)
        await tx.drizzle.get(lookup, 'g0')
        return [before, await lookupPlan(tx.drizzle)]
      }, WS_A)
      expect(plans[0]).toBe('Seq Scan')
      expect(THROUGH_THE_INDEX).toContain(plans[1])
    })

    it('keeps the small-table plan without re-planning, as the driver did before', async () => {
      const store = await storeWithSmallTablePlans({ replanRowsWritten: null })
      const plan = await store.transact(async (tx) => {
        for (let n = 0; n < 2_000; n++) await tx.drizzle.run(insert, `g${n}`, `body ${n}`)
        await tx.drizzle.get(lookup, 'g0')
        return await lookupPlan(tx.drizzle)
      }, WS_A)
      expect(plan).toBe('Seq Scan')
    })

    it('re-plans nothing in a transaction under the threshold, and counts each transaction from zero', async () => {
      const store = await storeWithSmallTablePlans({ replanRowsWritten: 128 })
      const plans: string[] = []
      for (let round = 0; round < 3; round++) {
        plans.push(
          await store.transact(async (tx) => {
            for (let n = 0; n < 100; n++) await tx.drizzle.run(insert, `r${round}-${n}`, 'x')
            await tx.drizzle.get(lookup, `r${round}-0`)
            return await lookupPlan(tx.drizzle)
          }, WS_A),
        )
      }
      // 300 rows in all, never 128 in one transaction.
      expect(plans).toEqual(['Seq Scan', 'Seq Scan', 'Seq Scan'])
    })

    it('counts every row of a many-row write', async () => {
      const store = await storeWithSmallTablePlans({ replanRowsWritten: 128 })
      const plan = await store.transact(async (tx) => {
        await tx.drizzle.run(
          "INSERT INTO notes (id, body) SELECT 'm' || i, 'x' FROM generate_series(1, 2000) AS i",
        )
        await tx.drizzle.get(lookup, 'm1')
        return await lookupPlan(tx.drizzle)
      }, WS_A)
      expect(THROUGH_THE_INDEX).toContain(plan)
    })

    it('refuses a threshold that is not a positive integer', () => {
      expect(() => createPgStoreDriver({ url, replanRowsWritten: 0 })).toThrow(/positive integer/)
      expect(() => createPgStoreDriver({ url, replanRowsWritten: 1.5 })).toThrow(/positive integer/)
    })
  })

  describe('one writer per workspace', () => {
    it('serialises two write transactions in one workspace across two stores', async () => {
      const first = openStore()
      const second = openStore()
      const held = barrier()
      const entered = barrier()
      const writing = first.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'first', 'f')
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()
      let started = false
      let saw: unknown
      const waiting = second.transact(async (tx) => {
        started = true
        saw = await tx.drizzle.all('SELECT id FROM notes')
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'second', 's')
      }, WS_A)
      expect(await eventually(() => started, 300)).toBe(false)
      held.release()
      await Promise.all([writing, waiting])
      expect(started).toBe(true)
      // The second writer's lock was granted after the first committed, so it saw it.
      expect(saw).toEqual([{ id: 'first' }])
      expect(await bodies()).toEqual(['first', 'second'])
    })

    it('runs write transactions of two workspaces in parallel', async () => {
      const first = openStore()
      const second = openStore()
      const held = barrier()
      const entered = barrier()
      const writing = first.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'a', 'a')
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()
      await second.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'b', 'b')
      }, WS_B)
      expect(await bodies()).toEqual(['b'])
      held.release()
      await writing
      expect(await bodies()).toEqual(['a', 'b'])
    })

    it('refuses a write in a workspace with no feed row, without retrying', async () => {
      const classified: string[] = []
      const store = openStore({}, (driver) => ({
        ...driver,
        classify: (error) => {
          const verdict = driver.classify?.(error) ?? 'fatal'
          classified.push(verdict)
          return verdict
        },
      }))
      let ran = false
      await expect(
        store.transact(async () => {
          ran = true
        }, WS_MISSING),
      ).rejects.toBeInstanceOf(WorkspaceFeedRowMissingError)
      expect(ran).toBe(false)
      expect(classified).toEqual(['fatal'])
    })
  })

  describe('busy is retried only at begin', () => {
    it('retries a lock timeout on the workspace lock, then gives up', async () => {
      const holder = openStore()
      const classified: string[] = []
      const contender = openStore(
        { lockTimeoutMs: 30, busyRetry: { attempts: 3, initialDelayMs: 5, maxDelayMs: 5 } },
        (driver) => ({
          ...driver,
          classify: (error) => {
            const verdict = driver.classify?.(error) ?? 'fatal'
            classified.push(verdict)
            return verdict
          },
        }),
      )
      const held = barrier()
      const entered = barrier()
      const holding = holder.transact(async () => {
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()
      let bodyRuns = 0
      await expect(
        contender.transact(async () => {
          bodyRuns += 1
        }, WS_A),
      ).rejects.toMatchObject({ code: '55P03' })
      expect(bodyRuns).toBe(0)
      expect(classified).toEqual(['busy', 'busy', 'busy'])
      held.release()
      await holding
      // The workspace is free again: the next attempt gets the lock.
      await contender.transact(async () => {
        bodyRuns += 1
      }, WS_A)
      expect(bodyRuns).toBe(1)
    })

    it('treats the same lock timeout raised by a body statement as fatal', async () => {
      await admin.unsafe("INSERT INTO notes (id, body) VALUES ('row', 'r')")
      const holder = openStore()
      const contender = openStore({ lockTimeoutMs: 30 })
      const held = barrier()
      const entered = barrier()
      const holding = holder.transact(async (tx) => {
        await tx.drizzle.run("UPDATE notes SET body = 'held' WHERE id = 'row'")
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()
      let bodyRuns = 0
      let raised: unknown
      await contender
        .transact(async (tx) => {
          bodyRuns += 1
          await tx.drizzle.run("UPDATE notes SET body = 'contended' WHERE id = 'row'")
        }, WS_B)
        .catch((error: unknown) => {
          raised = error
        })
      expect(raised).toMatchObject({ code: '55P03' })
      expect(bodyRuns).toBe(1)
      const driver = createPgStoreDriver({ url })
      expect(driver.classify(raised)).toBe('fatal')
      await driver.close()
      held.release()
      await holding
    })

    it('is busy when no pooled connection frees up in time', async () => {
      // Long enough to open the first connection on a loaded host; the refusal waits it out.
      const driver = createPgStoreDriver({ url, poolSize: 1, acquireTimeoutMs: 1_000 })
      opened.push(driver)
      const holding: DriverSession = await driver.open('read')
      const refused = await driver.open('read').catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(PgPoolTimeoutError)
      expect(driver.classify(refused)).toBe('busy')
      await holding.close()
      const next = await driver.open('read')
      await next.close()
    })

    it('is busy when the server refuses the connection', async () => {
      const target = new URL(url)
      target.port = String(await closedPort())
      const driver = createPgStoreDriver({ url: target.toString(), connectTimeoutSeconds: 2 })
      opened.push(driver)
      const refused = await driver.open('write').catch((error: unknown) => error)
      expect(refused).toMatchObject({ code: 'ECONNREFUSED' })
      expect(driver.classify(refused)).toBe('busy')
    })
  })

  describe('hosted write isolation', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('commits a sixth workspace in under 2s while five 30s writes are running', async () => {
      vi.stubEnv('PODIUM_WRITE_BUDGET_MS', undefined)
      const store = openStore({ hostedWrites: true })
      await admin.unsafe(
        "INSERT INTO sync_feed (workspace_id) VALUES ('ws_c'), ('ws_d'), ('ws_e'), ('ws_f')",
      )
      const holders = ['ws_a', 'ws_b', 'ws_c', 'ws_d', 'ws_e']
      const writes = Promise.allSettled(
        holders.map((id) =>
          runWithQueryRoute('machine', 'socket slow', () =>
            store.transact(
              async (tx) => {
                await tx.drizzle.run('INSERT INTO notes (id) VALUES ($1)', id)
                await tx.drizzle.all('SELECT pg_sleep(30)')
              },
              workspaceContext(asWorkspaceId(id)),
            ),
          ),
        ),
      )
      const sleeping = async () => {
        const [row] = await admin.unsafe<{ count: number }>(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'",
        )
        return row?.count
      }
      const until = performance.now() + 3_000
      while ((await sleeping()) !== 5 && performance.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(await sleeping()).toBe(5)
      const started = performance.now()
      await store.transact(
        async (tx) => {
          await tx.drizzle.run("INSERT INTO notes (id) VALUES ('short')")
        },
        workspaceContext(asWorkspaceId('ws_f')),
      )
      const shortMs = performance.now() - started
      expect(shortMs).toBeLessThan(2_000)
      expect(await sleeping()).toBe(5)
      expect(await bodies()).toEqual(['short'])
      const ended = await writes
      for (const [index, result] of ended.entries()) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: {
            name: 'PgWriteTimeoutError',
            operation: 'socket slow',
            workspaceId: holders[index],
            budgetMs: 10_000,
          },
        })
      }
      expect(await bodies()).toEqual(['short'])
    })

    it('charges multiple statements to one budget, names the operation and workspace, and releases the lock', async () => {
      vi.stubEnv('PODIUM_WRITE_BUDGET_MS', '300')
      const store = openStore({ hostedWrites: true, poolSize: 1 })
      const writing = runWithQueryRoute('api', 'trpc.notes.create', () =>
        store.transact(async (tx) => {
          await tx.drizzle.run("INSERT INTO notes (id) VALUES ('late')")
          await tx.drizzle.all('SELECT pg_sleep(0.2)')
          await tx.drizzle.all('SELECT pg_sleep(0.2)')
        }, WS_A),
      )
      await expect(writing).rejects.toThrow(/trpc.notes.create.*ws_a.*300ms/)
      await store.transact(async (tx) => {
        await tx.drizzle.run("INSERT INTO notes (id) VALUES ('next')")
      }, WS_A)
      expect(await bodies()).toEqual(['next'])
    })

    it('frees a parked writer before it resumes and fences its old handle', async () => {
      const store = openStore({ hostedWrites: true, poolSize: 1, writeBudgetMs: 300 }, (driver) => {
        const capture = captureDetachedDriver(driver)
        capture.attach()
        return instrumentDriver(capture.driver, statementProbeHubFor({}))
      })
      const parked = barrier()
      const resumed = barrier()
      let stale: unknown
      const writing = store.transact(async (tx) => {
        await tx.drizzle.run("INSERT INTO notes (id) VALUES ('parked')")
        await parked.wait()
        try {
          await tx.drizzle.run("INSERT INTO notes (id) VALUES ('stale')")
        } catch (error) {
          stale = error
        } finally {
          resumed.release()
        }
      }, WS_A)
      await expect(writing).rejects.toBeInstanceOf(PgWriteTimeoutError)
      await store.transact(async (tx) => {
        await tx.drizzle.run("INSERT INTO notes (id) VALUES ('fresh')")
      }, WS_A)
      parked.release()
      await resumed.wait()
      expect(stale).toBeInstanceOf(Error)
      expect(await bodies()).toEqual(['fresh'])
    }, 5_000)

    it('bounds a pipelined root batch and a global write without cutting reads', async () => {
      const store = openStore({ hostedWrites: true, poolSize: 1, writeBudgetMs: 300 })
      const insert = {
        sql: 'INSERT INTO notes (id) SELECT $1 FROM pg_sleep(0.2)',
        method: 'run' as const,
        intent: 'write' as const,
      }
      await expect(
        runRootStatementIn(WS_B, () =>
          store.drizzle.batch([
            { ...insert, params: ['first'] },
            { ...insert, params: ['second'] },
          ]),
        ),
      ).rejects.toThrow(/ws_b.*300ms/)
      await expect(
        store.drizzle.run("INSERT INTO notes (id) SELECT 'global' FROM pg_sleep(3)"),
      ).rejects.toThrow(/global.*300ms/)
      await store.read(async (tx) => {
        await tx.drizzle.all('SELECT pg_sleep(0.4)')
      })
      expect(await bodies()).toEqual([])
    })
  })

  describe('a quiet transaction is cut (POD-7899)', () => {
    it("sets the write budget as every transaction's idle-in-transaction timeout", async () => {
      const store = openStore({ writeBudgetMs: 1_500 })
      const setting = "SELECT current_setting('idle_in_transaction_session_timeout') AS t"
      const write = await store.transact(async (tx) => await tx.drizzle.all(setting), WS_A)
      const globalWrite = await store.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'g', 'g')
        return await tx.drizzle.all(setting)
      })
      const read = await store.read(async (tx) => await tx.drizzle.all(setting))
      expect([write, globalWrite, read]).toEqual([
        [{ t: '1500ms' }],
        [{ t: '1500ms' }],
        [{ t: '1500ms' }],
      ])
      // SET LOCAL: it ends with the transaction, and the pooled connection keeps the
      // server's own setting for whatever runs on it next.
      expect(await store.drizzle.all(setting)).not.toEqual([{ t: '1500ms' }])
    })

    it("ends a frozen process's transaction; the other process writes on, and the frozen one sends nothing on the reconnected connection", async () => {
      const budgetMs = 1_000
      const fixture = fileURLToPath(
        new URL('../../test-support/pg-frozen-writer.ts', import.meta.url),
      )
      const bun = process.versions.bun === undefined ? 'bun' : process.execPath
      const child: ChildProcessWithoutNullStreams = spawn(
        bun,
        ['--conditions=@podium/source', fixture],
        {
          env: {
            ...process.env,
            PG_FROZEN_WRITER_URL: url,
            PG_FROZEN_WRITER_BUDGET_MS: String(budgetMs),
          },
        },
      )
      const lines: Record<string, unknown>[] = []
      let output = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        output += String(chunk)
        let at = output.indexOf('\n')
        while (at !== -1) {
          lines.push(JSON.parse(output.slice(0, at)) as Record<string, unknown>)
          output = output.slice(at + 1)
          at = output.indexOf('\n')
        }
      })
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
      })
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
      try {
        expect(await eventually(() => lines.length > 0, 20_000), stderr).toBe(true)
        const holding = lines[0]?.holding as number
        expect(holding).toBeGreaterThan(0)
        child.kill('SIGSTOP')

        // The frozen process holds ws_a's feed row; this write waits on it until Postgres
        // ends the frozen session, a budget after its last statement.
        const started = performance.now()
        await openStore().transact(async (tx) => {
          await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'live', 'l')
        }, WS_A)
        const waitedMs = performance.now() - started
        expect(waitedMs).toBeLessThan(budgetMs + 3_000)
        const [gone] = await admin.unsafe<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1',
          [holding],
        )
        expect(gone?.n).toBe(0)

        child.kill('SIGCONT')
        child.stdin.write('resume\n')
        expect(await eventually(() => lines.length > 1, 20_000), stderr).toBe(true)
        expect(await exited).toBe(0)
        expect(lines[1]).toEqual({
          outcome: {
            transaction: 'failed',
            error: 'PgConnectionLostError',
            code: 'CONNECTION_CLOSED',
          },
          // The lease opened after the resume got the reconnected connection and reads.
          queuedRead: [{ one: 1 }],
        })
        // Neither of the frozen transaction's rows: not the one Postgres rolled back, nor
        // the one the resumed body would have sent on the reconnected connection.
        expect(await bodies()).toEqual(['live'])
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGCONT')
          child.kill('SIGKILL')
          await exited
        }
      }
    }, 30_000)
  })

  describe('atomic batches and aborted transactions', () => {
    const insert = (id: string) => ({
      sql: 'INSERT INTO notes (id, body) VALUES ($1, $2)',
      params: [id, id],
      method: 'run' as const,
      intent: 'write' as const,
    })

    it('leaves the transaction as it was when a batch inside it fails', async () => {
      const store = openStore()
      await store.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'one', '1')
        await expect(tx.drizzle.batch([insert('two'), insert('one')])).rejects.toMatchObject({
          code: '23505',
        })
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'three', '3')
      }, WS_A)
      expect(await bodies()).toEqual(['one', 'three'])
    })

    it('applies nothing of a root batch that fails', async () => {
      const store = openStore()
      await expect(store.drizzle.batch([insert('x'), insert('x')])).rejects.toMatchObject({
        code: '23505',
      })
      expect(await bodies()).toEqual([])
      await store.drizzle.batch([insert('y'), insert('z')])
      expect(await bodies()).toEqual(['y', 'z'])
    })

    it('refuses to report the commit of a transaction a failed statement aborted', async () => {
      const store = openStore()
      await expect(
        store.transact(async (tx) => {
          await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'kept?', 'k')
          await tx.drizzle
            .run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'kept?', 'k')
            .catch(() => undefined)
        }, WS_A),
      ).rejects.toBeInstanceOf(PgTransactionAbortedError)
      expect(await bodies()).toEqual([])
    })

    it('carries on after a failure caught inside a nested transaction', async () => {
      const store = openStore()
      await store.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'outer', 'o')
        await tx
          .transact(async (inner) => {
            await inner.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'outer', 'o')
          })
          .catch(() => undefined)
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'after', 'a')
      }, WS_A)
      expect(await bodies()).toEqual(['after', 'outer'])
    })
  })

  describe('lanes', () => {
    it('reads beside an open write, from the last committed state', async () => {
      const store = openStore({ poolSize: 3 })
      const held = barrier()
      const entered = barrier()
      const writing = store.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'open', 'o')
        entered.release()
        await held.wait()
      }, WS_A)
      await entered.wait()
      expect(await store.read(async (tx) => await tx.drizzle.all('SELECT id FROM notes'))).toEqual(
        [],
      )
      held.release()
      await writing
      expect(await store.drizzle.all('SELECT id FROM notes')).toEqual([{ id: 'open' }])
    })

    it('keeps one snapshot for a whole read body', async () => {
      const store = openStore({ poolSize: 3 })
      const seen = await store.read(async (tx) => {
        const before = await tx.drizzle.all('SELECT id FROM notes')
        await admin.unsafe("INSERT INTO notes (id, body) VALUES ('later', 'l')")
        const after = await tx.drizzle.all('SELECT id FROM notes')
        return { before, after }
      })
      expect(seen).toEqual({ before: [], after: [] })
    })

    it('runs reads in parallel up to the pool size minus one', async () => {
      const store = openStore({ poolSize: 3 })
      expect(store.scheduler).toBeDefined()
      const held = barrier()
      let inside = 0
      let most = 0
      const reads = [1, 2, 3].map(() =>
        store.read(async (tx) => {
          await tx.drizzle.get('SELECT 1 AS one')
          inside += 1
          most = Math.max(most, inside)
          await held.wait()
          inside -= 1
        }),
      )
      await eventually(() => inside === 2)
      await settle()
      expect(inside).toBe(2)
      held.release()
      await Promise.all(reads)
      expect(most).toBe(2)
    })

    it('reads the committed view outside an open write on another connection', async () => {
      const store = openStore({ poolSize: 3 })
      const outside = await store.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO notes (id, body) VALUES ($1, $2)', 'mine', 'm')
        return await store.outsideTransaction(
          async (view) => await view.drizzle.all('SELECT id FROM notes'),
        )
      }, WS_A)
      expect(outside).toEqual([])
    })

    it('refuses a write on a read session', async () => {
      const driver = createPgStoreDriver({ url })
      opened.push(driver)
      const session = await driver.open('read')
      await expect(
        session.execute({
          sql: "INSERT INTO notes (id, body) VALUES ('no', 'n')",
          params: [],
          method: 'run',
          intent: 'write',
        }),
      ).rejects.toThrow(/cannot write on a reader session/)
      await session.close()
    })
  })

  describe('statement tags (POD-8545)', () => {
    /** The text Postgres received for this statement: `current_query()` is the client's text. */
    const SENT = 'SELECT current_query() AS sent'
    const sent = async (client: QueryClient, text = SENT): Promise<string> =>
      ((await client.get(text)) as { sent: string }).sent

    it('ends a statement with its role and route, before any semicolon', async () => {
      const store = openStore({ queryTags: 'role-route' })
      await runWithQueryRoute('api', 'trpc.issues.list', async () => {
        expect(await sent(store.drizzle)).toBe(`${SENT} /*role='api',route='trpc.issues.list'*/`)
        expect(await sent(store.drizzle, `${SENT};`)).toBe(
          `${SENT} /*role='api',route='trpc.issues.list'*/;`,
        )
      })
    })

    it('escapes the values, so a route cannot end the comment', async () => {
      const store = openStore({ queryTags: 'role-route' })
      await runWithQueryRoute('worker', "job.it's */ x", async () => {
        expect(await sent(store.drizzle)).toBe(
          `${SENT} /*role='worker',route='job.it\\'s%20*%2F%20x'*/`,
        )
      })
    })

    it('names the workspace in application_name for the transaction only, not in the text', async () => {
      const store = openStore({ queryTags: 'role-route' })
      const name = "SELECT current_setting('application_name') AS name"
      const before = (await store.drizzle.get(name)) as { name: string }
      const inside = await store.transact(
        async (tx) => ({
          name: ((await tx.drizzle.get(name)) as { name: string }).name,
          text: await sent(tx.drizzle),
        }),
        WS_A,
      )
      expect(inside.name).toBe('podium:ws_a')
      expect(inside.text).not.toContain('workspace=')
      const after = (await store.drizzle.get(name)) as { name: string }
      expect(after.name).toBe(before.name)
    })

    it('puts the workspace in the text in mode text-workspace', async () => {
      const store = openStore({ queryTags: 'text-workspace' })
      const text = await runWithQueryRoute('api', 'trpc.probe', () =>
        store.transact(async (tx) => await sent(tx.drizzle), WS_A),
      )
      expect(text).toBe(`${SENT} /*role='api',route='trpc.probe',workspace='ws_a'*/`)
    })

    it('tags nothing with the setting off', async () => {
      const store = openStore({ queryTags: 'off' })
      await runWithQueryRoute('api', 'trpc.issues.list', async () => {
        expect(await sent(store.drizzle)).toBe(SENT)
      })
    })
  })

  describe('result shapes', () => {
    it('gives run, get and all the shapes the bun:sqlite driver gives', async () => {
      const database = openDatabase(':memory:')
      database.exec('CREATE TABLE notes (id text PRIMARY KEY, body text)')
      const lite = createBunStoreExecutor({ database, startOpen: true })
      opened.push(lite)
      const pg = openStore()
      const engines = [
        { client: lite.drizzle, p: (_n: number) => '?' },
        { client: pg.drizzle, p: (n: number) => `$${n}` },
      ]
      const results = []
      for (const { client, p } of engines) {
        const inserted = await client.run(
          `INSERT INTO notes (id, body) VALUES (${p(1)}, ${p(2)})`,
          'a',
          'x',
        )
        const updated = await client.run(
          `UPDATE notes SET body = ${p(1)} WHERE id = ${p(2)}`,
          'y',
          'none',
        )
        results.push({
          inserted: inserted.changes,
          updated: updated.changes,
          found: await client.get(`SELECT id, body FROM notes WHERE id = ${p(1)}`, 'a'),
          missing: await client.get(`SELECT id, body FROM notes WHERE id = ${p(1)}`, 'none'),
          all: await client.all('SELECT id, body FROM notes ORDER BY id'),
          returned: await client.writeAll(
            `INSERT INTO notes (id, body) VALUES (${p(1)}, ${p(2)}) RETURNING id`,
            'b',
            'z',
          ),
        })
      }
      expect(results[1]).toEqual(results[0])
      expect(results[1]).toEqual({
        inserted: 1,
        updated: 0,
        found: { id: 'a', body: 'x' },
        missing: undefined,
        all: [{ id: 'a', body: 'x' }],
        returned: [{ id: 'b' }],
      })
    })

    it('gives the drizzle shim SQLite raw shapes for get, all, values and run', async () => {
      const store = openStore()
      const db = buildPgStoreDrizzle(store.drizzle, {})
      await store.drizzle.run("INSERT INTO notes (id, body) VALUES ('a', 'x'), ('b', 'y')")
      expect(await db.get(sql`SELECT id FROM notes WHERE id = 'a'`)).toEqual({ id: 'a' })
      expect(await db.get(sql`SELECT id FROM notes WHERE id = 'none'`)).toBeUndefined()
      expect(await db.all(sql`SELECT id FROM notes ORDER BY id`)).toEqual([
        { id: 'a' },
        { id: 'b' },
      ])
      expect(await db.values(sql`SELECT id, body FROM notes ORDER BY id`)).toEqual([
        ['a', 'x'],
        ['b', 'y'],
      ])
      const run = await db.run(sql`UPDATE notes SET body = 'z'`)
      expect(run).toMatchObject({ rows: [], changes: 2 })
    })
  })
})
