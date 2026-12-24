/**
 * THE WORKSPACE PACKAGE IMPORTER (POD-9039; docs/design/workspace-package.md).
 *
 * Reads a package into this server's database and file storage, on either engine:
 *
 *   1. CHECKS, before anything is written: the manifest parses and is of this format, the
 *      package's schema level is this build's (refused naming both), every part is there with its
 *      length and SHA-256, and the handed vault key matches the package's check value.
 *   2. BEGIN (`WorkspaceLifecycle.beginImport`): the workspace is provisioned with a NEW feed
 *      identity and an empty change log, born suspended `importing`. An id that exists is refused,
 *      unless it is being imported from the SAME package (equal manifest digest): then the import
 *      resumes where its progress row says. Then, in the workspace's system write, a block of ids
 *      is reserved for each auto-numbered table and the progress row is written.
 *   3. THE PARTS, in order from the progress row's next part. A rows part is written in ONE
 *      system write, in batches of {@link INSERT_BATCH} rows, with the progress row: a repeated
 *      part finds the progress row past it and writes nothing. A file is streamed to storage
 *      outside any transaction, every part and the whole file verified by digest, then the
 *      progress row moves past it; a repeated file is put again, the same bytes.
 *   4. FINISH: the parts' digests against the manifest, the target's rows re-read against the
 *      digests of what was written, the files counted, the vault key checked and stored as this
 *      server stores vault keys, the jobs the rows imply scheduled, then `importing` is lifted.
 *
 * SEALED VALUES (POD-9145, `sealed.ts`) are bound to the workspace id. In step 3 each is opened
 * with the handed data key under the manifest's (source) id and sealed again under the id this
 * import writes, before its row is written; one that already opens under the target's id is left
 * as it is. Once every part is in, before `beforeFinish` and before the workspace opens, every
 * stored sealed value is opened under the target's id and its keyed digest checked against the
 * one taken from the source's value.
 *
 * ABORT removes everything the import wrote with the workspace purge's statements, files
 * included, and frees the id (`abortImport`).
 *
 * THE INSTALLATION SECTION (POD-9043) is not the workspace's: a package that carries one is
 * refused ({@link refuseInstallationSection}) unless the caller is the server move to a machine,
 * which applies the section first (`installation.ts`) and passes `installation: 'applied'`; its
 * parts are then passed over here.
 *
 * Memory: one part (at most 16 MiB) and one batch; the progress row holds two digests a table.
 */
import { createHash } from 'node:crypto'
import { type BlobStore, blobKey } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { vaultDataKeyId } from '@podium/runtime/vault-envelope'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { z } from 'zod'
import type { StoreDatabase } from '../../store'
import { CredentialsRepository } from '../../store/credentials'
import { systemWriteQueries } from '../../store/executor/sync-drizzle'
import {
  IMPLIED_JOB_CASES,
  type ImpliedJobCaseName,
  missingAccounts,
  PACKAGE_PAGE,
  reserveIds,
  tablePlan,
  WorkspacePackageStatements,
} from '../../store/workspace-package'
import {
  WorkspacePurgeInstallStatements,
  WorkspacePurgeStatements,
} from '../../store/workspace-purge'
import { LifecycleRefusal, systemWrite } from '../../workspace-lifecycle'
import { jobKinds } from '../jobs/kinds'
import { loadServerJobKinds } from '../jobs/server-kinds'
import { purgeWorkspaceRows } from '../workspace-purge/purge-rows'
import {
  buildSchemaLevel,
  type Carried,
  carriedInt,
  encodeRow,
  FILE_CLASSES,
  type FileClass,
  fileClassOf,
  intCarried,
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_VERSION,
  PackageManifest,
  type PartEntry,
  type RowsRecord,
  recordsOf,
  sha256Hex,
  TableDigest,
  vaultCheckContext,
  WorkspacePackageRefusal,
} from './format'
import type { PackageReader } from './package-io'
import { removeFiles } from './remove-files'
import {
  addSealed,
  type ResealContext,
  resealRow,
  SEALED_COLUMNS,
  type SealedColumnRule,
  type SealedSum,
  sealedColumnsOf,
  sealedDigestKey,
  storedSealedDigest,
  unclassedSealedColumn,
} from './sealed'
import {
  AUTOINC_REFERENCES,
  AUTOINC_TABLES,
  type AutoincTable,
  exportedTables,
  INSTALLATION_TABLES,
  leftOut,
  RESET_COLUMNS,
} from './tables'

/** Rows one insert statement writes. */
export const INSERT_BATCH = 500

/**
 * WHO A MEMBERSHIP'S ACCOUNT IS on this server (`identity_membership.account_id`, a person's
 * login, which stays behind): the id to write for the source's, or null for none (the member
 * binds a login here later). Without one, the source's account ids are kept.
 */
export type AccountBinding = (sourceAccountId: string) => string | null

export interface ImportProgress {
  readonly phase: 'check' | 'parts' | 'finish' | 'done'
  readonly part: number
  readonly parts: number
  readonly rows: number
  readonly bytes: number
}

/** By table and column: the value written in place of the package's, or how it is made from it. */
export type ColumnResets = Readonly<
  Record<string, Readonly<Record<string, Carried | ((value: Carried) => Carried)>>>
>

