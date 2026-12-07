/**
 * THE SYNC WORKER'S PRODUCER ON THE STORE'S ENGINES [POD-6991, POD-6958 design 2.9].
 *
 * The producer opens a read session on the store's own engine (`read-session.ts`):
 * SQLite on the store lane, Postgres on `server-store-pg`. What this file holds on both:
 *
 *  - the first read fixes the snapshot: rows and changes written after it, while the
 *    job is still streaming, are not in the job's output;
 *  - the session cannot write;
 *  - the job releases its snapshot when it ends, also when it is aborted;
 *  - a job runs the same statements on both engines.
 *
 * The world is the sync, session and layout repositories' slice of a store
 * (`openSliceStore`'s pattern), on a database the worker can open by its location: a WAL
 * file on SQLite, a clone of the run's template on Postgres. A bootstrap here reads one
 * kind, a person's layout, and a delta session changes: every read either makes runs on
 * Postgres today. A full bootstrap also reads the groups whose Postgres forms have not
 * landed (the events reads, POD-6988, among them), and the full worker suites
 * (`sync/bootstrap-worker.bun.test.ts`, `sync-feed.statement-count.test.ts`) open a whole
 * `SessionStore`, which waits for one that boots on Postgres (POD-6994).
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId, asUserId, layoutRowId } from '@podium/model'
import { CLIENT_WIRE_VERSION, SyncComplete, SyncMeta } from '@podium/protocol'
import { queryKey } from '@podium/runtime/query-attribution'
import {
  type OpenOptions,
  openDatabase,
  type SqlDatabase,
  serializeDatabase,
} from '@podium/runtime/sqlite'
import { DEVICE_GRADE_PRINCIPAL } from '@podium/sync'
import { SyncRepository } from '@podium/sync/adapters/sqlite/sync-repository'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncServerTables } from '../migrations/sync-server-tables'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { provisionWorkspaceFeed } from '../store/database'
import type { QueryClient } from '../store/executor/driver'
import { createStoreExecutor, type RootStoreExecutor } from '../store/executor/executor'
import type { PgDriverOptions } from '../store/executor/pg-driver'
import { createPgStoreDriver } from '../store/executor/pg-driver'
import { pgQueryLayer } from '../store/executor/pg-drizzle'
import { probeStatements } from '../store/executor/statement-probe'
import { type GlobalQueries, legacyWorkspaceQueries } from '../store/executor/sync-drizzle'
import { SessionsRepository } from '../store/sessions'
import type { SessionRow } from '../store/types'
import { UserLayoutRepository } from '../store/user-layout'
import { drainedRepository } from '../test-support/drained-repository'
import { openMigratedTestDatabase } from '../test-support/migrated-database'
import { PG_SLICE_TABLES, type SliceStore } from '../test-support/pg-slice-tables'
import { clonePgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { stageASeam } from '../test-support/stage-a-seam'
import {
  expectConstantStatements,
  type StatementPin,
  tallyOf,
} from '../test-support/statement-count'
import { produceBootstrap } from './producer'
import { openWorkerReadSession } from './read-session'
import { type BootstrapMetrics, type SyncJob, SyncWorkerError } from './types'

/** The connection key of every read session opened while `onOpen` is set. */
const opened = vi.hoisted(() => ({ onOpen: undefined as ((key: object) => void) | undefined }))

// The SQLite session's read-only handle is its statement probe's key.
vi.mock('@podium/runtime/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@podium/runtime/sqlite')>()
  return {
    ...actual,
    openDatabase: (path: string, options?: OpenOptions) => {
      const db = actual.openDatabase(path, options)
      if (options?.readOnly) opened.onOpen?.(db)
      return db
    },
  }
})

// The Postgres session's pool of one is its statement probe's key.
vi.mock('../store/executor/pg-driver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/executor/pg-driver')>()
  return {
    ...actual,
    createPgStoreDriver: (options: PgDriverOptions) => {
      const driver = actual.createPgStoreDriver(options)
      if (options.poolSize === 1) opened.onOpen?.(driver)
      return driver
    },
  }
})

const ENGINE = testStoreEngine()
const ALICE = asUserId('user:alice')
const T0 = '2026-09-01T00:00:00.000Z'

/** A store the worker opens by its location, with the writers the tests seed through. */
interface World extends SliceStore {
  /** What the producer is given: the SQLite file's path or the Postgres URL. */
  readonly location: string
  readonly sessions: SessionsRepository
  readonly layout: UserLayoutRepository
  readonly sync: SyncRepository
  /** Read sessions holding a snapshot open now, other than the world's own writers. */
  openSnapshots(): Promise<number>
}

