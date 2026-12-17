/**
 * THE WORKSPACE PACKAGE EXPORTER (POD-9039; docs/design/workspace-package.md).
 *
 * Writes one workspace of a FENCED source as a package: every row of every table the package
 * carries (`tables.ts`), then every file of the workspace, then the manifest.
 *
 *   1. THE FENCE. The source must not change while it is read: the server-transfer source fence
 *      is held (`StoreDatabase.beginTransferFence`), or the workspace is suspended at a level
 *      that refuses its writes. Otherwise the export is refused and nothing is written.
 *   2. THE ROWS, in ONE consistent read (`StoreDatabase.readWorkspaceConsistently`: a
 *      REPEATABLE READ READ ONLY transaction on Postgres, the fenced file on SQLite), table by
 *      table in the importer's order, each in keyset pages of 500 rows, then each table's
 *      self-references in a second keyset pass.
 *   3. THE FILES, after the read: every key the workspace's storage lists, read through the
 *      storage interface outside any database transaction, chunked into parts.
 *   4. THE MANIFEST, last: a package without one is not a package.
 *
 * MEMORY is bounded by one page of rows (500), one part's buffer (at most 16 MiB) and the
 * manifest's part list (about 300 bytes a part), whatever the workspace's size. Progress is
 * reported in rows and bytes.
 *
 * SECRETS. The vault data key never travels; the manifest carries its check value for this
 * package only. A row that still holds a secret in plain text is refused (`PLAINTEXT_CHECKS`).
 */
import { createHash, randomUUID } from 'node:crypto'
import type { BlobKey, BlobStore } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import type { StoreDatabase } from '../../store'
import { PACKAGE_PAGE, tablePlan, WorkspacePackageStatements } from '../../store/workspace-package'
import {
  buildSchemaLevel,
  type Carried,
  encodeRow,
  encodeValue,
  FILE_CLASSES,
  type FileClass,
  fileClassOf,
  MAX_PART_BYTES,
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_VERSION,
  PART_BYTES,
  type PackageManifest,
  type PartEntry,
  sha256Hex,
  TableDigest,
  type TableEntry,
  vaultCheckContext,
  WorkspacePackageRefusal,
} from './format'
import type { PackageWriter } from './package-io'
import { AUTOINC_TABLES, exportedTables, leftOut, PLAINTEXT_CHECKS } from './tables'

export interface ExportProgress {
  readonly phase: 'rows' | 'files' | 'done'
  readonly table?: string
  /** Rows written so far. */
  readonly rows: number
  /** Bytes of parts written so far. */
  readonly bytes: number
  readonly parts: number
}

export interface ExportOptions {
  readonly database: StoreDatabase
  readonly workspaceId: WorkspaceId
  /** The workspace's file storage. */
  readonly files: BlobStore
  /** The source workspace's vault, opened: only its data key's check value is written. */
  readonly vault?: { exportDataKey(): Buffer | null }
  readonly writer: PackageWriter
  readonly packageId?: string
  readonly progress?: (progress: ExportProgress) => void
  readonly now?: () => number
  /** Tests: the size a part is closed at (default {@link PART_BYTES}, at most {@link MAX_PART_BYTES}). */
  readonly partBytes?: number
}

export interface ExportResult {
  readonly manifest: PackageManifest
  /** SHA-256 of the manifest's bytes: the package's identity. */
  readonly digest: string
}

const encoder = new TextEncoder()

/** Parts in the making: rows records into a buffer, a part closed at {@link PART_BYTES}. */
class PartSink {
  readonly entries: PartEntry[] = []
  private buffer: Uint8Array[] = []
  private buffered = 0
  bytes = 0
  rows = 0

  constructor(
    private readonly writer: PackageWriter,
    private readonly report: () => void,
    readonly partBytes: number,
  ) {}

  /** Add one rows record; refuses one larger than a part may be. */
  async record(record: readonly unknown[], describe: () => string): Promise<void> {
    const line = encoder.encode(`${JSON.stringify(record)}\n`)
    if (line.byteLength > MAX_PART_BYTES) {
      throw new WorkspacePackageRefusal(
        'row-too-large',
        `${describe()} is larger than a package part may be (${MAX_PART_BYTES} bytes)`,
      )
    }
    if (this.buffered + line.byteLength > MAX_PART_BYTES) await this.flush()
    this.buffer.push(line)
    this.buffered += line.byteLength
    if (record[0] === 'r') this.rows += 1
    if (this.buffered >= this.partBytes) await this.flush()
  }

