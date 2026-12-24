/**
 * THE SERVER MOVE, TARGET SIDE (POD-9043; docs/design/workspace-package.md, "A server move to a
 * machine"). The source server drives the move over its own transport; this daemon answers the
 * ten legs for the machine that becomes the server.
 *
 *   prepare   reserve the move: the stage, the lock, the candidate listener the source probes,
 *             and the free space the move needs, refused with both figures. The first prepare
 *             (before the source's fence) names no package; the final one names the package the
 *             source exported under its fence.
 *   chunk     the package's bytes in stream order: its manifest, then every part. A part of no
 *             bytes is passed over; a chunk sent again is compared, never written twice.
 *   validate  the vault keys are handed over here; the server's own `importServerMove` imports
 *             the package into a CANDIDATE state folder inside the stage (a fresh database of
 *             this build's schema level, the installation section, the workspace, its files).
 *             The import runs on after the answer (`importing`); the source asks again until it
 *             is `validated`. A refused import is a refusal before commit.
 *   promote   the candidate's files move into the state folder one by one, each live original
 *             moved aside into the stage first (a rename on one file system, never a copy), then
 *             the journal of this machine's own move away, if the server was here before, then
 *             the config, the restart into a server and the serving proof. It runs on after the
 *             answer (`promoting`, with how the server's start goes): a first start takes as long
 *             as the workspace needs (POD-9224). The source asks again until it is `promoted`, or
 *             the server refused to start or kept ending.
 *   abort / inspect / acknowledge: as their names say.
 *
 * No path copies a database file: the candidate database is written by the importer and moved.
 * The data keys live only in memory: never in the stage meta, an argument list, a log line or an
 * error text.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises'
import { createServer, type Server as HttpServer } from 'node:http'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { asMachineId, type MachineId } from '@podium/model'
import {
  canonicalServerTransferManifest,
  SERVER_TRANSFER_FORMAT_VERSION,
  SERVER_TRANSFER_MAX_CHUNK_BYTES,
  type ServerBindHost,
  type ServerStartReport,
  type ServerTransferErrorCode,
  type ServerTransferManifest,
  type ServerTransferOperation,
  type ServerTransferPart,
  type ServerTransferProof,
  type ServerTransferResultMessage,
  ServerTransferServingProof,
  type ServerTransferSpaceProof,
  type ServerTransferState,
  serverTransferStreamBytes,
  wireSchemaDigest,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { configPath, stateDir } from '@podium/runtime/config'
import { fsyncPathAsync } from '@podium/runtime/fsync'
import { resolveInstanceId } from '@podium/runtime/instance'
import { pauseMovedNotice, resumeMovedNotice } from '@podium/runtime/moved-notice'
import { validatePublicUrl } from '@podium/runtime/setup'
import {
  applyTargetServerPromotion,
  establishTargetMachineId,
  finalizeTargetServerPromotion,
  MachineIdentityConflictError,
} from '@podium/runtime/transfer-lifecycle'
import { fileKeyProvider, resolveVaultKeyPath, vaultCheckValue } from '@podium/runtime/vault-key'
import type { ControlHandlers, DaemonContext } from './control/context'

const TRANSFER_DIR = '.server-transfer'
/** The server's own record of its last move away (`modules/server-transfer/journal.ts`). */
const SOURCE_JOURNAL = 'journal.json'
/** The package as received: `manifest.json` and `parts/NNNNNN`, the server's folder layout. */
const PACKAGE_DIR = 'package'
const MANIFEST_FILE = 'manifest.json'
/** The candidate state folder the import writes; promotion moves its files into place. */
const CANDIDATE_DIR = 'server'
/** The live originals promotion moved aside, at their paths relative to the state folder. */
const BACKUP_DIR = 'backup'
/** The candidate's files, listed once before the first live file moves. */
const INVENTORY_FILE = 'inventory.json'
/** A database's companions: moved aside with it, so an old journal never meets a new file. */
const DATABASE_COMPANIONS = ['podium.db-wal', 'podium.db-shm', 'podium.db-journal'] as const
/** How long a validate or a promote waits for its work before it answers that the work runs. */
const ANSWER_WAIT_MS = 5_000

const partName = (index: number): string => `parts/${String(index).padStart(6, '0')}`

/** `promoting` stays until the server serves: every step of a promotion can be run again. */
type StageState = 'staging' | 'importing' | 'validated' | 'promoting' | 'promoted'

/** The stream cursor: the next byte expected, in the package's manifest or in a part. */
interface StreamCursor {
  part: ServerTransferPart
  offset: number
  /** Every byte received before this one. */
  received: number
}

interface StageMeta {
  version: 2
  operationId: string
  transferId: string
  manifest: ServerTransferManifest
  manifestDigest: string
  cursor: StreamCursor
  state: StageState
  targetMachineId: MachineId
  sourceMachineId: MachineId
  proof?: ServerTransferProof
  servingProof?: ServerTransferServingProof
  /** A refused import: answered to every validate until the source aborts. */
  importFailure?: { code: ServerTransferErrorCode; message: string }
  promotion?: {
    idempotencyKey: string
    publicUrl: string
    bindHost: ServerBindHost
    port: number
    targetMode: 'server'
  }
  /** Why the last run of the promotion stopped; gone once it runs again. */
  promotionFailure?: string
  /**
   * The vault key file this machine wraps a handed-over data key with. Recorded BEFORE a missing
   * file is created, so an abort deletes exactly the file this move created, never one the
   * machine already had.
   */
  vault?: { keyPath: string; keyFileCreated: boolean }
  /** The check value of the workspace vault key the candidate stores. */
  vaultCheck?: string
  publicUrl?: string
  bindHost?: ServerBindHost
  port?: number
  reachabilityToken?: string
  acknowledged?: boolean
}

/** One candidate file, and whether promotion found a live original at its place. */
interface InventoryEntry {
  path: string
  hadOriginal: boolean
}

let heldLock: { transferId: string; handle: Awaited<ReturnType<typeof open>> } | undefined
let candidateListener: { transferId: string; server: HttpServer } | undefined
/** The import running in this process; it outlives the validate request that started it. */
let importRun:
  | { transferId: string; done: Promise<void>; settled: boolean; aborted: boolean }
  | undefined
/** The promotion running in this process; it outlives the promote request that started it. */
let promotionRun:
  | {
      transferId: string
      /** What it was asked to do: a request that asks for something else is refused. */
      asked: string
      answer: Promise<ServerTransferResultMessage>
      /** How the new server's start goes, once it was asked for. */
      start?: ServerStartReport
    }
  | undefined
/** The package's parts, read once from its manifest per transfer. */
let partsCache: { transferId: string; parts: PackagePart[] } | undefined

interface PackagePart {
  bytes: number
}

async function stopCandidateListener(transferId: string): Promise<void> {
  if (candidateListener?.transferId !== transferId) return
  const active = candidateListener
  candidateListener = undefined
  await new Promise<void>((resolve) => active.server.close(() => resolve()))
}

