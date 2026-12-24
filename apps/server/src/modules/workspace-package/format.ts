/**
 * THE WORKSPACE PACKAGE'S FORMAT (POD-9039; docs/design/workspace-package.md is the reference).
 *
 * A package is a MANIFEST and numbered PARTS. Each part is at most {@link MAX_PART_BYTES} and is
 * one of:
 *
 *   rows  newline-separated JSON records, UTF-8: `["r", <table>, [<values>]]` a row of `table`,
 *         `["f", <table>, <column>, <key value>, <value>]` a self-reference set after the rows of
 *         its table. Values are carried as {@link encodeValue} says, in the table's column order
 *         ({@link TablePlan}); `workspace_id` is never carried (the importer writes its own).
 *   file  the raw bytes of one file, or one chunk of a file larger than a part.
 *
 * The manifest names every part with its length and SHA-256, the source's schema level, the
 * format version, the workspace id, the source feed identity, the rows and the content digest of
 * each table, the files per class and the vault's check value. Its own SHA-256 is the package's
 * identity: an interrupted import resumes only with the same manifest.
 *
 * A package written for a server move to one of the workspace's own machines (POD-9043) also
 * carries an INSTALLATION SECTION: what a self-hosted installation needs beyond the workspace
 * (people's logins, the update signing key, the Connect identity). Its rows are in parts of
 * their own, which the workspace importer skips; only the machine target reads them, and every
 * other import refuses a package that has one ({@link InstallationSection}).
 */

import { createHash } from 'node:crypto'
import { TranscriptProof, UpdateKeyRotation } from '@podium/protocol'
import { z } from 'zod'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { PG_MIGRATIONS } from '../../migrations/pg/manifest.generated'
import { SCHEMA_LEVEL } from '../../migrations/schema-window'
import type { Carrier, ColumnPlan } from '../../store/workspace-package'

export const PACKAGE_FORMAT = 'podium-workspace-package'
export const PACKAGE_FORMAT_VERSION = 1

/** A rows part is closed once it reaches this many bytes. */
export const PART_BYTES = 8 * 1024 * 1024
/** No part is larger: a single row above it is refused by name. */
export const MAX_PART_BYTES = 16 * 1024 * 1024

/** The file classes the storage layer knows, by the first segment(s) of a key. */
export const FILE_CLASSES = [
  'artifact',
  'artifact-upload',
  'pending-upload',
  'machine-command-file',
  'transcript',
  'chat-pack',
  'chat-body',
] as const
export type FileClass = (typeof FILE_CLASSES)[number]

/** The class of a stored key, or undefined for a root the package does not know. */
export function fileClassOf(key: string): FileClass | undefined {
  if (key.startsWith('artifacts/.uploads/')) return 'artifact-upload'
  if (key.startsWith('artifacts/')) return 'artifact'
  if (key.startsWith('pending-uploads/')) return 'pending-upload'
  if (key.startsWith('machine-command-files/')) return 'machine-command-file'
  if (key.startsWith('transcripts/')) return 'transcript'
  if (key.startsWith('chat/')) return 'chat-pack'
  if (key.startsWith('chat-bodies/')) return 'chat-body'
  return undefined
}

/**
 * THE SCHEMA LEVEL a package is written at and read at: the build's schema level and the newest
 * migration both of its chains define (the chains share folder names since the Postgres baseline
 * froze). An importer refuses a package of any other level, naming both.
 */
export function buildSchemaLevel(): string {
  const newest = (list: readonly { name: string }[]) =>
    list
      .map((migration) => migration.name)
      .sort()
      .at(-1) ?? ''
  const sqlite = newest(DRIZZLE_MIGRATIONS)
  const pg = newest(PG_MIGRATIONS)
  if (sqlite !== pg) {
    throw new Error(`the migration chains disagree on the newest migration: ${sqlite}, ${pg}`)
  }
  return `${SCHEMA_LEVEL}/${sqlite}`
}

/** The newest migration a schema level names: what a database made at that level has applied. */
export function schemaLevelMigration(level: string): string {
  return level.slice(level.indexOf('/') + 1)
}

const Sha = z.string().regex(/^[0-9a-f]{64}$/)

export const PartEntry = z.discriminatedUnion('kind', [
  z
    .object({
      index: z.number().int().min(0),
      kind: z.literal('rows'),
      bytes: z.number().int().min(0),
      sha256: Sha,
    })
    .strict(),
  z
    .object({
      index: z.number().int().min(0),
      kind: z.literal('file'),
      bytes: z.number().int().min(0),
      sha256: Sha,
      /** The file's storage key, relative to the workspace. */
      key: z.string().min(1),
      class: z.enum(FILE_CLASSES),
      /** Where this chunk starts in the file. */
      offset: z.number().int().min(0),
      /** The whole file's size and SHA-256. */
      size: z.number().int().min(0),
      fileSha256: Sha,
    })
    .strict(),
])
export type PartEntry = z.infer<typeof PartEntry>

