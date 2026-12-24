/**
 * THE WORKSPACE PURGE (POD-8495), on the run's engine: the store shard runs this file on SQLite,
 * the `server-store-pg` leg on Postgres.
 *
 * Two workspaces on one database, `ws_a` and `ws_b`, each holding the same ids and natural keys
 * (the isolation test's seeds, `test-support/workspace-seeds/`). The purge of `ws_a` must leave
 * no row of it in any table that carries `workspace_id` but the tombstone's, its files until the
 * file job, and every row and file of `ws_b` as it was.
 */
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { S3BlobStorage } from '@podium/blob-store/s3'
import { S3Fake } from '@podium/blob-store/s3-fake'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { type SQL, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { PodiumPlugin } from '../../plugins'
import type { SessionStore, StoreDatabase } from '../../store'
import { WorkspaceSuspendedError } from '../../store/executor/errors'
import { UploadChargeStatements } from '../../store/upload-charges'
import {
  PURGE_BATCH,
  PURGE_KEEP,
  PURGED_APART,
  PURGED_INSTALL,
  purgeList,
} from '../../store/workspace-purge'
import { runJobNow } from '../../test-support/jobs'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { countStatements } from '../../test-support/statement-count'
import { storeSql } from '../../test-support/store-sql'
import * as conversations from '../../test-support/workspace-seeds/conversations'
import * as events from '../../test-support/workspace-seeds/events'
import * as issues from '../../test-support/workspace-seeds/issues'
import * as messages from '../../test-support/workspace-seeds/messages'
import * as people from '../../test-support/workspace-seeds/people'
import * as remaining from '../../test-support/workspace-seeds/remaining'
import * as sessions from '../../test-support/workspace-seeds/sessions'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { bindFileJobStorage } from '../files/job-storage'
import { createJobKinds, type JobKinds } from '../jobs/kinds'
import {
  bindWorkspacePurge,
  defineWorkspacePurgeJobs,
  runWorkspacePurge,
  runWorkspacePurgeBlobs,
} from './purge-job'

const engine = testStoreEngine()
const A = asWorkspaceId('ws_a')
const B = asWorkspaceId('ws_b')
const DAY_MS = 86_400_000
const DELAY_DAYS = 14

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

/** A whole store seen as a seed's slice, as the isolation test hands it. */
function asSlice<T>(store: SessionStore): T {
  const view = Object.create(store) as Record<string, unknown>
  view.engine = storeSql(store).engine
  view.all = async (statement: SQL) => await storeSql(store).all(statement)
  view.run = async (statement: SQL) => {
    await storeSql(store).run(statement)
  }
  return view as T
}

/** The seed groups, each on databases of its own (two groups share ids). */
const SEEDS: Record<
  string,
  {
    readonly prepare?: (store: SessionStore) => Promise<void>
    readonly seed: (store: SessionStore, tag: 'a' | 'b') => Promise<unknown>
  }
> = {
  sessions: { seed: (store, tag) => sessions.seed(store, tag) },
  issues: { seed: (store, tag) => issues.seed(store, tag) },
  messages: { seed: (store, tag) => messages.seed(asSlice(store), tag) },
  people: { seed: (store, tag) => people.seed(asSlice(store), tag) },
  events: { seed: (store, tag) => events.seed(asSlice(store), tag) },
  remaining: {
    prepare: (store) => store.personMemory.ensureSearch(),
    seed: (store, tag) => remaining.seed(store, tag),
  },
  conversations: {
    prepare: (store) => store.conversations.ensureFts(true),
    seed: (store, tag) => conversations.seed(asSlice(store), tag),
  },
}

interface Opened {
  readonly a: SessionStore
  readonly b: SessionStore
  readonly database: StoreDatabase
  readonly kinds: JobKinds
  readonly files: BlobStorage
  readonly hooked: WorkspaceId[]
}

/** Two workspaces seeded by `groups`, the purge's parts bound, files in both. */
async function openSeeded(
  groups: keyof typeof SEEDS | readonly (keyof typeof SEEDS)[] | undefined,
  plugins: PodiumPlugin[] = [],
  files: BlobStorage = new MemoryBlobStorage(),
  fill?: (a: SessionStore, b: SessionStore) => Promise<void>,
): Promise<Opened> {
  const [a, b] = await openWorkspaceStores(['ws_a', 'ws_b'], { path: ':memory:' })
  opened.push(a)
  const database = a.database
  for (const group of groups === undefined ? [] : typeof groups === 'string' ? [groups] : groups) {
    const { prepare, seed } = SEEDS[group] as (typeof SEEDS)[string]
    await prepare?.(a)
    await prepare?.(b)
    await seed(a, 'a')
    await seed(b, 'b')
  }
  await fill?.(a, b)
  // Production captures every write from the end of the boot: so does the purge's store here.
  await database.attachChangeLog()
  const kinds = createJobKinds()
  defineWorkspacePurgeJobs(kinds, { env: { PODIUM_BLOB_DELETE_DELAY_DAYS: String(DELAY_DAYS) } })
  bindFileJobStorage(database, files, {
    runWriter: (run: () => Promise<unknown>) => run(),
  } as never)
  const hooked: WorkspaceId[] = []
  bindWorkspacePurge(database, {
    plugins: [
      {
        name: 'recording',
        onWorkspacePurged: async (id) => {
          hooked.push(id)
        },
      },
      ...plugins,
    ],
  })
  for (const [id, store] of [
    [A, files.forWorkspace(A)],
    [B, files.forWorkspace(B)],
  ] as const) {
    for (const key of [
      'artifacts/i1/a1/index.html',
      'transcripts/m/s1.jsonl',
      'pending-uploads/u1',
      // A long tool output's body part (POD-9059).
      `chat-bodies/s1/${'a'.repeat(64)}/0`,
    ])
      await store.put(blobKey(key), new TextEncoder().encode(`${id} ${key}`))
  }
  return { a, b, database, kinds, files, hooked }
}

/** The purge row the deletion request scheduled, due now. */
async function scheduleDeletion(database: StoreDatabase, id: WorkspaceId): Promise<string> {
  await database.workspaceLifecycle.scheduleDeletion(id, { by: 'test', graceMs: 0 })
  const [job] = await database.jobs.ofKind(id, 'workspace.purge')
  if (!job) throw new Error('no purge row was scheduled')
  return job.key
}

/** Run the purge row of `id` until it is gone. */
async function purge(opened: Opened, id: WorkspaceId, key: string) {
  const results = []
  for (let i = 0; i < 5; i++) {
    if ((await opened.database.jobs.get(id, 'workspace.purge', key)) === undefined) break
    results.push(
      await runJobNow(opened.database, opened.kinds, {
        kind: 'workspace.purge',
        workspace: id,
        key,
      }),
    )
  }
  return results
}

/** Run the file job of `id` until its row is gone. */
async function purgeBlobs(opened: Opened, id: WorkspaceId): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if ((await opened.database.jobs.get('', 'workspace.purge-blobs', id)) === undefined) return
    await runJobNow(opened.database, opened.kinds, { kind: 'workspace.purge-blobs', key: id })
  }
  throw new Error('the file job did not finish')
}