async function startCandidateListener(meta: StageMeta): Promise<void> {
  if (!meta.bindHost || !meta.port || !meta.reachabilityToken)
    fail('invalid-request', 'target candidate reachability configuration is incomplete')
  if (candidateListener?.transferId === meta.transferId) return
  if (candidateListener) await stopCandidateListener(candidateListener.transferId)
  const server = createServer((request, response) => {
    const path = `/server-transfer/candidate/${meta.transferId}`
    if (
      request.method === 'GET' &&
      request.url === path &&
      request.headers.authorization === `Bearer ${meta.reachabilityToken}`
    ) {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(
        JSON.stringify({
          transferId: meta.transferId,
          manifestDigest: meta.manifestDigest,
          targetMachineId: meta.targetMachineId,
          mode: 'server-transfer-candidate',
        }),
      )
      return
    }
    response.writeHead(503, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'retry-after': '1',
      'x-podium-server-move': meta.transferId,
    })
    response.end(JSON.stringify({ moving: true, transferId: meta.transferId }))
  })
  // A server may move back to a box whose old address says where it went (POD-9199).
  await pauseMovedNotice()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(meta.port, meta.bindHost, () => {
      server.off('error', reject)
      resolve()
    })
  })
  candidateListener = { transferId: meta.transferId, server }
}

async function exposeCandidateListener(meta: StageMeta): Promise<void> {
  // Unit fixtures exercise transfer persistence without owning a real public port.
  // Docker acceptance owns the listener and external reachability boundary.
  if (process.env.VITEST) return
  await startCandidateListener(meta)
}

class ServerTransferError extends Error {
  constructor(
    readonly code: ServerTransferErrorCode,
    message: string,
  ) {
    super(message)
  }
}

function fail(code: ServerTransferErrorCode, message: string): never {
  throw new ServerTransferError(code, message)
}

type ServerTransferRequest = Extract<ControlMessage, { type: `serverTransfer${string}Request` }>

function operationFor(type: ServerTransferRequest['type']): ServerTransferOperation {
  switch (type) {
    case 'serverTransferPrepareRequest':
      return 'prepare'
    case 'serverTransferChunkRequest':
      return 'chunk'
    case 'serverTransferValidateRequest':
      return 'validate'
    case 'serverTransferPromoteRequest':
      return 'promote'
    case 'serverTransferAbortRequest':
      return 'abort'
    case 'serverTransferInspectRequest':
      return 'status'
    case 'serverTransferAcknowledgeRequest':
      return 'acknowledge'
  }
}

function root(): string {
  return join(stateDir(), TRANSFER_DIR)
}

function stageRoot(transferId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(transferId)) fail('invalid-request', 'invalid transfer id')
  return join(root(), transferId)
}

function metaPath(transferId: string): string {
  return join(stageRoot(transferId), 'state.json')
}

function lockPath(): string {
  return join(root(), 'active.lock')
}

function packagePath(transferId: string, part: ServerTransferPart): string {
  return join(
    stageRoot(transferId),
    PACKAGE_DIR,
    part === 'manifest' ? MANIFEST_FILE : partName(part),
  )
}

/** `path` (relative to the state folder) under `base`, refused if it escapes it. */
function under(base: string, path: string): string {
  if (
    path.length === 0 ||
    path.includes('\\') ||
    path.startsWith('/') ||
    path.split('/').some((part) => part.length === 0 || part === '.' || part === '..')
  ) {
    fail('unsafe-path', `unsafe transfer path: ${path}`)
  }
  const resolved = resolve(base, path)
  if (!resolved.startsWith(`${resolve(base)}${sep}`))
    fail('unsafe-path', `transfer path escaped its folder: ${path}`)
  return resolved
}

async function lstatOrUndefined(path: string) {
  return await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
}

async function ensureRealDirectory(path: string): Promise<void> {
  const existing = await lstatOrUndefined(path)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory())
      fail('unsafe-path', 'transfer directory is not a real directory')
    return
  }
  await mkdir(path, { recursive: true, mode: 0o700 })
  const created = await lstat(path)
  if (created.isSymbolicLink() || !created.isDirectory())
    fail('unsafe-path', 'transfer directory is not a real directory')
}

/** Refuse every existing parent below `base` unless it is a real directory. */
async function assertRealParents(base: string, relativePath: string): Promise<void> {
  let current = base
  for (const segment of relativePath.split('/').slice(0, -1)) {
    current = join(current, segment)
    const info = await lstatOrUndefined(current)
    if (!info) return
    if (info.isSymbolicLink() || !info.isDirectory())
      fail('unsafe-path', `transfer parent is not a real directory: ${relativePath}`)
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(JSON.stringify(value))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, path)
  await fsyncPathAsync(dirname(path))
}

async function readMeta(transferId: string): Promise<StageMeta> {
  const parsed = JSON.parse(await readFile(metaPath(transferId), 'utf8')) as StageMeta
  if (parsed.version !== 2 || parsed.transferId !== transferId)
    fail('invalid-request', 'invalid transfer journal')
  // LEGACY(remove-after: 2027-03): earlier daemons marked a promotion that stopped 'uncertain'
  // and ran it never again; dropping this leaves a move that hung there unfinished (POD-9224).
  if ((parsed.state as string) === 'uncertain') parsed.state = 'promoting'
  return parsed
}

/**
 * LEGACY(remove-after: 2027-06): the stage of a move that Podium 0.4.0 staged here (version 1),
 * which only an abort still reads: one that had begun to take over keeps its files, the originals
 * it moved aside among them, like one of today's.
 */
async function readOldStage(
  transferId: string,
): Promise<
  Pick<StageMeta, 'state' | 'manifestDigest' | 'proof' | 'servingProof' | 'vault'> | undefined
> {
  const parsed = await readFile(metaPath(transferId), 'utf8')
    .then((raw) => JSON.parse(raw) as { version?: unknown; transferId?: unknown })
    .catch(() => undefined)
  if (parsed?.version !== 1 || parsed.transferId !== transferId) return undefined
  const stage = parsed as unknown as StageMeta
  // 0.4.0 called a promotion that stopped halfway `uncertain`.
  return (stage.state as string) === 'uncertain' ? { ...stage, state: 'promoting' } : stage
}

async function readRequestMeta(transferId: string): Promise<StageMeta> {
  try {
    return await readMeta(transferId)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      fail('unknown-transfer', 'transfer stage does not exist')
    throw error
  }
}

async function acquireLock(transferId: string): Promise<void> {
  if (heldLock?.transferId === transferId) return
  if (heldLock) fail('refused', `another transfer is active: ${heldLock.transferId}`)
  if (importRun && !importRun.settled && importRun.transferId !== transferId)
    fail('refused', `another transfer is importing: ${importRun.transferId}`)
  if (promotionRun && promotionRun.transferId !== transferId)
    fail('refused', `another transfer is becoming the server: ${promotionRun.transferId}`)
  await ensureRealDirectory(root())
  for (;;) {
    try {
      const handle = await open(lockPath(), 'wx', 0o600)
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, transferId, startedAt: Date.now() }),
      )
      await handle.sync()
      await fsyncPathAsync(root())
      heldLock = { transferId, handle }
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let owner: { pid?: number; transferId?: string } = {}
      try {
        owner = JSON.parse(await readFile(lockPath(), 'utf8')) as typeof owner
      } catch {
        fail('refused', 'another transfer is active (lock unreadable)')
      }
      if (owner.transferId === transferId && owner.pid === process.pid) return
      let alive = false
      if (typeof owner.pid === 'number') {
        try {
          process.kill(owner.pid, 0)
          alive = true
        } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') alive = true
        }
      }
      if (alive) fail('refused', `another transfer is active: ${owner.transferId ?? 'unknown'}`)
      await rm(lockPath(), { force: true })
      await fsyncPathAsync(root())
    }
  }
}

