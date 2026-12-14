/**
 * THE PURGE LIST'S GUARD (POD-8495): no table can join the schema without a purge decision, and
 * the order the purge deletes in meets every foreign key. Pure: the manifest and both engines'
 * bindings, no database.
 */
import { getTableName, is } from 'drizzle-orm'
import { PgTable, getTableConfig as pgTableConfig } from 'drizzle-orm/pg-core'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import * as pgSchema from '../migrations/pg/schema'
import { bindingFor } from './executor/binding'
import { type ManifestEntry, TABLE_MANIFEST } from './workspace-manifest'
import {
  PARENTS_LAST,
  PURGE_DERIVED,
  PURGE_KEEP,
  PURGED_APART,
  purgeDecisionGaps,
  purgeList,
  SELF_REFERENCES,
} from './workspace-purge'

/** Every table of both engines' bindings that has a `workspace_id` column. */
function tablesWithWorkspaceColumn(): string[] {
  const out = new Set<string>()
  for (const tables of [bindingFor('sqlite'), pgSchema]) {
    for (const value of Object.values(tables)) {
      if (is(value, SQLiteTable)) {
        const config = getTableConfig(value)
        if (config.columns.some((c) => c.name === 'workspace_id')) out.add(config.name)
      } else if (is(value, PgTable)) {
        const config = pgTableConfig(value)
        if (config.columns.some((c) => c.name === 'workspace_id')) out.add(config.name)
      }
    }
  }
  return [...out].sort()
}

const MANIFEST = TABLE_MANIFEST as Readonly<Record<string, ManifestEntry>>

describe('the purge list', () => {
  it('every table has a purge decision: purged, kept with a reason, or derived and named', () => {
    const tables = tablesWithWorkspaceColumn()
    // The bindings hold the identity and install tables too, not just the workspace's.
    expect(tables).toEqual(expect.arrayContaining(['jobs', 'identity_membership', 'sessions']))
    expect(purgeDecisionGaps(MANIFEST, tables)).toEqual([])
    for (const [table, reason] of [...PURGE_KEEP, ...PURGE_DERIVED, ...PURGED_APART]) {
      expect(reason.length, table).toBeGreaterThan(20)
    }
  })

  it('a table added without a decision fails the guard (a fake manifest entry)', () => {
    const tables = tablesWithWorkspaceColumn()
    // An install table that carries workspace_id: nothing purges or keeps it.
    const install: Record<string, ManifestEntry> = {
      ...MANIFEST,
      planted_workspace_ledger: {
        class: 'install',
        origin: 'schema',
        reason: 'a table a later task adds, planted by this test',
      } as ManifestEntry,
    }
    expect(purgeDecisionGaps(install, [...tables, 'planted_workspace_ledger'])).toEqual([
      'planted_workspace_ledger: carries workspace_id, and is neither purged nor kept with a reason',
    ])
    // A derived index with no word on how its rows go.
    const derived: Record<string, ManifestEntry> = {
      ...MANIFEST,
      planted_search: {
        class: 'derived',
        origin: 'runtime',
        reason: 'a search index a later task adds, planted by this test',
      } as ManifestEntry,
    }
    expect(purgeDecisionGaps(derived, tables)).toEqual([
      'planted_search: a derived table, and nothing says how its rows go with a workspace',
    ])
    // A workspace table needs no decision: it joins the purge list as it is added.
    const workspace: Record<string, ManifestEntry> = {
      ...MANIFEST,
      planted_notes: { ...(MANIFEST.sessions as ManifestEntry) },
    }
    expect(purgeDecisionGaps(workspace, [...tables, 'planted_notes'])).toEqual([])
    expect(purgeList(workspace)).toContain('planted_notes')
  })

  it('every foreign key of the schema is met: a child goes before its parent', () => {
    const order = new Map(purgeList().map((table, at) => [table, at]))
    const wrong: string[] = []
    for (const value of Object.values(bindingFor('sqlite'))) {
      if (!is(value, SQLiteTable)) continue
      const child = getTableName(value)
      for (const key of getTableConfig(value).foreignKeys) {
        const reference = key.reference()
        const parent = getTableName(reference.foreignTable)
        const parentAt = order.get(parent)
        // References to a table the workspace purge keeps need no delete ordering,
        // including the account-wide identity_session handoff chain.
        if (parentAt === undefined) continue
        if (parent === child) {
          // A self reference: those columns are cleared before the rows go.
          // The workspace column is every key's first: the row's own workspace, not a reference.
          const columns = reference.columns
            .map((column) => column.name)
            .filter((column) => column !== 'workspace_id')
          const cleared = SELF_REFERENCES.get(child) ?? []
          for (const column of columns) {
            if (!cleared.includes(column)) wrong.push(`${child}.${column} references its own table`)
          }
          continue
        }
        const at = order.get(child)
        // A purged child may name a parent the purge keeps or never touches; a row the purge
        // keeps must never name a row it deletes.
        if (at === undefined) {
          wrong.push(`${child}, which the purge does not batch, references the purged ${parent}`)
          continue
        }
        if (at > parentAt) wrong.push(`${child} goes after its parent ${parent}`)
      }
    }
    expect(wrong).toEqual([])
    // And the parents' own order is the list's tail.
    expect(purgeList().slice(-PARENTS_LAST.length)).toEqual([...PARENTS_LAST])
  })
})