async function openWorld(): Promise<World> {
  let base: GlobalQueries
  let location: string
  let close: () => Promise<void>
  let openSnapshots: () => Promise<number>
  let probeTarget: { db: object }
  if (ENGINE === 'pg') {
    const { url } = await clonePgTestDatabase()
    const executor: RootStoreExecutor<QueryClient> = createStoreExecutor<QueryClient>({
      driver: createPgStoreDriver({ url, poolSize: 2 }),
      queryLayer: pgQueryLayer(PG_SLICE_TABLES),
      startOpen: true,
    })
    base = executor.queries
    location = url
    probeTarget = { db: {} }
    close = async () => await executor.close()
    openSnapshots = async () => {
      const row = (await base.rootDb.get(
        sql.raw(
          'SELECT count(*)::int AS open FROM pg_stat_activity ' +
            'WHERE datname = current_database() AND pid <> pg_backend_pid() ' +
            'AND xact_start IS NOT NULL',
        ),
      )) as { open: number }
      return row.open
    }
  } else {
    // A WAL file at the head of the migration chain, so the worker's read-only
    // connection and the writer's run side by side.
    const dir = mkdtempSync(join(tmpdir(), 'producer-engines-'))
    location = join(dir, 'store.db')
    const image = openMigratedTestDatabase()
    writeFileSync(location, serializeDatabase(image))
    image.close()
    const db: SqlDatabase = openDatabase(location)
    db.exec('PRAGMA journal_mode = WAL')
    base = stageASeam(db)
    probeTarget = { db }
    close = async () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
    // A reader holding a snapshot keeps a full checkpoint from finishing.
    openSnapshots = async () =>
      (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }).busy
  }
  await base.createOrJoinTransaction(async () => {
    await provisionWorkspaceFeed(base.db).run({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      feedId: randomUUID(),
      epoch: randomUUID(),
      mintedAt: 0,
    })
  })
  const queries = legacyWorkspaceQueries(base, SELF_HOSTED_WORKSPACE_ID)
  const slice: SliceStore = { engine: ENGINE, queries, probeTarget, close }
  return {
    ...slice,
    location,
    sessions: drainedRepository(slice, new SessionsRepository(queries)),
    layout: drainedRepository(slice, new UserLayoutRepository(queries)),
    sync: new SyncRepository(queries, syncServerTables, SELF_HOSTED_WORKSPACE_ID),
    openSnapshots,
  }
}

function session(id: string): SessionRow {
  return {
    id: asSessionId(id),
    ownerUserId: ALICE,
    agentKind: 'claude-code',
    cwd: '/home/u/repo',
    title: `session ${id}`,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: 'label',
    createdAt: T0,
    lastActiveAt: T0,
    geometry: { cols: 80, rows: 24 },
    archived: false,
    workState: null,
    machineId: asMachineId('machine-1'),
    lastOutputAt: null,
    lastInputAt: null,
    lastResumedAt: null,
  } as SessionRow
}

/** Alice's sessions `ids`, and one change per session in the feed. */
async function seed(w: World, ids: readonly string[]): Promise<void> {
  for (const id of ids) await w.sessions.upsertSession(fixtureWriteScope(), session(id))
  await w.sync.appendChanges(
    ids.map((id) => ({ entity: 'session', entityId: id, op: 'upsert', payload: '{}' })),
    1,
  )
}

/** A layout key of Alice's: one of the dynamic sidebar section keys. */
const section = (name: string) => `sidebar.section.${name}`

/** Alice's layout keys `names`, and one change per key in the feed. */
async function seedLayout(w: World, names: readonly string[]): Promise<void> {
  const values = Object.fromEntries(names.map((name) => [section(name), true]))
  await w.layout.setMany(fixtureWriteScope(), ALICE, values, T0)
  await w.sync.appendChanges(
    names.map((name) => ({
      entity: 'userLayout',
      entityId: layoutRowId(ALICE, section(name)),
      op: 'upsert',
      payload: '{}',
    })),
    1,
  )
}

const layoutRows = (names: readonly string[]) =>
  names.map((name) => layoutRowId(ALICE, section(name))).sort()

const job = (extra: Partial<SyncJob> = {}): SyncJob =>
  ({
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    transferId: 'job',
    principal: { ...DEVICE_GRADE_PRINCIPAL, user: ALICE },
    feedId: 'feed',
    epoch: 'epoch',
    encoding: 'identity',
    deadlineMs: Date.now() + 60_000,
    ...extra,
  }) as SyncJob