const CarrierSchema = z.enum(['int', 'real', 'bool', 'text', 'json', 'time', 'ms', 'bytes'])

export const TableEntry = z
  .object({
    name: z.string().min(1),
    columns: z.array(z.object({ name: z.string(), carrier: CarrierSchema }).strict()),
    rows: z.number().int().min(0),
    /** {@link TableDigest} of the rows as exported. */
    digest: Sha,
    /** The lowest and highest auto-numbered id, for a table that has them and rows. */
    ids: z.object({ min: z.number().int(), max: z.number().int() }).strict().optional(),
  })
  .strict()
export type TableEntry = z.infer<typeof TableEntry>

/**
 * THE INSTALLATION SECTION (POD-9043; `tables.ts` INSTALLATION_RULES decides every identity and
 * install table): its tables with their digests, the rows parts that hold them, and the check
 * value of the install vault's data key, which is handed over beside the package as the
 * workspace's is. Secrets in it are sealed under that key for the trip.
 */
export const InstallationSection = z
  .object({
    tables: z.array(TableEntry),
    /** The rows parts that hold the section's rows; no workspace row is in them. */
    parts: z.array(z.number().int().min(0)),
    /** `vaultCheckValue(installDataKey, installationCheckContext(packageId))`; null without one. */
    installVaultCheck: z.string().nullable(),
  })
  .strict()
export type InstallationSection = z.infer<typeof InstallationSection>

/**
 * THE MOVE'S UPDATE KEY RECORD (POD-9045): the source's update public key, which its machines
 * pin, and the rotation it signed with that key to the target's update key while fenced. A
 * signature, not a secret: the private key never leaves the source. The target serves the
 * rotation in the hello of the moved workspace, so a machine reaches the target's key by the
 * one rule it already has (`acceptsUpdateKeyRotation`). `rotation` is null when the target
 * publishes no update key.
 */
export const ManifestUpdateKey = z
  .object({
    publicKey: z.string().min(1),
    rotation: UpdateKeyRotation.strict().nullable(),
  })
  .strict()
export type ManifestUpdateKey = z.infer<typeof ManifestUpdateKey>

export const PackageManifest = z
  .object({
    format: z.literal(PACKAGE_FORMAT),
    version: z.literal(PACKAGE_FORMAT_VERSION),
    packageId: z.string().min(1),
    workspaceId: z.string().min(1),
    createdAt: z.string(),
    schemaLevel: z.string().min(1),
    source: z.object({ feedId: z.string(), epoch: z.string() }).strict(),
    /**
     * `vaultCheckValue(dataKey, vaultCheckContext(packageId))` of the source's workspace vault
     * data key; null when the source workspace has none. The key itself is never in a package.
     */
    vaultCheck: z.string().nullable(),
    tables: z.array(TableEntry),
    files: z.record(
      z.enum(FILE_CLASSES),
      z.object({ files: z.number().int().min(0), bytes: z.number().int().min(0) }).strict(),
    ),
    parts: z.array(PartEntry),
    /** A hosted move already copied these files before the fence. No transcript parts. */
    transcripts: TranscriptProof.optional(),
    /** Only in a package for a server move to a machine; see {@link InstallationSection}. */
    installation: InstallationSection.optional(),
    /** Only in a package for a move to another update key; see {@link ManifestUpdateKey}. */
    updateKey: ManifestUpdateKey.optional(),
  })
  .strict()
export type PackageManifest = z.infer<typeof PackageManifest>

/** The context the vault check value is made in: one package, never reusable for another. */
export const vaultCheckContext = (packageId: string) => `workspace-package\0${packageId}`

/** The context of the install vault's check value: one package's installation section. */
export const installationCheckContext = (packageId: string) =>
  `workspace-package-installation\0${packageId}`

/** The name a secret of the installation section is sealed under for the trip: bound to its cell. */
export const installationSealName = (table: string, column: string, key: string) =>
  `workspace-package-installation:${table}.${column}:${key}`

export const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

// ---------------------------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------------------------

/** A carried value: JSON null, number, boolean or string. */
export type Carried = null | number | boolean | string

const SAFE = BigInt(Number.MAX_SAFE_INTEGER)

/**
 * A value as the store read it, carried by its column's carrier:
 *
 *   int    a JSON number while within 2^53, else its decimal text (read as text on both engines)
 *   real   a JSON number
 *   bool   true or false (SQLite's 0/1, Postgres's boolean)
 *   text   a string
 *   json   the JSON document's TEXT as a string, byte for byte (SQLite text, Postgres json/jsonb)
 *   time   the ISO text `toISOString()` writes; '' and U+FFFF are the before-all and after-all
 *          sentinels (Postgres -infinity and infinity)
 *   ms     epoch milliseconds as an int (the identity package's timestamps)
 *   bytes  lower-case hex
 *
 * NULL is JSON null whatever the carrier.
 */