async function releaseLock(transferId: string): Promise<void> {
  if (heldLock?.transferId !== transferId) return
  await heldLock.handle.close().catch(() => {})
  heldLock = undefined
  await rm(lockPath(), { force: true })
  await fsyncPathAsync(root())
}

function digestManifest(manifest: ServerTransferManifest): string {
  return createHash('sha256').update(canonicalServerTransferManifest(manifest)).digest('hex')
}

/** The free space of the state folder's file system against what a move needs. */
async function spaceFor(requiredBytes: number): Promise<ServerTransferSpaceProof> {
  const fs = await statfs(stateDir())
  const availableBytes = fs.bavail * fs.bsize
  return { availableBytes, requiredBytes, sufficient: availableBytes >= requiredBytes }
}

export async function writeFully(
  handle: Awaited<ReturnType<typeof open>>,
  data: Buffer,
  offset: number,
): Promise<void> {
  let written = 0
  while (written < data.length) {
    const result = await handle.write(data, written, data.length - written, offset + written)
    if (result.bytesWritten <= 0) fail('internal', 'short transfer write')
    written += result.bytesWritten
  }
}

function result(
  requestId: string,
  transferId: string,
  operation: ServerTransferOperation,
  value: Omit<ServerTransferResultMessage, 'type' | 'requestId' | 'transferId' | 'operation'>,
): ServerTransferResultMessage {
  return { type: 'serverTransferResult', requestId, transferId, operation, ...value }
}

function validateManifest(
  manifest: ServerTransferManifest,
  manifestDigest: string,
  transferId: string,
  targetMachineId: MachineId,
): void {
  if (manifest.formatVersion !== SERVER_TRANSFER_FORMAT_VERSION)
    fail('invalid-request', 'the move manifest is of another format')
  if (manifest.transferId !== transferId) fail('identity-mismatch', 'manifest transfer id changed')
  if (manifest.targetMachineId !== targetMachineId)
    fail('identity-mismatch', 'manifest target identity changed')
  if (manifest.sourceMachineId === manifest.targetMachineId)
    fail('identity-mismatch', 'source and target machines must differ')
  if (digestManifest(manifest) !== manifestDigest)
    fail('digest-mismatch', 'manifest digest mismatch')
}

/** The state of this machine's own move away, from the time it was the server. */
async function sourceJournalState(): Promise<unknown> {
  try {
    return (JSON.parse(await readFile(join(root(), SOURCE_JOURNAL), 'utf8')) as { state?: unknown })
      .state
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    fail('refused', 'finish or clear the previous transfer, then update this machine')
  }
}

async function refuseLegacySourceJournal(): Promise<void> {
  const state = await sourceJournalState()
  if (state !== undefined && state !== 'aborted' && state !== 'committed') {
    fail('refused', 'finish or clear the previous transfer, then update this machine')
  }
}

/**
 * THE SERVER IS BACK ON A MACHINE IT ONCE LEFT (POD-9212). The journal of that move away refuses
 * every start of the database it retired. That database now lies in the stage's backup, so its
 * journal goes there too, at the same relative path: whoever puts the one back puts both back.
 * Only after the arriving files are in place and durable: until then the journal must refuse.
 */
async function retireSourceJournal(meta: StageMeta): Promise<void> {
  if ((await sourceJournalState()) !== 'committed') return
  const backupRoot = join(stageRoot(meta.transferId), BACKUP_DIR)
  const backup = join(backupRoot, TRANSFER_DIR, SOURCE_JOURNAL)
  if ((await lstatOrUndefined(backup)) !== undefined)
    fail('uncertain-commit', "this machine's earlier move is on record twice")
  await ensureRealDirectory(dirname(backup))
  await fsyncPathAsync(backupRoot)
  await rename(join(root(), SOURCE_JOURNAL), backup)
  await fsyncPathAsync(dirname(backup))
  await fsyncPathAsync(root())
}

/** Past the switch, and not known to serve: only its promotion can finish it. */
function needsRecovery(state: StageState): boolean {
  return state === 'promoting'
}

async function prepare(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'serverTransferPrepareRequest' }>,
): Promise<ServerTransferResultMessage> {
  validateManifest(msg.manifest, msg.manifestDigest, msg.transferId, ctx.machineId)
  await refuseLegacySourceJournal()
  await acquireLock(msg.transferId)
  try {
    const existing = await readMeta(msg.transferId).catch(() => undefined)
    if (existing) {
      if (
        existing.manifestDigest !== msg.manifestDigest ||
        existing.publicUrl !== msg.publicUrl ||
        existing.bindHost !== msg.bindHost ||
        existing.port !== msg.port ||
        existing.reachabilityToken !== msg.reachabilityToken
      )
        fail('conflicting-digest', 'transfer id is already used for a different manifest')
      if (existing.targetMachineId !== ctx.machineId)
        fail('identity-mismatch', 'transfer target identity changed')
      if (existing.sourceMachineId !== msg.manifest.sourceMachineId)
        fail('identity-mismatch', 'transfer source identity changed')
      await exposeCandidateListener(existing)
      return result(msg.requestId, msg.transferId, 'prepare', {
        ok: !needsRecovery(existing.state),
        state: existing.state,
        manifestDigest: existing.manifestDigest,
        receivedBytes: existing.cursor.received,
        idempotent: true,
        targetCapability: 'server-only',
        buildVersion: process.env.PODIUM_APP_VERSION ?? 'dev',
        wireSchemaDigest: wireSchemaDigest(),
        space: await spaceFor(msg.manifest.requiredBytes),
        ...(needsRecovery(existing.state)
          ? { errorCode: 'uncertain-commit' as const, error: 'transfer requires recovery' }
          : {}),
      })
    }
    // The space a move needs, refused with both figures before anything is written.
    const space = await spaceFor(msg.manifest.requiredBytes)
    if (!space.sufficient)
      fail(
        'capacity-exceeded',
        `this machine has ${space.availableBytes} bytes free; the move needs ${space.requiredBytes}`,
      )
    const dir = stageRoot(msg.transferId)
    await ensureRealDirectory(dir)
    if (msg.manifest.package !== null) await ensureRealDirectory(join(dir, PACKAGE_DIR, 'parts'))
    const meta: StageMeta = {
      version: 2,
      operationId: msg.manifest.operationId,
      transferId: msg.transferId,
      manifest: msg.manifest,
      manifestDigest: msg.manifestDigest,
      cursor: { part: 'manifest', offset: 0, received: 0 },
      state: 'staging',
      targetMachineId: ctx.machineId,
      sourceMachineId: asMachineId(msg.manifest.sourceMachineId),
      publicUrl: msg.publicUrl,
      bindHost: msg.bindHost,
      port: msg.port,
      reachabilityToken: msg.reachabilityToken,
    }
    await writeJson(metaPath(msg.transferId), meta)
    await exposeCandidateListener(meta)
    return result(msg.requestId, msg.transferId, 'prepare', {
      ok: true,
      state: 'staging',
      manifestDigest: msg.manifestDigest,
      receivedBytes: 0,
      idempotent: false,
      targetCapability: 'server-only',
      buildVersion: process.env.PODIUM_APP_VERSION ?? 'dev',
      wireSchemaDigest: wireSchemaDigest(),
      space,
    })
  } catch (error) {
    await releaseLock(msg.transferId)
    throw error
  }
}