/** Every table of this database with a `workspace_id` column. */
async function tablesWithWorkspaceColumn(store: SessionStore): Promise<string[]> {
  const rows = await storeSql(store).all<{ name: string }>(
    engine === 'pg'
      ? sql`SELECT table_name AS name FROM information_schema.columns
          WHERE table_schema = current_schema() AND column_name = 'workspace_id'`
      : sql`SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) c
          WHERE m.type = 'table' AND c.name = 'workspace_id'`,
  )
  return [...new Set(rows.map((row) => row.name))].sort()
}

/**
 * THE TABLES THE PURGE EMPTIES, generated from the manifest (the purge list, the tables it
 * handles apart, the install tables) and, on Postgres, `transcript_text`, which only that engine
 * has: those of them this database holds.
 */
async function purgedTables(store: SessionStore): Promise<string[]> {
  const present = new Set(await tablesWithWorkspaceColumn(store))
  return [
    ...purgeList(),
    ...PURGED_APART.keys(),
    ...PURGED_INSTALL,
    ...(engine === 'pg' ? ['transcript_text'] : []),
  ].filter((table) => present.has(table))
}

/** `id`'s row count in each of `tables`, only the tables that hold some. */
async function countsOf(
  store: SessionStore,
  tables: readonly string[],
  id: WorkspaceId,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const table of tables) {
    const [row] = await storeSql(store).all<{ n: number | string }>(
      sql`SELECT count(*) AS n FROM ${sql.identifier(table)} WHERE workspace_id = ${id}`,
    )
    const n = Number(row?.n ?? 0)
    if (n > 0) out[table] = n
  }
  return out
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${v}n` : v)) ?? 'undefined'

/** Every row of `id` in every table with a workspace column, as sorted text, by table. */
async function rowsOf(store: SessionStore, id: WorkspaceId): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const table of await tablesWithWorkspaceColumn(store)) {
    out[table] = (
      await storeSql(store).all(
        sql`SELECT * FROM ${sql.identifier(table)} WHERE workspace_id = ${id}`,
      )
    )
      .map(canonical)
      .sort()
  }
  return out
}

/** Every key of `id`'s files. */
async function blobKeysOf(files: BlobStorage, id: WorkspaceId): Promise<string[]> {
  const keys: string[] = []
  for await (const entry of files.forWorkspace(id).list()) keys.push(entry.key)
  return keys
}

async function eventsOf(store: SessionStore, id: WorkspaceId) {
  return await storeSql(store).all<{ event: string; detail: string | null }>(
    sql`SELECT event, detail FROM workspace_lifecycle_events WHERE workspace_id = ${id} ORDER BY at, event`,
  )
}

/**
 * A purge run killed in a batch: once `kill` says so of a batch's deleted count and its number,
 * the batch throws before it commits, as a process that dies there would leave the data.
 * Nothing of the run carries on but what it committed.
 */
async function killedRun(
  database: StoreDatabase,
  key: string,
  kill: (deleted: unknown, batch: number) => boolean,
): Promise<void> {
  const job = await database.jobs.get(A, 'workspace.purge', key)
  let done = 0
  await expect(
    runWorkspacePurge({
      kind: 'workspace.purge',
      key,
      workspaceId: A,
      store: undefined,
      database,
      services: undefined,
      machineQueries: undefined,
      identity: undefined,
      payload: JSON.parse(job?.payloadJson ?? '{}'),
      attempt: 1,
      maxItems: 1,
      signal: new AbortController().signal,
      checkpoint: async (write) => {
        const deleted = await write()
        if (kill(deleted, ++done)) throw new Error('killed')
        return deleted
      },
      commit: async () => {
        throw new Error('the killed run never reaches its end')
      },
    }),
  ).rejects.toThrow('killed')
}

/** The tables that held rows of `ws_a` before its purge, over every group. */
const heldBefore = new Set<string>()

describe('workspace.purge', () => {
  for (const group of Object.keys(SEEDS)) {
    it(`purge leaves no row of the workspace in any table, and B unchanged (${group})`, async () => {
      const seeded = await openSeeded(group)
      const { b, database, files } = seeded
      const tables = await purgedTables(b)
      const before = await countsOf(b, tables, A)
      for (const table of Object.keys(before)) heldBefore.add(table)
      expect(Object.keys(before).length).toBeGreaterThan(3)
      const untouched = canonical(await rowsOf(b, B))
      const blobsOfB = await blobKeysOf(files, B)
      const key = await scheduleDeletion(database, A)

      const started = Date.now()
      await purge(seeded, A, key)

      // Not one row of A is left in any table the purge empties.
      expect(await countsOf(b, tables, A)).toEqual({})
      // B's rows and files are as they were, byte for byte.
      expect(canonical(await rowsOf(b, B))).toBe(untouched)
      expect(await blobKeysOf(files, B)).toEqual(blobsOfB)
      // No capture row and no change of the purge is left.
      expect(await storeSql(b).all(sql`SELECT id FROM sync_capture`)).toEqual([])
      // The tombstone: deleted_at, the deleting suspension, the history.
      const state = await database.workspaceLifecycle.stateOf(A)
      expect(state.deletedAt).not.toBeNull()
      expect(state.level).toBe('deleting')
      expect(await database.workspaceLifecycle.admission(A)).toEqual({
        refused: 'workspace_deleted',
      })
      expect(await database.workspaceLifecycle.admission(B)).toBe(true)
      const events = await eventsOf(b, A)
      expect(events.map((e) => e.event)).toEqual(
        expect.arrayContaining(['deletion scheduled', 'purge started', 'purge finished']),
      )
      // The detail of `purge finished`: the per-table counts.
      const finished = JSON.parse(
        events.find((e) => e.event === 'purge finished')?.detail ?? '{}',
      ) as { deleted: Record<string, number> }
      for (const [table, n] of Object.entries(before)) {
        if (table === 'jobs') continue // the purge's own row is not counted
        expect(finished.deleted[table], table).toBe(n)
      }
      // The plugin hook ran, once.
      expect(seeded.hooked).toEqual([A])
      // The file job is due one retention window after the purge.
      const blobJob = await database.jobs.get('', 'workspace.purge-blobs', A)
      expect(blobJob?.dueAt).toBeGreaterThanOrEqual(started + DELAY_DAYS * DAY_MS)
      expect(blobJob?.dueAt).toBeLessThanOrEqual(Date.now() + DELAY_DAYS * DAY_MS)
    })
  }

  it('deletes workspace_upload_charges rows of the purged workspace, and only those', async () => {
    const seeded = await openSeeded(undefined, [], new MemoryBlobStorage(), async (a) => {
      const charges = new UploadChargeStatements(a.database.queries.db)
      const all = { after: undefined, through: undefined, before: 0 }
      await charges.reconcile(A, 0, {
        ...all,
        entries: [
          { key: blobKey('artifacts/a/measured-1'), size: 11 },
          { key: blobKey('artifacts/a/measured-2'), size: 22 },
        ],
      })
      await charges.reserve(A, blobKey('artifacts/a/reserved'), 1, 5)
      const entries = [{ key: blobKey('artifacts/b/measured'), size: 33 }]
      await charges.reconcile(B, 0, { ...all, entries })
    })
    const { b, database } = seeded
    const chargesOf = async (id: WorkspaceId) =>
      await storeSql(b).all(
        sql`SELECT workspace_id, storage_key, kind, generation, bytes FROM workspace_upload_charges WHERE workspace_id = ${id} ORDER BY storage_key, kind, generation`,
      )
    const beforeA = await chargesOf(A)
    const beforeB = await chargesOf(B)
    expect(beforeA).toHaveLength(3)
    expect(beforeB).toHaveLength(1)
    const key = await scheduleDeletion(database, A)
    await purge(seeded, A, key)
    expect(await chargesOf(A)).toEqual([])
    expect(await chargesOf(B)).toEqual(beforeB)
    const events = await eventsOf(b, A)
    const finished = JSON.parse(
      events.find((e) => e.event === 'purge finished')?.detail ?? '{}',
    ) as { deleted: Record<string, number> }
    expect(finished.deleted.workspace_upload_charges).toBe(beforeA.length)
  })

  it('the seeds fill most tables the purge empties', () => {
    // Runs after the groups above. What no seed fills is emptied all the same; this only
    // keeps the evidence honest about how much of the list held rows.
    expect(heldBefore.size).toBeGreaterThan(60)
  })

  it.each([
    'active',
    'scheduled',
    'purging',
    'cancelled',
    'unprovisioned',
  ] as const)('drops a blob purge for an unpurged workspace (%s) without deleting files', async (state) => {
    const { b, database, kinds, files } = await openSeeded(undefined)
    const id = state === 'unprovisioned' ? asWorkspaceId('ws_unknown') : A
    if (state === 'unprovisioned') {
      await files.forWorkspace(id).put(blobKey('artifacts/kept'), new Uint8Array([1]))
    } else if (state !== 'active') {
      const key = await scheduleDeletion(database, id)
      if (state === 'purging') await database.workspaceLifecycle.startPurge(id, key)
      if (state === 'cancelled') await database.workspaceLifecycle.cancelDeletion(id, 'test')
    }
    const before = await database.workspaceLifecycle.stateOf(id)
    expect(before.deletedAt).toBeNull()
    const blobs = await blobKeysOf(files, id)
    const blobsOfB = await blobKeysOf(files, B)
    expect(blobs.length).toBeGreaterThan(0)
    const events = await eventsOf(b, id)
    await database.jobs.schedule({
      workspace: '',
      kind: 'workspace.purge-blobs',
      key: id,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({ workspaceId: id }),
    })

    const result = await runJobNow(database, kinds, { kind: 'workspace.purge-blobs', key: id })

    expect(await blobKeysOf(files, id)).toEqual(blobs)
    expect(await blobKeysOf(files, B)).toEqual(blobsOfB)
    expect(result?.outcome).toBe('dropped')
    expect(await database.jobs.get('', 'workspace.purge-blobs', id)).toBeUndefined()
    expect(await database.workspaceLifecycle.stateOf(id)).toEqual(before)
    expect(await eventsOf(b, id)).toEqual(events)
  })

  it.each([5, 200])('a refused blob purge reads once with %i retained objects', async (size) => {
    const { b, database, files } = await openSeeded(undefined)
    // Four seeded objects (openSeeded), then more up to `size`.
    for (let i = 4; i < size; i++) {
      await files.forWorkspace(A).put(blobKey(`artifacts/kept-${i}`), new Uint8Array([1]))
    }
    const unexpected = async () => {
      throw new Error('a refused blob purge must not write')
    }
    const tally = await countStatements(b, () =>
      runWorkspacePurgeBlobs({
        kind: 'workspace.purge-blobs',
        key: A,
        workspaceId: undefined,
        store: undefined,
        database,
        services: undefined,
        machineQueries: undefined,
        identity: undefined,
        payload: { workspaceId: A },
        attempt: 1,
        maxItems: 500,
        signal: new AbortController().signal,
        checkpoint: unexpected,
        commit: unexpected,
      }),
    )
    expect(tally.result).toBe('drop')
    expect(tally.statements).toBe(1)
    expect(await blobKeysOf(files, A)).toHaveLength(size)
  })

  it('blobs outlive the purge until the delay, then the file job deletes them', async () => {
    const seeded = await openSeeded(undefined)
    const { b, database, files } = seeded
    const blobsOfA = await blobKeysOf(files, A)
    const blobsOfB = await blobKeysOf(files, B)
    expect(blobsOfA).toHaveLength(4)
    await purge(seeded, A, await scheduleDeletion(database, A))
    // The bytes are the only restore copy: still there after the purge.
    expect(await blobKeysOf(files, A)).toEqual(blobsOfA)
    const [row] = await storeSql(b).all<{ blobs_removed_at: number | null }>(
      sql`SELECT blobs_removed_at FROM workspace_state WHERE workspace_id = ${A}`,
    )
    expect(row?.blobs_removed_at).toBeNull()
    await purgeBlobs(seeded, A)
    expect(await blobKeysOf(files, A)).toEqual([])
    expect(await blobKeysOf(files, B)).toEqual(blobsOfB)
    const [after] = await storeSql(b).all<{ blobs_removed_at: number | string | null }>(
      sql`SELECT blobs_removed_at FROM workspace_state WHERE workspace_id = ${A}`,
    )
    expect(after?.blobs_removed_at).not.toBeNull()
    expect((await eventsOf(b, A)).map((e) => e.event)).toContain('blobs removed')
  })

  it('on S3, the file job leaves no object and no open multipart upload under the prefix', async () => {
    const fake = new S3Fake({ maxPageSize: 2 })
    const endpoint = fake.start()
    try {
      const files = new S3BlobStorage({
        endpoint,
        bucket: fake.bucket,
        region: 'auto',
        accessKeyId: 'test-access-key',
        secretAccessKey: 'test-secret-key',
      })
      const seeded = await openSeeded(undefined, [], files)
      // An upload a crashed writer left open, in each workspace.
      for (const id of [A, B]) {
        fake.uploads.set(`open-${id}`, {
          name: `${id}/f/big`,
          contentType: undefined,
          parts: new Map(),
        })
      }
      const under = (id: WorkspaceId) => fake.names().filter((name) => name.startsWith(`${id}/`))
      const ofB = under(B)
      expect(under(A)).toHaveLength(4)
      await purge(seeded, A, await scheduleDeletion(seeded.database, A))
      await purgeBlobs(seeded, A)
      expect(under(A)).toEqual([])
      expect([...fake.uploads.values()].map((upload) => upload.name)).toEqual([`${B}/f/big`])
      expect(under(B)).toEqual(ofB)
    } finally {
      await fake.stop()
    }
  })

  it('after the purge no request is admitted to the workspace, before the file job runs', async () => {
    const seeded = await openSeeded(undefined)
    const { database, files } = seeded
    await purge(seeded, A, await scheduleDeletion(database, A))
    // The files are still stored, and nothing serves them: every route of a workspace is
    // behind its admission (server.ts `workspaceExists`), refused for the deleted id.
    expect(await blobKeysOf(files, A)).toHaveLength(4)
    expect(await database.workspaceLifecycle.admission(A)).toEqual({ refused: 'workspace_deleted' })
    // The store of a deleted workspace is not loaded again either.
    await expect(database.workspaceLifecycle.provision(A)).rejects.toMatchObject({
      code: 'workspace_deleted',
    })
  })

  it('a purge run after deleted_at is set finishes without error', async () => {
    const seeded = await openSeeded(undefined)
    const { database } = seeded
    const key = await scheduleDeletion(database, A)
    await purge(seeded, A, key)
    // A crash after the last transaction committed but before the row was finished: the row
    // is back, and its run finishes at once.
    await database.jobs.schedule({
      workspace: A,
      kind: 'workspace.purge',
      key,
      lane: 'worker',
      dueAt: 0,
      payloadJson: JSON.stringify({ dueAt: 0 }),
    })
    const [result] = await purge(seeded, A, key)
    expect(result?.outcome).toBe('done')
    expect(await database.jobs.get(A, 'workspace.purge', key)).toBeUndefined()
    expect(seeded.hooked).toEqual([A])
  })

  it('a killed purge resumes from the data and finishes', async () => {
    const seeded = await openSeeded('issues')
    const { b, database } = seeded
    const tables = await purgedTables(b)
    const key = await scheduleDeletion(database, A)
    // The first run dies after a few batches: no row of its own, nothing in memory carries on.
    await killedRun(database, key, (_deleted, batch) => batch > 5)
    const between = await countsOf(b, tables, A)
    expect(Object.keys(between).length).toBeGreaterThan(0)
    expect((await database.workspaceLifecycle.stateOf(A)).level).toBe('deleting')
    // The next run resumes: purge started is not written twice.
    await purge(seeded, A, key)
    expect(await countsOf(b, tables, A)).toEqual({})
    const events = await eventsOf(b, A)
    expect(events.filter((e) => e.event === 'purge started')).toHaveLength(1)
    const finished = JSON.parse(events.find((e) => e.event === 'purge finished')?.detail ?? '{}')
    expect(finished.resumed).toBe(true)
  })

  it('a throwing plugin hook leaves the job retrying, and it finishes once the hook does', async () => {
    let fail = true
    const seeded = await openSeeded(undefined, [
      {
        name: 'platform',
        onWorkspacePurged: async () => {
          if (fail) throw new Error('the platform is down')
        },
      } as unknown as PodiumPlugin,
    ])
    const { database } = seeded
    const key = await scheduleDeletion(database, A)
    const first = await runJobNow(database, seeded.kinds, {
      kind: 'workspace.purge',
      workspace: A,
      key,
    })
    expect(first?.outcome).toBe('failed')
    const row = await database.jobs.get(A, 'workspace.purge', key)
    expect(row).toBeDefined()
    expect(row?.parkedAt ?? null).toBeNull()
    expect((await database.workspaceLifecycle.stateOf(A)).deletedAt).toBeNull()
    fail = false
    await purge(seeded, A, key)
    expect(await database.jobs.get(A, 'workspace.purge', key)).toBeUndefined()
    expect((await database.workspaceLifecycle.stateOf(A)).deletedAt).not.toBeNull()
  })

  it('the vault step runs under level deleting: a plain write is refused, the system write deletes', async () => {
    const seeded = await openSeeded('people')
    const { a, b, database } = seeded
    const vaultRows = async (id: WorkspaceId) =>
      await countsOf(b, ['vault_key', 'credential_secrets', 'workspace_secrets'], id)
    expect(Object.keys(await vaultRows(A)).length).toBeGreaterThan(0)
    const key = await scheduleDeletion(database, A)
    expect(await database.workspaceLifecycle.startPurge(A, key)).toBe('started')
    // At level deleting a plain write of A is refused, the vault's own delete path included.
    await expect(
      a.transact(
        async () => await storeSql(a).run(sql`DELETE FROM vault_key WHERE workspace_id = ${A}`),
      ),
    ).rejects.toBeInstanceOf(WorkspaceSuspendedError)
    // The purge's system write passes it: the run, at level deleting, empties the vault.
    await purge(seeded, A, key)
    expect(await vaultRows(A)).toEqual({})
    expect(Object.keys(await vaultRows(B)).length).toBeGreaterThan(0)
  })

  it('a deleted id is never provisioned again', async () => {
    const seeded = await openSeeded(undefined)
    const { database } = seeded
    await purge(seeded, A, await scheduleDeletion(database, A))
    await expect(database.workspaceLifecycle.provision(A)).rejects.toMatchObject({
      code: 'workspace_deleted',
    })
    await expect(database.provisionWorkspace(A)).rejects.toMatchObject({
      code: 'workspace_deleted',
    })
    // B provisions as it always did (idempotent).
    await database.workspaceLifecycle.provision(B)
  })
})

describe('workspace.purge at size', () => {
  const ROWS = 200_000
  it(`purges ${ROWS} rows in bounded batches, and resumes after a killed run`, async () => {
    const fill = async (store: SessionStore, id: WorkspaceId, rows: number) =>
      await storeSql(store).run(
        engine === 'pg'
          ? sql`INSERT INTO recap_watermarks (workspace_id, reader, session_id, watermark, updated_at)
              SELECT ${id}, 'reader', 's' || i, 'w', '2026-11-17T10:00:00.000Z'
              FROM generate_series(1, ${rows}) AS i`
          : sql`INSERT INTO recap_watermarks (workspace_id, reader, session_id, watermark, updated_at)
              WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
              SELECT ${id}, 'reader', 's' || i, 'w', '2026-11-17T10:00:00.000Z' FROM n`,
      )
    const seeded = await openSeeded(undefined, [], undefined, async (a, b) => {
      await fill(a, A, ROWS)
      await fill(b, B, 1_000)
    })
    const { b, database } = seeded
    const table = ['recap_watermarks']
    expect(await countsOf(b, table, A)).toEqual({ recap_watermarks: ROWS })
    const key = await scheduleDeletion(database, A)
    // Killed in the 11th full batch of 5,000: 50,000 rows gone, the rest stay.
    const started = performance.now()
    let full = 0
    await killedRun(database, key, (deleted) => deleted === PURGE_BATCH && ++full > 10)
    const left = (await countsOf(b, table, A)).recap_watermarks ?? 0
    expect(left).toBe(ROWS - 10 * PURGE_BATCH)
    await purge(seeded, A, key)
    const ms = Math.round(performance.now() - started)
    expect(await countsOf(b, table, A)).toEqual({})
    expect(await countsOf(b, table, B)).toEqual({ recap_watermarks: 1_000 })
    const finished = JSON.parse(
      (await eventsOf(b, A)).find((e) => e.event === 'purge finished')?.detail ?? '{}',
    )
    expect(finished.resumed).toBe(true)
    expect(finished.deleted.recap_watermarks).toBe(left)
    console.log(`workspace purge: ${ROWS} rows on ${engine}, killed once and resumed: ${ms} ms`)
  }, 300_000)
})

describe('workspace.purge on SQLite search', () => {
  it.skipIf(engine === 'pg')(
    "a search for words only A's transcripts and memory facts hold finds nothing after the purge",
    async () => {
      const seeded = await openSeeded(['remaining', 'conversations'])
      const { b, database } = seeded
      const transcriptMatches = async (phrase: string) =>
        Number(
          (
            await storeSql(b).all<{ n: number }>(
              sql`SELECT count(*) AS n FROM transcript_fts WHERE transcript_fts MATCH ${phrase}`,
            )
          )[0]?.n ?? 0,
        )
      const factMatches = async (phrase: string) =>
        Number(
          (
            await storeSql(b).all<{ n: number }>(
              sql`SELECT count(*) AS n FROM memory_facts_search WHERE memory_facts_search MATCH ${phrase}`,
            )
          )[0]?.n ?? 0,
        )
      expect(await transcriptMatches('"shared a one"')).toBeGreaterThan(0)
      expect(await transcriptMatches('"shared b one"')).toBeGreaterThan(0)
      expect(await factMatches('"a fact"')).toBeGreaterThan(0)
      await purge(seeded, A, await scheduleDeletion(database, A))
      expect(await transcriptMatches('"shared a one"')).toBe(0)
      expect(await factMatches('"a fact"')).toBe(0)
      // B's transcripts are still found.
      expect(await transcriptMatches('"shared b one"')).toBeGreaterThan(0)
    },
  )
})

describe('the purge list', () => {
  it('names every table with a workspace_id column, or keeps it with a reason', async () => {
    const seeded = await openSeeded('conversations')
    const listed = new Set([
      ...purgeList(),
      ...PURGED_APART.keys(),
      ...PURGED_INSTALL,
      ...PURGE_KEEP.keys(),
      ...(engine === 'pg' ? ['transcript_text'] : []),
    ])
    expect(
      (await tablesWithWorkspaceColumn(seeded.b)).filter((table) => !listed.has(table)),
    ).toEqual([])
  })
})