/**
 * The layout rows alone, as the collection fetch names them (POD-7085 retired the
 * kind-named load): one collection, so the job reads one kind's rows.
 */
const LAYOUT_ONLY: Partial<SyncJob> = {
  mode: 'collections',
  instances: [{ collection: 'userLayout.all' }],
}

type Line = { type: string; seq?: number; changes?: { entityId: string; seq: number }[] }

/**
 * Drain a job, calling `afterFirst` once its first chunk (the meta line, at least) is
 * out. A chunk may end inside a line, so lines are split only at the end.
 */
async function drain(w: World, request: SyncJob, afterFirst?: () => Promise<void>) {
  const decoder = new TextDecoder()
  let text = ''
  let first = true
  for await (const chunk of produceBootstrap(
    w.location,
    request,
    new AbortController().signal,
    () => {},
  )) {
    text += decoder.decode(chunk, { stream: true })
    if (first) await afterFirst?.()
    first = false
  }
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Line)
}

const changesOf = (out: Line[], type: string) =>
  out.filter((line) => line.type === type).flatMap((line) => line.changes ?? [])

describe(`the producer's read session [${ENGINE}]`, () => {
  let w: World

  beforeEach(async () => {
    w = await openWorld()
  })

  afterEach(async () => {
    await w.close()
  })

  it('streams a bootstrap from the snapshot its first read fixed', async () => {
    await seedLayout(w, ['a', 'b', 'c'])
    const head = await w.sync.maxChangeSeq()
    const out = await drain(w, job(LAYOUT_ONLY), async () => {
      // Written while the job streams: after its snapshot.
      await seedLayout(w, ['d'])
    })
    expect(SyncMeta.safeParse(out[0]).success).toBe(true)
    expect(out[0]?.seq).toBe(head)
    const rows = changesOf(out, 'feedBootstrap')
    expect(rows.map((row) => row.entityId).sort()).toEqual(layoutRows(['a', 'b', 'c']))
    expect(rows.every((row) => row.seq === head)).toBe(true)
    expect(SyncComplete.safeParse(out.at(-1)).success).toBe(true)
    expect(out.at(-1)?.seq).toBe(head)
    // The write committed: a new job sees it.
    expect(await w.sync.maxChangeSeq()).toBeGreaterThan(head)
    const next = changesOf(await drain(w, job(LAYOUT_ONLY)), 'feedBootstrap')
    expect(next.map((row) => row.entityId).sort()).toEqual(layoutRows(['a', 'b', 'c', 'd']))
  })

  it('streams a delta from the snapshot its first read fixed', async () => {
    await seed(w, ['s1'])
    const from = await w.sync.maxChangeSeq()
    await seed(w, ['s2', 's3'])
    const head = await w.sync.maxChangeSeq()
    const out = await drain(w, job({ mode: 'delta', from }), async () => {
      await seed(w, ['s4'])
    })
    expect(out[0]).toMatchObject({ type: 'syncMeta', mode: 'delta', seq: head, fromSeq: from })
    const changes = changesOf(out, 'feedDelta')
    expect(changes.map((change) => change.entityId).sort()).toEqual(['s2', 's3'])
    expect(out.at(-1)).toMatchObject({ type: 'syncComplete', seq: head })
  })

  // POD-7589: the maintenance prune commits between the delta's pages. The snapshot
  // the job's first read fixed still holds every row of the range, so the transfer
  // completes whole; a delta started after the prune is refused.
  it('serves a whole delta when a prune commits between its pages', async () => {
    await seed(w, ['s1'])
    const from = await w.sync.maxChangeSeq()
    await seed(w, ['s2', 's3', 's4'])
    const head = await w.sync.maxChangeSeq()
    const read = SyncRepository.prototype.changesInRange
    let pruned = 0
    const pages = vi
      .spyOn(SyncRepository.prototype, 'changesInRange')
      .mockImplementation(async function (this: SyncRepository, ...args) {
        const page = await read.apply(this, args)
        // The job's own repository, after its first page: the writer prunes.
        if (this !== w.sync && pruned === 0)
          pruned = await w.sync.pruneChangeBatch({ thresholdSeq: head - 1 }, 100)
        return page
      })
    try {
      const out = await drain(w, job({ mode: 'delta', from, pageRows: 1 }))
      expect(pruned).toBeGreaterThan(0)
      expect(pages.mock.calls.length).toBeGreaterThan(1)
      const frames = out.filter((line) => line.type === 'feedDelta') as (Line & {
        fromSeq: number
      })[]
      // Contiguous frames over the whole range: nothing was skipped.
      expect(frames[0]?.fromSeq).toBe(from)
      for (let i = 1; i < frames.length; i++) expect(frames[i]?.fromSeq).toBe(frames[i - 1]?.seq)
      expect(frames.at(-1)?.seq).toBe(head)
      expect(changesOf(out, 'feedDelta').map((change) => change.entityId)).toEqual([
        's2',
        's3',
        's4',
      ])
      expect(out.at(-1)).toMatchObject({ type: 'syncComplete', seq: head })
    } finally {
      pages.mockRestore()
    }
    // The prune committed: the same cursor now needs a new start-up load.
    await expect(drain(w, job({ mode: 'delta', from }))).rejects.toMatchObject({
      reason: 'compacted-or-unknown',
    })
  })

  it('refuses a write', async () => {
    await seed(w, ['s1'])
    const reader = await openWorkerReadSession(w.location)
    try {
      await expect(
        reader.executor.queries.rootDb.run(
          sql`DELETE FROM sync_feed WHERE workspace_id = ${SELF_HOSTED_WORKSPACE_ID}`,
        ),
      ).rejects.toThrow()
    } finally {
      await reader.close()
    }
    // The feed row is still there to read.
    expect((await w.sync.readFeedState()).headSeq).toBe(await w.sync.maxChangeSeq())
  })

  // A job waits on its client between pages; the server must not end its transaction
  // for idling before the job's deadline does. SQLite has no such limit.
  it.runIf(ENGINE === 'pg')('lets its transaction idle for the job time left', async () => {
    const reader = await openWorkerReadSession(w.location, { idleBudgetMs: 123_456 })
    try {
      // A declared read: a raw drizzle statement is taken for a write.
      const row = (await reader.executor.drizzle.get(
        "SELECT current_setting('idle_in_transaction_session_timeout') AS idle",
      )) as { idle: string }
      expect(row.idle).toBe('123456ms')
    } finally {
      await reader.close()
    }
  })

  it('releases its snapshot when the job completes and when it is aborted', async () => {
    // Several frames of 500 rows, so the job is still streaming when it is aborted.
    await seedLayout(
      w,
      Array.from({ length: 1_600 }, (_, i) => `k${i}`),
    )
    await drain(w, job(LAYOUT_ONLY))
    expect(await w.openSnapshots()).toBe(0)
    const abort = new AbortController()
    const producer = produceBootstrap(w.location, job(LAYOUT_ONLY), abort.signal, () => {})
    expect((await producer.next()).done).toBe(false)
    // A commit past the job's snapshot, which a SQLite checkpoint cannot pass.
    await seedLayout(w, ['c'])
    expect(await w.openSnapshots()).toBeGreaterThan(0)
    abort.abort(new Error('cancelled'))
    // A chunk the encoder already holds may still come out; then the job ends cancelled.
    const ending = (async () => {
      while (!(await producer.next()).done) {}
    })()
    await expect(ending).rejects.toMatchObject({ reason: 'cancelled' })
    expect(await w.openSnapshots()).toBe(0)
  })
})