export interface ImportOptions {
  readonly database: StoreDatabase
  readonly reader: PackageReader
  /** The workspace's file storage on this server. */
  readonly files: BlobStore
  /** The workspace's vault data key, handed over beside the package; null when it has none. */
  readonly vaultKey: Buffer | null
  readonly accounts?: AccountBinding
  /**
   * The workspace id to import as; the manifest's by default. A move to the hosted service
   * imports a self-hosted package (`local`) as the id the import grant names (POD-9040). Rows
   * never carry their workspace id, so nothing else changes.
   */
  readonly workspaceId?: WorkspaceId
  /**
   * Columns the caller resets, by table, as {@link RESET_COLUMNS} does: the value written (and
   * verified) in place of the source's. A move to the hosted service drops the source's own
   * login ids and machine presence this way (POD-9040).
   */
  readonly resetColumns?: ColumnResets
  /**
   * Called once every part is in, before finish verifies and opens the workspace, outside any
   * transaction; a throw stops the import there, `importing` still set, resumable (POD-9040: the
   * hosted import checks its mover and plan here, and closes the door on an abort).
   */
  readonly beforeFinish?: (workspaceId: WorkspaceId) => Promise<void>
  /** Who imports, for the lifecycle history. */
  readonly by?: string
  /** `full` reads every part before beginning (the default); `sizes` checks only presence. */
  readonly check?: 'full' | 'sizes'
  /**
   * A package with an installation section is refused unless the caller applied the section
   * (the server move to a machine, `installation.ts`): then its parts are passed over.
   */
  readonly installation?: 'applied'
  /** The hosted job has checked the grant-bound transcript proof. */
  readonly verifiedTranscripts?: string
  readonly progress?: (progress: ImportProgress) => void
  /** Tests: called at points of a part; a throw is a crash there. */
  readonly hooks?: {
    /** Inside a part's transaction, after its writes, before its progress row. */
    readonly inPart?: (index: number) => void
    /** After a part's transaction committed. */
    readonly afterPart?: (index: number) => void
  }
  readonly now?: () => number
}

/** What a finished import did. */
export interface ImportResult {
  readonly workspaceId: WorkspaceId
  readonly digest: string
  readonly rows: number
  readonly files: number
  readonly jobs: Readonly<Record<string, number>>
  /** Per table, the sealed values opened under this workspace's id and checked (POD-9145). */
  readonly sealed: Readonly<Record<string, number>>
  /** False when the import had already finished (a repeat), and nothing was done. */
  readonly finished: boolean
}

/** The importer's progress row (`workspace_meta`, key `workspace_import.v1`). */
const ImportState = z
  .object({
    v: z.literal(1),
    packageId: z.string(),
    digest: z.string(),
    nextPart: z.number().int().min(0),
    /** The shift of each auto-numbered table's ids, as decimal text. */
    offsets: z.record(z.string(), z.string()),
    /** Per table: the digest of the rows as received (`p`) and as written (`t`), and counts. */
    tables: z.record(
      z.string(),
      z.object({ p: z.string(), pn: z.number(), t: z.string(), tn: z.number() }).strict(),
    ),
    files: z.record(z.string(), z.object({ files: z.number(), bytes: z.number() }).strict()),
    /**
     * Per table with sealed values: the sum of their keyed digests as opened from the package
     * (`d`), and their count (POD-9145). Absent in a state written before it: then the check
     * before the workspace opens refuses, as a value written by such a run is not re-sealed.
     */
    sealed: z.record(z.string(), z.object({ d: z.string(), n: z.number() }).strict()).optional(),
  })
  .strict()
type ImportState = z.infer<typeof ImportState>

const decoder = new TextDecoder()

/** Files stored at the same time, and the bytes after which no further one starts. */
const FILES_AHEAD = 16
const BYTES_AHEAD = 64 * 1024 * 1024

type FileEntry = Extract<PartEntry, { kind: 'file' }>
interface FileParts {
  readonly first: FileEntry
  readonly chunks: readonly FileEntry[]
  readonly fileClass: FileClass
}
interface StoredFile {
  readonly parts: FileParts
  readonly stored: Promise<number>
}

/** Read and check a package's manifest; its digest. */
export async function readManifest(
  reader: PackageReader,
): Promise<{ manifest: PackageManifest; digest: string }> {
  const bytes = await reader.readManifest()
  if (bytes === undefined)
    throw new WorkspacePackageRefusal('format', 'the package has no manifest')
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new WorkspacePackageRefusal('format', 'the package manifest is not JSON')
  }
  const head = parsed as { format?: unknown; version?: unknown }
  if (head?.format !== PACKAGE_FORMAT) {
    throw new WorkspacePackageRefusal('format', 'this is not a Podium workspace package')
  }
  if (head.version !== PACKAGE_FORMAT_VERSION) {
    throw new WorkspacePackageRefusal(
      'format',
      `the package is format version ${String(head.version)}; this server reads version ${PACKAGE_FORMAT_VERSION}`,
    )
  }
  const result = PackageManifest.safeParse(parsed)
  if (!result.success) {
    throw new WorkspacePackageRefusal('format', 'the package manifest is malformed')
  }
  const manifest = result.data
  if (
    manifest.transcripts &&
    (manifest.installation ||
      manifest.files.transcript?.bytes !== manifest.transcripts.bytes ||
      manifest.files.transcript?.files !== manifest.transcripts.files ||
      manifest.parts.some(
        (part) =>
          part.kind === 'file' &&
          (part.class === 'transcript' || fileClassOf(part.key) === 'transcript'),
      ))
  ) {
    throw new WorkspacePackageRefusal(
      'format',
      'the pre-copied transcript set conflicts with the package',
    )
  }
  const level = buildSchemaLevel()
  if (manifest.schemaLevel !== level) {
    throw new WorkspacePackageRefusal(
      'schema-level',
      `the package was written at schema level ${manifest.schemaLevel} and this server is at ${level}; both must be the same`,
    )
  }
  manifest.parts.forEach((part, i) => {
    if (part.index !== i) throw new WorkspacePackageRefusal('format', 'the part list has a gap')
  })
  const tables = exportedTables()
  const named = manifest.tables.map((table) => table.name)
  if (named.length !== tables.length || named.some((name, i) => name !== tables[i])) {
    throw new WorkspacePackageRefusal(
      'format',
      'the package carries other tables than this server exports at its schema level',
    )
  }
  const section = manifest.installation
  if (section !== undefined) {
    const sectionNamed = section.tables.map((table) => table.name)
    if (
      sectionNamed.length !== INSTALLATION_TABLES.length ||
      sectionNamed.some((name, i) => name !== INSTALLATION_TABLES[i]) ||
      section.parts.some((index) => manifest.parts[index]?.kind !== 'rows')
    ) {
      throw new WorkspacePackageRefusal(
        'format',
        "the package's installation section names other tables or parts than this server writes",
      )
    }
  }
  return { manifest, digest: sha256Hex(bytes) }
}

