/**
 * THE PACKAGE'S COVERAGE, HELD TO THE MANIFEST (POD-9039). A new workspace table with no export
 * rule fails here by name (and does not compile: `EXPORT_RULES` is typed complete); so does a
 * rule for a table that is gone, a planned table with a rows rule, a table the exporter cannot
 * plan, and a job the importer schedules that no kind defines.
 */

import { describe, expect, it } from 'vitest'
import { TABLE_MANIFEST } from '../../store/workspace-manifest'
import { IMPLIED_JOB_CASES, NOT_IMPLIED_JOB_KINDS, tablePlan } from '../../store/workspace-package'
import { jobKinds } from '../jobs/kinds'
import { loadServerJobKinds } from '../jobs/server-kinds'
import {
  AUTOINC_REFERENCES,
  AUTOINC_TABLES,
  EXPORT_RULES,
  exportedTables,
  exportRuleGaps,
  RESET_COLUMNS,
} from './tables'

describe('the export rules', () => {
  it('name every workspace and identity table of the manifest, and no other', () => {
    expect(exportRuleGaps()).toEqual([])
  })

  it('fail by name on a new workspace table without a rule', () => {
    const manifest = {
      ...TABLE_MANIFEST,
      brand_new_things: { ...TABLE_MANIFEST.issues, class: 'workspace' },
    } as typeof TABLE_MANIFEST
    expect(exportRuleGaps(manifest)).toEqual([
      'brand_new_things: a workspace table with no export rule',
    ])
  })

  it('fail by name on a rule for a table the manifest no longer has', () => {
    const { issues: _gone, ...rest } = TABLE_MANIFEST
    expect(exportRuleGaps(rest as typeof TABLE_MANIFEST)).toContain(
      'issues: an export rule for a table the manifest does not class workspace',
    )
  })

  it('refuse a planned or pending table among the exported ones', () => {
    const planned = {
      ...TABLE_MANIFEST,
      issues: { ...TABLE_MANIFEST.issues, origin: 'planned' },
    } as unknown as typeof TABLE_MANIFEST
    expect(() => exportedTables(planned)).toThrow(/issues is a planned table/)
    const pending = {
      ...TABLE_MANIFEST,
      issues: { ...TABLE_MANIFEST.issues, workspaceColumnPending: 'POD-0' },
    } as unknown as typeof TABLE_MANIFEST
    expect(() => exportedTables(pending)).toThrow(
      /issues is a table whose workspace column is pending/,
    )
  })

  it('export every rows table, each with a plan; leave the others out', () => {
    const tables = exportedTables()
    const rows = Object.entries(EXPORT_RULES)
      .filter(([, rule]) => rule.kind === 'rows')
      .map(([name]) => name)
    for (const name of rows) expect(tables).toContain(name)
    for (const [name, rule] of Object.entries(EXPORT_RULES)) {
      if (rule.kind !== 'rows') expect(tables).not.toContain(name)
    }
    for (const name of tables) expect(() => tablePlan(name)).not.toThrow()
  })

  it('name only exported tables and their columns in the id shifts and resets', () => {
    const tables = new Set(exportedTables())
    for (const name of AUTOINC_TABLES) {
      expect(tables.has(name)).toBe(true)
      expect(TABLE_MANIFEST[name].idgen).toBe('autoinc')
    }
    const autoinc = Object.entries(TABLE_MANIFEST)
      .filter(([name, entry]) => entry.idgen === 'autoinc' && tables.has(name))
      .map(([name]) => name)
      .sort()
    expect([...AUTOINC_TABLES].sort()).toEqual(autoinc)
    for (const ref of AUTOINC_REFERENCES) {
      expect(tablePlan(ref.table).columns.map((c) => c.name)).toContain(ref.column)
    }
    for (const [table, columns] of Object.entries(RESET_COLUMNS)) {
      for (const column of Object.keys(columns)) {
        expect(tablePlan(table).columns.map((c) => c.name)).toContain(column)
      }
    }
  })
})

describe('the jobs an import schedules', () => {
  it('are each a kind this server defines, over an exported table', async () => {
    await loadServerJobKinds()
    const tables = new Set([...exportedTables(), 'sync_feed'])
    for (const [name, rule] of Object.entries(IMPLIED_JOB_CASES)) {
      expect(jobKinds.get(name), name).toBeDefined()
      expect(tables.has(rule.from), `${name} reads ${rule.from}`).toBe(true)
    }
  })

  it('cover every job kind the server defines: scheduled, or named with why not', async () => {
    await loadServerJobKinds()
    const defined = jobKinds.all().map((kind) => kind.kind)
    const unclassified = defined.filter(
      (kind) => !(kind in IMPLIED_JOB_CASES) && !(kind in NOT_IMPLIED_JOB_KINDS),
    )
    expect(unclassified.sort()).toEqual([])
    const both = Object.keys(NOT_IMPLIED_JOB_KINDS).filter((kind) => kind in IMPLIED_JOB_CASES)
    expect(both).toEqual([])
    const stale = Object.keys(NOT_IMPLIED_JOB_KINDS).filter((kind) => !jobKinds.get(kind))
    expect(stale).toEqual([])
  })
})