/** Count what a job runs on the read session it opens, on either engine. */
async function countJob(run: () => unknown) {
  const seen: string[] = []
  const detachers: (() => void)[] = []
  opened.onOpen = (key) => {
    detachers.push(probeStatements({ db: key }, (observation) => seen.push(observation.sql)))
  }
  let result: unknown
  try {
    result = await run()
  } finally {
    opened.onOpen = undefined
    for (const detach of detachers) detach()
  }
  return { result, ...tallyOf(seen.map(queryKey)) }
}

describe(`the producer's statements [${ENGINE}]`, () => {
  const ids = (size: number) => Array.from({ length: size }, (_, i) => `s${i}`)
  /** A bootstrap reads Alice's layout keys; a delta the session changes after `from`. */
  const pin = (
    name: string,
    mode: 'snapshot' | 'delta',
    request: (from: number) => SyncJob,
  ): StatementPin<World & { from: number }> => ({
    name,
    async setup(size) {
      const world = await openWorld()
      const write = mode === 'delta' ? seed : seedLayout
      await write(world, ['before'])
      const from = await world.sync.maxChangeSeq()
      await write(world, ids(size))
      return { ...world, from }
    },
    target: (world) => world.probeTarget,
    count: async (_world, run) => await countJob(run),
    run: async (world) => await drain(world, request(world.from)),
    check(result, _world, size) {
      const out = result as Line[]
      // A delta carries the changes after `from`; a bootstrap every key.
      if (mode === 'delta') expect(changesOf(out, 'feedDelta')).toHaveLength(size)
      else expect(changesOf(out, 'feedBootstrap')).toHaveLength(size + 1)
    },
    teardown: async (world) => await world.close(),
  })

  // The same on both engines: the snapshot's BEGIN rides with the first read on
  // Postgres and is a handle command on SQLite, so neither is a statement of the job.
  it('a filtered bootstrap', async () => {
    await expectConstantStatements(
      pin('worker layout bootstrap', 'snapshot', () => job(LAYOUT_ONLY)),
      LAYOUT_BOOTSTRAP_STATEMENTS,
    )
  })

  it('a delta', async () => {
    await expectConstantStatements(
      pin('worker session delta', 'delta', (from) =>
        job({ mode: 'delta', from, pageRows: 10_000 }),
      ),
      SESSION_DELTA_STATEMENTS,
    )
  })
})

