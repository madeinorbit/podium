/**
 * THE INSTALLATION SECTION, APPLIED (POD-9043; docs/design/workspace-package.md, "The
 * installation section").
 *
 * What a self-hosted installation needs beyond the workspace travels in a package written for a
 * server move to one of the workspace's own machines: the people and their logins and sign-ins,
 * the Connect identity, the update signing key and the identity signing secret
 * (`tables.ts` INSTALLATION_RULES decides every identity and install table). Only the machine
 * target applies it, to the FRESH SQLite database it is about to become the server on, before the
 * workspace is imported into that database (a membership names a login, so people come first).
 *
 *   1. CHECKS, before anything is written: the section's parts against the manifest, the rows of
 *      each table against its digest, the handed install vault key against the check value.
 *   2. ONE TRANSACTION on the offline database (no server runs on it): the people, their login
 *      methods (a sealed secret opened with the handed key) and their sign-ins; the section's
 *      keys of `meta` and `server_secrets` replace the fresh database's own (the target minted
 *      its own installation identity and keys when it was migrated); the Connect identity's
 *      generation goes up by one, so Connect tells the new server from the fenced old one; the
 *      install vault's data key, wrapped with the target's outside key, replaces the fresh one,
 *      so the moved secrets open; every table is read back against what was written; a mark
 *      with the package's digest makes a repeat a no-op.
 *
 * MEMORY holds the section's parts (people, logins, sign-ins and four keys: small by nature).
 * A secret never reaches an error text: refusals name tables, rows and keys.
 */
import { openInstallValue, writeWrappedInstallDataKey } from '@podium/runtime/install-vault'
import { bumpInstallationGeneration } from '@podium/runtime/installation-identity'
import type { SqlDatabase, SqlParam } from '@podium/runtime/sqlite'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { WORKSPACE_TABLES } from '../../store/workspace-manifest'
import { sectionPlan } from '../../store/workspace-package'
import {
  type Carried,
  encodeRow,
  installationCheckContext,
  installationSealName,
  type PackageManifest,
  type PartEntry,
  type RowsRecord,
  recordsOf,
  TableDigest,
  WorkspacePackageRefusal,
} from './format'
import { readPart } from './importer'
import type { PackageReader } from './package-io'
import { INSTALLATION_TABLES, type InstallationTable, sectionRule } from './tables'

/** The `meta` key that marks a section applied: the package's digest (an install key). */
export const INSTALLATION_APPLIED_KEY = 'server_move_installation_v1'

export interface InstallationImportOptions {
  /** The target's fresh database, offline: no server runs on it. */
  readonly db: SqlDatabase
  readonly reader: PackageReader
  readonly manifest: PackageManifest
  /** SHA-256 of the manifest: what the mark records. */
  readonly digest: string
  /** The install vault's data key, handed over beside the package; null when it has none. */
  readonly installKey: Buffer | null
  /** The handed install vault data key, wrapped with this machine's outside key. */
  readonly wrappedInstallKey: { readonly keyId: string; readonly wrapped: Buffer } | null
}

/** A carried value as SQLite takes it. */
function sqliteValue(carrier: string, value: Carried): SqlParam {
  if (value === null) return null
  switch (carrier) {
    case 'bool':
      return value === true ? 1 : 0
    case 'bytes':
      return Buffer.from(String(value), 'hex')
    case 'int':
    case 'ms':
      return typeof value === 'string' ? BigInt(value) : (value as number)
    case 'real':
      return Number(value)
    default:
      return String(value)
  }
}

/** The install tables that hold rows about one workspace (by `workspace_id`). */
const PER_WORKSPACE_INSTALL_TABLES = [
  'jobs',
  'member_window_presence',
  'workspace_lifecycle_events',
  'workspace_suspensions',
  'workspace_upload_charges',
  'workspace_usage',
  'workspace_state',
] as const

/**
 * FREE THE SEEDED WORKSPACE of a fresh candidate database. Migrating a new SQLite file seeds the
 * self-hosted workspace `workspaceId` (its feed, state row, default agent profiles, ...), and the
 * import takes only a free workspace id. On the candidate (an offline file no server serves, made
 * by this move) every row of that workspace goes, in one transaction: each workspace table's,
 * the install tables' rows about it, and the capture rows the deletes made. Nothing is done once
 * the section is applied (a run after a crash), and a database that holds people is refused.
 * False when there was nothing to do.
 */