/**
 * REFUSE AN INSTALLATION SECTION (POD-9043): people's logins and a self-hosted server's keys are
 * not a workspace's. Every import but the server move to a machine refuses a package that carries
 * one, before anything is written; the hosted import routes call this at `begin`.
 */
export function refuseInstallationSection(manifest: PackageManifest): void {
  if (manifest.installation === undefined) return
  throw new WorkspacePackageRefusal(
    'installation',
    "the package carries an installation section (people's logins and the server's own keys); only a server move to one of the workspace's machines reads it, and this import does not",
  )
}

/** Part `entry`'s bytes, refused when missing, of another length or another digest. */
export async function readPart(reader: PackageReader, entry: PartEntry): Promise<Uint8Array> {
  const bytes = await reader.readPart(entry.index)
  if (bytes === undefined) {
    throw new WorkspacePackageRefusal(
      'part-missing',
      `part ${entry.index} of the package is missing`,
    )
  }
  if (bytes.byteLength !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
    throw new WorkspacePackageRefusal(
      'part-digest',
      `part ${entry.index} of the package does not match its digest in the manifest`,
    )
  }
  return bytes
}

/** Every part present (and, `full`, of its digest) before a row is written. */
async function checkParts(
  reader: PackageReader,
  manifest: PackageManifest,
  check: 'full' | 'sizes',
  from: number,
): Promise<void> {
  for (const entry of manifest.parts.slice(from)) {
    if (check === 'full') {
      await readPart(reader, entry)
      continue
    }
    const present =
      reader.hasPart !== undefined
        ? await reader.hasPart(entry.index)
        : (await reader.readPart(entry.index)) !== undefined
    if (!present) {
      throw new WorkspacePackageRefusal(
        'part-missing',
        `part ${entry.index} of the package is missing`,
      )
    }
  }
}

function checkVaultKey(manifest: PackageManifest, key: Buffer | null): void {
  if (manifest.vaultCheck === null) return
  if (key === null) {
    throw new WorkspacePackageRefusal(
      'vault-key',
      'the workspace has a vault; its data key must be handed over with the package',
    )
  }
  if (vaultCheckValue(key, vaultCheckContext(manifest.packageId)) !== manifest.vaultCheck) {
    throw new WorkspacePackageRefusal(
      'vault-key',
      "the handed vault key is not the workspace's: its check value does not match the package",
    )
  }
}

const parseState = (text: string | undefined): ImportState | undefined =>
  text === undefined ? undefined : ImportState.parse(JSON.parse(text))

/** The import of one package: what every step shares. */
class Import {
  readonly workspaceId: WorkspaceId
  private readonly now: () => number
  private readonly by: string
  /** The installation section's parts: passed over (the caller applied them). */
  private readonly sectionParts: ReadonlySet<number>
  /** `credentials.type` by id, for a credential secret's binding: rows written, then stored. */
  private readonly credentialTypes = new Map<string, string>()
  private credentialTypesRead = false
  private sealing: ResealContext | undefined
  rows = 0
  bytes = 0
  /** The files being stored now, by the index of their first part ({@link storeAhead}). */
  private readonly ahead = new Map<number, StoredFile>()

  constructor(
    readonly options: ImportOptions,
    readonly manifest: PackageManifest,
    readonly digest: string,
  ) {
    this.workspaceId = options.workspaceId ?? (manifest.workspaceId as WorkspaceId)
    this.now = options.now ?? Date.now
    this.by = options.by ?? 'workspace-package'
    this.sectionParts = new Set(manifest.installation?.parts ?? [])
  }

  private get lifecycle() {
    return this.options.database.workspaceLifecycle
  }

  /** What every sealed value is opened and sealed with (POD-9145). */
  private get reseal(): ResealContext {
    this.sealing ??= {
      dataKey: this.options.vaultKey,
      digestKey: this.options.vaultKey === null ? null : sealedDigestKey(this.options.vaultKey),
      source: this.manifest.workspaceId,
      target: this.workspaceId,
      lookups: { credentialType: (id) => this.credentialTypes.get(id) },
    }
    return this.sealing
  }

