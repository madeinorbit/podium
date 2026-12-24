/**
 * THE WORKSPACE PACKAGE, END TO END (POD-9039; docs/design/workspace-package.md).
 *
 * The store shard runs this file on SQLite (SQLite to SQLite); the `server-store-pg` leg runs it
 * with Postgres there too, and then every source and target pair of engines is covered:
 * SQLite→SQLite, SQLite→Postgres, Postgres→SQLite and Postgres→Postgres.
 *
 *   - ROUND TRIP: every table the package carries is filled (`workspace-package-fill.ts`, which
 *     fails by name on a table it cannot fill), with files of every class, one of them larger
 *     than a part; exported, imported, exported again from the target: every table's rows and
 *     digest equal, auto-numbered ids shifted with every column naming them, every file equal.
 *   - ISOLATION: two workspaces of the same ids imported into one database stay apart.
 *   - FEED: the import has a feed of its own, its change log empty: a client app's position in
 *     the source feed is a position in a feed this server does not have, so it loads from the
 *     start (the feed's identity check, `gateway/feed-serving.ts`, `sync/routes.ts`).
 *   - REAL ROWS: a sealed secret opens with the handed key and a wrong key is refused; a memory
 *     fact is found by its word; a waiting message and a due automation are handed on by the
 *     background worker's jobs the import scheduled.
 *   - KILLED IMPORTS: ten kills at random parts that resume to equal digests, ten that abort to
 *     no row of the workspace in any table and no file.
 *   - ANOTHER ID (POD-9145): a self-hosted source imported as a hosted id, its agent credential,
 *     fingerprint key, session tool token key and upload key re-sealed: on the target a pairing
 *     code mints, the credential opens, a new session's tool token works; none opens under the
 *     source's id. Every sealed column the generator fills is re-sealed and checked opened; a
 *     value that opens under neither id is refused, naming its table and never the value.
 *   - REFUSALS: wrong schema level, bad part digest, missing part, an existing workspace: each
 *     refused with its reason, nothing written.
 */

import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asIssueId,
  asSessionId,
  asThreadId,
  asUserId,
  asWorkspaceId,
  type CredentialTypeId,
  parseConcertmasterEntryRowId,
  parseMessageRecordRowId,
  type WorkspaceId,
} from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { openWithDataKey, parseEnvelope, serverSecretBinding } from '@podium/runtime/vault-envelope'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApiServices } from '../../api-services'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { type MessageRow, SessionStore } from '../../store'
import { newCredentialId } from '../../store/credentials'
import { RUNTIME_EVENT_LOG_KIND } from '../../store/events'
import type { WorkspaceQueries } from '../../store/executor/sync-drizzle'
import { PACKAGE_PAGE, tablePlan, WorkspacePackageStatements } from '../../store/workspace-package'
import { runJobNow } from '../../test-support/jobs'
import {
  clonePgTestDatabase,
  closeBeforeDrop,
  type TestStoreEngine,
  testStoreEngine,
} from '../../test-support/pg-test-database'
import { useRealMigrationChain } from '../../test-support/pre-migrated-store'
import { seedMessage } from '../../test-support/seed-message'
import { storeSql } from '../../test-support/store-sql'
import { countRows, fillEveryTable, syntheticRows } from '../../test-support/workspace-package-fill'
import * as events from '../../test-support/workspace-seeds/events'
import { insertCredentialWithSecret, withSecret } from '../credentials/vault'
import { jobKinds } from '../jobs/kinds'
import { loadServerJobKinds } from '../jobs/server-kinds'
import { mailHarness } from '../messages/characterization-support'
import { ReactionPayload } from '../reactions/define'
import { SessionToolTokens } from '../sessions/session-tool-tokens'
import { DirectoryPackage } from './directory'
import { exportWorkspace } from './exporter'
import { encodeRow, type PackageManifest, WorkspacePackageRefusal } from './format'
import { abortImport, INSERT_BATCH, importPackage, readManifest } from './importer'
import { MemoryPackage } from './package-io'
import { SEALED_COLUMNS, storedSealedDigest } from './sealed'
import { AUTOINC_REFERENCES, AUTOINC_TABLES, RESET_COLUMNS } from './tables'

const engine = testStoreEngine()
// The Postgres leg refuses a SQLite store; this file's pairs need both engines, so its SQLite
// stores boot through the real migration chain there.
if (engine === 'pg') useRealMigrationChain()
const ENGINES: readonly TestStoreEngine[] = engine === 'pg' ? ['sqlite', 'pg'] : ['sqlite']
const PAIRS = ENGINES.flatMap((from) => ENGINES.map((to) => [from, to] as const))

/** A small part size, so a package has many parts and a file spans several. */
const PART = 4096

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0).reverse()) await store.close()
})

/** A store on `on`, booting `workspace`. */
async function openStore(on: TestStoreEngine, workspace: string): Promise<SessionStore> {
  const clone = on === 'pg' ? await clonePgTestDatabase() : undefined
  const store = await SessionStore.open(clone?.url ?? ':memory:', undefined, {
    changeCapture: 'whenLogAttaches',
    workspace: asWorkspaceId(workspace),
    ...(clone === undefined ? {} : { poolSize: 3 }),
  })
  if (clone !== undefined) closeBeforeDrop(clone.name, async () => await store.close())
  opened.push(store)
  return store
}

const FILES: Readonly<Record<string, Uint8Array>> = {
  'artifacts/i1/a1/index.html': new TextEncoder().encode('<p>artifact</p>'),
  'artifacts/.uploads/u1/0': new TextEncoder().encode('upload in progress'),
  'pending-uploads/p1': new Uint8Array(0),
  'machine-command-files/c1/out.txt': new TextEncoder().encode('command output'),
  // A quiet session's packed conversation items (POD-9058).
  'chat/s1/-3-0123456789abcdef': new Uint8Array([40, 181, 47, 253, 0, 1, 2, 3]),
  // Several parts long, not a multiple of the part size.
  'transcripts/m1/s1.jsonl': new Uint8Array(PART * 3 + 17).map((_, i) => (i * 7) % 251),
}

async function putFiles(files: BlobStorage, id: WorkspaceId): Promise<void> {
  for (const [key, bytes] of Object.entries(FILES)) {
    await files.forWorkspace(id).put(blobKey(key), bytes)
  }
}

async function filesOf(files: BlobStorage, id: WorkspaceId): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const store = files.forWorkspace(id)
  for await (const entry of store.list()) {
    const got = await store.get(entry.key)
    out[entry.key] = Buffer.from(await new Response(got?.body).arrayBuffer()).toString('hex')
  }
  return out
}

