/**
 * MIGRATIONS AND REACTIONS (POD-7842; POD-7833 design D12).
 *
 * A data migration or boot repair writes model tables outside any Ledger commit: by design it
 * captures nothing (`sync/capture-triggers.ts`), so no reaction fires for what it changed. A
 * migration that writes (INSERT, UPDATE, DELETE) a table that is a source of a record type some
 * reaction watches must therefore say what it does about that, on a line of its own:
 *
 *   -- reactions: none, because <why>
 *   -- reactions: scheduled below (it inserts the job rows itself)
 *
 * This census reads the SQL of both migration chains (SQLite's and Postgres's). The migrations
 * up to {@link BASELINE} of each chain are the baseline: they were written before reactions
 * existed and are not checked.
 */
import { getTableName } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { ReactionRegistry } from '../modules/reactions/define'
import { serverReactions } from '../modules/reactions/server-reactions'
import { RECORD_SOURCES, type RecordSources } from '../sync/record-sources'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

/**
 * The newest migration of each chain when reactions arrived: it and every older one are exempt.
 * The Postgres chain is one baseline, regenerated in place and renamed after the newest SQLite
 * migration until it is frozen (`pg/chain.ts`): its baseline is exempt whatever its name.
 */
const BASELINE = {
  sqlite: '20261203142830_drop-server-terminal-proof',
  pg:
    PG_MIGRATIONS.findLast((migration) => migration.name.endsWith('_baseline'))?.name ??
    '20261203213324_baseline',
} as const

/** The line a migration that writes a watched table carries. */
const REACTIONS_LINE = /^--\s*reactions:/im

/** Frozen migrations that write a watched table without changing its watched record. */
const UNWATCHED_WRITES = new Map([
  // POD-7763 writes only a private data_migration receipt in workspace_meta, not the
  // settings blob that instancePreferences (and its policy reaction) reads. The other
  // write moves an internal projector cursor, which no synced record reads.
  ['20261204074941_runtime-board-fast-forward', new Set(['workspace_meta'])],
  // POD-8192 moves only the private update checkpoint and fleet-channel keys,
  // not instancePreferences. The applied SQL stays frozen; its exact statement
  // admission below prevents another workspace_meta write from using this row.
  ['20261211134313_workspace-update-keys', new Set(['workspace_meta'])],
  // POD-8469 moves the private live-holder mark to the lock row. Neither the
  // old key nor sync_feed is an instancePreferences value or reaction source.
  ['20261212171026_live-owner-fence', new Set(['workspace_meta'])],
])

const UPDATE_KEYS_MIGRATION = '20261211134313_workspace-update-keys'
const UPDATE_KEYS_SQL =
  "INSERT INTO `workspace_meta` (`workspace_id`, `key`, `value`) SELECT 'local', `key`, `value` FROM `meta` WHERE `key` IN ('updates.execution.v1', 'machines.fleet-channel.v1'); DELETE FROM `meta` WHERE `key` IN ('updates.execution.v1', 'machines.fleet-channel.v1');"
const LIVE_OWNER_MIGRATION = '20261212171026_live-owner-fence'
const LIVE_OWNER_SQL =
  'ALTER TABLE `sync_feed` ADD `live_holder` text; ALTER TABLE `sync_feed` ADD `live_address` text; ALTER TABLE `sync_feed` ADD `live_epoch` integer DEFAULT 0 NOT NULL; ' +
  "UPDATE `sync_feed` SET `live_holder` = ( SELECT json_extract(`value`, '$.holder') FROM `workspace_meta` WHERE `workspace_meta`.`workspace_id` = `sync_feed`.`workspace_id` AND `key` = 'live-holder.v1' AND json_valid(`value`) ), " +
  "`live_address` = ( SELECT json_extract(`value`, '$.address') FROM `workspace_meta` WHERE `workspace_meta`.`workspace_id` = `sync_feed`.`workspace_id` AND `key` = 'live-holder.v1' AND json_valid(`value`) ) " +
  "WHERE EXISTS ( SELECT 1 FROM `workspace_meta` WHERE `workspace_meta`.`workspace_id` = `sync_feed`.`workspace_id` AND `key` = 'live-holder.v1' AND json_valid(`value`) ); DELETE FROM `workspace_meta` WHERE `key` = 'live-holder.v1';"
const FROZEN_PRIVATE_METADATA_SQL = new Map([
  [UPDATE_KEYS_MIGRATION, UPDATE_KEYS_SQL],
  [LIVE_OWNER_MIGRATION, LIVE_OWNER_SQL],
])

function unwatchedWrite(migration: { name: string; sql: string }, table: string): boolean {
  if (!UNWATCHED_WRITES.get(migration.name)?.has(table)) return false
  const expected = FROZEN_PRIVATE_METADATA_SQL.get(migration.name)
  if (expected === undefined) return true
  const statements = migration.sql
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return statements === expected
}