  /** Read the stored credentials' types once: a resumed import wrote them in an earlier run. */
  private async readCredentialTypes(): Promise<void> {
    if (this.credentialTypesRead) return
    this.credentialTypesRead = true
    await this.options.database.readWorkspaceConsistently(this.workspaceId, async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      await eachStored(statements, 'credentials', (row) => {
        if (!this.credentialTypes.has(String(row.id)))
          this.credentialTypes.set(String(row.id), String(row.type))
      })
    })
  }

  /**
   * A written row's sealed value, re-sealed for this workspace in place (`sealed.ts`); its keyed
   * digest added to `sums`. Refuses a value sealed under the workspace's key in a column the
   * package does not class as sealed.
   */
  private async resealWritten(
    table: string,
    written: Carried[],
    sums: Map<string, TableDigest>,
  ): Promise<void> {
    const dataKey = this.reseal.dataKey
    if (dataKey !== null) {
      const unclassed = unclassedSealedColumn(table, written, vaultDataKeyId(dataKey))
      if (unclassed !== undefined) {
        throw new WorkspacePackageRefusal(
          'sealed',
          `${table}.${unclassed} holds a value sealed under the workspace's vault, and the package does not class that column as sealed`,
        )
      }
    }
    if (table === 'credentials') {
      const plan = tablePlan(table)
      const id = written[plan.columns.findIndex((c) => c.name === 'id')]
      const type = written[plan.columns.findIndex((c) => c.name === 'type')]
      this.credentialTypes.set(String(id), String(type))
      return
    }
    if (table === 'credential_secrets') {
      const id = written[tablePlan(table).columns.findIndex((c) => c.name === 'credential_id')]
      if (!this.credentialTypes.has(String(id))) await this.readCredentialTypes()
    }
    const mac = resealRow(table, written, this.reseal)
    if (mac !== undefined) addSealed(sums, table, mac)
  }

  /**
   * THE SEALED CHECK, before the workspace opens (POD-9145): every stored sealed value opens under
   * this workspace's id, and per table the keyed digests of the values opened here sum to those
   * taken from the package's values. Names tables and counts, never a value.
   */
  async verifySealed(state: ImportState): Promise<Record<string, number>> {
    const tables = this.manifest.tables
      .map((table) => table.name)
      .filter((name) => name in SEALED_COLUMNS)
    const got = new Map<string, TableDigest>()
    const context = this.reseal
    await this.options.database.readWorkspaceConsistently(this.workspaceId, async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      await eachStored(statements, 'credentials', (row) => {
        this.credentialTypes.set(String(row.id), String(row.type))
      })
      for (const table of tables) {
        const columns = tablePlan(table).columns
        await eachStored(statements, table, (row) => {
          const mac = storedSealedDigest(table, encodeRow(table, columns, row), context)
          if (mac !== undefined) addSealed(got, table, mac)
        })
      }
    })
    const counts: Record<string, number> = {}
    for (const table of tables) {
      const want: SealedSum = state.sealed?.[table] ?? { d: new TableDigest().hex(), n: 0 }
      const have = got.get(table) ?? new TableDigest()
      if (have.hex() !== want.d || have.rows !== want.n) {
        throw new WorkspacePackageRefusal(
          'verify',
          `the sealed values of ${table} opened here do not match the source's (${have.rows} of ${want.n})`,
        )
      }
      counts[table] = have.rows
    }
    return counts
  }

  private report(phase: ImportProgress['phase'], part: number): void {
    this.options.progress?.({
      phase,
      part,
      parts: this.manifest.parts.length,
      rows: this.rows,
      bytes: this.bytes,
    })
  }

  /** Step 2: begin, or resume the same package. The progress row. */
  async begin(): Promise<ImportState> {
    await this.lifecycle.beginImport(
      this.workspaceId,
      this.by,
      JSON.stringify({ packageId: this.manifest.packageId, digest: this.digest }),
    )
    return await this.lifecycle.inImport(this.workspaceId, async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      const known = parseState(await statements.readImportState())
      if (known !== undefined) {
        if (known.digest !== this.digest) {
          throw new WorkspacePackageRefusal(
            'another-package',
            `workspace ${this.workspaceId} is being imported from another package (${known.packageId})`,
          )
        }
        return known
      }
      const offsets: Record<string, string> = {}
      for (const entry of this.manifest.tables) {
        if (!(AUTOINC_TABLES as readonly string[]).includes(entry.name) || entry.ids === undefined)
          continue
        const span = BigInt(entry.ids.max) - BigInt(entry.ids.min) + 1n
        const base = await reserveIds(this.options.database.queries.db, entry.name, span)
        offsets[entry.name] = (base - BigInt(entry.ids.min)).toString()
      }
      const state: ImportState = {
        v: 1,
        packageId: this.manifest.packageId,
        digest: this.digest,
        nextPart: 0,
        offsets,
        tables: Object.fromEntries(
          this.manifest.tables.map((table) => [
            table.name,
            { p: '0'.repeat(64), pn: 0, t: '0'.repeat(64), tn: 0 },
          ]),
        ),
        files: Object.fromEntries(FILE_CLASSES.map((name) => [name, { files: 0, bytes: 0 }])),
      }
      await statements.writeImportState(JSON.stringify(state))
      return state
    })
  }

  /** Step 3: every part from `state.nextPart`. */
  async parts(state: ImportState): Promise<ImportState> {
    let current = state
    const parts = this.manifest.parts
    try {
      while (current.nextPart < parts.length) {
        const entry = parts[current.nextPart] as PartEntry
        this.report('parts', entry.index)
        current =
          entry.kind === 'rows' ? await this.rowsPart(current, entry) : await this.filePart(current)
        this.options.hooks?.afterPart?.(entry.index)
      }
    } finally {
      // No put may outlive this step: an abort lists and deletes the files next.
      await Promise.allSettled([...this.ahead.values()].map((file) => file.stored))
      this.ahead.clear()
    }
    return current
  }

  /** The values `values` of `table` as this server writes them. */
  /**
   * The columns of `table` whose stored values differ from the values written, for a refused
   * verify: the package's rows read again and transformed as they were, compared by key with the
   * rows read back. Names only: a value never reaches the refusal (it may be a secret).
   */
  private async differingColumns(table: string, state: ImportState): Promise<string[]> {
    const plan = tablePlan(table)
    const keyAt = (plan.key.length === 0 ? [] : plan.key).map((name) =>
      plan.columns.findIndex((column) => column.name === name),
    )
    const keyOf = (values: readonly Carried[]) => JSON.stringify(keyAt.map((i) => values[i]))
    const written = new Map<string, Carried[]>()
    for (const entry of this.manifest.parts) {
      if (entry.kind !== 'rows' || this.sectionParts.has(entry.index)) continue
      for (const record of recordsOf(
        await readPart(this.options.reader, entry),
      ) as Iterable<RowsRecord>) {
        if (record[0] === 'r' && record[1] === table) {
          const values = this.transform(table, record[2], state)
          written.set(keyOf(values), values)
        }
      }
    }
    const differing = new Set<string>()
    const rule = (SEALED_COLUMNS as Readonly<Record<string, SealedColumnRule | undefined>>)[table]
    const sealed = new Set(rule === undefined ? [] : sealedColumnsOf(rule))
    await this.options.database.readWorkspaceConsistently(this.workspaceId, async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      let after: unknown[] | undefined
      for (;;) {
        const page = await statements.page(table, after)
        for (const row of page) {
          if (leftOut(table, row)) continue
          const values = encodeRow(table, plan.columns, row)
          const want = written.get(keyOf(values))
          if (want === undefined) {
            differing.add('(the key)')
            continue
          }
          plan.columns.forEach((column, i) => {
            // A re-sealed value differs by design; the sealed check compares it opened.
            if (sealed.has(column.name)) return
            if (JSON.stringify(want[i]) !== JSON.stringify(values[i])) differing.add(column.name)
          })
        }
        if (page.length < PACKAGE_PAGE) return
        const last = page.at(-1) as Record<string, unknown>
        after = plan.key.map((column) => last[column])
      }
    })
    return [...differing]
  }

  private transform(table: string, values: readonly Carried[], state: ImportState): Carried[] {
    const plan = tablePlan(table)
    const out = [...values]
    const at = (column: string) => plan.columns.findIndex((c) => c.name === column)
    const own = state.offsets[table]
    if (own !== undefined) {
      const i = at('id')
      out[i] = intCarried((carriedInt(out[i] ?? null) ?? 0n) + BigInt(own))
    }
    for (const ref of AUTOINC_REFERENCES) {
      if (ref.table !== table) continue
      const offset = state.offsets[ref.of]
      if (offset === undefined) continue
      if (ref.where !== undefined && out[at(ref.where.column)] !== ref.where.equals) continue
      const i = at(ref.column)
      const value = out[i]
      if (value === null || value === undefined) continue
      if (typeof value === 'string' && !/^-?\d+$/.test(value)) continue
      const shifted = BigInt(value) + BigInt(offset)
      out[i] = plan.columns[i]?.carrier === 'text' ? shifted.toString() : intCarried(shifted)
    }
    for (const [column, value] of Object.entries(RESET_COLUMNS[table] ?? {}))
      out[at(column)] = value
    for (const [column, value] of Object.entries(this.options.resetColumns?.[table] ?? {})) {
      const i = at(column)
      if (i < 0) throw new Error(`workspace package: ${table} has no column ${column} to reset`)
      out[i] = typeof value === 'function' ? value(out[i] ?? null) : value
    }
    const accounts = this.options.accounts
    if (accounts !== undefined && table === 'identity_membership') {
      const i = at('account_id')
      const value = out[i]
      if (typeof value === 'string') out[i] = accounts(value)
    }
    return out
  }

  /** The logins the memberships among `writes` name, after the account binding. */
  private accountsNamed(
    writes: readonly ({ kind: 'r'; table: string; rows: Carried[][] } | { kind: 'f' })[],
  ): string[] {
    const at = tablePlan('identity_membership').columns.findIndex((c) => c.name === 'account_id')
    const ids = new Set<string>()
    for (const write of writes) {
      if (write.kind !== 'r' || write.table !== 'identity_membership') continue
      for (const row of write.rows) {
        const id = row[at]
        if (typeof id === 'string') ids.add(id)
      }
    }
    return [...ids]
  }

  /**
   * One rows part, in one system write with the progress row. A part of the installation section
   * writes no row: only the progress row moves past it.
   */
  private async rowsPart(state: ImportState, entry: PartEntry): Promise<ImportState> {
    const section = this.sectionParts.has(entry.index)
    const bytes = section ? new Uint8Array(0) : await readPart(this.options.reader, entry)
    const next: ImportState = structuredClone(state)
    const digests = new Map<string, { p: TableDigest; t: TableDigest }>()
    const digestOf = (table: string) => {
      let found = digests.get(table)
      if (found === undefined) {
        const was = next.tables[table]
        if (was === undefined) throw new WorkspacePackageRefusal('format', `no table ${table}`)
        found = { p: TableDigest.from(was.p, was.pn), t: TableDigest.from(was.t, was.tn) }
        digests.set(table, found)
      }
      return found
    }
    type Write =
      | { kind: 'r'; table: string; rows: Carried[][] }
      | {
          kind: 'f'
          reference: string
          refs: [Carried, Carried][]
        }
    const writes: Write[] = []
    const sealedSums = new Map<string, TableDigest>(
      Object.entries(next.sealed ?? {}).map(([table, sum]) => [
        table,
        TableDigest.from(sum.d, sum.n),
      ]),
    )
    let rows = 0
    for (const record of recordsOf(bytes) as Iterable<RowsRecord>) {
      if (record[0] === 'r') {
        const [, table, values] = record
        const plan = tablePlan(table)
        if (values.length !== plan.columns.length) {
          throw new WorkspacePackageRefusal('format', `a row of ${table} has the wrong width`)
        }
        const written = this.transform(table, values, next)
        await this.resealWritten(table, written, sealedSums)
        const digest = digestOf(table)
        digest.p.add(values)
        digest.t.add(written)
        rows += 1
        const last = writes.at(-1)
        if (last?.kind === 'r' && last.table === table && last.rows.length < INSERT_BATCH) {
          last.rows.push(written)
        } else writes.push({ kind: 'r', table, rows: [written] })
        continue
      }
      const [, table, column, key, value] = record
      const reference = `${table}.${column}`
      if (!tablePlan(table).selfReferences.includes(column)) {
        throw new WorkspacePackageRefusal('format', `${reference} is no self-reference`)
      }
      const last = writes.at(-1)
      if (last?.kind === 'f' && last.reference === reference && last.refs.length < INSERT_BATCH) {
        last.refs.push([key, value])
      } else writes.push({ kind: 'f', reference, refs: [[key, value]] })
    }
    for (const [table, digest] of digests) {
      next.tables[table] = {
        p: digest.p.hex(),
        pn: digest.p.rows,
        t: digest.t.hex(),
        tn: digest.t.rows,
      }
    }
    if (sealedSums.size > 0) {
      next.sealed = Object.fromEntries(
        [...sealedSums].map(([table, sum]) => [table, { d: sum.hex(), n: sum.rows }]),
      )
    }
    next.nextPart = entry.index + 1
    const accounts = this.accountsNamed(writes)
    const applied = await this.lifecycle.inImport(
      this.workspaceId,
      async (queries) => {
        const statements = new WorkspacePackageStatements(queries.db)
        const now = parseState(await statements.readImportState())
        // A REPEATED PART: the progress row is past it, its rows are in.
        if (now === undefined || now.digest !== this.digest || now.nextPart !== entry.index) {
          return now
        }
        const missing = await missingAccounts(this.options.database.queries.db, accounts)
        if (missing.length > 0) {
          throw new WorkspacePackageRefusal(
            'account-missing',
            `a member of the workspace names ${missing.length} login(s) this server does not have (${missing.slice(0, 3).join(', ')}); bind them with the import's account binding`,
          )
        }
        for (const write of writes) {
          if (write.kind === 'r') await statements.insert(write.table, JSON.stringify(write.rows))
          else await statements.setSelfReferences(write.reference, JSON.stringify(write.refs))
        }
        await statements.discardCapture()
        this.options.hooks?.inPart?.(entry.index)
        await statements.writeImportState(JSON.stringify(next))
        return next
      },
      'import-part',
    )
    if (applied === undefined || applied.digest !== this.digest) {
      throw new WorkspacePackageRefusal('another-package', 'the import was replaced while it ran')
    }
    if (applied === next) {
      this.rows += rows
      this.bytes += bytes.byteLength
    }
    return applied
  }

  /** The file whose first part is at `index`: its parts, checked against the class table. */
  private fileAt(index: number): FileParts {
    const parts = this.manifest.parts
    const first = parts[index] as FileEntry
    if (first.offset !== 0) {
      throw new WorkspacePackageRefusal('format', `part ${first.index} starts in a file's middle`)
    }
    const chunks: FileEntry[] = []
    for (let i = first.index; i < parts.length; i++) {
      const part = parts[i]
      if (part?.kind !== 'file' || part.key !== first.key || (i > first.index && part.offset === 0))
        break
      chunks.push(part)
    }
    const fileClass = fileClassOf(first.key)
    if (fileClass === undefined || fileClass !== first.class) {
      throw new WorkspacePackageRefusal(
        'unknown-file',
        `${first.key} is not of class ${first.class}`,
      )
    }
    return { first, chunks, fileClass }
  }

  /** Stream one file to storage, every part and the whole file verified. Its size. */
  private async storeFile({ first, chunks }: FileParts): Promise<number> {
    const reader = this.options.reader
    const whole = createHash('sha256')
    let at = 0
    let next = 0
    let written = 0
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const chunk = chunks[next]
          if (chunk === undefined) {
            if (written !== first.size || whole.digest('hex') !== first.fileSha256) {
              throw new WorkspacePackageRefusal(
                'part-digest',
                `${first.key} does not match its digest in the manifest`,
              )
            }
            controller.close()
            return
          }
          next += 1
          if (chunk.offset !== at) {
            throw new WorkspacePackageRefusal('format', `${first.key}'s parts leave a gap`)
          }
          const bytes = await readPart(reader, chunk)
          whole.update(bytes)
          at += bytes.byteLength
          written += bytes.byteLength
          controller.enqueue(bytes)
        } catch (error) {
          controller.error(error)
        }
      },
    })
    // OUTSIDE any transaction: storage is never called inside one.
    await this.options.files.put(blobKey(first.key), body)
    return written
  }

  /**
   * Start storing the files from part `index` on, a few at a time: with storage a round trip
   * away, one file after another made a workspace of 80,000 small files wait for hours. The
   * progress rows still move in order, so a crash puts at most these files again.
   */
  private storeAhead(index: number): void {
    let at = index
    let bytes = 0
    for (let files = 0; files < FILES_AHEAD && bytes < BYTES_AHEAD; files++) {
      if (this.manifest.parts[at]?.kind !== 'file') return
      let file = this.ahead.get(at)
      if (file === undefined) {
        const parts = this.fileAt(at)
        const stored = this.storeFile(parts)
        // Its own turn throws it; until then a refusal must not count as unhandled.
        stored.catch(() => {})
        file = { parts, stored }
        this.ahead.set(at, file)
      }
      bytes += file.parts.first.size
      at = (file.parts.chunks.at(-1) as FileEntry).index + 1
    }
  }

  /** One file (its parts from `state.nextPart`), streamed to storage, then the progress row. */
  private async filePart(state: ImportState): Promise<ImportState> {
    this.storeAhead(state.nextPart)
    const { parts, stored } = this.ahead.get(state.nextPart) as StoredFile
    const { first, chunks, fileClass } = parts
    const written = await stored
    this.ahead.delete(state.nextPart)
    this.bytes += written
    const last = chunks.at(-1) as PartEntry
    const advanced: ImportState = structuredClone(state)
    advanced.nextPart = last.index + 1
    const counted = advanced.files[fileClass] ?? { files: 0, bytes: 0 }
    advanced.files[fileClass] = { files: counted.files + 1, bytes: counted.bytes + written }
    const applied = await this.lifecycle.inImport(this.workspaceId, async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      const now = parseState(await statements.readImportState())
      if (now === undefined || now.digest !== this.digest || now.nextPart !== first.index) {
        return now
      }
      this.options.hooks?.inPart?.(first.index)
      await statements.writeImportState(JSON.stringify(advanced))
      return advanced
    })
    if (applied === undefined || applied.digest !== this.digest) {
      throw new WorkspacePackageRefusal('another-package', 'the import was replaced while it ran')
    }
    return applied
  }

  /** Step 4: verify, store the vault key, schedule the implied jobs, lift `importing`. */
  async finish(state: ImportState, sealed: Record<string, number>): Promise<ImportResult> {
    this.report('finish', this.manifest.parts.length)
    if (state.nextPart !== this.manifest.parts.length) {
      throw new WorkspacePackageRefusal(
        'incomplete',
        `the import stopped at part ${state.nextPart} of ${this.manifest.parts.length}`,
      )
    }
    // The rows received are the rows exported.
    for (const table of this.manifest.tables) {
      const got = state.tables[table.name]
      if (got === undefined || got.p !== table.digest || got.pn !== table.rows) {
        throw new WorkspacePackageRefusal(
          'verify',
          `the rows of ${table.name} received do not match the manifest (${got?.pn ?? 0} of ${table.rows})`,
        )
      }
    }
    // The rows stored are the rows written: the target read back, table by table.
    const stored = await this.options.database.readWorkspaceConsistently(
      this.workspaceId,
      async (queries) => {
        const statements = new WorkspacePackageStatements(queries.db)
        const out = new Map<string, TableDigest>()
        for (const table of this.manifest.tables)
          out.set(table.name, await digestStored(statements, table.name))
        return out
      },
    )
    for (const [table, digest] of stored) {
      const want = state.tables[table]
      if (want === undefined || digest.hex() !== want.t || digest.rows !== want.tn) {
        const columns = await this.differingColumns(table, state)
        throw new WorkspacePackageRefusal(
          'verify',
          `the rows of ${table} stored here do not match the rows written (${digest.rows} of ${want?.tn ?? 0}; differing in ${columns.length === 0 ? 'no single column' : columns.join(', ')})`,
        )
      }
    }
    // The files stored are the files exported.
    const counted = Object.fromEntries(
      FILE_CLASSES.map((name) => [name, { files: 0, bytes: 0 }]),
    ) as Record<FileClass, { files: number; bytes: number }>
    for await (const entry of this.options.files.list()) {
      const fileClass = fileClassOf(entry.key)
      if (fileClass === undefined) continue
      counted[fileClass].files += 1
      counted[fileClass].bytes += entry.size
    }
    for (const name of FILE_CLASSES) {
      const want = this.manifest.files[name] ?? { files: 0, bytes: 0 }
      const got = counted[name]
      if (got.files !== want.files || got.bytes !== want.bytes) {
        throw new WorkspacePackageRefusal(
          'verify',
          `the ${name} files stored here (${got.files}, ${got.bytes} bytes) do not match the package (${want.files}, ${want.bytes} bytes)`,
        )
      }
    }
    // The vault: checked against the handed key, wrapped as this server wraps vault keys.
    checkVaultKey(this.manifest, this.options.vaultKey)
    let vault: { keyId: string; wrapped: Buffer } | undefined
    if (this.manifest.vaultCheck !== null && this.options.vaultKey !== null) {
      const provider = await this.options.database.vaultKeyProvider()
      vault = {
        keyId: provider.keyId,
        wrapped: await provider.wrap(this.options.vaultKey, this.workspaceId),
      }
    }
    await loadServerJobKinds()
    const jobs: Record<string, number> = {}
    const now = this.now()
    const finished = await this.lifecycle.finishImport(
      this.workspaceId,
      this.by,
      JSON.stringify({ packageId: this.manifest.packageId, digest: this.digest }),
      async (queries) => {
        const statements = new WorkspacePackageStatements(queries.db)
        if (vault !== undefined) {
          await new CredentialsRepository(queries, () => undefined).insertVaultKeyIfAbsent(
            vault.keyId,
            vault.wrapped,
          )
        }
        for (const name of Object.keys(IMPLIED_JOB_CASES) as ImpliedJobCaseName[]) {
          const ref = jobKinds.get(name)
          if (ref === undefined) throw new Error(`workspace package: no job kind ${name}`)
          jobs[name] = await statements.scheduleImplied(name, { kind: name, lane: ref.lane }, now)
        }
        // A move's update key rotation (POD-9045): the hello serves it to the machines that
        // still pin the source's key. Checked by the caller before the import began.
        const rotation = this.manifest.updateKey?.rotation
        if (rotation) await statements.writeMoveRotation(JSON.stringify(rotation))
        await statements.deleteImportState()
        await statements.discardCapture()
      },
    )
    this.report('done', this.manifest.parts.length)
    return {
      workspaceId: this.workspaceId,
      digest: this.digest,
      rows: this.manifest.tables.reduce((sum, table) => sum + table.rows, 0),
      files: FILE_CLASSES.reduce((sum, name) => sum + (this.manifest.files[name]?.files ?? 0), 0),
      jobs,
      sealed,
      finished,
    }
  }
}