/** Suspend `id` (so it can be exported) and export it. */
async function exportOf(
  store: SessionStore,
  id: WorkspaceId,
  files: BlobStorage,
  options: { readonly partBytes?: number } = {},
): Promise<{ pkg: MemoryPackage; manifest: PackageManifest; digest: string }> {
  // The workspace's store (its vault) is opened before the suspension, which refuses its boot.
  const workspace = await store.database.workspace(id)
  await store.database.workspaceLifecycle.suspend(id, {
    kind: 'billing',
    level: 'suspended',
    reason: 'export',
    by: 'test',
  })
  const pkg = new MemoryPackage()
  const result = await exportWorkspace({
    database: store.database,
    workspaceId: id,
    files: files.forWorkspace(id),
    vault: workspace.vault,
    writer: pkg,
    partBytes: options.partBytes ?? PART,
  })
  return { pkg, manifest: result.manifest, digest: result.digest }
}

/** Tables whose rows the import changes on purpose: shifted ids, reset derived columns. */
const CHANGED = new Set<string>([
  ...AUTOINC_TABLES,
  ...AUTOINC_REFERENCES.map((ref) => ref.table),
  ...Object.keys(RESET_COLUMNS),
])

/** Every table of `target` as `source` had it; changed tables by count. */
function expectSameRows(source: PackageManifest, target: PackageManifest): void {
  const byName = new Map(target.tables.map((table) => [table.name, table]))
  const differing: string[] = []
  for (const table of source.tables) {
    const got = byName.get(table.name)
    if (got?.rows !== table.rows)
      differing.push(`${table.name}: ${got?.rows} of ${table.rows} rows`)
    else if (!CHANGED.has(table.name) && got.digest !== table.digest) {
      differing.push(`${table.name}: digest`)
    }
  }
  expect(differing).toEqual([])
}

/** Every table with a workspace column in this database. */
async function tablesWithWorkspaceColumn(
  store: SessionStore,
  on: TestStoreEngine,
): Promise<string[]> {
  const rows = await storeSql(store, on).all<{ name: string }>(
    on === 'pg'
      ? sql`SELECT DISTINCT table_name AS name FROM information_schema.columns
          WHERE table_schema = current_schema() AND column_name = 'workspace_id'`
      : sql`SELECT DISTINCT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) c
          WHERE m.type = 'table' AND c.name = 'workspace_id'`,
  )
  return rows.map((row) => row.name).sort()
}

/** The tables holding rows of `id`, with their counts; the lifecycle history is kept on purpose. */
async function rowsLeft(store: SessionStore, on: TestStoreEngine, id: string) {
  const out: Record<string, number> = {}
  for (const table of await tablesWithWorkspaceColumn(store, on)) {
    if (table === 'workspace_lifecycle_events') continue
    const [row] = await storeSql(store, on).all<{ n: number | string }>(countRows(table, id))
    const n = Number(row?.n ?? 0)
    if (n > 0) out[table] = n
  }
  return out
}

/** A filled source of `id` on `on`, with files. */
async function filledSource(on: TestStoreEngine, id: string, tag = 'a') {
  const store = await openStore(on, id)
  const filled = await fillEveryTable(store, { tag })
  expect(Object.fromEntries(filled.failed)).toEqual({})
  const files = new MemoryBlobStorage()
  await putFiles(files, asWorkspaceId(id))
  return { store, files, filled }
}

