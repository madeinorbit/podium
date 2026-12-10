/** Every Postgres query definition preserves the retained epic receipt's immutability.
 * SQLite triggers and the Postgres build guard must protect the same table and text.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { pgSyncTables } from '@podium/sync/adapters/pg/schema'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as pgSchema from '../migrations/pg/schema'
import type { SessionStore } from '../store'
import { captureWrite, renderedWrites } from '../sync/capture-pg'
import {
  FAMILY_SHAPES,
  isFragment,
  type KeyedDefinition,
  keyedDefinitions,
  REPO_ROOT,
  reachMethodDefinitions,
  type SourceTree,
  trackedSources,
} from '../test-support/definition-census'
import { openTestStore } from '../test-support/open-test-store'
import { queryDefinitionSites } from '../test-support/prepared-census'
import {
  APPEND_ONLY,
  GUARD_TEXT,
  GUARDED_TABLES,
  ImmutableReceiptError,
  immutabilityViolations,
} from './append-only'
import type { bindingFor } from './executor/binding'
import type { QueryClient } from './executor/driver'
import { buildPgStoreDrizzle } from './executor/pg-drizzle'
import type { StoreDrizzle } from './executor/sync-drizzle'

const PG_TABLES = Object.freeze({ ...pgSchema, ...pgSyncTables })
type Tables = ReturnType<typeof bindingFor>

/** A Postgres drizzle instance over the twins whose client refuses to run anything. */
function pgRecordingDrizzle(): StoreDrizzle {
  const refuse = (): never => {
    throw new Error('the immutability census builds queries; it never runs them')
  }
  const client: QueryClient = {
    run: refuse,
    get: refuse,
    all: refuse,
    writeGet: refuse,
    writeAll: refuse,
    batch: refuse,
  }
  return buildPgStoreDrizzle(client, PG_TABLES)
}

/**
 * The SQL of every statement in what a definition built, with each literal string
 * parameter written into its place.
 */
function statementsOf(built: unknown, depth = 0): string[] {
  if (built === null || typeof built !== 'object') return []
  const query = built as {
    getQuery?: () => { sql: string; params: unknown[] }
    toSQL?: () => { sql: string; params: unknown[] }
  }
  const render = (q: { sql: string; params: unknown[] }) =>
    q.sql.replace(/\$(\d+)/g, (whole, n: string) => {
      const value = q.params[Number(n) - 1]
      return typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : whole
    })
  if (typeof query.getQuery === 'function') return [render(query.getQuery())]
  if (typeof query.toSQL === 'function' && !isFragment(built)) return [render(query.toSQL())]
  if (depth < 2) return Object.values(built).flatMap((value) => statementsOf(value, depth + 1))
  return []
}

/** What the census found: each definition's broken rules, and the guarded writes it read. */
interface Census {
  readonly violations: Map<string, string[]>
  readonly guarded: Map<string, string[]>
}

function census(keyed: readonly Pick<KeyedDefinition, 'key' | 'definition'>[]): Census {
  const db = pgRecordingDrizzle()
  const violations = new Map<string, string[]>()
  const guarded = new Map<string, string[]>()
  const add = (map: Map<string, string[]>, key: string, lines: readonly string[]) => {
    if (lines.length > 0) map.set(key, [...new Set([...(map.get(key) ?? []), ...lines])])
  }
  for (const { key, definition } of keyed) {
    const shapes: readonly (string | number | undefined)[] =
      definition.kind === 'family' ? (FAMILY_SHAPES.get(key) ?? []) : [undefined]
    for (const shape of shapes) {
      let built: unknown
      try {
        built = (definition.build as (db: unknown, key: unknown) => unknown)(db, shape)
      } catch {
        continue // the dialect census reports a definition that does not build on Postgres
      }
      for (const text of statementsOf(built)) {
        const writes = renderedWrites(text).filter((write) => GUARDED_TABLES.has(write.table))
        add(
          guarded,
          key,
          writes.map((write) => `${write.op} ${write.table}`),
        )
        add(violations, key, immutabilityViolations(writes))
      }
    }
  }
  return { violations, guarded }
}

const SOURCE: SourceTree = {
  list: (dir) =>
    readdirSync(join(REPO_ROOT, dir), { recursive: true }).map((entry) =>
      relative(REPO_ROOT, join(REPO_ROOT, dir, String(entry)))
        .split('\\')
        .join('/'),
    ),
  read: (file) => readFileSync(join(REPO_ROOT, file), 'utf8'),
}

/** The files the census reads: the definition census's, and every other server file defining a query. */
function censusSources(tree: SourceTree): string[] {
  const shared = trackedSources(tree)
  const elsewhere = tree
    .list('apps/server/src')
    .filter(
      (path) =>
        path.endsWith('.ts') &&
        !path.startsWith('apps/server/src/store/') &&
        !path.startsWith('apps/server/src/test-support/') &&
        !path.includes('.test.') &&
        !path.includes('.type-test.') &&
        queryDefinitionSites(path, tree.read(path)).length > 0,
    )
  return [...shared, ...elsewhere]
}

/** A planted definition building `build` on the census's Postgres instance. */
const planted = (
  name: string,
  build: (db: StoreDrizzle, t: Tables) => unknown,
): Pick<KeyedDefinition, 'key' | 'definition'> => ({
  key: `apps/server/src/planted.ts:${name}`,
  definition: {
    kind: 'prepared',
    scope: 'workspace',
    site: new Error(),
    build: ((db: StoreDrizzle) => build(db, PG_TABLES as unknown as Tables)) as never,
  },
})