/**
 * The package's parts, from its received manifest: checked against the digest and length the
 * move manifest names, once per transfer. The importer checks every part's own digest.
 */
async function packageParts(meta: StageMeta): Promise<PackagePart[]> {
  if (partsCache?.transferId === meta.transferId) return partsCache.parts
  const pkg = meta.manifest.package
  if (pkg === null) fail('invalid-request', 'this stage carries no package')
  const bytes = await readFile(packagePath(meta.transferId, 'manifest'))
  if (
    bytes.length !== pkg.manifestBytes ||
    createHash('sha256').update(bytes).digest('hex') !== pkg.digest
  )
    fail('digest-mismatch', "the package's manifest does not match the move manifest")
  let parts: PackagePart[]
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as {
      workspaceId?: unknown
      parts?: { index?: unknown; bytes?: unknown }[]
    }
    parts = (parsed.parts ?? []).map((part, i) => {
      if (part.index !== i || typeof part.bytes !== 'number' || part.bytes < 0)
        throw new Error('part')
      return { bytes: part.bytes }
    })
    if (parsed.workspaceId !== pkg.workspaceId) throw new Error('workspace')
  } catch {
    fail('invalid-request', "the package's manifest cannot be read")
  }
  if (
    parts.length !== pkg.parts ||
    parts.reduce((sum, part) => sum + part.bytes, 0) !== pkg.partBytes
  )
    fail('size-mismatch', "the package's parts do not add up to the move manifest")
  partsCache = { transferId: meta.transferId, parts }
  return parts
}

/** The length of `part`: the manifest's from the move manifest, a part's from the package's. */
async function partLength(meta: StageMeta, part: ServerTransferPart): Promise<number> {
  const pkg = meta.manifest.package
  if (pkg === null) fail('invalid-request', 'this stage carries no package')
  if (part === 'manifest') return pkg.manifestBytes
  const entry = (await packageParts(meta))[part]
  if (entry === undefined) fail('unknown-file', `the package has no part ${part}`)
  return entry.bytes
}

/** Past a complete part: the next one, creating every part of no bytes on the way. */
async function advance(meta: StageMeta): Promise<void> {
  const parts = await packageParts(meta)
  let next = meta.cursor.part === 'manifest' ? 0 : meta.cursor.part + 1
  while (next < parts.length && parts[next]?.bytes === 0) {
    const handle = await open(packagePath(meta.transferId, next), 'w', 0o600)
    await handle.close()
    next += 1
  }
  meta.cursor = { part: next, offset: 0, received: meta.cursor.received }
}

/** Whether the stream is complete: past the last part. */
async function streamComplete(meta: StageMeta): Promise<boolean> {
  if (meta.manifest.package === null || meta.cursor.part === 'manifest') return false
  return (
    meta.cursor.received === serverTransferStreamBytes(meta.manifest) &&
    meta.cursor.part >= (await packageParts(meta)).length
  )
}

/** Stream order: the manifest first, then the parts by index. */
function before(a: ServerTransferPart, b: ServerTransferPart): boolean {
  if (a === b) return false
  if (a === 'manifest') return true
  if (b === 'manifest') return false
  return a < b
}

async function chunk(
  msg: Extract<ControlMessage, { type: 'serverTransferChunkRequest' }>,
): Promise<ServerTransferResultMessage> {
  await acquireLock(msg.transferId)
  const meta = await readRequestMeta(msg.transferId)
  if (meta.manifestDigest !== msg.manifestDigest)
    fail('conflicting-digest', 'manifest digest mismatch')
  if (meta.state === 'promoted') {
    await releaseLock(msg.transferId)
    return result(msg.requestId, msg.transferId, 'chunk', {
      ok: true,
      state: 'promoted',
      manifestDigest: meta.manifestDigest,
      part: msg.part,
      offset: msg.offset,
      idempotent: true,
    })
  }
  if (needsRecovery(meta.state)) fail('uncertain-commit', `transfer is not staging: ${meta.state}`)
  if (meta.manifest.package === null)
    fail('invalid-request', 'this stage reserves the move and carries no package')
  const data = Buffer.from(msg.data, 'base64')
  if (data.length !== msg.expectedLength || data.toString('base64') !== msg.data)
    fail('invalid-request', 'transfer chunk length or base64 encoding is invalid')
  if (data.length === 0 || data.length > SERVER_TRANSFER_MAX_CHUNK_BYTES)
    fail('oversized-chunk', 'invalid transfer chunk size')
  const cursor = meta.cursor
  // Bytes past the next expected one: a gap, refused before any part length is read (a part's
  // length is known only once the package's manifest is in).
  if (
    meta.state === 'staging' &&
    (before(cursor.part, msg.part) || (msg.part === cursor.part && msg.offset > cursor.offset))
  )
    fail(
      'offset-gap',
      `non-contiguous transfer chunk: expected ${String(cursor.part)}@${cursor.offset}, got ${String(msg.part)}@${msg.offset}`,
    )
  const length = await partLength(meta, msg.part)
  if (msg.offset + data.length > length) fail('size-mismatch', 'transfer chunk exceeds its part')
  // The next bytes of the stream.
  if (meta.state === 'staging' && msg.part === cursor.part && msg.offset === cursor.offset) {
    const handle = await open(
      packagePath(msg.transferId, msg.part),
      msg.offset === 0 ? 'w' : 'r+',
      0o600,
    )
    try {
      await writeFully(handle, data, msg.offset)
      await handle.truncate(msg.offset + data.length)
      await handle.sync()
    } finally {
      await handle.close()
    }
    meta.cursor = {
      part: cursor.part,
      offset: cursor.offset + data.length,
      received: cursor.received + data.length,
    }
    if (meta.cursor.offset === length) await advance(meta)
    await writeJson(metaPath(msg.transferId), meta)
    return result(msg.requestId, msg.transferId, 'chunk', {
      ok: true,
      state: 'staging',
      manifestDigest: meta.manifestDigest,
      part: msg.part,
      offset: msg.offset,
      receivedBytes: data.length,
    })
  }
  // A chunk sent again: the bytes already written must be the same.
  const behind =
    before(msg.part, cursor.part) ||
    (msg.part === cursor.part && msg.offset + data.length <= cursor.offset) ||
    meta.state !== 'staging'
  if (behind) {
    const handle = await open(packagePath(msg.transferId, msg.part), 'r').catch(() => undefined)
    if (handle === undefined) fail('size-mismatch', 'the staged part is missing')
    const existing = Buffer.alloc(data.length)
    try {
      const read = await handle.read(existing, 0, data.length, msg.offset)
      if (read.bytesRead !== data.length) fail('size-mismatch', 'staged chunk retry is short')
    } finally {
      await handle.close()
    }
    if (existing.equals(data))
      return result(msg.requestId, msg.transferId, 'chunk', {
        ok: true,
        state: meta.state,
        manifestDigest: meta.manifestDigest,
        part: msg.part,
        offset: msg.offset,
        receivedBytes: data.length,
        idempotent: true,
      })
    fail('conflicting-digest', 'a chunk sent again differs from the bytes received')
  }
  fail(
    'offset-gap',
    `non-contiguous transfer chunk: expected ${String(cursor.part)}@${cursor.offset}, got ${String(msg.part)}@${msg.offset}`,
  )
}