describe('workspace package round trip', () => {
  it('leaves file parts at the source for a move with the same manifest as a standalone export', async () => {
    const workspaceId = asWorkspaceId('ws_src')
    const store = await openStore(engine, workspaceId)
    const files = new MemoryBlobStorage()
    await putFiles(files, workspaceId)
    const whole = await exportOf(store, workspaceId, files)
    const writer = Object.assign(new MemoryPackage(), { fileParts: 'source' as const })
    const move = await exportWorkspace({
      database: store.database,
      workspaceId,
      files: files.forWorkspace(workspaceId),
      vault: store.vault,
      writer,
      partBytes: PART,
      packageId: whole.manifest.packageId,
      now: () => Date.parse(whole.manifest.createdAt),
    })
    expect(move.digest).toBe(whole.digest)
    expect(writer.manifest).toEqual(whole.pkg.manifest)
    for (const part of move.manifest.parts) {
      expect(whole.pkg.parts.has(part.index)).toBe(true)
      if (part.kind === 'file') expect(writer.parts.has(part.index)).toBe(false)
      else expect(writer.parts.get(part.index)).toEqual(whole.pkg.parts.get(part.index))
    }
  })

  for (const [from, to] of PAIRS) {
    it(`carries every table and file, ${from} → ${to}`, async () => {
      const ws = asWorkspaceId('ws_src')
      const source = await filledSource(from, ws)
      // THE GENERATOR: every exported table holds rows, or this names it.
      const exported = await exportOf(source.store, ws, source.files)
      expect(exported.manifest.tables.filter((t) => t.rows === 0).map((t) => t.name)).toEqual([])
      expect(exported.manifest.parts.length).toBeGreaterThan(10)

      const target = await openStore(to, 'ws_boot')
      const files = new MemoryBlobStorage()
      const progress: string[] = []
      const result = await importPackage({
        database: target.database,
        reader: exported.pkg,
        files: files.forWorkspace(ws),
        vaultKey: (await source.store.database.workspace(ws)).vault.exportDataKey(),
        progress: (p) => progress.push(p.phase),
      })
      expect(result.finished).toBe(true)
      expect(new Set(progress)).toEqual(new Set(['check', 'parts', 'finish', 'done']))
      expect((await target.database.workspaceLifecycle.stateOf(ws)).level).toBe('none')

      // The target, exported again, holds what the source held.
      const again = await exportOf(target, ws, files)
      expectSameRows(exported.manifest, again.manifest)
      expect(again.manifest.files).toEqual(exported.manifest.files)
      expect(await filesOf(files, ws)).toEqual(await filesOf(source.files, ws))
      // Every column naming an auto-numbered id names an id the target holds.
      const sqlOf = storeSql(target, to)
      for (const ref of AUTOINC_REFERENCES) {
        if (ref.where !== undefined) continue
        const dangling = await sqlOf.all(
          sql`SELECT r.${sql.identifier(ref.column)} AS v FROM ${sql.identifier(ref.table)} r
            WHERE r.workspace_id = ${ws} AND r.${sql.identifier(ref.column)} IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM ${sql.identifier(ref.of)} o
              WHERE o.workspace_id = ${ws} AND o.id = r.${sql.identifier(ref.column)})`,
        )
        expect(dangling, `${ref.table}.${ref.column}`).toEqual([])
      }
      // The derived transcript cursor restarts, for the indexer to rebuild the search from.
      const [cursor] = await sqlOf.all<{ n: number | string }>(
        sql`SELECT max(indexed_bytes) AS n FROM conversation_segments WHERE workspace_id = ${ws}`,
      )
      expect(Number(cursor?.n)).toBe(0)
      // The jobs the rows imply are there, due now.
      expect(result.jobs['housekeeping.queued-messages-expiry']).toBeGreaterThan(0)
      // A session with item rows has its pack job again (POD-9058); its packs came as rows and files.
      expect(result.jobs['chat.pack']).toBeGreaterThan(0)
      expect(again.manifest.files).toMatchObject({ 'chat-pack': { files: 1 } })
    })
  }

  it('keeps two workspaces of the same ids apart in one database', async () => {
    const target = await openStore(engine, 'ws_boot')
    const sources = []
    for (const [id, tag] of [
      ['ws_one', 'one'],
      ['ws_two', 'two'],
    ] as const) {
      const source = await filledSource(engine, id, tag)
      const vaultKey = (
        await source.store.database.workspace(asWorkspaceId(id))
      ).vault.exportDataKey()
      const exported = await exportOf(source.store, asWorkspaceId(id), source.files)
      sources.push({ id: asWorkspaceId(id), exported, vaultKey })
    }
    const files = new MemoryBlobStorage()
    for (const { id, exported, vaultKey } of sources) {
      await importPackage({
        database: target.database,
        reader: exported.pkg,
        files: files.forWorkspace(id),
        vaultKey,
        check: 'sizes',
      })
    }
    const [one, two] = sources as [(typeof sources)[number], (typeof sources)[number]]
    const againOne = await exportOf(target, one.id, files)
    const againTwo = await exportOf(target, two.id, files)
    expectSameRows(one.exported.manifest, againOne.manifest)
    expectSameRows(two.exported.manifest, againTwo.manifest)
    // Different content, so equal digests above are each workspace's own.
    const digests = (m: PackageManifest) => m.tables.map((t) => t.digest).join()
    expect(digests(againOne.manifest)).not.toBe(digests(againTwo.manifest))
  })

  // POD-9044: the page read an int key as text and ordered by that text (1, 10, 100, …) while it
  // sought on the number, so a table longer than one page carried rows twice and lost one.
  it('carries a table of auto-numbered rows longer than a page once each, in number order', async () => {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    // Ids 1 … 900, below the fill's own, so they cross from one digit to three: text order is
    // not number order.
    const total = PACKAGE_PAGE + 400
    const payload = engine === 'pg' ? sql`CAST('{}' AS json)` : sql`'{}'`
    const run = storeSql(source.store, engine)
    await run.transaction(async () => {
      await run.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${total})
        INSERT INTO podium_events (workspace_id, id, ts, kind, subject, payload)
        SELECT ${ws}, i, '2026-12-01T00:00:00.000Z', 'test.page', 'subject', ${payload} FROM n`)
      await run.run(sql`DELETE FROM sync_capture`)
    })
    const [held] = await run.all<{ n: number | string }>(countRows('podium_events', ws))
    expect(Number(held?.n)).toBeGreaterThan(total)

    const exported = await exportOf(source.store, ws, source.files)
    const entry = exported.manifest.tables.find((t) => t.name === 'podium_events')
    expect(entry?.rows).toBe(Number(held?.n))
    const ids: number[] = []
    for (const part of exported.manifest.parts) {
      if (part.kind !== 'rows') continue
      for (const line of new TextDecoder().decode(exported.pkg.parts.get(part.index)).split('\n')) {
        if (!line.startsWith('["r","podium_events"')) continue
        ids.push(Number((JSON.parse(line) as [string, string, unknown[]])[2][0]))
      }
    }
    expect(ids).toHaveLength(Number(held?.n))
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)

    const target = await openStore(engine, 'ws_boot')
    await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: new MemoryBlobStorage().forWorkspace(ws),
      vaultKey: (await source.store.database.workspace(ws)).vault.exportDataKey(),
      check: 'sizes',
    })
    const [landed] = await storeSql(target, engine).all<{ n: number | string }>(
      countRows('podium_events', ws),
    )
    expect(Number(landed?.n)).toBe(Number(held?.n))
  })

  it('gives the import a feed of its own with an empty change log', async () => {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    const sourceFeed = await source.store.database.readWorkspaceFeedIdentity(ws)
    const exported = await exportOf(source.store, ws, source.files)
    expect(exported.manifest.source).toEqual(sourceFeed)
    const target = await openStore(engine, 'ws_boot')
    await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: new MemoryBlobStorage().forWorkspace(ws),
      vaultKey: (await source.store.database.workspace(ws)).vault.exportDataKey(),
    })
    const feed = await target.database.readWorkspaceFeedIdentity(ws)
    expect(feed).not.toBeNull()
    // A cursor of the source feed names another feed: the feed check sends it to the start.
    expect(feed?.feedId).not.toBe(sourceFeed?.feedId)
    expect(feed?.epoch).not.toBe(sourceFeed?.epoch)
    const [changes] = await storeSql(target, engine).all<{ n: number | string }>(
      countRows('changes', ws),
    )
    expect(Number(changes?.n)).toBe(0)
  })
})

describe('workspace package: a stored transcript-reset row (POD-9055)', () => {
  it('carries the row as it is and the target reads on past it', async () => {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    const subject = 'session-with-a-retired-reset'
    const runtime = (seq: number, body: Record<string, unknown>) =>
      source.store.events.appendEvent({
        ts: `2026-11-17T11:0${seq}:00.000Z`,
        kind: RUNTIME_EVENT_LOG_KIND,
        subject,
        payload: {
          ...body,
          at: `2026-11-17T11:0${seq}:00.000Z`,
          provenance: 'live',
          observerGeneration: 1,
          turnEpoch: 1,
          cursor: { segmentId: 'retired-segment', components: { seq } },
        },
      })
    // The arm is gone from the wire; installs keep such rows (no server migration deletes them).
    await runtime(1, {
      t: 'transcript-reset',
      items: [{ id: 'history', role: 'assistant', text: 'history' }],
    })
    await runtime(2, {
      t: 'item',
      item: { kind: 'complete', item: { id: 'after', role: 'assistant', text: 'after' } },
    })
    const exported = await exportOf(source.store, ws, source.files)
    const target = await openStore(engine, 'ws_boot')
    const files = new MemoryBlobStorage()
    const result = await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: files.forWorkspace(ws),
      vaultKey: (await source.store.database.workspace(ws)).vault.exportDataKey(),
    })
    expect(result.finished).toBe(true)
    expectSameRows(exported.manifest, (await exportOf(target, ws, files)).manifest)
    const imported = await target.database.workspace(ws)
    const ids = (list: readonly RuntimeEvent[]) =>
      list.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'complete' ? [event.item.item.id] : [],
      )
    expect(ids(await imported.events.listRuntimeEvents(asSessionId(subject)))).toEqual(['after'])
    // The copy into `chat_items` (POD-9054) reads both rows by their stored shape: the retired
    // reset's items as a reset's, the item as an item.
    const copied = await imported.events.runtimeItemEvents(
      asSessionId(subject),
      0,
      Number.MAX_SAFE_INTEGER,
      10,
    )
    expect(copied.map((row) => [row.reset, row.items.map((item) => item.id)])).toEqual([
      [true, ['history']],
      [false, ['after']],
    ])
  })
})

describe('workspace package: the reactions the export fenced', () => {
  it('owes each one again, keyed and named as the reaction keys and names its record', async () => {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    const run = storeSql(source.store, engine)
    const first = async (table: string) => {
      const [row] = await run.all<{ id: string | number }>(
        sql`SELECT MIN(id) AS id FROM ${sql.raw(table)} WHERE workspace_id = ${ws}`,
      )
      if (row?.id == null) throw new Error(`the fill left ${table} empty`)
      return row.id
    }
    const session = String(await first('sessions'))
    const message = String(await first('messages'))
    const entry = String(await first('concertmaster_entries'))
    // Row states a reaction owed work for when the export suspended the workspace; written as a
    // fixture, the capture rows their triggers leave discarded in the same transaction.
    await run.transaction(async () => {
      const on = sql`workspace_id = ${ws}`
      await run.run(
        sql`UPDATE sessions SET status = 'exited', concertmaster = ${true} WHERE ${on} AND id = ${session}`,
      )
      await run.run(sql`UPDATE locks SET holder_session_id = ${session} WHERE ${on}`)
      await run.run(sql`UPDATE pending_interactions SET status = 'asked', session_id = ${session}
        WHERE ${on} AND id = ${await first('pending_interactions')}`)
      // Keyed by (user, harness, machine): every row of the fill is the one session's.
      await run.run(
        sql`UPDATE native_login_attempts SET state = 'running', session_id = ${session} WHERE ${on}`,
      )
      await run.run(sql`INSERT INTO podium_events (workspace_id, ts, kind, subject, payload)
        VALUES (${ws}, '2026-12-01T00:00:00.000Z', 'session.phase_sample', ${session},
          ${engine === 'pg' ? sql`CAST('{"phase":"working"}' AS json)` : sql`'{"phase":"working"}'`})`)
      await run.run(sql`UPDATE messages SET delivery_status = 'confirmed', from_kind = 'operator',
        to_kind = 'session', to_id = ${session}, actor_kind = 'user', actor_id = 'user:zed',
        on_behalf_of = NULL WHERE ${on} AND id = ${message}`)
      await run.run(
        sql`UPDATE concertmaster_entries SET kind = 'ask', status = 'open' WHERE ${on} AND id = ${entry}`,
      )
      await run.run(sql`DELETE FROM sync_capture`)
    })
    const exported = await exportOf(source.store, ws, source.files)
    const target = await openStore(engine, 'ws_boot')
    await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: new MemoryBlobStorage().forWorkspace(ws),
      vaultKey: (await source.store.database.workspace(ws)).vault.exportDataKey(),
    })
    const jobs = await storeSql(target, engine).all<{
      kind: string
      job_key: string
      payload: string
    }>(sql`SELECT kind, job_key, CAST(payload_json AS TEXT) AS payload FROM jobs
      WHERE workspace_id = ${ws} AND kind LIKE 'reaction.%'`)
    const keysOf = (kind: string) =>
      jobs
        .filter((job) => job.kind === kind)
        .map((job) => {
          const payload = ReactionPayload.parse(JSON.parse(job.payload))
          expect(payload.recordId).toBe(job.job_key)
          return job.job_key
        })
    for (const kind of [
      'reaction.locks.release-for-ended-session',
      'reaction.interactions.close-for-ended-session',
      'reaction.sessions.activity-close-for-ended-session',
      'reaction.credentials.terminal-exited',
    ]) {
      expect(keysOf(kind), kind).toContain(session)
    }
    const delivered = keysOf('reaction.concertmaster.record-delivered').map(parseMessageRecordRowId)
    expect(delivered).toContainEqual({
      sessionId: session,
      senderUserId: 'user:zed',
      messageId: message,
    })
    const asks = keysOf('reaction.concertmaster.ask-attention').map(parseConcertmasterEntryRowId)
    expect(asks.map((ask) => ask.entryId)).toContain(entry)
  })
})

describe('workspace package on real rows', () => {
  it('opens the vault with the handed key, finds a word, and hands on mail and an automation', async () => {
    const ws = asWorkspaceId('ws_real')
    const files = new MemoryBlobStorage()
    const source = await openStore(engine, ws)
    await copyMembers(source, SELF_HOSTED_WORKSPACE_ID, ws)
    // A sealed secret, under the workspace's vault data key.
    await source.secrets.set(
      'integrations.linearApiKey',
      'lin_api_secret_value',
      '2026-12-01T00:00:00.000Z',
    )
    // A memory fact with a word to find.
    const owner = asUserId('user:zed')
    await source.personMemory.write(async () => {
      await source.personMemory.insertFact({
        id: 'fact-zanzibar',
        ownerUserId: owner,
        scope: 'user',
        botId: '',
        tier: 'profile',
        text: 'zed travels to zanzibar every spring',
        normalized: 'zed travels to zanzibar every spring',
        saidByPerson: true,
        learnedBySessionId: asSessionId('s-mem'),
        learnedByName: 'Concertmaster',
        createdAt: '2026-11-17T09:00:00.000Z',
        halfLifeMs: null,
        reinforcedAtMs: Date.parse('2026-11-17T09:00:00.000Z'),
        fadesAtMs: null,
        pinned: false,
      })
    })
    // A waiting message to an issue, and a due automation.
    const mail = await mailHarness({ store: source, omitSpawnOnWake: true })
    const issue = await mail.createIssue({ title: 'Mail target' })
    const issueId = asIssueId(issue.id)
    await seedMessage(source.messages, waitingMessage('m-moved', issueId))
    const admin = await source.users.earliestAdmin()
    if (!admin) throw new Error('the self-hosted image seeds an administrator')
    // Written as a fixture: the capture row its trigger leaves is discarded in its transaction.
    await storeSql(source, engine).transaction(async () => {
      await source.automations.insert(events.scope, {
        ...events.automation('a', 1),
        ownerUserId: asUserId(admin.id),
        createdByOnBehalfOf: asUserId(admin.id),
        nextRunAt: '2026-01-01T00:00:00.000Z',
      })
      await storeSql(source, engine).run(sql`DELETE FROM sync_capture`)
    })
    await putFiles(files, ws)
    const exported = await exportOf(source, ws, files)
    expect(exported.manifest.vaultCheck).not.toBeNull()
    const key = source.vault.exportDataKey()
    expect(key).not.toBeNull()

    // A wrong key is refused before anything is written.
    const target = await openStore(engine, 'ws_boot')
    const targetFiles = new MemoryBlobStorage()
    await expect(
      importPackage({
        database: target.database,
        reader: exported.pkg,
        files: targetFiles.forWorkspace(ws),
        vaultKey: randomBytes(32),
      }),
    ).rejects.toMatchObject({ code: 'vault-key' })
    expect((await target.database.workspaceLifecycle.stateOf(ws)).exists).toBe(false)

    const result = await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: targetFiles.forWorkspace(ws),
      vaultKey: key,
    })
    expect(result.jobs['messages.deliver']).toBe(1)
    expect(result.jobs['housekeeping.automation-fires']).toBe(1)
    const moved = await target.database.workspace(ws)

    // The vault opens with the key the target stored.
    expect(await moved.secrets.get('integrations.linearApiKey')).toBe('lin_api_secret_value')

    // The word is found.
    await moved.personMemory.ensureSearch()
    const found = await moved.personMemory.recall({
      owner,
      scopes: [{ scope: 'user', botId: '' }],
      query: 'zanzibar',
      match: 'fts',
      all: true,
      nowMs: Date.now(),
      limit: 5,
    })
    expect(found.map((fact) => fact.id)).toEqual(['fact-zanzibar'])

    // The background worker hands the waiting message to its recipient.
    await loadServerJobKinds()
    const delivery = await mailHarness({ store: moved, omitSpawnOnWake: true })
    delivery.put({ sessionId: asSessionId('taker'), issueId, status: 'live', phase: 'idle' })
    delivery.transport.queued = true
    const delivered = await runJobNow(target.database, jobKinds, {
      kind: 'messages.deliver',
      workspace: ws,
      key: `issue:${issueId}`,
      services: async () => ({ messages: delivery.svc }) as unknown as ApiServices,
    })
    expect(delivered?.outcome).toBe('done')
    expect(
      delivery.pushes.map((push) => (push as { sourceMessageId?: string }).sourceMessageId),
    ).toEqual(['m-moved'])

    // And the due automation to the automations service.
    const fired: unknown[] = []
    await runJobNow(target.database, jobKinds, {
      kind: 'housekeeping.automation-fires',
      workspace: ws,
      key: events.auto(1),
      services: async () =>
        ({
          automations: {
            applyObservedOccurrence: async (occurrence: unknown) => {
              fired.push(occurrence)
            },
          },
        }) as unknown as ApiServices,
    })
    expect(fired).toMatchObject([
      { automationId: events.auto(1), nextRunAt: '2026-01-01T00:00:00.000Z' },
    ])
  })
})

describe('a move to another workspace id re-seals every sealed value (POD-9145)', () => {
  it('opens the credential, the pairing key, the tool token and upload keys on the target', async () => {
    // A self-hosted source (`local`), imported as a hosted id, as the move to the hosted service.
    const source = await openStore(engine, SELF_HOSTED_WORKSPACE_ID)
    const admin = await source.users.earliestAdmin()
    if (!admin) throw new Error('the self-hosted image seeds an administrator')
    const credentialId = newCredentialId()
    await insertCredentialWithSecret(
      { credentials: source.credentials, vault: source.vault },
      {
        id: credentialId,
        ownerUserId: asUserId(admin.id),
        label: 'agent login',
        type: 'anthropic.api-key' as CredentialTypeId,
      },
      'sk-ant-FAKE-moved-login',
    )
    const fingerprintKey = await source.secrets.fingerprintKey()
    const uploadKey = await source.secrets.machineUploadTokenKey()
    const [sourceCode] = await source.machinePairingCodes.prepareCodes(['PAIR-0001'])
    const running = asSessionId('s-running')
    const runningToken = await new SessionToolTokens(source).tokenFor(running)

    const files = new MemoryBlobStorage()
    const exported = await exportOf(source, SELF_HOSTED_WORKSPACE_ID, files)
    const dataKey = source.vault.exportDataKey()
    if (dataKey === null) throw new Error('the source has no vault key')

    const ws = asWorkspaceId('ws_moved')
    const target = await openStore(engine, 'ws_boot')
    const result = await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: new MemoryBlobStorage().forWorkspace(ws),
      vaultKey: dataKey,
      workspaceId: ws,
      accounts: () => null,
    })
    expect(result.finished).toBe(true)
    expect(result.sealed.workspace_secrets).toBeGreaterThanOrEqual(3)
    expect(result.sealed.credential_secrets).toBe(1)
    const moved = await target.database.workspace(ws)

    // A pairing code mints, its hash the source's: the fingerprint key opened and is the same.
    expect((await moved.secrets.fingerprintKey()).equals(fingerprintKey)).toBe(true)
    const [code] = await moved.machinePairingCodes.prepareCodes(['PAIR-0001'])
    expect(code?.codeHash).toBe(sourceCode?.codeHash)
    expect(
      await moved.machinePairingCodes.issue('PAIR-0002', '{}', Date.now(), Date.now() + 60_000),
    ).toBe(true)
    // The agent credential opens.
    const opened = await withSecret(
      { credentials: moved.credentials, vault: moved.vault },
      credentialId,
      async (secret) => secret.toString('utf8'),
    )
    expect(opened).toBe('sk-ant-FAKE-moved-login')
    // A running session's tool token is the same, and a new session's token works.
    const tokens = new SessionToolTokens(moved)
    expect(await tokens.tokenFor(running)).toBe(runningToken)
    const fresh = asSessionId('s-new-on-target')
    const freshToken = await tokens.tokenFor(fresh)
    expect(await tokens.sessionOf(freshToken)).toBe(fresh)
    expect(await tokens.sessionOf(runningToken)).toBe(running)
    // The machine upload token key.
    expect((await moved.secrets.machineUploadTokenKey()).equals(uploadKey)).toBe(true)

    // None of them opens under the source's id any more.
    const secrets = await storeSql(target, engine).all<{ key: string; value: string }>(
      sql`SELECT key, value FROM workspace_secrets WHERE workspace_id = ${ws}`,
    )
    expect(secrets.length).toBeGreaterThanOrEqual(3)
    for (const row of secrets) {
      const sealed = parseEnvelope(row.value)
      if (sealed === undefined) throw new Error(`${row.key} is not sealed`)
      const bound = serverSecretBinding(row.key)
      expect(() =>
        openWithDataKey(dataKey, { ...bound, workspaceId: SELF_HOSTED_WORKSPACE_ID }, sealed),
      ).toThrow()
      openWithDataKey(dataKey, { ...bound, workspaceId: ws }, sealed).fill(0)
    }
    const [credential] = await storeSql(target, engine).all<{
      ciphertext: string
      nonce: string
      key_id: string
    }>(sql`SELECT ciphertext, nonce, key_id FROM credential_secrets WHERE workspace_id = ${ws}`)
    if (credential === undefined) throw new Error('the credential secret did not move')
    const sealedCredential = {
      ciphertext: Buffer.from(credential.ciphertext, 'base64'),
      nonce: Buffer.from(credential.nonce, 'base64'),
      keyId: credential.key_id,
    }
    const binding = { credentialId, type: 'anthropic.api-key', version: 1 }
    expect(() =>
      openWithDataKey(
        dataKey,
        { ...binding, workspaceId: SELF_HOSTED_WORKSPACE_ID },
        sealedCredential,
      ),
    ).toThrow()
  })

  it('re-seals every sealed column the generator fills, and checks each opened', async () => {
    const from = asWorkspaceId('ws_src')
    const source = await filledSource(engine, from)
    const exported = await exportOf(source.store, from, source.files)
    const dataKey = (await source.store.database.workspace(from)).vault.exportDataKey()
    const ws = asWorkspaceId('ws_other_id')
    const target = await openStore(engine, 'ws_boot')
    const files = new MemoryBlobStorage()
    const result = await importPackage({
      database: target.database,
      reader: exported.pkg,
      files: files.forWorkspace(ws),
      vaultKey: dataKey,
      workspaceId: ws,
    })
    for (const table of Object.keys(SEALED_COLUMNS)) {
      expect(result.sealed[table], table).toBeGreaterThan(0)
    }
    // Every other table equal; the sealed ones by count (their bytes are sealed anew).
    const again = await exportOf(target, ws, files)
    const unsealed = (m: PackageManifest) => ({
      ...m,
      tables: m.tables.map((t) => (t.name in SEALED_COLUMNS ? { ...t, digest: '' } : t)),
    })
    expectSameRows(unsealed(exported.manifest), unsealed(again.manifest))
    // Each stored value opens under the target's id and under no other.
    await target.database.readWorkspaceConsistently(ws, async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      const types = new Map<string, string>()
      for (const row of await statements.page('credentials', undefined))
        types.set(String(row.id), String(row.type))
      for (const table of Object.keys(SEALED_COLUMNS)) {
        const columns = tablePlan(table).columns
        for (const row of await statements.page(table, undefined)) {
          const values = encodeRow(table, columns, row)
          const context = (id: string) => ({
            dataKey,
            digestKey: null,
            source: from,
            target: id,
            lookups: { credentialType: (c: string) => types.get(c) },
          })
          expect(storedSealedDigest(table, values, context(ws))).toBeDefined()
          expect(() => storedSealedDigest(table, values, context(from))).toThrow(
            WorkspacePackageRefusal,
          )
        }
      }
    })
  })

  it('refuses a sealed value that opens under neither id, naming its table, never the value', async () => {
    const from = asWorkspaceId('ws_src')
    const source = await filledSource(engine, from)
    const exported = await exportOf(source.store, from, source.files)
    const dataKey = (await source.store.database.workspace(from)).vault.exportDataKey()
    const target = await openStore(engine, 'ws_boot')
    // As if sealed under a third workspace's id: the manifest names another source.
    const manifest = JSON.parse(
      new TextDecoder().decode(await exported.pkg.readManifest()),
    ) as PackageManifest
    const forged = new MemoryPackage()
    for (const [index, bytes] of exported.pkg.parts) forged.parts.set(index, bytes)
    await forged.writeManifest(
      new TextEncoder().encode(JSON.stringify({ ...manifest, workspaceId: 'ws_third' })),
    )
    const refused = importPackage({
      database: target.database,
      reader: forged,
      files: new MemoryBlobStorage().forWorkspace(asWorkspaceId('ws_fourth')),
      vaultKey: dataKey,
      workspaceId: asWorkspaceId('ws_fourth'),
    })
    await expect(refused).rejects.toMatchObject({ code: 'sealed' })
    await expect(refused).rejects.toThrow(
      /workspace_secrets\.value|credential_secrets|chatgpt_sign_in_attempts/,
    )
    await expect(refused).rejects.not.toThrow(/secret-workspace_secrets/)
  })
})

/**
 * The members of `from` made members of `to` too: the test image seeds the self-hosted
 * workspace's people (an administrator the mail service needs), with logins on every database
 * made from the image, so an import of `to` finds them on its target.
 */
async function copyMembers(store: SessionStore, from: WorkspaceId, to: WorkspaceId) {
  const run = storeSql(store, engine)
  await run.transaction(async () => {
    for (const table of ['users', 'identity_membership']) {
      const columns = sql.join(
        tablePlan(table).columns.map((column) => sql.identifier(column.name)),
        sql`, `,
      )
      await run.run(
        sql`INSERT INTO ${sql.identifier(table)} (workspace_id, ${columns})
          SELECT ${to}, ${columns} FROM ${sql.identifier(table)} WHERE workspace_id = ${from}`,
      )
    }
    await run.run(sql`DELETE FROM sync_capture`)
  })
}

function waitingMessage(id: string, toId: ReturnType<typeof asIssueId>): MessageRow {
  return {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'system',
    fromName: 'workspace-package-test',
    fromSession: null,
    fromIssue: null,
    toKind: 'issue',
    toId,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: id,
    expiresAt: null,
    createdAt: '2026-11-17T09:00:00.000Z',
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
    factKey: null,
    factTarget: null,
    expectsResponse: false,
  }
}

/** A small deterministic random sequence (a linear congruential generator). */
function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

describe('a killed import', () => {
  it('resumes ten times at a random part to the same rows, and aborts ten times to nothing', async () => {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    const vaultKey = (await source.store.database.workspace(ws)).vault.exportDataKey()
    const exported = await exportOf(source.store, ws, source.files)
    // The parts an import step starts at: a rows part, or a file's first part.
    const steps = exported.manifest.parts
      .filter((part) => part.kind === 'rows' || part.offset === 0)
      .map((part) => part.index)
    expect(steps.length).toBeGreaterThan(10)
    const next = random(9039)
    // The abort rounds share one target (an abort frees the id); each resume round has its own.
    const shared = await openStore(engine, 'ws_boot')
    for (let round = 0; round < 20; round++) {
      const target = round % 2 === 0 ? await openStore(engine, 'ws_boot') : shared
      const files = new MemoryBlobStorage()
      const at = steps[Math.floor(next() * steps.length)]
      const where = next() < 0.5 ? 'inPart' : 'afterPart'
      await expect(
        importPackage({
          database: target.database,
          reader: exported.pkg,
          files: files.forWorkspace(ws),
          vaultKey,
          check: 'sizes',
          hooks: {
            [where]: (index: number) => {
              if (index === at) throw new Error('killed')
            },
          },
        }),
      ).rejects.toThrow('killed')
      if (round % 2 === 0) {
        // RESUME: the same package carries on where the progress row says.
        await importPackage({
          database: target.database,
          reader: exported.pkg,
          files: files.forWorkspace(ws),
          vaultKey,
          check: 'sizes',
        })
        const again = await exportOf(target, ws, files)
        expectSameRows(exported.manifest, again.manifest)
        expect(await filesOf(files, ws)).toEqual(await filesOf(source.files, ws))
        opened.splice(opened.indexOf(target), 1)
        await target.close()
      } else {
        // ABORT: no row of the workspace in any table, no file.
        expect(
          await abortImport({
            database: target.database,
            workspaceId: ws,
            files: files.forWorkspace(ws),
          }),
        ).toBe(true)
        expect(await rowsLeft(target, engine, ws)).toEqual({})
        expect(await filesOf(files, ws)).toEqual({})
        expect((await target.database.workspaceLifecycle.stateOf(ws)).exists).toBe(false)
      }
    }
  })
})

describe('files are stored several at a time', () => {
  it('overlaps the puts, and a refused one leaves none running', async () => {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    const vaultKey = (await source.store.database.workspace(ws)).vault.exportDataKey()
    const exported = await exportOf(source.store, ws, source.files)
    const slowed = (failAt?: number) => {
      const store = new MemoryBlobStorage().forWorkspace(ws)
      const seen = { running: 0, most: 0, puts: 0 }
      const files = new Proxy(store, {
        get(target, name) {
          if (name !== 'put') {
            const value = Reflect.get(target, name)
            return typeof value === 'function' ? value.bind(target) : value
          }
          return async (...args: Parameters<typeof store.put>) => {
            const turn = ++seen.puts
            seen.most = Math.max(seen.most, ++seen.running)
            try {
              await new Promise((resolve) => setTimeout(resolve, 20))
              if (turn === failAt) throw new Error('storage is away')
              return await target.put(...args)
            } finally {
              seen.running--
            }
          }
        },
      })
      return { files, seen }
    }
    const run = async (files: ReturnType<typeof slowed>['files']) =>
      await importPackage({
        database: (await openStore(engine, 'ws_boot')).database,
        reader: exported.pkg,
        files,
        vaultKey,
        check: 'sizes',
      })
    const whole = slowed()
    await run(whole.files)
    expect(whole.seen.most).toBeGreaterThan(1)
    expect(whole.seen.most).toBeLessThanOrEqual(16)
    const broken = slowed(2)
    await expect(run(broken.files)).rejects.toThrow('storage is away')
    expect(broken.seen.running).toBe(0)
  })
})

describe('a refused import writes nothing', () => {
  async function refused(
    change: (pkg: MemoryPackage, manifest: PackageManifest) => Promise<void>,
    code: WorkspacePackageRefusal['code'],
    words: RegExp,
    into?: SessionStore,
  ) {
    const ws = asWorkspaceId('ws_src')
    const source = await filledSource(engine, ws)
    const vaultKey = (await source.store.database.workspace(ws)).vault.exportDataKey()
    const exported = await exportOf(source.store, ws, source.files)
    await change(exported.pkg, exported.manifest)
    const target = into ?? (await openStore(engine, 'ws_boot'))
    const before = into === undefined ? undefined : await rowsLeft(target, engine, ws)
    const files = new MemoryBlobStorage()
    const error = await importPackage({
      database: (into ?? target).database,
      reader: exported.pkg,
      files: files.forWorkspace(ws),
      vaultKey,
    }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(WorkspacePackageRefusal)
    expect((error as WorkspacePackageRefusal).code).toBe(code)
    expect((error as Error).message).toMatch(words)
    if (into === undefined) {
      expect((await target.database.workspaceLifecycle.stateOf(ws)).exists).toBe(false)
      expect(await target.database.readWorkspaceFeedIdentity(ws)).toBeNull()
      expect(await rowsLeft(target, engine, ws)).toEqual({})
    } else {
      expect(await rowsLeft(target, engine, ws)).toEqual(before)
    }
    expect(await filesOf(files, ws)).toEqual({})
    return source
  }

  it('a package of another schema level, naming both levels', async () => {
    await refused(
      async (pkg, manifest) => {
        await pkg.writeManifest(
          new TextEncoder().encode(JSON.stringify({ ...manifest, schemaLevel: '1/older' })),
        )
      },
      'schema-level',
      /schema level 1\/older and this server is at \S+/,
    )
  })

  it('a part whose bytes are not its digest', async () => {
    await refused(
      async (pkg) => {
        const part = pkg.parts.get(1) as Uint8Array
        part[0] = (part[0] ?? 0) ^ 1
      },
      'part-digest',
      /part 1 of the package does not match its digest/,
    )
  })

  it('a missing part', async () => {
    await refused(
      async (pkg, manifest) => {
        pkg.parts.delete(manifest.parts.length - 1)
      },
      'part-missing',
      /part \d+ of the package is missing/,
    )
  })

  it('a workspace that exists here and is not being imported', async () => {
    const ws = asWorkspaceId('ws_src')
    const target = await openStore(engine, ws)
    await refused(async () => {}, 'workspace-exists', /already exists on this server/, target)
  })

  it('a manifest that is not one', async () => {
    const pkg = new MemoryPackage()
    await pkg.writeManifest(new TextEncoder().encode('{"format":"zip"}'))
    await expect(readManifest(pkg)).rejects.toMatchObject({ code: 'format' })
  })
})

/*
 * AT SCALE (PODIUM_PACKAGE_SCALE=1, Postgres leg only; minutes, so never in a default run; the
 * reference size also needs PODIUM_PACKAGE_REFERENCE=1 and about 5 GB of free disk).
 * A SQLite workspace in a file, exported to a package on disk, imported into Postgres:
 *   - 2,000,000 rows of one table, imported in the importer's fixed batches with the heap
 *     flat (a whole-table read would hold the table: hundreds of MB);
 *   - the reference size of docs/measurements/pod-6959-workspace-upgrade.md (795,151 rows,
 *     about 1.9 GB of rows), timed: every table filled by the generator and `messages`
 *     padded up to the reference's rows and bytes (the reference's per-table profile was not
 *     kept, so its rows sit in one table here).
 */
const SCALE = process.env.PODIUM_PACKAGE_SCALE === '1'
/** The reference-size run needs about 5 GB of disk at its peak: only on a host with that budget. */
const REFERENCE = process.env.PODIUM_PACKAGE_REFERENCE === '1'

/** The heap now, after a full collection where the runtime offers one. */
function heapNow(): number {
  ;(globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true)
  return process.memoryUsage().heapUsed
}

async function scaleRun(options: {
  readonly label: string
  /** Bulk `messages` rows, or (`total`) as many as bring the workspace to that many rows. */
  readonly rows: number | { readonly total: number }
  readonly body: number
}): Promise<Record<string, number | string>> {
  const ws = asWorkspaceId('ws_scale')
  const dir = await mkdtemp(join(tmpdir(), 'pod-9039-scale-'))
  try {
    // THE SOURCE: a SQLite file, every table filled, then `messages` in bulk.
    const source = await SessionStore.open(join(dir, 'source.db'), undefined, {
      changeCapture: 'whenLogAttaches',
      workspace: ws,
    })
    opened.push(source)
    const filled = await fillEveryTable(source, { tag: 'base' })
    expect(Object.fromEntries(filled.failed)).toEqual({})
    const filledRows = [...filled.rows.values()].reduce((sum, n) => sum + n, 0)
    const bulk = typeof options.rows === 'number' ? options.rows : options.rows.total - filledRows
    const plan = tablePlan('messages')
    const at = (name: string) => plan.columns.findIndex((column) => column.name === name)
    const body = at('body')
    const status = at('delivery_status')
    const padding = 'x'.repeat(options.body)
    const { queries } = source as unknown as { queries: WorkspaceQueries }
    const CHUNK = 5000
    const fillStart = performance.now()
    for (let start = 0; start < bulk; start += CHUNK) {
      const n = Math.min(CHUNK, bulk - start)
      const rows = syntheticRows('messages', n, `s${start}`)
      for (const row of rows) {
        row[body] = padding
        // Delivered mail: no delivery job per row.
        row[status] = 'confirmed'
      }
      await queries.createOrJoinTransaction(async () => {
        await new WorkspacePackageStatements(queries.db).insert('messages', JSON.stringify(rows))
        await storeSql(source, 'sqlite').run(sql`DELETE FROM sync_capture`)
      })
    }
    const fillSeconds = (performance.now() - fillStart) / 1000

    // EXPORT, to a package on disk.
    const workspace = await source.database.workspace(ws)
    await source.database.workspaceLifecycle.suspend(ws, {
      kind: 'billing',
      level: 'suspended',
      reason: 'export',
      by: 'test',
    })
    const pkg = new DirectoryPackage(join(dir, 'package'))
    const exportBase = heapNow()
    let exportPeak = exportBase
    const exportStart = performance.now()
    const exported = await exportWorkspace({
      database: source.database,
      workspaceId: ws,
      files: new MemoryBlobStorage().forWorkspace(ws),
      vault: workspace.vault,
      writer: pkg,
      progress: () => {
        exportPeak = Math.max(exportPeak, process.memoryUsage().heapUsed)
      },
    })
    const exportSeconds = (performance.now() - exportStart) / 1000
    const packageBytes = exported.manifest.parts.reduce((sum, part) => sum + part.bytes, 0)
    const messageRows = exported.manifest.tables.find((t) => t.name === 'messages')?.rows ?? 0
    const totalRows = exported.manifest.tables.reduce((sum, t) => sum + t.rows, 0)
    expect(messageRows).toBe(bulk + (filled.rows.get('messages') ?? 0))

    // The source is not needed again: closed and removed, so the disk holds the package and
    // the target only (the reference size is about 2 GB of each).
    const dataKey = workspace.vault.exportDataKey()
    opened.splice(opened.indexOf(source), 1)
    await source.close()
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(join(dir, `source.db${suffix}`), { force: true })
    }

    // IMPORT, into Postgres.
    const target = await openStore('pg', 'ws_boot')
    const importBase = heapNow()
    let importPeak = importBase
    const sample = () => {
      importPeak = Math.max(importPeak, process.memoryUsage().heapUsed)
    }
    const importStart = performance.now()
    const result = await importPackage({
      database: target.database,
      reader: pkg,
      files: new MemoryBlobStorage().forWorkspace(ws),
      vaultKey: dataKey,
      hooks: { afterPart: sample },
      progress: sample,
    })
    const importSeconds = (performance.now() - importStart) / 1000
    expect(result.finished).toBe(true)
    const [stored] = await storeSql(target, 'pg').all<{ n: number | string }>(
      countRows('messages', ws),
    )
    expect(Number(stored?.n)).toBe(messageRows)
    const MiB = 1024 * 1024
    const reading = {
      label: options.label,
      totalRows,
      messageRows,
      packageMiB: Math.round(packageBytes / MiB),
      parts: exported.manifest.parts.length,
      fillSeconds: Math.round(fillSeconds * 10) / 10,
      exportSeconds: Math.round(exportSeconds * 10) / 10,
      importSeconds: Math.round(importSeconds * 10) / 10,
      exportHeapGrowthMiB: Math.round((exportPeak - exportBase) / MiB),
      importHeapGrowthMiB: Math.round((importPeak - importBase) / MiB),
      insertBatch: INSERT_BATCH,
    }
    console.log(`PACKAGE SCALE ${JSON.stringify(reading)}`)
    // NO WHOLE-TABLE READ: the heap stays within a few parts of where it began, far below the
    // package's size (each part is at most PART_BYTES; a batch is INSERT_BATCH rows).
    expect(reading.exportHeapGrowthMiB).toBeLessThan(256)
    expect(reading.importHeapGrowthMiB).toBeLessThan(256)
    return reading
  } finally {
    for (const store of opened.splice(0).reverse()) await store.close()
    await rm(dir, { recursive: true, force: true })
  }
}

describe.skipIf(!SCALE || engine !== 'pg')('workspace package at scale', () => {
  it('imports a 2,000,000-row table in fixed batches, never reading it whole', async () => {
    const reading = await scaleRun({ label: '2M rows', rows: 2_000_000, body: 16 })
    expect(reading.messageRows).toBeGreaterThanOrEqual(2_000_000)
  }, 3_600_000)

  it.skipIf(!REFERENCE)(
    'times a reference-size SQLite → Postgres import',
    async () => {
      // 795,151 rows and about 1.9 GB of rows: the generator's rows, then messages padded so
      // the rows come to the reference's used bytes.
      await scaleRun({
        label: 'reference',
        rows: { total: 795_151 },
        body: Math.round((1.9 * 1024 ** 3) / 795_151) - 400,
      })
    },
    3_600_000,
  )
})