const violationsOf = (definition: Pick<KeyedDefinition, 'key' | 'definition'>): string[] =>
  census([definition]).violations.get(definition.key) ?? []

describe('the immutability census (design 2.5)', () => {
  let store: SessionStore
  let keyed: KeyedDefinition[]
  let triggers: { name: string; table: string; sql: string }[]
  beforeAll(async () => {
    store = await openTestStore(':memory:')
    const db = (store as unknown as { db: SqlDatabase }).db
    await reachMethodDefinitions(store, db)
    const sources = censusSources(SOURCE)
    const shared = new Set(trackedSources(SOURCE))
    for (const file of sources.filter((path) => !shared.has(path))) {
      await import(pathToFileURL(join(REPO_ROOT, file)).href)
    }
    keyed = keyedDefinitions(sources, SOURCE).keyed
    triggers = (
      db
        .prepare(
          "SELECT name, tbl_name AS \"table\", sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE(ABORT%' ORDER BY name",
        )
        .all() as { name: string; table: string; sql: string }[]
    ).filter((trigger) => !trigger.name.startsWith('sync_capture'))
  }, 60_000)
  afterAll(async () => {
    await store?.close()
  })

  it('finds no Postgres write that breaks a guard', () => {
    const { violations, guarded } = census(keyed)
    const lines = [...violations]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, found]) => `${key}: ${found.join('; ')}`)
    console.log(
      `immutability census: ${[...guarded.values()].flat().length} guarded writes in ${guarded.size} definitions, ${lines.length} breaking a rule\n${lines.join('\n')}`,
    )
    expect(lines).toEqual([])
  })

  it('reads the issue integration receipt insert', () => {
    const { guarded } = census(keyed)
    expect(
      guarded.get('apps/server/src/store/issue-integration.ts:insertIntegrationReceipt'),
    ).toEqual(['i root_integration_receipts'])
  })

  it('declares exactly the tables and texts the SQLite triggers guard', () => {
    const raised = (text: string) =>
      [...text.matchAll(/RAISE\(ABORT, '([^']+)'\)/g)].map((m) => m[1])
    expect([...new Set(triggers.map((trigger) => trigger.table))].sort()).toEqual(
      [...GUARDED_TABLES].sort(),
    )
    expect([...new Set(triggers.flatMap((trigger) => raised(trigger.sql)))].sort()).toEqual(
      [...new Set(Object.values(GUARD_TEXT))].sort(),
    )
  })

  it('fails on a planted receipt update, delete or updating upsert', () => {
    const update = planted('editReceipt', (db, t) =>
      db
        .update(t.rootIntegrationReceipts)
        .set({ descendants: sql.placeholder('descendants') as never })
        .where(eq(t.rootIntegrationReceipts.rootIssueId, sql.placeholder('id') as never))
        .prepare(),
    )
    const remove = planted('dropReceipt', (db, t) =>
      db
        .delete(t.rootIntegrationReceipts)
        .where(eq(t.rootIntegrationReceipts.rootIssueId, sql.placeholder('id') as never))
        .prepare(),
    )
    const upsert = planted('reReceipt', (db, t) =>
      db
        .insert(t.rootIntegrationReceipts)
        .values({ rootIssueId: sql.placeholder('id') } as never)
        .onConflictDoUpdate({
          target: [
            t.rootIntegrationReceipts.workspaceId,
            t.rootIntegrationReceipts.rootIssueId,
            t.rootIntegrationReceipts.approvedHeadSha,
          ],
          set: { descendants: sql.placeholder('descendants') as never },
        })
        .prepare(),
    )
    expect(violationsOf(update)).toEqual([
      `update root_integration_receipts: ${GUARD_TEXT.root_integration_receipts_immutable}`,
    ])
    expect(violationsOf(remove)).toEqual([
      `delete from root_integration_receipts: ${APPEND_ONLY.get('root_integration_receipts')?.delete}`,
    ])
    expect(violationsOf(upsert)).toEqual([
      `upsert into root_integration_receipts: ${GUARD_TEXT.root_integration_receipts_immutable}`,
    ])
  })
})

describe('the receipt guard captureWrite applies on Postgres', () => {
  const db = pgRecordingDrizzle()
  const t = PG_TABLES as unknown as Tables
  it('refuses an UPDATE, DELETE or updating upsert when it is built', () => {
    const builds = [
      () =>
        captureWrite(
          db
            .update(t.rootIntegrationReceipts)
            .set({ descendants: '[]' })
            .where(eq(t.rootIntegrationReceipts.rootIssueId, sql.placeholder('id') as never)),
        ),
      () =>
        captureWrite(
          db
            .delete(t.rootIntegrationReceipts)
            .where(eq(t.rootIntegrationReceipts.rootIssueId, sql.placeholder('id') as never)),
        ),
      () =>
        captureWrite(
          db
            .insert(t.rootIntegrationReceipts)
            .values({ rootIssueId: sql.placeholder('id') } as never)
            .onConflictDoUpdate({
              target: [
                t.rootIntegrationReceipts.workspaceId,
                t.rootIntegrationReceipts.rootIssueId,
                t.rootIntegrationReceipts.approvedHeadSha,
              ],
              set: { descendants: '[]' },
            }),
        ),
    ]
    for (const build of builds) {
      let refused: unknown
      try {
        build().getSQL()
      } catch (error) {
        refused = error
      }
      expect(refused).toBeInstanceOf(ImmutableReceiptError)
      expect(refused).toMatchObject({
        name: 'SQLiteError',
        message: GUARD_TEXT.root_integration_receipts_immutable,
        code: 'SQLITE_CONSTRAINT_TRIGGER',
        errno: 1811,
      })
    }
  })
})