  /** Close the rows part in the making, if any. */
  async flush(): Promise<void> {
    if (this.buffered === 0) return
    const bytes = Buffer.concat(this.buffer, this.buffered)
    this.buffer = []
    this.buffered = 0
    await this.writePart({ kind: 'rows' }, bytes)
  }

  /** Write one part with its entry (a file chunk's entry is completed by the caller). */
  async writePart(
    entry:
      | { kind: 'rows' }
      | Omit<Extract<PartEntry, { kind: 'file' }>, 'index' | 'bytes' | 'sha256'>,
    bytes: Uint8Array,
  ): Promise<PartEntry> {
    const index = this.entries.length
    const full = { index, ...entry, bytes: bytes.byteLength, sha256: sha256Hex(bytes) } as PartEntry
    await this.writer.writePart(index, bytes)
    this.entries.push(full)
    this.bytes += bytes.byteLength
    this.report()
    return full
  }
}

/** Refuse unless the source is fenced or the workspace's writes are refused. */
async function assertFenced(database: StoreDatabase, workspaceId: WorkspaceId): Promise<void> {
  const state = await database.workspaceLifecycle.stateOf(workspaceId)
  if (state.exists && state.suspensions.some((s) => s.kind === 'importing')) {
    throw new WorkspacePackageRefusal(
      'importing',
      `workspace ${workspaceId} is still being imported; only a finished workspace is exported`,
    )
  }
  if (state.exists && (state.deletedAt !== null || state.level === 'deleting')) {
    throw new WorkspacePackageRefusal('not-fenced', `workspace ${workspaceId} is being deleted`)
  }
  if (!state.exists && (await database.readWorkspaceFeedIdentity(workspaceId)) === null) {
    throw new WorkspacePackageRefusal('not-fenced', `there is no workspace ${workspaceId} here`)
  }
  if (database.transferFenceActive || state.level === 'suspended') return
  throw new WorkspacePackageRefusal(
    'not-fenced',
    `workspace ${workspaceId} can still change: hold the server-transfer source fence or suspend the workspace before an export`,
  )
}

/** Write `options.workspaceId` of `options.database` as a package; see the module comment. */
export async function exportWorkspace(options: ExportOptions): Promise<ExportResult> {
  const { database, workspaceId, files, writer } = options
  const now = options.now ?? Date.now
  const packageId = options.packageId ?? randomUUID()
  await assertFenced(database, workspaceId)
  const feed = await database.readWorkspaceFeedIdentity(workspaceId)
  if (feed === null) throw new WorkspacePackageRefusal('not-fenced', `no workspace ${workspaceId}`)

  let phase: ExportProgress['phase'] = 'rows'
  let current: string | undefined
  const partBytes = Math.min(options.partBytes ?? PART_BYTES, MAX_PART_BYTES)
  const sink: PartSink = new PartSink(
    writer,
    () =>
      options.progress?.({
        phase,
        ...(current === undefined ? {} : { table: current }),
        rows: sink.rows,
        bytes: sink.bytes,
        parts: sink.entries.length,
      }),
    partBytes,
  )

  // 2. THE ROWS, in one consistent read.
  const { tables, hasVaultKey } = await database.readWorkspaceConsistently(
    workspaceId,
    async (queries) => {
      const statements = new WorkspacePackageStatements(queries.db)
      const out: TableEntry[] = []
      for (const table of exportedTables()) {
        current = table
        out.push(await exportTable(statements, sink, table))
      }
      await sink.flush()
      return { tables: out, hasVaultKey: await statements.hasVaultKey() }
    },
  )

  // The vault's check value: the key itself never leaves.
  let vaultCheck: string | null = null
  if (hasVaultKey) {
    const key = options.vault?.exportDataKey() ?? null
    if (key === null) {
      throw new WorkspacePackageRefusal(
        'vault-key',
        `workspace ${workspaceId} has a vault key; open its vault so the package can carry the key's check value`,
      )
    }
    vaultCheck = vaultCheckValue(key, vaultCheckContext(packageId))
  }

  // 3. THE FILES, outside any database transaction.
  phase = 'files'
  current = undefined
  const fileCounts = Object.fromEntries(
    FILE_CLASSES.map((name) => [name, { files: 0, bytes: 0 }]),
  ) as Record<FileClass, { files: number; bytes: number }>
  for await (const entry of files.list()) {
    const fileClass = fileClassOf(entry.key)
    if (fileClass === undefined) {
      throw new WorkspacePackageRefusal(
        'unknown-file',
        `the workspace's storage holds ${entry.key}, under a root the package does not know`,
      )
    }
    const size = await exportFile(files, sink, entry.key, fileClass)
    fileCounts[fileClass].files += 1
    fileCounts[fileClass].bytes += size
  }

  // 4. THE MANIFEST, last.
  phase = 'done'
  const manifest: PackageManifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_FORMAT_VERSION,
    packageId,
    workspaceId,
    createdAt: new Date(now()).toISOString(),
    schemaLevel: buildSchemaLevel(),
    source: feed,
    vaultCheck,
    tables,
    files: fileCounts,
    parts: sink.entries,
  }
  const bytes = encoder.encode(JSON.stringify(manifest))
  await writer.writeManifest(bytes)
  options.progress?.({ phase, rows: sink.rows, bytes: sink.bytes, parts: sink.entries.length })
  return { manifest, digest: sha256Hex(bytes) }
}