const LAYOUT_BOOTSTRAP_STATEMENTS = 3
const SESSION_DELTA_STATEMENTS = 5

/**
 * POD-7979 — THE DELTA GAP CUTOFF. The gap is `to - from` in changes of the feed, read from the
 * head alone: a delta over the cutoff is refused before any row of the change log is read.
 * Pinned at both edges (gap == cutoff serves, gap == cutoff + 1 refuses), and on the mechanism:
 * the SQL the job's read session ran, with the served edge as the canary that the same probe
 * does see a change-log read when there is one.
 */
describe(`the delta gap cutoff [${ENGINE}]`, () => {
  let w: World

  beforeEach(async () => {
    w = await openWorld()
  })

  afterEach(async () => {
    await w.close()
  })

  /** Every statement the job's read session ran, as SQL text, and the job's metrics. */
  async function traced(request: SyncJob) {
    const seen: string[] = []
    const detachers: (() => void)[] = []
    opened.onOpen = (key) => {
      detachers.push(probeStatements({ db: key }, (observation) => seen.push(observation.sql)))
    }
    let metrics: BootstrapMetrics | undefined
    let text = ''
    let error: unknown
    try {
      for await (const chunk of produceBootstrap(
        w.location,
        request,
        new AbortController().signal,
        () => {},
        (value) => {
          metrics = value
        },
      ))
        text += new TextDecoder().decode(chunk)
    } catch (caught) {
      error = caught
    } finally {
      opened.onOpen = undefined
      for (const detach of detachers) detach()
    }
    return { seen, metrics, text, error }
  }
  const readsChangeLog = (seen: readonly string[]) => seen.some((sql) => /\bchanges\b/i.test(sql))

  async function gapOf(size: number) {
    await seed(w, ['before'])
    const from = await w.sync.maxChangeSeq()
    await seed(
      w,
      Array.from({ length: size }, (_, i) => `s${i}`),
    )
    return { from, gap: (await w.sync.maxChangeSeq()) - from }
  }

  it('gap == cutoff: served exactly as without a cutoff, and the gap is measured', async () => {
    const { from, gap } = await gapOf(4)
    expect(gap).toBe(4)
    const unbounded = await traced(job({ mode: 'delta', from }))
    const atCutoff = await traced(job({ mode: 'delta', from, gapCutoff: gap }))
    expect(atCutoff.error).toBeUndefined()
    expect(atCutoff.text).toBe(unbounded.text)
    expect(
      changesOf(JSON.parse(`[${atCutoff.text.trim().split('\n').join(',')}]`), 'feedDelta'),
    ).toHaveLength(4)
    // The canary: the probe sees the change-log read of a served delta.
    expect(readsChangeLog(atCutoff.seen)).toBe(true)
    expect(atCutoff.metrics).toMatchObject({ outcome: 'complete', gap: 4 })
    // Without a cutoff (the switch off) the gap is measured too, for the log.
    expect(unbounded.metrics).toMatchObject({ outcome: 'complete', gap: 4 })
  })

  it('gap == cutoff + 1: refused as gap-too-large before any row of the change log is read', async () => {
    const { from, gap } = await gapOf(4)
    const refused = await traced(job({ mode: 'delta', from, gapCutoff: gap - 1 }))
    expect(refused.error).toBeInstanceOf(SyncWorkerError)
    expect(refused.error).toMatchObject({ reason: 'gap-too-large' })
    // Nothing was sent: no `syncMeta`, no frame.
    expect(refused.text).toBe('')
    expect(refused.seen.length).toBeGreaterThan(0)
    expect(readsChangeLog(refused.seen)).toBe(false)
    expect(refused.metrics).toMatchObject({ outcome: 'gap-too-large', gap: 4, rows: 0 })
  })

  it('retention is refused first: a compacted cursor past the cutoff is still compacted-or-unknown', async () => {
    const { from } = await gapOf(4)
    await w.sync.pruneChangeBatch({ thresholdSeq: from + 2 }, 100)
    const refused = await traced(job({ mode: 'delta', from, gapCutoff: 1 }))
    expect(refused.error).toMatchObject({ reason: 'compacted-or-unknown' })
    // The gap is still measured, so the log line of a refused delta carries it.
    expect(refused.metrics).toMatchObject({ outcome: 'compacted-or-unknown', gap: 4 })
  })

  it('writes syncMeta in the wire version the job carries', async () => {
    const { from } = await gapOf(1)
    const v6 = await traced(job({ mode: 'delta', from, wireVersion: 6 }))
    expect(JSON.parse(v6.text.split('\n')[0]!)).toMatchObject({ type: 'syncMeta', wireVersion: 6 })
    const unstated = await traced(job({ mode: 'delta', from }))
    expect(JSON.parse(unstated.text.split('\n')[0]!)).toMatchObject({
      type: 'syncMeta',
      wireVersion: CLIENT_WIRE_VERSION,
    })
  })
})