/** Every stored row of `table` the package carries, page by page, in key order. */
async function eachStored(
  statements: WorkspacePackageStatements,
  table: string,
  visit: (row: Readonly<Record<string, unknown>>) => void,
): Promise<void> {
  const plan = tablePlan(table)
  let after: unknown[] | undefined
  for (;;) {
    const page = await statements.page(table, after)
    for (const row of page) {
      if (!leftOut(table, row)) visit(row)
    }
    if (page.length < PACKAGE_PAGE) return
    const last = page.at(-1) as Record<string, unknown>
    after = plan.key.map((column) => last[column])
  }
}

/** A stored table's digest, read the way the exporter reads it. */
async function digestStored(
  statements: WorkspacePackageStatements,
  table: string,
): Promise<TableDigest> {
  const plan = tablePlan(table)
  const digest = new TableDigest()
  await eachStored(statements, table, (row) => digest.add(encodeRow(table, plan.columns, row)))
  return digest
}

/** Steps 1 to 4: check, begin or resume, every part, finish. */
export async function importPackage(options: ImportOptions): Promise<ImportResult> {
  const { manifest, digest } = await readManifest(options.reader)
  if (manifest.transcripts && manifest.transcripts.sha256 !== options.verifiedTranscripts) {
    throw new WorkspacePackageRefusal(
      'verify',
      'the package needs the verified transcript pre-copy',
    )
  }
  if (options.installation !== 'applied') refuseInstallationSection(manifest)
  const run = new Import(options, manifest, digest)
  const target = run.workspaceId
  options.progress?.({ phase: 'check', part: 0, parts: manifest.parts.length, rows: 0, bytes: 0 })
  checkVaultKey(manifest, options.vaultKey)
  // An import of this package in progress resumes; check only the parts still to come.
  const state = await options.database.workspaceLifecycle.stateOf(target)
  let from = 0
  if (state.exists && state.suspensions.some((s) => s.kind === 'importing')) {
    from = await resumePoint(options.database, target, digest)
  } else if (state.exists || (await options.database.readWorkspaceFeedIdentity(target))) {
    throw new WorkspacePackageRefusal(
      'workspace-exists',
      `workspace ${target} already exists on this server and is not being imported`,
    )
  }
  await checkParts(options.reader, manifest, options.check ?? 'full', from)
  let begun: ImportState
  try {
    begun = await run.begin()
  } catch (error) {
    if (error instanceof LifecycleRefusal && error.code === 'workspace_exists') {
      throw new WorkspacePackageRefusal('workspace-exists', error.message)
    }
    throw error
  }
  const parted = await run.parts(begun)
  // Every sealed value opens here before anything may open the workspace (POD-9145).
  const sealed = await run.verifySealed(parted)
  await options.beforeFinish?.(run.workspaceId)
  return await run.finish(parted, sealed)
}