/** A handed-over data key and its check value, checked for shape; null when none was sent. */
function handedKey(
  key: string | null | undefined,
  check: string | undefined,
  name: string,
): { dataKey: Buffer; check: string } | null {
  if (key === undefined || key === null) {
    if (check !== undefined)
      fail('invalid-request', `a ${name} check value was sent without a data key`)
    return null
  }
  if (check === undefined)
    fail('invalid-request', `a ${name} data key was sent without its check value`)
  const dataKey = Buffer.from(key, 'base64')
  if (dataKey.length !== 32) {
    dataKey.fill(0)
    fail('invalid-request', `the ${name} data key has the wrong length`)
  }
  return { dataKey, check }
}

/** Delete the key file this move created; never one the machine already had. */
async function removeCreatedKeyFile(meta: Pick<StageMeta, 'vault'>): Promise<void> {
  if (!meta.vault?.keyFileCreated) return
  await rm(meta.vault.keyPath, { force: true })
}

/**
 * THE VAULT HAND-OVER, TARGET SIDE (credential management design §7, "Moving the server"). The
 * source hands its vault data keys over in the validate request, each with its check value
 * `vaultCheckValue(dataKey, transferId)`. This machine's key file (created 0600 when missing,
 * recorded first) must wrap and unwrap each to the same check value; the import then wraps the
 * keys into the candidate database. A wrong key is refused with this machine's own check value
 * before anything is imported.
 */
async function vaultHandover(
  meta: StageMeta,
  msg: Extract<ControlMessage, { type: 'serverTransferValidateRequest' }>,
): Promise<{ keyPath: string; workspace: Buffer | null; install: Buffer | null; check?: string }> {
  const workspace = handedKey(msg.vaultDataKey, msg.vaultCheck, 'vault')
  let install: { dataKey: Buffer; check: string } | null = null
  try {
    install = handedKey(msg.installVaultDataKey, msg.installVaultCheck, 'install vault')
    const keyPath = resolveVaultKeyPath(process.env, resolveInstanceId(process.env))
    if (meta.vault?.keyPath !== keyPath) {
      await removeCreatedKeyFile(meta)
      // Durable BEFORE the first wrap creates the file.
      meta.vault = { keyPath, keyFileCreated: !existsSync(keyPath) }
      await writeJson(metaPath(meta.transferId), meta)
    }
    if (!workspace && !install) return { keyPath, workspace: null, install: null }
    let provider: Awaited<ReturnType<typeof fileKeyProvider>>
    try {
      provider = await fileKeyProvider(keyPath)
    } catch (error) {
      fail(
        'refused',
        `the vault key file on this machine cannot be used: ${error instanceof Error ? error.message : 'unreadable'}`,
      )
    }
    const checkOf = async (dataKey: Buffer): Promise<string> => {
      const opened = await provider.unwrap(await provider.wrap(dataKey))
      try {
        return vaultCheckValue(opened, msg.transferId)
      } finally {
        opened.fill(0)
      }
    }
    if (workspace) {
      const check = await checkOf(workspace.dataKey)
      if (check !== workspace.check) throw new VaultCheckRefusal(check)
    }
    if (install && (await checkOf(install.dataKey)) !== install.check)
      fail('refused', 'the install vault data key does not open to the check value the source sent')
    return {
      keyPath,
      workspace: workspace?.dataKey ?? null,
      install: install?.dataKey ?? null,
      ...(workspace ? { check: workspace.check } : {}),
    }
  } catch (error) {
    workspace?.dataKey.fill(0)
    install?.dataKey.fill(0)
    throw error
  }
}

class VaultCheckRefusal extends Error {
  constructor(readonly check: string) {
    super('the vault data key does not open to the check value the source sent')
    this.name = 'VaultCheckRefusal'
  }
}

/**
 * Start the import of the received package into the candidate folder, in this process: it
 * outlives the request. Its outcome is written to the stage meta; the keys are wiped after it.
 */
function startImport(
  ctx: DaemonContext,
  meta: StageMeta,
  keys: { keyPath: string; workspace: Buffer | null; install: Buffer | null; check?: string },
): void {
  const run = { transferId: meta.transferId, settled: false, aborted: false } as {
    transferId: string
    done: Promise<void>
    settled: boolean
    aborted: boolean
  }
  const importServerMove = ctx.importServerMove
  run.done = (async () => {
    try {
      if (!importServerMove) fail('refused', 'this daemon cannot import a server move')
      const facts = await importServerMove({
        candidateDir: join(stageRoot(meta.transferId), CANDIDATE_DIR),
        packageDir: join(stageRoot(meta.transferId), PACKAGE_DIR),
        sourceMachineId: meta.sourceMachineId,
        targetMachineId: meta.targetMachineId,
        transferId: meta.transferId,
        vaultKeyFile: keys.keyPath,
        vaultDataKey: keys.workspace,
        installVaultDataKey: keys.install,
        progress: () => {
          if (run.aborted) throw new ServerTransferError('refused', 'the move was aborted')
        },
      })
      if (run.aborted) return
      const done = await readMeta(meta.transferId)
      done.proof = {
        operationId: done.operationId,
        transferId: done.transferId,
        manifestDigest: done.manifestDigest,
        targetMachineId: done.targetMachineId,
        feedId: facts.feedId,
        feedEpoch: facts.feedEpoch,
        schemaVersion: facts.schemaVersion,
        buildVersion: process.env.PODIUM_APP_VERSION ?? 'dev',
      }
      if (keys.check !== undefined) done.vaultCheck = keys.check
      done.state = 'validated'
      await writeJson(metaPath(meta.transferId), done)
    } catch (error) {
      if (run.aborted) return
      const failed = await readMeta(meta.transferId).catch(() => undefined)
      if (failed === undefined) return
      // The importer's refusal names tables, parts and figures, never a value.
      failed.importFailure = {
        code: error instanceof ServerTransferError ? error.code : 'import-failed',
        message: (error instanceof Error ? error.message : 'the import failed').slice(0, 1_900),
      }
      failed.state = 'staging'
      await writeJson(metaPath(meta.transferId), failed).catch(() => {})
    } finally {
      keys.workspace?.fill(0)
      keys.install?.fill(0)
      run.settled = true
    }
  })()
  importRun = run
}