/**
 * POD-7981 — THE COLLAPSED DELTA ON BOTH ENGINES. With `collapse` in the job the producer reads
 * the range by name first (with each row's provenance marker, through the covering
 * `changes_names` index), then sends each record's last change plus every row carrying command
 * provenance, read by seq. Pinned here: the answer itself, the scan bound at both edges (before
 * any change row is read, and in place of the gap cutoff), and statements that do not grow with
 * the changes per record. The equivalence of the two answers on a real client is pinned in
 * `packages/sync/src/authority/collapse.equivalence.test.ts`.
 */
describe(`the collapsed delta [${ENGINE}]`, () => {
  let w: World

  beforeEach(async () => {
    w = await openWorld()
  })

  afterEach(async () => {
    await w.close()
  })

  async function traced(request: SyncJob) {
    const seen: string[] = []
    const detachers: (() => void)[] = []
    opened.onOpen = (key) => {
      detachers.push(probeStatements({ db: key }, (observation) => seen.push(observation.sql)))
    }
    let metrics: BootstrapMetrics | undefined
    let text = ''
    let error: unknown
    try {
      for await (const chunk of produceBootstrap(
        w.location,
        request,
        new AbortController().signal,
        () => {},
        (value) => {
          metrics = value
        },
      ))
        text += new TextDecoder().decode(chunk)
    } catch (caught) {
      error = caught
    } finally {
      opened.onOpen = undefined
      for (const detach of detachers) detach()
    }
    const lines =
      text.length === 0
        ? []
        : text
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
    return { seen, metrics, lines, error }
  }
  const readsChangeLog = (seen: readonly string[]) => seen.some((sql) => /\bchanges\b/i.test(sql))

  /** Sessions `ids`, each changed `times` times after `from`; the first change of `s0` is Ada's command. */
  async function churn(ids: readonly string[], times: number) {
    for (const id of ids) await w.sessions.upsertSession(fixtureWriteScope(), session(id))
    await w.sync.appendChanges(
      [{ entity: 'session', entityId: 'before', op: 'upsert', payload: '{}' }],
      1,
    )
    const from = await w.sync.maxChangeSeq()
    for (let round = 0; round < times; round += 1) {
      await w.sync.appendChanges(
        ids.map((id) => ({
          entity: 'session',
          entityId: id,
          op: 'upsert',
          payload: JSON.stringify({ round }),
          ...(round === 0 && id === ids[0] ? { causationId: 'cmd-1', mutationId: 'mut-1' } : {}),
        })) as never,
        1,
      )
    }
    return { from, head: await w.sync.maxChangeSeq() }
  }
  type Row = { seq: number; entityId: string; mutationId?: string }
  const rowsOf = (lines: { type: string; changes?: Row[] }[]) =>
    lines.filter((line) => line.type === 'feedDelta').flatMap((line) => line.changes ?? [])

  it('sends each record once, plus the row carrying a command, through the head', async () => {
    const ids = ['s0', 's1', 's2']
    const { from, head } = await churn(ids, 4)
    const full = await traced(job({ mode: 'delta', from }))
    const collapsed = await traced(job({ mode: 'delta', from, collapse: { scanBound: 1_000 } }))
    expect(collapsed.error).toBeUndefined()
    const sent = rowsOf(collapsed.lines)
    // s0 twice (its command row and its last change), s1 and s2 once, in seq order.
    expect(sent.map((row) => row.entityId)).toEqual(['s0', 's0', 's1', 's2'])
    expect(sent[0]).toMatchObject({ mutationId: 'mut-1' })
    const lastOf = (id: string) =>
      rowsOf(full.lines)
        .filter((row) => row.entityId === id)
        .at(-1)
    for (const id of ids) expect(sent.filter((r) => r.entityId === id).at(-1)).toEqual(lastOf(id))
    expect(rowsOf(full.lines)).toHaveLength(12)
    // Frames certify the whole range contiguously, and the answer completes at the head.
    const frames = collapsed.lines.filter((l) => l.type === 'feedDelta')
    expect(frames[0].fromSeq).toBe(from)
    for (let i = 1; i < frames.length; i++) expect(frames[i].fromSeq).toBe(frames[i - 1].seq)
    expect(frames.at(-1).seq).toBe(head)
    expect(collapsed.lines.at(-1)).toMatchObject({ type: 'syncComplete', seq: head, rows: 4 })
    expect(collapsed.metrics).toMatchObject({
      outcome: 'complete',
      collapsed: true,
      scanned: head - from,
      rows: 4,
    })
    expect(full.metrics).toMatchObject({ outcome: 'complete', collapsed: false, rows: 12 })
    expect(full.metrics).not.toHaveProperty('scanned')
  })

  it('gap == scan bound serves; gap == scan bound + 1 is gap-too-large before any change row is read', async () => {
    const { from, head } = await churn(['s0', 's1'], 2)
    const gap = head - from
    const atBound = await traced(job({ mode: 'delta', from, collapse: { scanBound: gap } }))
    expect(atBound.error).toBeUndefined()
    expect(atBound.metrics).toMatchObject({ outcome: 'complete', gap, collapsed: true })
    // The canary: the same probe sees the change-log read of a served delta.
    expect(readsChangeLog(atBound.seen)).toBe(true)
    const over = await traced(job({ mode: 'delta', from, collapse: { scanBound: gap - 1 } }))
    expect(over.error).toMatchObject({ reason: 'gap-too-large' })
    expect(over.lines).toEqual([])
    expect(readsChangeLog(over.seen)).toBe(false)
    expect(over.metrics).toMatchObject({ outcome: 'gap-too-large', gap, collapsed: true, rows: 0 })
  })

  it('the scan bound replaces the gap cutoff: a gap past the cutoff is served collapsed', async () => {
    const { from, head } = await churn(['s0', 's1'], 2)
    const served = await traced(
      job({ mode: 'delta', from, gapCutoff: 1, collapse: { scanBound: head - from } }),
    )
    expect(served.error).toBeUndefined()
    expect(served.metrics).toMatchObject({ outcome: 'complete', collapsed: true })
  })
})