/** The tables a migration's SQL inserts into, updates or deletes from. */
function writtenTables(sql: string): Set<string> {
  const tables = new Set<string>()
  // Comments name tables too ("-- the sessions table ..."): read the statements only.
  const statements = sql.replace(/--[^\n]*/g, '')
  for (const match of statements.matchAll(
    /\b(?:UPDATE|DELETE\s+FROM|INSERT(?:\s+OR\s+\w+)?\s+INTO)\s+[`"]?(\w+)[`"]?/gi,
  )) {
    if (match[1] !== undefined) tables.add(match[1])
  }
  return tables
}

/** Every source table of every record type a reaction in `registry` watches. */
function watchedTables(
  registry: Pick<ReactionRegistry, 'all'>,
  sources: RecordSources = RECORD_SOURCES,
): Set<string> {
  const tables = new Set<string>()
  for (const reaction of registry.all()) {
    for (const kind of reaction.triggers.keys()) {
      for (const source of sources[kind] ?? []) tables.add(getTableName(source.table))
    }
  }
  return tables
}

/** The migrations after `baseline` that write a watched table without the reactions line. */
function missingReactionsLine(
  migrations: readonly { readonly name: string; readonly sql: string }[],
  baseline: string,
  watched: ReadonlySet<string>,
): { name: string; tables: string[] }[] {
  const out: { name: string; tables: string[] }[] = []
  for (const migration of migrations) {
    if (migration.name <= baseline) continue
    const tables = [...writtenTables(migration.sql)]
      .filter((table) => watched.has(table) && !unwatchedWrite(migration, table))
      .sort()
    if (tables.length > 0 && !REACTIONS_LINE.test(migration.sql)) {
      out.push({ name: migration.name, tables })
    }
  }
  return out
}

describe('migrations that write a table a reaction watches', () => {
  it('each baseline is a migration of its chain', () => {
    expect(DRIZZLE_MIGRATIONS.some((m) => m.name === BASELINE.sqlite)).toBe(true)
    expect(PG_MIGRATIONS.some((m) => m.name === BASELINE.pg)).toBe(true)
  })

  it('keeps the private cursor-repair receipt exemption tied to its frozen writes', () => {
    const migration = DRIZZLE_MIGRATIONS.find((m) => UNWATCHED_WRITES.has(m.name))
    expect(migration).toBeDefined()
    expect([...writtenTables(migration!.sql)].sort()).toEqual([
      'runtime_event_projection_cursors',
      'workspace_meta',
    ])
    expect(migration!.sql).toContain("'data_migration:runtime-board-fast-forward-v1'")
  })

  it.each([
    { name: UPDATE_KEYS_MIGRATION, key: 'updates.execution.v1' },
    { name: LIVE_OWNER_MIGRATION, key: 'live-holder.v1' },
  ])('admits only the frozen private move $name, not settings or an extra write', ({
    name,
    key,
  }) => {
    const migration = DRIZZLE_MIGRATIONS.find((m) => m.name === name)
    expect(migration).toBeDefined()
    const watched = new Set(['workspace_meta'])
    expect(missingReactionsLine([migration!], BASELINE.sqlite, watched)).toEqual([])
    for (const changed of [
      { ...migration!, sql: migration!.sql.replaceAll(key, 'settings') },
      { ...migration!, sql: `${migration!.sql}\nDELETE FROM workspace_meta;` },
      { ...migration!, name: '20991231000000_another-key-move' },
    ]) {
      expect(missingReactionsLine([changed], BASELINE.sqlite, watched)).toEqual([
        { name: changed.name, tables: ['workspace_meta'] },
      ])
    }
  })

  it.each([
    ['sqlite', DRIZZLE_MIGRATIONS, BASELINE.sqlite],
    ['pg', PG_MIGRATIONS, BASELINE.pg],
  ] as const)('carry a "-- reactions:" line (%s chain)', (_engine, migrations, baseline) => {
    expect(missingReactionsLine(migrations, baseline, watchedTables(serverReactions))).toEqual([])
  })

  it('is armed: a later migration writing a watched table fails until it carries the line', () => {
    const watched = new Set(['sessions'])
    const later = '20991231000000_later'
    expect(
      missingReactionsLine(
        [
          { name: '20000101000000_old', sql: "UPDATE `sessions` SET title = 'x';" },
          {
            name: later,
            sql: "UPDATE `sessions` SET title = 'x';\nINSERT INTO issues VALUES (1);",
          },
          { name: '20991231000001_ddl', sql: 'ALTER TABLE `sessions` ADD `x` text;' },
          { name: '20991231000002_comment', sql: '-- UPDATE sessions in a comment\nSELECT 1;' },
        ],
        '20000101000000_old',
        watched,
      ),
    ).toEqual([{ name: later, tables: ['sessions'] }])
    expect(
      missingReactionsLine(
        [
          {
            name: later,
            sql: "-- Reactions: none, the title is not watched\nUPDATE sessions SET title = 'x';",
          },
        ],
        '20000101000000_old',
        watched,
      ),
    ).toEqual([])
  })

  it('names every source table of a watched record type', () => {
    const tables = watchedTables({
      all: () => [{ triggers: new Map([['session', undefined]]) } as never],
    })
    expect(tables.has('sessions')).toBe(true)
    expect(tables.has('offers')).toBe(true)
    expect(tables.has('jobs')).toBe(false)
  })
})