export function clearSeededWorkspace(db: SqlDatabase, workspaceId: string): boolean {
  const applied = db
    .prepare('SELECT 1 AS one FROM meta WHERE key = ?')
    .get(INSTALLATION_APPLIED_KEY)
  if (applied !== undefined) return false
  if (db.prepare('SELECT 1 AS one FROM identity_user LIMIT 1').get() !== undefined) {
    throw new WorkspacePackageRefusal(
      'installation',
      'the candidate database already holds people; a server move imports into a fresh one',
    )
  }
  const columnsOf = (table: string): Set<string> =>
    new Set(
      (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name),
    )
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      let removed = 0
      const tables = [...WORKSPACE_TABLES, ...PER_WORKSPACE_INSTALL_TABLES]
      for (const table of tables) {
        const columns = columnsOf(table)
        if (columns.size === 0) continue
        const owner = columns.has('workspace_id')
          ? 'workspace_id'
          : columns.has('tenant_id')
            ? 'tenant_id'
            : undefined
        const deleted =
          owner === undefined
            ? db.prepare(`DELETE FROM "${table}"`).run()
            : db.prepare(`DELETE FROM "${table}" WHERE "${owner}" = ?`).run(workspaceId)
        removed += Number(deleted.changes)
      }
      // The capture triggers fired on these deletes; nothing reads their rows.
      if (columnsOf('sync_capture').size > 0) db.exec('DELETE FROM sync_capture')
      const broken = db.prepare('PRAGMA foreign_key_check').all()
      if (broken.length > 0) {
        throw new WorkspacePackageRefusal(
          'verify',
          `freeing the seeded workspace left ${broken.length} rows naming a removed one`,
        )
      }
      db.exec('COMMIT')
      return removed > 0
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

/**
 * APPLY THE INSTALLATION SECTION of `manifest` to `db`; false when it was applied before (the
 * mark holds this package's digest). Refuses, writing nothing, a package without a section, a
 * section that does not match its digests, a wrong install key, a database that already holds
 * people, or another package's section.
 */
export async function importInstallationSection(
  options: InstallationImportOptions,
): Promise<boolean> {
  const { db, manifest } = options
  const section = manifest.installation
  if (section === undefined) {
    throw new WorkspacePackageRefusal(
      'installation',
      'the package carries no installation section; a server move to a machine needs one',
    )
  }
  // 1. CHECKS: the install key, then every row against its table's digest.
  if (section.installVaultCheck !== null) {
    if (options.installKey === null) {
      throw new WorkspacePackageRefusal(
        'vault-key',
        'the installation has a vault; its data key must be handed over with the package',
      )
    }
    const check = vaultCheckValue(options.installKey, installationCheckContext(manifest.packageId))
    if (check !== section.installVaultCheck) {
      throw new WorkspacePackageRefusal(
        'vault-key',
        "the handed install vault key is not the installation's: its check value does not match the package",
      )
    }
  }
  const rows = new Map<InstallationTable, Carried[][]>(INSTALLATION_TABLES.map((t) => [t, []]))
  const received = new Map<string, TableDigest>()
  for (const index of section.parts) {
    const entry = manifest.parts[index] as PartEntry
    for (const record of recordsOf(await readPart(options.reader, entry)) as Iterable<RowsRecord>) {
      const [kind, table] = record
      const list = rows.get(table as InstallationTable)
      if (kind !== 'r' || list === undefined) {
        throw new WorkspacePackageRefusal(
          'format',
          `the installation section holds a record of ${table}`,
        )
      }
      const values = record[2] as Carried[]
      if (values.length !== sectionPlan(table).columns.length) {
        throw new WorkspacePackageRefusal('format', `a row of ${table} has the wrong width`)
      }
      list.push(values)
      const digest = received.get(table) ?? new TableDigest()
      received.set(table, digest)
      digest.add(values)
    }
  }
  for (const table of section.tables) {
    const got = received.get(table.name) ?? new TableDigest()
    if (got.hex() !== table.digest || got.rows !== table.rows) {
      throw new WorkspacePackageRefusal(
        'verify',
        `the rows of ${table.name} in the installation section do not match the manifest (${got.rows} of ${table.rows})`,
      )
    }
  }

  // The rows as written: a sealed secret opened with the handed key.
  const written = new Map<InstallationTable, Carried[][]>()
  for (const table of INSTALLATION_TABLES) {
    const plan = sectionPlan(table)
    const rule = sectionRule(table)
    const keyAt = plan.columns.findIndex((c) => c.name === (plan.key[0] ?? 'id'))
    written.set(
      table,
      (rows.get(table) ?? []).map((values) => {
        const out = [...values]
        for (const column of rule.sealed ?? []) {
          const at = plan.columns.findIndex((c) => c.name === column)
          const value = out[at]
          if (value === null || value === undefined) continue
          const name = installationSealName(table, column, String(out[keyAt]))
          if (options.installKey === null) {
            throw new WorkspacePackageRefusal(
              'vault-key',
              `${table}.${column} of ${String(out[keyAt])} is sealed and no install vault key was handed over`,
            )
          }
          out[at] = openInstallValue(options.installKey, 'ready', null, name, String(value))
        }
        return out
      }),
    )
  }

  // 2. ONE TRANSACTION.
  db.exec('BEGIN IMMEDIATE')
  try {
    const mark = (
      db.prepare('SELECT value FROM meta WHERE key = ?').get(INSTALLATION_APPLIED_KEY) as
        | { value: string }
        | undefined
    )?.value
    if (mark === options.digest) {
      db.exec('ROLLBACK')
      return false
    }
    if (mark !== undefined) {
      throw new WorkspacePackageRefusal(
        'another-package',
        "this database holds another package's installation section",
      )
    }
    if (db.prepare('SELECT 1 AS one FROM identity_user LIMIT 1').get() !== undefined) {
      throw new WorkspacePackageRefusal(
        'installation',
        'the target database already holds people; a server move imports into a fresh one',
      )
    }
    // A sign-in names the sign-in it was handed over from: the order of rows does not matter.
    db.exec('PRAGMA defer_foreign_keys = ON')
    for (const table of INSTALLATION_TABLES) {
      const plan = sectionPlan(table)
      const rule = sectionRule(table)
      const names = plan.columns.map((c) => `"${c.name}"`).join(', ')
      if (rule.keys !== undefined) {
        // The section owns these keys: the fresh database's own go.
        const remove = db.prepare(
          `DELETE FROM "${table}" WHERE "key" IN (SELECT value FROM json_each(?))`,
        )
        remove.run(JSON.stringify(rule.keys))
      }
      const insert = db.prepare(
        `INSERT INTO "${table}" (${names}) VALUES (${plan.columns.map(() => '?').join(', ')})`,
      )
      for (const values of written.get(table) ?? []) {
        insert.run(...plan.columns.map((c, i) => sqliteValue(c.carrier, values[i] ?? null)))
      }
    }
    // Read back: every table as it was written.
    for (const table of INSTALLATION_TABLES) {
      const plan = sectionPlan(table)
      const rule = sectionRule(table)
      const want = new TableDigest()
      for (const values of written.get(table) ?? []) want.add(values)
      const got = new TableDigest()
      const names = plan.columns.map((c) => `"${c.name}"`).join(', ')
      const read =
        rule.keys === undefined
          ? db.prepare(`SELECT ${names} FROM "${table}"`).all()
          : db
              .prepare(
                `SELECT ${names} FROM "${table}" WHERE "key" IN (SELECT value FROM json_each(?))`,
              )
              .all(JSON.stringify(rule.keys))
      for (const row of read) {
        got.add(encodeRow(table, plan.columns, row as Record<string, unknown>))
      }
      if (got.hex() !== want.hex() || got.rows !== want.rows) {
        throw new WorkspacePackageRefusal(
          'verify',
          `the rows of ${table} stored here do not match the installation section (${got.rows} of ${want.rows})`,
        )
      }
    }
    // The Connect identity of the new server: the old one's, one generation on.
    bumpInstallationGeneration(db)
    // The install vault's data key, wrapped with this machine's outside key.
    if (options.wrappedInstallKey !== null) {
      writeWrappedInstallDataKey(
        db,
        options.wrappedInstallKey.keyId,
        options.wrappedInstallKey.wrapped,
      )
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
      INSTALLATION_APPLIED_KEY,
      options.digest,
    )
    db.exec('COMMIT')
    return true
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