async function validate(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'serverTransferValidateRequest' }>,
): Promise<ServerTransferResultMessage> {
  // The keys arrive as text in this request; the buffers made of them are wiped after use.
  {
    await acquireLock(msg.transferId)
    let meta = await readRequestMeta(msg.transferId)
    if (meta.manifestDigest !== msg.manifestDigest)
      fail('conflicting-digest', 'manifest digest mismatch')
    if (meta.targetMachineId !== ctx.machineId)
      fail('identity-mismatch', 'transfer target identity changed')
    const answer = (value: StageMeta, idempotent: boolean): ServerTransferResultMessage =>
      result(msg.requestId, msg.transferId, 'validate', {
        ok: value.importFailure === undefined,
        state: value.state,
        manifestDigest: value.manifestDigest,
        ...(value.proof ? { proof: value.proof } : {}),
        ...(value.servingProof ? { servingProof: value.servingProof } : {}),
        ...(value.vaultCheck ? { vaultCheck: value.vaultCheck } : {}),
        ...(value.importFailure
          ? { errorCode: value.importFailure.code, error: value.importFailure.message }
          : {}),
        idempotent,
      })
    if (meta.state === 'promoted' || meta.state === 'validated') return answer(meta, true)
    if (needsRecovery(meta.state)) fail('uncertain-commit', 'transfer requires recovery')
    if (meta.importFailure) return answer(meta, true)
    const running = importRun?.transferId === msg.transferId && !importRun.settled
    if (!running) {
      if (meta.state === 'staging' && !(await streamComplete(meta)))
        fail('size-mismatch', 'the package has not been received completely')
      // An import this process did not start (it restarted) resumes with this request's keys.
      let keys: Awaited<ReturnType<typeof vaultHandover>>
      try {
        keys = await vaultHandover(meta, msg)
      } catch (error) {
        if (!(error instanceof VaultCheckRefusal)) throw error
        return result(msg.requestId, msg.transferId, 'validate', {
          ok: false,
          state: meta.state,
          manifestDigest: meta.manifestDigest,
          vaultCheck: error.check,
          errorCode: 'refused',
          error: error.message,
        })
      }
      meta.state = 'importing'
      await writeJson(metaPath(msg.transferId), meta)
      startImport(ctx, meta, keys)
    }
    // A small package is imported within the answer; a larger one is asked about again.
    const run = importRun
    if (run) {
      await Promise.race([
        run.done,
        new Promise<void>((resolve) =>
          setTimeout(resolve, ctx.serverTransferAnswerWaitMs ?? ANSWER_WAIT_MS).unref?.(),
        ),
      ])
    }
    meta = await readRequestMeta(msg.transferId)
    return answer(meta, running)
  }
}

export type ServerTransferCrashPoint =
  | 'before-backup'
  | 'after-backup'
  | 'after-promoting-journal'
  | 'after-install-before-journal'
  | 'after-install-before-config'
  | 'after-config-before-health'
  | 'after-health-before-proof'

class SimulatedPromotionCrash extends Error {}

async function crashPoint(ctx: DaemonContext, point: ServerTransferCrashPoint): Promise<void> {
  if (!ctx.serverTransferCrashPoint) return
  try {
    await ctx.serverTransferCrashPoint(point)
  } catch (error) {
    throw new SimulatedPromotionCrash(String(error))
  }
}

/** Every file under `dir`, relative to it, in `/` form; refuses a link or a special file. */
async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (at: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const path = join(at, entry.name)
      if (entry.isSymbolicLink()) fail('unsafe-path', 'the candidate holds a link')
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) out.push(relative(dir, path).split(sep).join('/'))
      else fail('unsafe-path', 'the candidate holds a special file')
    }
  }
  await walk(dir)
  return out.sort()
}

/**
 * THE PROMOTION INVENTORY: the candidate's files, the database's companions first, each with
 * whether a live original sits at its place. Written once, before the first live file moves.
 */
async function promotionInventory(meta: StageMeta): Promise<InventoryEntry[]> {
  const path = join(stageRoot(meta.transferId), INVENTORY_FILE)
  const known = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (known !== undefined) return JSON.parse(known) as InventoryEntry[]
  const candidate = join(stageRoot(meta.transferId), CANDIDATE_DIR)
  const files = await filesUnder(candidate)
  if (!files.includes('podium.db')) fail('candidate-invalid', 'the candidate has no database')
  const live = resolve(stateDir())
  const inventory: InventoryEntry[] = []
  for (const file of [...DATABASE_COMPANIONS.filter((c) => !files.includes(c)), ...files]) {
    if (file.startsWith(`${TRANSFER_DIR}/`)) fail('unsafe-path', 'the candidate names the stage')
    await assertRealParents(live, file)
    const original = await lstatOrUndefined(under(live, file))
    if (original && (original.isSymbolicLink() || !original.isFile()))
      fail('unsafe-path', `target path is not a regular file: ${file}`)
    inventory.push({ path: file, hadOriginal: original !== undefined })
  }
  await writeJson(path, inventory)
  return inventory
}

/**
 * Move one candidate file into place: the live original into the stage's backup first. Each
 * step is a rename, safe to run again after a crash at any point.
 */
async function installCandidateFile(
  meta: StageMeta,
  item: InventoryEntry,
  touched: Set<string>,
): Promise<void> {
  const stage = stageRoot(meta.transferId)
  const live = under(stateDir(), item.path)
  const staged = under(join(stage, CANDIDATE_DIR), item.path)
  const backup = under(join(stage, BACKUP_DIR), item.path)
  const stagedThere = (await lstatOrUndefined(staged)) !== undefined
  if (item.hadOriginal && (await lstatOrUndefined(backup)) === undefined) {
    if ((await lstatOrUndefined(live)) !== undefined) {
      await ensureRealDirectory(dirname(backup))
      await rename(live, backup)
      touched.add(dirname(backup))
      touched.add(dirname(live))
    } else if (stagedThere) {
      fail('uncertain-commit', `the live original of ${item.path} is gone`)
    }
  }
  if (stagedThere) {
    await ensureRealDirectory(dirname(live))
    await rename(staged, live)
    touched.add(dirname(live))
  }
}

async function persistTargetConfig(
  transferId: string,
  publicUrl: string,
  bindHost: ServerBindHost,
  port: number,
): Promise<void> {
  applyTargetServerPromotion({ transferId, publicUrl, bindHost, port })
  const path = configPath()
  await fsyncPathAsync(path)
  await fsyncPathAsync(dirname(path))
}

function exactServingProof(
  expected: ServerTransferServingProof,
  observed: ServerTransferServingProof,
): void {
  if (JSON.stringify(observed) !== JSON.stringify(expected))
    fail('identity-mismatch', 'serving callback proof does not match the promoted transfer')
}

/**
 * One promotion of a transfer at a time. The source asks again until it is done, and a daemon
 * that crashed in between has to run it again (POD-9212); a request that finds it running gets
 * its answer, or how far it is.
 */