describe(`the collapsed delta's statements [${ENGINE}]`, () => {
  const RECORDS = ['s0', 's1', 's2']
  /** Three sessions, each changed `size` times after `from`: the changes per record grow. */
  const pin: StatementPin<World & { from: number }> = {
    name: 'worker collapsed session delta',
    sizes: [2, 60],
    async setup(size) {
      const world = await openWorld()
      for (const id of RECORDS) await world.sessions.upsertSession(fixtureWriteScope(), session(id))
      await world.sync.appendChanges(
        [{ entity: 'session', entityId: 'before', op: 'upsert', payload: '{}' }],
        1,
      )
      const from = await world.sync.maxChangeSeq()
      for (let round = 0; round < size; round += 1)
        await world.sync.appendChanges(
          RECORDS.map((id) => ({ entity: 'session', entityId: id, op: 'upsert', payload: '{}' })),
          1,
        )
      return { ...world, from }
    },
    target: (world) => world.probeTarget,
    count: async (_world, run) => await countJob(run),
    run: async (world) =>
      await drain(
        world,
        job({ mode: 'delta', from: world.from, pageRows: 10_000, collapse: { scanBound: 1e6 } }),
      ),
    check(result) {
      expect(changesOf(result as Line[], 'feedDelta')).toHaveLength(RECORDS.length)
    },
    teardown: async (world) => await world.close(),
  }

  it('do not grow with the changes per record', async () => {
    await expectConstantStatements(pin, COLLAPSED_DELTA_STATEMENTS)
  })
})