export function encodeValue(carrier: Carrier, raw: unknown): Carried {
  if (raw === null || raw === undefined) return null
  switch (carrier) {
    case 'int':
    case 'ms': {
      if (raw instanceof Date) return raw.getTime()
      const text = String(raw).trim()
      if (!/^-?\d+$/.test(text)) throw new TypeError('the stored value is not an integer')
      const value = typeof raw === 'bigint' ? raw : BigInt(text)
      return value <= SAFE && value >= -SAFE ? Number(value) : value.toString()
    }
    case 'time': {
      // Postgres stores a timestamp normalised and reads it back as `toISOString()` text; a
      // package carries that form from either engine, the sentinels as they are.
      const text = raw instanceof Date ? raw.toISOString() : String(raw)
      if (text === '' || text === '\uffff') return text
      const at = new Date(text)
      return Number.isNaN(at.getTime()) ? text : at.toISOString()
    }
    case 'real':
      return Number(raw)
    case 'bool':
      return raw === true || raw === 1 || raw === 1n || raw === '1' || raw === 't' || raw === 'true'
    case 'bytes':
      return Buffer.from(raw as Uint8Array).toString('hex')
    default:
      return typeof raw === 'string' ? raw : String(raw)
  }
}

/**
 * What a refused value looked like, for the error: its type and, for text, its shape with
 * every letter `a` and every digit `9`. The value itself never reaches an error text (it may
 * be a secret).
 */
function shapeOf(raw: unknown): string {
  if (typeof raw !== 'string') return raw instanceof Date ? 'a Date' : typeof raw
  return `a string shaped '${raw
    .slice(0, 40)
    .replace(/[A-Za-z]/g, 'a')
    .replace(/\d/g, '9')}'`
}

/** One row as read (by column name), carried in `columns`' order. */
export function encodeRow(
  table: string,
  columns: readonly ColumnPlan[],
  row: Readonly<Record<string, unknown>>,
): Carried[] {
  return columns.map((column) => {
    try {
      return encodeValue(column.carrier, row[column.name])
    } catch (error) {
      throw new Error(
        `workspace package: ${table}.${column.name} holds a value its ${column.carrier} column cannot carry (${error instanceof Error ? error.message : String(error)}; read as ${shapeOf(row[column.name])})`,
      )
    }
  })
}

/** A carried integer as a bigint (an id to shift). */
export const carriedInt = (value: Carried): bigint | null =>
  value === null ? null : BigInt(typeof value === 'boolean' ? Number(value) : value)

/** A bigint back to its carried form. */
export const intCarried = (value: bigint): Carried =>
  value <= SAFE && value >= -SAFE ? Number(value) : value.toString()

// ---------------------------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------------------------

const MOD = 1n << 256n

/**
 * A TABLE'S CONTENT DIGEST: the sum, modulo 2^256, of the SHA-256 of each row's carried JSON.
 * A sum does not depend on the order rows are read in, so it can be kept across parts in the
 * importer's state and computed on the target with any reading order.
 */
export class TableDigest {
  private sum = 0n
  rows = 0

  add(values: readonly Carried[]): void {
    this.sum = (this.sum + BigInt(`0x${sha256Hex(JSON.stringify(values))}`)) % MOD
    this.rows += 1
  }

  hex(): string {
    return this.sum.toString(16).padStart(64, '0')
  }

  static from(hex: string, rows: number): TableDigest {
    const digest = new TableDigest()
    digest.sum = BigInt(`0x${hex}`)
    digest.rows = rows
    return digest
  }
}

// ---------------------------------------------------------------------------------------------
// Records of a rows part
// ---------------------------------------------------------------------------------------------

export type RowsRecord =
  | readonly ['r', string, Carried[]]
  | readonly ['f', string, string, Carried, Carried]

/** Split a rows part into its records. */
export function* recordsOf(part: Uint8Array): Generator<RowsRecord> {
  const text = Buffer.from(part.buffer, part.byteOffset, part.byteLength).toString('utf8')
  let at = 0
  while (at < text.length) {
    let end = text.indexOf('\n', at)
    if (end === -1) end = text.length
    if (end > at) yield JSON.parse(text.slice(at, end)) as RowsRecord
    at = end + 1
  }
}

/** Why the importer or the exporter refused, in plain words; nothing was written. */
export class WorkspacePackageRefusal extends Error {
  constructor(
    readonly code:
      | 'not-fenced'
      | 'importing'
      | 'format'
      | 'schema-level'
      | 'part-digest'
      | 'part-missing'
      | 'workspace-exists'
      | 'another-package'
      | 'incomplete'
      | 'verify'
      | 'vault-key'
      | 'row-too-large'
      | 'unknown-file'
      | 'account-missing'
      | 'installation'
      | 'sealed',
    message: string,
  ) {
    super(message)
    this.name = 'WorkspacePackageRefusal'
  }
}
