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
import { NOT_VAULT_SEALED, SEALED_COLUMNS, type SealedColumnRule } from './sealed'
import {
  AUTOINC_REFERENCES,
  AUTOINC_TABLES,
  EXPORT_RULES,
  exportedTables,
  exportRuleGaps,
  INSTALLATION_RULES,
  INSTALLATION_TABLES,
  installationRuleGaps,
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

/** A column whose name says it holds a sealed value. */
const SEALED_NAME = /(^|_)(sealed|ciphertext|nonce|wrapped|key_id)(_|$)/

describe('the sealed columns (POD-9145)', () => {
  it('class every column of an exported table whose name says sealed, and only those', () => {
    const classed = new Set<string>()
    for (const [table, rule] of Object.entries(SEALED_COLUMNS) as [string, SealedColumnRule][]) {
      for (const column of rule.form === 'envelope'
        ? [rule.column]
        : [rule.ciphertext, rule.nonce, rule.keyId])
        classed.add(`${table}.${column}`)
    }
    const unclassed: string[] = []
    for (const table of exportedTables()) {
      for (const column of tablePlan(table).columns) {
        const name = `${table}.${column.name}`
        if (SEALED_NAME.test(column.name) && !classed.has(name) && !(name in NOT_VAULT_SEALED))
          unclassed.push(name)
      }
    }
    expect(unclassed).toEqual([])
    for (const name of [...classed, ...Object.keys(NOT_VAULT_SEALED)]) {
      const [table, column] = name.split('.') as [string, string]
      expect(exportedTables(), name).toContain(table)
      expect(
        tablePlan(table).columns.map((c) => c.name),
        name,
      ).toContain(column)
    }
  })

  it('carry each sealed column in the form its rule reads', () => {
    for (const [table, rule] of Object.entries(SEALED_COLUMNS) as [string, SealedColumnRule][]) {
      const carrier = (column: string) =>
        tablePlan(table).columns.find((c) => c.name === column)?.carrier
      if (rule.form === 'envelope') {
        expect(carrier(rule.column), table).toBe('text')
        continue
      }
      const want = rule.encoding === 'base64' ? 'text' : 'bytes'
      expect([carrier(rule.ciphertext), carrier(rule.nonce), carrier(rule.keyId)], table).toEqual([
        want,
        want,
        'text',
      ])
    }
  })
})

describe('the installation section (POD-9043)', () => {
  it('decides every identity and install table of the manifest, with a reason', () => {
    expect(installationRuleGaps()).toEqual([])
    for (const [name, rule] of Object.entries(INSTALLATION_RULES)) {
      expect(rule.reason.length, name).toBeGreaterThan(20)
    }
  })

  it('fail by name on a new identity or install table without a decision', () => {
    const manifest = {
      ...TABLE_MANIFEST,
      brand_new_logins: { ...TABLE_MANIFEST.identity_user, class: 'identity' },
      brand_new_settings: { ...TABLE_MANIFEST.meta, class: 'install' },
    } as typeof TABLE_MANIFEST
    expect(installationRuleGaps(manifest)).toEqual([
      'brand_new_logins: an identity table with no installation rule',
      'brand_new_settings: an install table with no installation rule',
    ])
  })

  it('fail by name on a decision for a table the manifest no longer has', () => {
    const { rate_limit: _gone, ...rest } = TABLE_MANIFEST
    expect(installationRuleGaps(rest as typeof TABLE_MANIFEST)).toContain(
      'rate_limit: an installation rule for a table the manifest classes neither',
    )
  })

  it('carry the logins, the sign-ins, the relocation codes and the installation keys', () => {
    expect([...INSTALLATION_TABLES].sort()).toEqual(
      [
        'identity_account',
        'identity_one_time_code',
        'identity_session',
        'identity_user',
        'meta',
        'server_secrets',
      ].sort(),
    )
    const secrets = INSTALLATION_RULES.server_secrets
    expect(secrets.kind).toBe('section')
    if (secrets.kind !== 'section') return
    expect(secrets.keys).toEqual(
      expect.arrayContaining([
        'installation.privateKey',
        'updates.signingKey',
        'updates.signingKeyAnchor',
        'identity.signingSecret',
      ]),
    )
    expect(secrets.sealed).toEqual(['value'])
    expect(INSTALLATION_RULES.install_vault_key.kind).toBe('handed')
    const meta = INSTALLATION_RULES.meta
    expect(meta.kind === 'section' ? meta.keys : undefined).toEqual(['installation_identity'])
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
