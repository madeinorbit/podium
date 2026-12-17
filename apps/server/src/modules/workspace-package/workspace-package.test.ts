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
 *   - REFUSALS: wrong schema level, bad part digest, missing part, an existing workspace: each
 *     refused with its reason, nothing written.
 */

import { randomBytes } from 'node:crypto'
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import {
  asIssueId,
  asSessionId,
  asThreadId,
  asUserId,
  asWorkspaceId,
  type WorkspaceId,
} from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { ApiServices } from '../../api-services'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { type MessageRow, SessionStore } from '../../store'
import { tablePlan } from '../../store/workspace-package'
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
import { countRows, fillEveryTable } from '../../test-support/workspace-package-fill'
import * as events from '../../test-support/workspace-seeds/events'
import { jobKinds } from '../jobs/kinds'
import { loadServerJobKinds } from '../jobs/server-kinds'
import { mailHarness } from '../messages/characterization-support'
import { exportWorkspace } from './exporter'
import { type PackageManifest, WorkspacePackageRefusal } from './format'
import { abortImport, importPackage, readManifest } from './importer'
import { MemoryPackage } from './package-io'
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