/** Where an import of `digest` in progress resumes; refuses another package's. */
async function resumePoint(
  database: StoreDatabase,
  workspaceId: WorkspaceId,
  digest: string,
): Promise<number> {
  return await database.workspaceLifecycle.inImport(workspaceId, async (queries) => {
    const known = parseState(await new WorkspacePackageStatements(queries.db).readImportState())
    if (known === undefined) return 0
    if (known.digest !== digest) {
      throw new WorkspacePackageRefusal(
        'another-package',
        `workspace ${workspaceId} is being imported from another package (${known.packageId})`,
      )
    }
    return known.nextPart
  })
}

/**
 * ABORT AN IMPORT (POD-9039): everything it wrote goes, with the workspace purge's statements
 * (`modules/workspace-purge/purge-rows.ts`), then its files through the storage interface outside
 * any transaction, then its feed, suspension and state rows; the id is free again and only the
 * lifecycle history stays. Each step is safe to run again. False when there was nothing to abort.
 */
export async function abortImport(options: {
  readonly database: StoreDatabase
  readonly workspaceId: WorkspaceId
  readonly files: BlobStore
  readonly by?: string
}): Promise<boolean> {
  const { database, workspaceId, files } = options
  const lifecycle = database.workspaceLifecycle
  const state = await lifecycle.stateOf(workspaceId)
  if (!state.exists) return false
  await lifecycle.startImportAbort(workspaceId, options.by ?? 'workspace-package')
  const system = systemWriteQueries(database.queries, workspaceId, systemWrite)
  await purgeWorkspaceRows({
    workspace: workspaceId,
    system,
    install: new WorkspacePurgeInstallStatements(database.queries.db),
    own: { kind: '', key: '' },
    run: async (fn) => await fn(),
  })
  // The files, outside any transaction.
  await removeFiles(files)
  await files.abortUnfinishedUploads?.()
  return await lifecycle.forgetAbortedImport(workspaceId, async (queries) => {
    await new WorkspacePurgeStatements(queries.db).deleteFeed()
  })
}

export type { AutoincTable }
