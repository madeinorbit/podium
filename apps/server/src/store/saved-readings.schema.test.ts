/**
 * EVERY SAVED READING HAS ITS TABLE, AND NOTHING ELSE READS IT (POD-8050, acceptance 1).
 *
 * A saved reading's declaration (`liveReadings` with `saved`) names a table; the table is written
 * by hand in `migrations/schema.ts` and `migrations/pg/schema.ts`. On the run's engine the table
 * must have exactly the declared saved fields (nullable as declared) plus the key, `observed_at`,
 * `machine_id`, `saved_at` and the workspace column. The table is outside the change log: no
 * record source reads it, so no capture trigger or collection query names it. And only the
 * saved-readings repository names it in code, besides the schema and the install manifests.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { SAVED_LIVE_PARTS, savedFieldShapes } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { captureTriggerStatements } from '../sync/capture-triggers'
import { RECORD_SOURCES, sourceTableName } from '../sync/record-sources'
import { openTestStore } from '../test-support/open-test-store'
import { storeSql } from '../test-support/store-sql'

const snake = (field: string) => field.replaceAll(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)

let store: SessionStore
beforeAll(async () => {
  store = await openTestStore(':memory:')
})
afterAll(async () => {
  await store.close()
})

/** The columns of `table` on the run's engine, each with whether it may be null. */
async function columnsOf(table: string): Promise<Record<string, boolean>> {
  const raw = storeSql(store)
  const rows =
    raw.engine === 'pg'
      ? await raw.all<{ name: string; nullable: string }>(
          sql`SELECT column_name AS name, is_nullable AS nullable FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = ${table}`,
        )
      : (
          await raw.all<{ name: string; notnull: number }>(
            sql`SELECT name, "notnull" FROM pragma_table_info(${table})`,
          )
        ).map((row) => ({ name: row.name, nullable: row.notnull === 1 ? 'NO' : 'YES' }))
  return Object.fromEntries(rows.map((row) => [row.name, row.nullable === 'YES']))
}

describe('the saved-reading tables', () => {
  it('declares at least one saved reading', () => {
    expect([...SAVED_LIVE_PARTS.keys()]).toContain('session.activity')
  })

  for (const [topic, part] of SAVED_LIVE_PARTS) {
    it(`${topic}: its table has the declared saved fields and the saved-reading columns`, async () => {
      const shapes = savedFieldShapes(topic, part.saved.schema ?? part.schema)
      const expected: Record<string, boolean> = {
        session_id: false,
        observed_at: false,
        machine_id: false,
        saved_at: false,
        workspace_id: false,
      }
      for (const [field, shape] of Object.entries(shapes)) expected[snake(field)] = shape.nullable
      expect(await columnsOf(part.saved.table)).toEqual(expected)
    })

    it(`${topic}: its table is no record source and no capture trigger names it`, () => {
      const sources = new Set(Object.values(RECORD_SOURCES).flat().map(sourceTableName))
      expect(sources.has(part.saved.table)).toBe(false)
      for (const statement of captureTriggerStatements(RECORD_SOURCES))
        expect(statement).not.toContain(part.saved.table)
    })
  }
})

describe('only the repository names a saved-reading table', () => {
  const root = join(__dirname, '..')
  /**
   * The files that may name the table: its schema, the install manifests, the repository,
   * the machine-id sentinel census, which names the table only to list its machine_id
   * column (not to read or write a row), and the workspace package's table rules, which name
   * every workspace table to say how a package carries it (POD-9039).
   */
  const ALLOWED = new Set([
    'migrations/schema.ts',
    'migrations/pg/schema.ts',
    'migrations/pg/schema-classes.ts',
    'store/machines.ts',
    'store/retention.ts',
    'store/workspace-manifest.ts',
    'store/saved-readings.ts',
    'modules/workspace-package/tables.ts',
  ])
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return files(path)
      return name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.generated.ts')
        ? [path]
        : []
    })

  it('finds the table in the repository and the schema, and nowhere else in server code', () => {
    const tables = [...SAVED_LIVE_PARTS.values()].map((part) => part.saved.table)
    const objects = tables.map((table) =>
      table.replaceAll(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
    )
    const naming = new RegExp(
      `\\b(?:${tables.join('|')})\\b|\\b(?:t|tables|schema)\\.(?:${objects.join('|')})\\b`,
    )
    const found = files(root)
      .map((path) => relative(root, path))
      .filter((path) => naming.test(readFileSync(join(root, path), 'utf8')))
      .sort()
    // A canary: the search itself finds the repository.
    expect(found).toContain('store/saved-readings.ts')
    expect(found.filter((path) => !ALLOWED.has(path))).toEqual([])
  })
})