/** The uncollapsed delta's five, plus the names read and the rows read by seq. */
const COLLAPSED_DELTA_STATEMENTS = 6

/**
 * POD-7981 criterion 8 — THE BENCH, on whichever engine the lane runs: 200,000 changes over
 * 5,000 records, served uncollapsed and collapsed over the same range at the production page
 * size. Reports rows sent, bytes, time to first byte, total time and peak memory for each, cold
 * (first job after seeding) and warm. Off unless `PODIUM_COLLAPSE_BENCH=1`; it asserts only that
 * the collapsed answer sends at most one row per record.
 */
describe.runIf(process.env.PODIUM_COLLAPSE_BENCH === '1')(`collapse bench [${ENGINE}]`, () => {
  const CHANGES = Number(process.env.PODIUM_COLLAPSE_BENCH_CHANGES ?? 200_000)
  const RECORDS = 5_000

  it(`${CHANGES} changes over ${RECORDS} records`, async () => {
    const w = await openWorld()
    try {
      const ids = Array.from({ length: RECORDS }, (_, i) => `s${i}`)
      for (const id of ids) await w.sessions.upsertSession(fixtureWriteScope(), session(id))
      await w.sync.appendChanges(
        [{ entity: 'session', entityId: 'before', op: 'upsert', payload: '{}' }],
        1,
      )
      const from = await w.sync.maxChangeSeq()
      // A realistic row: a session value of about 1.5 KB.
      const payload = JSON.stringify({ title: 'x'.repeat(1_400), n: 0 })
      const batch: { entity: 'session'; entityId: string; op: 'upsert'; payload: string }[] = []
      for (let i = 0; i < CHANGES; i += 1) {
        batch.push({ entity: 'session', entityId: ids[i % RECORDS]!, op: 'upsert', payload })
        if (batch.length === 1_000) await w.sync.appendChanges(batch.splice(0), 1)
      }
      if (batch.length > 0) await w.sync.appendChanges(batch.splice(0), 1)
      const head = await w.sync.maxChangeSeq()
      const index = process.env.PODIUM_COLLAPSE_BENCH_NO_INDEX === '1' ? 'none' : 'changes_names'
      await w.queries.createOrJoinTransaction(async () => {
        // The arm without the covering index (POD-7980's 20,000 figure): drop it.
        if (index === 'none') await w.queries.rootDb.run(sql.raw('DROP INDEX changes_names'))
        await w.queries.rootDb.run(sql.raw('ANALYZE'))
      })
      const measure = async (label: string, extra: Partial<SyncJob>) => {
        const started = performance.now()
        let firstByteMs: number | undefined
        let bytes = 0
        let metrics: BootstrapMetrics | undefined
        let rss = process.memoryUsage().rss
        for await (const chunk of produceBootstrap(
          w.location,
          job({ mode: 'delta', from, deadlineMs: Date.now() + 600_000, ...extra }),
          new AbortController().signal,
          () => {},
          (value) => {
            metrics = value
          },
        )) {
          firstByteMs ??= performance.now() - started
          bytes += chunk.byteLength
          rss = Math.max(rss, process.memoryUsage().rss)
        }
        const row = {
          engine: ENGINE,
          index,
          label,
          gap: head - from,
          rows: metrics?.rows,
          scanned: metrics?.scanned,
          bytes,
          firstByteMs: Math.round(firstByteMs ?? 0),
          totalMs: Math.round(performance.now() - started),
          peakRssMb: Math.round(Math.max(rss, metrics?.peakProcessRss ?? 0) / 1e6),
          heapAfterMb: Math.round(process.memoryUsage().heapUsed / 1e6),
        }
        console.log(`COLLAPSE-BENCH ${JSON.stringify(row)}`)
        return row
      }
      const collapse = { collapse: { scanBound: 1_000_000 } }
      await measure('collapsed cold', collapse)
      const collapsed = await measure('collapsed warm', collapse)
      await measure('uncollapsed cold', {})
      await measure('uncollapsed warm', {})
      expect(collapsed.rows).toBeLessThanOrEqual(RECORDS)
    } finally {
      await w.close()
    }
  }, 1_800_000)
})