async function promote(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'serverTransferPromoteRequest' }>,
): Promise<ServerTransferResultMessage> {
  const { requestId, ...input } = msg
  const asked = JSON.stringify(input, Object.keys(input).sort())
  const running = promotionRun
  if (running && running.transferId !== msg.transferId)
    fail('refused', `another transfer is becoming the server: ${running.transferId}`)
  if (running && running.asked !== asked)
    fail('conflicting-digest', 'promotion idempotency key or input conflicts')
  const run: NonNullable<typeof promotionRun> = running ?? {
    transferId: msg.transferId,
    asked,
    answer: runPromotion(ctx, msg, (start) => {
      run.start = start
    }),
  }
  if (!running) {
    promotionRun = run
    const ended = () => {
      if (promotionRun === run) promotionRun = undefined
    }
    run.answer.then(ended, ended)
  }
  const answered = await Promise.race([
    run.answer,
    new Promise<undefined>((resolve) => {
      setTimeout(
        () => resolve(undefined),
        ctx.serverTransferAnswerWaitMs ?? ANSWER_WAIT_MS,
      ).unref?.()
    }),
  ])
  if (answered) return { ...answered, requestId, ...(running ? { idempotent: true } : {}) }
  return result(requestId, msg.transferId, 'promote', {
    ok: true,
    state: 'promoting',
    manifestDigest: msg.manifestDigest,
    publicUrl: msg.publicUrl,
    ...(run.start ? { serverStart: run.start } : {}),
  })
}

async function runPromotion(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'serverTransferPromoteRequest' }>,
  report: (start: ServerStartReport) => void,
): Promise<ServerTransferResultMessage> {
  const checked = validatePublicUrl(msg.publicUrl.trim())
  if (!checked.ok) fail('invalid-request', checked.error)
  await acquireLock(msg.transferId)
  const meta = await readRequestMeta(msg.transferId)
  if (meta.manifestDigest !== msg.manifestDigest)
    fail('conflicting-digest', 'manifest digest mismatch')
  if (meta.targetMachineId !== ctx.machineId)
    fail('identity-mismatch', 'transfer target identity changed')
  try {
    establishTargetMachineId(ctx.machineId)
  } catch (error) {
    if (error instanceof MachineIdentityConflictError) fail('identity-mismatch', error.message)
    throw error
  }
  const promotion = {
    idempotencyKey: msg.idempotencyKey,
    publicUrl: checked.normalized,
    bindHost: msg.bindHost,
    port: msg.port,
    targetMode: msg.targetMode,
  } as const

  if (meta.state === 'promoted') {
    if (JSON.stringify(meta.promotion) !== JSON.stringify(promotion))
      fail('conflicting-digest', 'promotion idempotency key or input conflicts')
    if (!meta.servingProof) fail('uncertain-commit', 'promoted transfer is missing serving proof')
    await releaseLock(msg.transferId)
    return result(msg.requestId, msg.transferId, 'promote', {
      ok: true,
      state: 'promoted',
      manifestDigest: meta.manifestDigest,
      publicUrl: meta.publicUrl,
      acknowledged: meta.acknowledged,
      proof: meta.proof,
      servingProof: meta.servingProof,
      idempotent: true,
    })
  }
  if ((meta.state !== 'validated' && meta.state !== 'promoting') || !meta.proof)
    fail('invalid-request', `transfer is not validated: ${meta.state}`)
  if (meta.promotion && JSON.stringify(meta.promotion) !== JSON.stringify(promotion))
    fail('conflicting-digest', 'promotion idempotency key or input conflicts')

  meta.promotion = promotion
  meta.publicUrl = checked.normalized
  meta.port = msg.port
  delete meta.promotionFailure
  await writeJson(metaPath(msg.transferId), meta)

  try {
    // The inventory is the recovery record: what moves, and which live originals it moves aside.
    await crashPoint(ctx, 'before-backup')
    const inventory = await promotionInventory(meta)
    await ensureRealDirectory(join(stageRoot(meta.transferId), BACKUP_DIR))
    await crashPoint(ctx, 'after-backup')
    if (meta.state === 'validated') {
      meta.state = 'promoting'
      await writeJson(metaPath(msg.transferId), meta)
    }
    await crashPoint(ctx, 'after-promoting-journal')

    const touched = new Set<string>()
    for (const item of inventory) await installCandidateFile(meta, item, touched)
    for (const dir of touched) await fsyncPathAsync(dir)
    await crashPoint(ctx, 'after-install-before-journal')
    await retireSourceJournal(meta)
    await crashPoint(ctx, 'after-install-before-config')

    await stopCandidateListener(msg.transferId)
    // A daemon that started again since the prepare serves the old address's notice on this port.
    await pauseMovedNotice()
    await persistTargetConfig(msg.transferId, checked.normalized, msg.bindHost, msg.port)
    await crashPoint(ctx, 'after-config-before-health')

    const expected: ServerTransferServingProof = {
      ...meta.proof,
      publicUrl: checked.normalized,
      bindHost: msg.bindHost,
      port: msg.port,
      health: 'serving',
    }
    if (!ctx.restartAfterTransfer) fail('uncertain-commit', 'target has no serving health callback')
    const observed = ServerTransferServingProof.parse(
      await ctx.restartAfterTransfer(expected, report),
    )
    exactServingProof(expected, observed)
    await crashPoint(ctx, 'after-health-before-proof')

    meta.servingProof = observed
    meta.state = 'promoted'
    await writeJson(metaPath(msg.transferId), meta)
    await releaseLock(msg.transferId)
    return result(msg.requestId, msg.transferId, 'promote', {
      ok: true,
      state: 'promoted',
      manifestDigest: meta.manifestDigest,
      publicUrl: meta.publicUrl,
      proof: meta.proof,
      servingProof: meta.servingProof,
      idempotent: false,
    })
  } catch (error) {
    if (error instanceof SimulatedPromotionCrash) throw error
    if (meta.state === 'promoting') {
      // The stage stays `promoting`: the new server serves nobody until its proof is on disk, and
      // the source can ask for the promotion again.
      const failure = (error instanceof Error ? error.message : String(error)).slice(0, 1_900)
      meta.promotionFailure = failure
      await writeJson(metaPath(msg.transferId), meta).catch(() => {})
      await releaseLock(msg.transferId)
      return result(msg.requestId, msg.transferId, 'promote', {
        ok: false,
        state: 'promoting',
        manifestDigest: meta.manifestDigest,
        publicUrl: meta.publicUrl,
        proof: meta.proof,
        servingProof: meta.servingProof,
        errorCode: 'uncertain-commit',
        error: failure,
      })
    }
    throw error
  }
}

async function abort(
  msg: Extract<ControlMessage, { type: 'serverTransferAbortRequest' }>,
): Promise<ServerTransferResultMessage> {
  await acquireLock(msg.transferId)
  const meta = await readMeta(msg.transferId).catch(() => readOldStage(msg.transferId))
  if (meta && meta.manifestDigest !== msg.manifestDigest)
    fail('conflicting-digest', 'abort manifest digest does not own this stage')
  if (meta?.state === 'promoted' || (meta && needsRecovery(meta.state))) {
    await releaseLock(msg.transferId)
    return result(msg.requestId, msg.transferId, 'abort', {
      ok: false,
      state: meta.state,
      manifestDigest: meta.manifestDigest,
      proof: meta.proof,
      servingProof: meta.servingProof,
      cleaned: false,
      errorCode: meta.state === 'promoted' ? 'committed' : 'uncertain-commit',
      error: 'a promoted or uncertain transfer cannot be aborted',
    })
  }
  // A running import stops at its next part; the stage goes once it has.
  if (importRun?.transferId === msg.transferId && !importRun.settled) {
    importRun.aborted = true
    await importRun.done
  }
  await stopCandidateListener(msg.transferId)
  await resumeMovedNotice()
  // Before the stage (and its record of what was created) goes.
  if (meta) await removeCreatedKeyFile(meta)
  await rm(stageRoot(msg.transferId), { recursive: true, force: true })
  if (partsCache?.transferId === msg.transferId) partsCache = undefined
  await ensureRealDirectory(root())
  await fsyncPathAsync(root())
  await releaseLock(msg.transferId)
  return result(msg.requestId, msg.transferId, 'abort', {
    ok: true,
    state: 'aborted',
    manifestDigest: msg.manifestDigest,
    cleaned: true,
    idempotent: meta === undefined,
  })
}