/** One table's rows and self-references into the sink; its manifest entry. */
async function exportTable(
  statements: WorkspacePackageStatements,
  sink: PartSink,
  table: string,
): Promise<TableEntry> {
  const plan = tablePlan(table)
  const digest = new TableDigest()
  const check = PLAINTEXT_CHECKS[table]
  const autoinc = (AUTOINC_TABLES as readonly string[]).includes(table)
  const idIndex = plan.columns.findIndex((column) => column.name === 'id')
  let ids: { min: bigint; max: bigint } | undefined
  let after: unknown[] | undefined
  for (;;) {
    const page = await statements.page(table, after)
    for (const row of page) {
      if (leftOut(table, row)) continue
      const refusal = check?.(row)
      if (refusal !== undefined) throw new WorkspacePackageRefusal('format', refusal)
      const values = encodeRow(table, plan.columns, row)
      digest.add(values)
      if (autoinc) {
        const id = BigInt(values[idIndex] as number | string)
        ids =
          ids === undefined
            ? { min: id, max: id }
            : {
                min: id < ids.min ? id : ids.min,
                max: id > ids.max ? id : ids.max,
              }
      }
      await sink.record(['r', table, values], () => `a row of ${table}`)
    }
    if (page.length < PACKAGE_PAGE) break
    const last = page.at(-1) as Record<string, unknown>
    after = plan.key.map((column) => last[column])
  }
  for (const column of plan.selfReferences) {
    const carrier = plan.columns.find((c) => c.name === column)?.carrier ?? 'text'
    const keyCarrier = plan.columns.find((c) => c.name === plan.key[0])?.carrier ?? 'text'
    let from: unknown
    for (;;) {
      const refs = await statements.selfReferences(`${table}.${column}`, from)
      for (const ref of refs) {
        const record: [string, string, string, Carried, Carried] = [
          'f',
          table,
          column,
          encodeValue(keyCarrier, ref.k),
          encodeValue(carrier, ref.v),
        ]
        await sink.record(record, () => `a reference of ${table}.${column}`)
      }
      if (refs.length < PACKAGE_PAGE) break
      from = refs.at(-1)?.k
    }
  }
  return {
    name: table,
    columns: plan.columns.map((column) => ({ name: column.name, carrier: column.carrier })),
    rows: digest.rows,
    digest: digest.hex(),
    ...(ids === undefined ? {} : { ids: { min: Number(ids.min), max: Number(ids.max) } }),
  }
}

/** One file into parts of at most {@link PART_BYTES}; its size. */
async function exportFile(
  files: BlobStore,
  sink: PartSink,
  key: BlobKey,
  fileClass: FileClass,
): Promise<number> {
  const got = await files.get(key)
  if (got === undefined) {
    throw new WorkspacePackageRefusal('unknown-file', `${key} was listed and is gone`)
  }
  const whole = createHash('sha256')
  const written: PartEntry[] = []
  let chunk: Uint8Array[] = []
  let chunked = 0
  let offset = 0
  const close = async () => {
    const bytes = Buffer.concat(chunk, chunked)
    written.push(
      await sink.writePart(
        { kind: 'file', key, class: fileClass, offset, size: got.size, fileSha256: '0'.repeat(64) },
        bytes,
      ),
    )
    offset += bytes.byteLength
    chunk = []
    chunked = 0
  }
  const reader = got.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    let rest = value
    while (rest.byteLength > 0) {
      const take = Math.min(rest.byteLength, sink.partBytes - chunked)
      const piece = rest.subarray(0, take)
      whole.update(piece)
      chunk.push(piece)
      chunked += take
      rest = rest.subarray(take)
      if (chunked === sink.partBytes) await close()
    }
  }
  if (chunked > 0 || written.length === 0) await close()
  if (offset !== got.size) {
    throw new WorkspacePackageRefusal('unknown-file', `${key} changed while it was read`)
  }
  const fileSha256 = whole.digest('hex')
  for (const entry of written) if (entry.kind === 'file') entry.fileSha256 = fileSha256
  return offset
}