async function acknowledge(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'serverTransferAcknowledgeRequest' }>,
): Promise<ServerTransferResultMessage> {
  await acquireLock(msg.transferId)
  try {
    const meta = await readRequestMeta(msg.transferId)
    if (meta.manifestDigest !== msg.manifestDigest)
      fail('conflicting-digest', 'acknowledgement manifest digest does not own this transfer')
    if (meta.targetMachineId !== ctx.machineId)
      fail('identity-mismatch', 'transfer target identity changed')
    if (meta.state !== 'promoted' || !meta.servingProof)
      fail('refused', 'only a promoted transfer with durable serving proof can be acknowledged')
    if (!ctx.retireAfterTransfer) fail('refused', 'target daemon has no retirement callback')

    const idempotent = meta.acknowledged === true
    if (!idempotent) {
      finalizeTargetServerPromotion()
      meta.acknowledged = true
      await writeJson(metaPath(msg.transferId), meta)
    }
    return result(msg.requestId, msg.transferId, 'acknowledge', {
      ok: true,
      state: 'promoted',
      manifestDigest: meta.manifestDigest,
      publicUrl: meta.publicUrl,
      proof: meta.proof,
      servingProof: meta.servingProof,
      acknowledged: true,
      idempotent,
    })
  } finally {
    await releaseLock(msg.transferId)
  }
}

async function status(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: 'serverTransferInspectRequest' }>,
): Promise<ServerTransferResultMessage> {
  let id = msg.transferId
  if (!id) {
    const candidates = await readdir(root()).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[]
      throw error
    })
    const metas = await Promise.all(
      candidates
        .filter((candidate) => /^[0-9a-f-]{36}$/i.test(candidate))
        .map(async (candidate) => ({
          id: candidate,
          meta: await readMeta(candidate).catch(() => undefined),
          info: await stat(metaPath(candidate)).catch(() => undefined),
        })),
    )
    metas.sort((a, b) => (b.info?.mtimeMs ?? 0) - (a.info?.mtimeMs ?? 0))
    id = metas.find(
      (candidate) =>
        candidate.meta !== undefined &&
        candidate.info !== undefined &&
        (!msg.manifestDigest || candidate.meta.manifestDigest === msg.manifestDigest),
    )?.id
  }
  // Preflight asks for the space a move would need.
  const space = msg.requiredBytes === undefined ? {} : { space: await spaceFor(msg.requiredBytes) }
  if (!id)
    return {
      type: 'serverTransferResult',
      requestId: msg.requestId,
      operation: 'status',
      ok: true,
      state: 'idle',
      ...space,
    }
  const meta = await readRequestMeta(id)
  if (meta.targetMachineId !== ctx.machineId)
    fail('identity-mismatch', 'transfer target identity changed')
  if (msg.manifestDigest && meta.manifestDigest !== msg.manifestDigest)
    fail('conflicting-digest', 'status manifest digest does not own this stage')
  const state: ServerTransferState = meta.state
  return result(msg.requestId, id, 'status', {
    ok: !needsRecovery(meta.state),
    state,
    manifestDigest: meta.manifestDigest,
    proof: meta.proof,
    servingProof: meta.servingProof,
    sourceMachineId: meta.sourceMachineId,
    publicUrl: meta.publicUrl,
    port: meta.port,
    acknowledged: meta.acknowledged,
    receivedBytes: meta.cursor.received,
    ...space,
    ...(meta.vaultCheck ? { vaultCheck: meta.vaultCheck } : {}),
    ...(needsRecovery(meta.state)
      ? {
          errorCode: 'uncertain-commit' as const,
          error: meta.promotionFailure ?? 'transfer requires recovery',
        }
      : {}),
  })
}

async function handle(
  ctx: DaemonContext,
  msg: Extract<ControlMessage, { type: `serverTransfer${string}Request` }>,
): Promise<void> {
  const operation = operationFor(msg.type)
  let response: ServerTransferResultMessage
  try {
    response =
      msg.type === 'serverTransferPrepareRequest'
        ? await prepare(ctx, msg)
        : msg.type === 'serverTransferChunkRequest'
          ? await chunk(msg)
          : msg.type === 'serverTransferValidateRequest'
            ? await validate(ctx, msg)
            : msg.type === 'serverTransferPromoteRequest'
              ? await promote(ctx, msg)
              : msg.type === 'serverTransferAbortRequest'
                ? await abort(msg)
                : msg.type === 'serverTransferAcknowledgeRequest'
                  ? await acknowledge(ctx, msg)
                  : await status(ctx, msg)
  } catch (error) {
    const id = msg.transferId
    const state = id
      ? await readMeta(id)
          .then((meta) => meta.state)
          .catch(() => 'aborted' as const)
      : ('idle' as const)
    const failure =
      error instanceof ServerTransferError
        ? { code: error.code, message: error.message }
        : { code: 'internal' as const, message: 'internal server-transfer failure' }
    response = {
      type: 'serverTransferResult',
      requestId: msg.requestId,
      ...(id ? { transferId: id } : {}),
      operation,
      ok: false,
      state,
      errorCode: state === 'promoting' ? 'uncertain-commit' : failure.code,
      error: failure.message,
    }
  }

  // A caller may issue the next phase as soon as it receives this response.
  // Release the process-wide transfer lock first, so that response delivery
  // cannot race the previous request's cleanup/finally path.
  if (msg.transferId) await releaseLock(msg.transferId)
  ctx.send(response)
  if (msg.type === 'serverTransferAcknowledgeRequest' && response.ok)
    setTimeout(() => {
      void Promise.resolve(ctx.retireAfterTransfer?.()).catch(() => {})
    }, 0)
}

export const serverTransferHandlers: Pick<
  ControlHandlers,
  | 'serverTransferPrepareRequest'
  | 'serverTransferChunkRequest'
  | 'serverTransferValidateRequest'
  | 'serverTransferPromoteRequest'
  | 'serverTransferAbortRequest'
  | 'serverTransferInspectRequest'
  | 'serverTransferAcknowledgeRequest'
> = {
  serverTransferPrepareRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
  serverTransferChunkRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
  serverTransferValidateRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
  serverTransferPromoteRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
  serverTransferAbortRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
  serverTransferAcknowledgeRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
  serverTransferInspectRequest: (ctx, msg) => {
    void handle(ctx, msg)
  },
}
