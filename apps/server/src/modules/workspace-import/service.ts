/**
 * THE HOSTED IMPORT, AS THE SOURCE SERVER CALLS IT (POD-9040; docs/design/hosted-workspace-import.md).
 *
 * A self-hosted server moving its workspace to the hosted service calls these steps through
 * `routes.ts`, with the one-time import grant the workspace's new owner got on the account page:
 *
 *   begin     the manifest: checked as the importer checks it (format, schema level, tables),
 *             against the operator's size limit and the plan's limits, and bound to the grant;
 *             kept in the spool. The answer names the parts already held and the handover key.
 *   part      one part, checked against the manifest (length, SHA-256), put in the spool once.
 *   status    which parts are held and where the import stands. Changes nothing.
 *   vault key the source's sealed data key, opened and checked against the manifest's check
 *             value, then kept sealed in the spool.
 *   finish    every part and the key held: the grant moves to `importing` and the import JOB
 *             (`job.ts`, the background worker) is scheduled. The rows go in there, never in a
 *             web request.
 *   abort     the grant moves to `aborting` and the same job removes everything.
 *
 * Every step is idempotent: a repeat finds its effect in the spool or the grant and answers the
 * same. Any api process may take any step: the state is the grant (the edition's database) and
 * the spool (object storage). Storage is never called inside a database transaction; this file
 * opens none.
 *
 * SECRETS. The grant's text is hashed on arrival and only the hash goes further; the vault key is
 * opened only to compare its check value and is never kept in the clear. Neither reaches a log, a
 * job row, a refusal or an answer.
 */
import { createHash } from 'node:crypto'
import { type BlobStorage, blobKey } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import {
  MIN_ADMITTED_DAEMON_WIRE_VERSION,
  WORKSPACE_IMPORT_HANDOVER_ALGORITHM,
} from '@podium/protocol'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import {
  HandoverRefusal,
  handoverPublicKey,
  newHandoverKey,
  openVaultKeyHandover,
  type SealedVaultKey,
} from '@podium/runtime/vault-key-handover'
import { z } from 'zod'
import type { WorkspaceLimits } from '../../plugins'
import type { StoreDatabase } from '../../store'
import {
  buildSchemaLevel,
  MAX_PART_BYTES,
  type PackageManifest,
  sha256Hex,
  vaultCheckContext,
  WorkspacePackageRefusal,
} from '../workspace-package/format'
import { readManifest } from '../workspace-package/importer'
import { MemoryPackage } from '../workspace-package/package-io'
import {
  type GrantRefusal,
  grantRefusal,
  type ImportFailure,
  type ImportGrant,
  type ImportGrantState,
  type WorkspaceImportGrants,
} from './grants'
import { ImportRefusal } from './refusal'
import { encodePartIndex, ImportSpool, rangesOf } from './spool'
import { TranscriptStage, transcriptPlan } from './transcripts'
import { moveUpdateKeyRefusal } from './update-key'

const log = createLogger('server:workspace-import')

/** The operator's limit on one package's bytes (rows and files), `PODIUM_IMPORT_MAX_BYTES`. */
export const IMPORT_MAX_BYTES_ENV = 'PODIUM_IMPORT_MAX_BYTES'
export const DEFAULT_IMPORT_MAX_BYTES = 50 * 1024 ** 3
// Sixteen uploads at 85 ms RTT can send up to 188 small parts/s. Keep the burst
// window short and count MiB-sized bodies against a second, tighter budget.
const PARTS_PER_SECOND = 200
const LARGE_PART_BYTES = 1024 * 1024
const LARGE_PARTS_PER_SECOND = 32
/**
 * The largest begin body: a manifest names every part and table, about 370 bytes a file part. A
 * real primary of 101,223 files (60 GB) sends a 37.5 MB manifest (POD-9045); 128 MiB takes about
 * 350,000 files.
 */
export const MAX_BEGIN_BYTES = 128 * 1024 * 1024

export function importMaxBytes(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[IMPORT_MAX_BYTES_ENV]?.trim()
  if (!raw) return DEFAULT_IMPORT_MAX_BYTES
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${IMPORT_MAX_BYTES_ENV} must be a positive whole number of bytes`)
  }
  return value
}

export { ImportRefusal } from './refusal'

const GRANT_MESSAGES: Record<GrantRefusal, [401 | 409, string]> = {
  'grant-invalid': [401, 'The import grant is not known here. Ask the owner for a new one.'],
  'grant-expired': [
    401,
    'The import grant has expired. Ask the owner for a new one on the account page.',
  ],
  'grant-revoked': [401, 'The import grant was revoked or the import was aborted.'],
  'grant-used': [409, 'The import grant was used: the workspace has been imported.'],
}

/** The SHA-256 (hex) of a grant's text: all the edition ever sees of it after issuing it. */
export const grantHash = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex')

/** The bearer token of a request, or undefined. */
export function bearerOf(header: string | null | undefined): string | undefined {
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec((header ?? '').trim())
  return match?.[1]
}

export const BeginBody = z
  .object({
    manifest: z.string().min(2).max(MAX_BEGIN_BYTES),
    figures: z
      .object({
        members: z.number().int().min(0),
        machines: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()

export const VaultKeyBody = z
  .object({
    ephemeralPublicKey: z.string().min(1).max(64),
    nonce: z.string().min(1).max(32),
    ciphertext: z.string().min(1).max(2048),
  })
  .strict()

export const FinishBody = z.object({ moverMemberId: z.string().min(1).max(256) }).strict()

/** The wrapped handover key as the spool keeps it. */
const KeptHandoverKey = z.object({ keyId: z.string(), wrapped: z.string() }).strict()

export interface WorkspaceImportDeps {
  readonly database: StoreDatabase
  readonly files: BlobStorage
  readonly grants: WorkspaceImportGrants
  /** The plan's limits of a workspace, or null when nothing limits it. */
  readonly limits: (workspaceId: WorkspaceId) => Promise<WorkspaceLimits | null>
  /** Schedule the import job (`job.ts`) for this grant's workspace, due now. */
  readonly schedule: (workspaceId: WorkspaceId, grantId: string) => Promise<void>
  readonly maxPackageBytes: number
  /**
   * The update key this deployment's machines pin now (POD-9045, `update-key.ts`); undefined
   * when it publishes none. Read on every status and begin, never kept.
   */
  readonly updatePubkey?: () => string | undefined
  readonly partsPerSecond?: number
  readonly now?: () => number
}

/** The answer to begin (and the shape the source resumes from). */
export interface BeginAnswer {
  readonly workspaceId: string
  readonly slug: string
  readonly packageDigest: string
  readonly parts: { readonly count: number; readonly maxBytes: number }
  readonly held: [number, number][]
  readonly vaultKeyHeld: boolean
  readonly handoverKey: { readonly algorithm: string; readonly publicKey: string }
  readonly rate: { readonly partsPerMinute: number }
}

/**
 * What this server takes, answered by status in any state: the source checks it BEFORE it fences
 * its workspace, so another schema level, a package too large or a daemon too old refuses the move
 * while the source still serves (POD-9041).
 */
export interface ImportTarget {
  /** The package schema level this server imports; a package at another one is refused. */
  readonly schemaLevel: string
  /** The largest package begin accepts (`PODIUM_IMPORT_MAX_BYTES`). */
  readonly maxPackageBytes: number
  /** The oldest daemon wire version this server admits. */
  readonly minDaemonWireVersion: number
  /** The update key its machines pin; the source signs its machines over to it (POD-9045). */
  readonly updatePubkey?: string
}

export interface StatusAnswer extends ImportTarget {
  readonly failure?: ImportFailure
  readonly state: ImportGrantState
  readonly held: [number, number][]
  readonly missing: number
  readonly vaultKeyHeld: boolean
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class WorkspaceImportService {
  private readonly now: () => number

  constructor(private readonly deps: WorkspaceImportDeps) {
    this.now = deps.now ?? Date.now
  }

  /** The grant a request's bearer names, or the refusal for it. */
  async authorize(token: string | undefined, route: 'change' | 'status'): Promise<ImportGrant> {
    const grant = token === undefined ? undefined : await this.deps.grants.byToken(grantHash(token))
    return this.requireGrant(grant, route)
  }

  private requireGrant(grant: ImportGrant | undefined, route: 'change' | 'status'): ImportGrant {
    const refusal = grantRefusal(grant, this.now(), route)
    if (refusal !== undefined) {
      const [status, message] = GRANT_MESSAGES[refusal]
      throw new ImportRefusal(
        status,
        refusal,
        message,
        refusal === 'grant-used' ? { state: 'finished' } : {},
      )
    }
    return grant as ImportGrant
  }

  private transcripts(grant: ImportGrant) {
    return new TranscriptStage(this.deps.files.forWorkspace(grant.workspaceId as WorkspaceId))
  }

  private waiting(grant: ImportGrant) {
    if (grant.state !== 'waiting' || grant.packageDigest !== null) {
      throw new ImportRefusal(
        409,
        'not-waiting',
        'Transcripts must be copied before the workspace import begins.',
      )
    }
    return this.transcripts(grant)
  }

  // Revocation and expiry can race a PUT already accepted by object storage. The
  // abort job may have finished listing this prefix by the time the write lands.
  // Requeue its idempotent cleanup even when the platform already removed the grant.
  private async stageWrite<T>(grant: ImportGrant, write: () => Promise<T>): Promise<T> {
    let current: ImportGrant | undefined
    let result: T
    try {
      result = await write()
    } finally {
      current = await this.deps.grants.byId(grant.grantId)
      if (!current || current.state === 'aborting')
        await this.deps.schedule(grant.workspaceId as WorkspaceId, grant.grantId)
    }
    this.waiting(this.requireGrant(current, 'change'))
    return result
  }

  async prepareTranscripts(grant: ImportGrant, input: unknown) {
    const stage = this.waiting(grant)
    const entries = transcriptPlan(input)
    const bytes = entries.reduce((sum, entry) => sum + entry[1], 0)
    if (bytes > this.deps.maxPackageBytes) {
      throw new ImportRefusal(
        413,
        'package-too-large',
        'The transcripts exceed the import size limit.',
      )
    }
    // Every entry needs at least one request (a held file needs a read-back), and an object
    // over one request limit needs one request per range. Refuse a grant that cannot last
    // even at the receiver's full rate.
    const requests = entries.reduce(
      (sum, entry) => sum + Math.max(1, Math.ceil(entry[1] / MAX_PART_BYTES)),
      0,
    )
    const windows = Math.ceil(requests / this.partsPerSecond)
    if (this.now() + Math.max(0, windows - 1) * 1_000 >= grant.expiresAt) {
      throw new ImportRefusal(
        409,
        'grant-too-short',
        'This grant will expire before the transcripts can be copied. Ask the owner for a new one.',
      )
    }
    const id = grant.workspaceId as WorkspaceId
    const state = await this.deps.database.workspaceLifecycle.stateOf(id)
    if (state.exists || state.deletedAt !== null) {
      throw new ImportRefusal(409, 'workspace-exists', 'The workspace already exists here.')
    }
    await this.checkLimits(grant, id, bytes, { members: 0, machines: 0 })
    return await this.stageWrite(grant, () => stage.prepare(entries))
  }

  async transcriptFile(
    grant: ImportGrant,
    offset: number,
    version: string,
    bytes?: Uint8Array,
    rangeStart?: number,
  ) {
    const stage = this.waiting(grant)
    await this.checkRate(grant, bytes?.byteLength ?? 0)
    return bytes === undefined
      ? await stage.file(offset, version)
      : await this.stageWrite(grant, () => stage.file(offset, version, bytes, rangeStart))
  }

  async verifyTranscripts(grant: ImportGrant, input: unknown) {
    const body = z.object({ receipts: z.string().regex(/^[0-9a-f]{64}$/) }).safeParse(input)
    if (!body.success)
      throw new ImportRefusal(400, 'invalid-request', 'Send the digest of transcript receipts.')
    return await this.waiting(grant).verify(body.data.receipts)
  }

  private spool(grant: ImportGrant): ImportSpool {
    return new ImportSpool(this.deps.files.forWorkspace(grant.workspaceId as WorkspaceId))
  }

  /** The manifest the spool holds for `grant`, checked; refuses when begin was not called. */
  private async boundManifest(
    grant: ImportGrant,
  ): Promise<{ manifest: PackageManifest; digest: string; spool: ImportSpool }> {
    const spool = this.spool(grant)
    if (grant.packageDigest === null) {
      throw new ImportRefusal(409, 'not-begun', 'Begin the import with its manifest first.')
    }
    const bytes = await spool.readManifest()
    if (bytes === undefined || sha256Hex(bytes) !== grant.packageDigest) {
      throw new ImportRefusal(409, 'not-begun', 'Begin the import with its manifest first.')
    }
    const memory = new MemoryPackage()
    memory.manifest = bytes
    const { manifest, digest } = await readManifest(memory)
    return { manifest, digest, spool }
  }

  /** Tell the owner why a begin was refused, then refuse. */
  private async refuse(grant: ImportGrant, refusal: ImportRefusal): Promise<never> {
    const failure: ImportFailure = { code: refusal.code, message: refusal.message }
    await this.deps.grants.refused(grant.grantId, failure).catch((err: unknown) => {
      log.warn('the edition could not record a refused import begin', {
        grantId: grant.grantId,
        code: refusal.code,
        err,
      })
    })
    throw refusal
  }

  async begin(grant: ImportGrant, body: unknown): Promise<BeginAnswer> {
    const parsed = BeginBody.safeParse(body)
    if (!parsed.success) {
      throw new ImportRefusal(
        400,
        'invalid-request',
        'Begin takes { manifest, figures: { members, machines } }.',
      )
    }
    const manifestBytes = encoder.encode(parsed.data.manifest)
    const figures = parsed.data.figures
    const memory = new MemoryPackage()
    memory.manifest = manifestBytes
    let manifest: PackageManifest
    let digest: string
    try {
      ;({ manifest, digest } = await readManifest(memory))
    } catch (error) {
      if (error instanceof WorkspacePackageRefusal) {
        const message =
          error.code === 'schema-level'
            ? `Your server runs another Podium version than this one (${error.message}). Update your server to the same version, then start the move again.`
            : `The package was refused: ${error.message}.`
        return await this.refuse(grant, new ImportRefusal(422, error.code, message))
      }
      throw error
    }
    const oversized = manifest.parts.find((part) => part.bytes > MAX_PART_BYTES)
    if (oversized !== undefined) {
      return await this.refuse(
        grant,
        new ImportRefusal(
          422,
          'format',
          `Part ${oversized.index} is larger than a part may be (${MAX_PART_BYTES} bytes).`,
        ),
      )
    }
    const total = manifest.parts.reduce(
      (sum, part) => sum + part.bytes,
      manifest.transcripts?.bytes ?? 0,
    )
    if (total > this.deps.maxPackageBytes) {
      return await this.refuse(
        grant,
        new ImportRefusal(
          413,
          'package-too-large',
          `The package is ${formatBytes(total)}; this service takes at most ${formatBytes(this.deps.maxPackageBytes)} in one import.`,
          { bytes: total, limit: this.deps.maxPackageBytes },
        ),
      )
    }
    // The machines' update pin: the rotation must lead to this deployment's key now (POD-9045).
    const updateKey = moveUpdateKeyRefusal(manifest, this.deps.updatePubkey?.())
    if (updateKey !== null) {
      return await this.refuse(grant, new ImportRefusal(409, updateKey.code, updateKey.message))
    }
    const workspaceId = grant.workspaceId as WorkspaceId
    await this.checkLimits(
      grant,
      workspaceId,
      Object.values(manifest.files).reduce((sum, f) => sum + f.bytes, 0),
      figures,
    )
    // An id that exists here and is not this package's import in progress.
    const state = await this.deps.database.workspaceLifecycle.stateOf(workspaceId)
    if (
      (state.exists || state.deletedAt !== null) &&
      !state.suspensions.some((s) => s.kind === 'importing')
    ) {
      return await this.refuse(
        grant,
        new ImportRefusal(
          409,
          'workspace-exists',
          `Workspace ${workspaceId} already exists on the hosted service.`,
        ),
      )
    }
    await this.transcripts(grant).bind(manifest.transcripts)
    const bound = await this.deps.grants.bindPackage(grant.grantId, {
      digest,
      bytes: total,
      parts: manifest.parts.length,
      figures,
    })
    if (bound === 'other') {
      throw new ImportRefusal(
        409,
        'another-package',
        'This grant was begun with another package. Abort it, or ask for a new grant.',
      )
    }
    if (bound === 'closed') {
      throw new ImportRefusal(409, 'grant-used', GRANT_MESSAGES['grant-used'][1])
    }
    const spool = this.spool(grant)
    if ((await spool.putManifest(manifestBytes)) === 'different') {
      throw new ImportRefusal(
        409,
        'another-package',
        'This grant was begun with another package. Abort it, or ask for a new grant.',
      )
    }
    await this.putPartIndex(spool, digest, manifest)
    const publicKey = await this.handoverKey(grant, spool)
    const held = await spool.heldParts(manifest.parts.length)
    return {
      workspaceId,
      slug: grant.slug,
      packageDigest: digest,
      parts: { count: manifest.parts.length, maxBytes: MAX_PART_BYTES },
      held: rangesOf(held),
      vaultKeyHeld: await spool.hasSealedVaultKey(),
      handoverKey: { algorithm: WORKSPACE_IMPORT_HANDOVER_ALGORITHM, publicKey },
      rate: { partsPerMinute: this.partsPerSecond * 60 },
    }
  }

  /** The part index of the bound manifest: derived from it, so a repeat writes the same bytes. */
  private async putPartIndex(
    spool: ImportSpool,
    digest: string,
    manifest: PackageManifest,
  ): Promise<void> {
    if ((await spool.putPartIndex(digest, encodePartIndex(manifest.parts))) === 'different') {
      throw new Error(`the import spool holds another part index for manifest ${digest}`)
    }
  }

  private get partsPerSecond(): number {
    return this.deps.partsPerSecond ?? PARTS_PER_SECOND
  }

  /** The plan's limits against the package's figures; refused with the figure. */
  private async checkLimits(
    grant: ImportGrant,
    workspaceId: WorkspaceId,
    storedBytes: number,
    figures: { members: number; machines: number },
  ): Promise<void> {
    let limits: WorkspaceLimits | null
    try {
      limits = await this.deps.limits(workspaceId)
    } catch {
      throw new ImportRefusal(
        503,
        'limits-unavailable',
        "The plan's limits could not be read. Try again shortly.",
      )
    }
    if (limits === null) return
    const over: [string, number, number | undefined][] = [
      ['members', figures.members, limits.members],
      ['machines', figures.machines, limits.machines],
      ['stored bytes', storedBytes, limits.storedBytes],
    ]
    for (const [what, has, allows] of over) {
      if (allows === undefined || has <= allows) continue
      const shown = what === 'stored bytes' ? formatBytes(has) : String(has)
      const allowed = what === 'stored bytes' ? formatBytes(allows) : String(allows)
      const noun = what === 'stored bytes' ? 'of stored files' : what
      await this.refuse(
        grant,
        new ImportRefusal(
          409,
          'plan-limit',
          `The workspace has ${shown} ${noun}; the plan allows ${allowed}. Upgrade the plan, then start the move again.`,
          {
            limit: what === 'stored bytes' ? 'storedBytes' : what,
            figure: has,
            allowed: allows,
            ...(limits.upgradeUrl ? { upgradeUrl: limits.upgradeUrl } : {}),
          },
        ),
      )
    }
  }

  /** The handover key's public half, made and kept (wrapped) on the first begin. */
  private async handoverKey(grant: ImportGrant, spool: ImportSpool): Promise<string> {
    const provider = await this.deps.database.vaultKeyProvider()
    const context = handoverWrapContext(grant.workspaceId)
    const kept = await spool.handoverKey(async () => {
      const fresh = newHandoverKey()
      const wrapped = await provider.wrap(fresh.privateKey, context)
      fresh.privateKey.fill(0)
      return encoder.encode(
        JSON.stringify({ keyId: provider.keyId, wrapped: wrapped.toString('base64') }),
      )
    })
    const privateKey = await openHandoverKey(this.deps.database, grant.workspaceId, kept)
    try {
      return handoverPublicKey(privateKey)
    } finally {
      privateKey.fill(0)
    }
  }

  private async checkRate(grant: ImportGrant, size: number) {
    // Both counters use one atomic statement across all API processes. Reject excess
    // requests before any object storage work, including replays of a held part.
    const key = JSON.stringify([grant.grantId])
    const budgets = [
      { scope: 'workspace-import.part', key, max: this.partsPerSecond, windowMs: 1_000, lockMs: 0 },
    ]
    if (size >= LARGE_PART_BYTES) {
      budgets.push({
        scope: 'workspace-import.large-part',
        key,
        max: LARGE_PARTS_PER_SECOND,
        windowMs: 1_000,
        lockMs: 0,
      })
    }
    const counts = await this.deps.database.countedLimits.count(budgets, this.now())
    const limited = budgets.find((budget) =>
      counts.some((c) => c.scope === budget.scope && c.count > budget.max),
    )
    if (limited) {
      throw new ImportRefusal(
        429,
        'rate-limited',
        `At most ${limited.max} ${limited === budgets[0] ? 'parts' : 'large parts'} per second. Wait, then send the part again.`,
        { retryAfterSeconds: 1 },
      )
    }
  }

  async putPart(grant: ImportGrant, index: number, bytes: Uint8Array): Promise<void> {
    if (grant.state !== 'receiving') {
      throw new ImportRefusal(
        409,
        grant.state === 'waiting' ? 'not-begun' : 'not-receiving',
        grant.state === 'waiting'
          ? 'Begin the import with its manifest first.'
          : 'The import takes no more parts: it is finishing.',
      )
    }
    if (bytes.byteLength > MAX_PART_BYTES) {
      throw new ImportRefusal(413, 'part-too-large', `A part is at most ${MAX_PART_BYTES} bytes.`)
    }
    await this.checkRate(grant, bytes.byteLength)
    if (grant.packageDigest === null) {
      throw new ImportRefusal(409, 'not-begun', 'Begin the import with its manifest first.')
    }
    // One ranged read of the part index, not the whole manifest: a real primary's manifest is
    // 37.5 MB for 102,349 parts, and reading it for each part took a second of an api's CPU.
    const spool = this.spool(grant)
    let entry = await spool.partRecord(grant.packageDigest, index)
    if (entry === 'no-index') {
      // Begin stopped between the manifest and its index: write the index now.
      const { manifest } = await this.boundManifest(grant)
      await this.putPartIndex(spool, grant.packageDigest, manifest)
      entry = manifest.parts[index]
    }
    if (entry === undefined) {
      throw new ImportRefusal(404, 'no-part', `The package has no part ${index}.`)
    }
    if (bytes.byteLength !== entry.bytes || sha256Hex(bytes) !== entry.sha256) {
      throw new ImportRefusal(
        422,
        'part-digest',
        `Part ${index} does not match its length and SHA-256 in the manifest. Send it again.`,
      )
    }
    await spool.putPart(index, bytes)
  }

  async status(grant: ImportGrant): Promise<StatusAnswer> {
    const updatePubkey = this.deps.updatePubkey?.()
    const target: ImportTarget = {
      schemaLevel: buildSchemaLevel(),
      maxPackageBytes: this.deps.maxPackageBytes,
      minDaemonWireVersion: MIN_ADMITTED_DAEMON_WIRE_VERSION,
      ...(updatePubkey === undefined ? {} : { updatePubkey }),
    }
    if (grant.packageDigest === null) {
      return {
        ...target,
        state: grant.state,
        held: [],
        missing: 0,
        vaultKeyHeld: false,
      }
    }
    // Finish already checked completeness. Polling must work even when the worker
    // refuses the manifest itself (for example after a schema change).
    if (grant.state === 'importing' || grant.state === 'failed') {
      const spool = this.spool(grant)
      // Avoid listing the entire spool every two seconds for the duration of the job.
      // Keep the actual listing for failures.
      const count = await spool.partCount(grant.packageDigest)
      return {
        ...target,
        state: grant.state,
        ...(grant.state === 'failed' && grant.failure ? { failure: grant.failure } : {}),
        held:
          count === undefined || count === 0
            ? []
            : grant.state === 'failed'
              ? rangesOf(await spool.heldParts(count))
              : [[0, count - 1]],
        missing: 0,
        vaultKeyHeld: await spool.hasSealedVaultKey(),
      }
    }
    const { manifest, spool } = await this.boundManifest(grant)
    const held = await spool.heldParts(manifest.parts.length)
    // Once the rows are in, the spool is gone and every part counts as held.
    const finishedRows = grant.state === 'finished'
    return {
      ...target,
      state: grant.state,
      held: rangesOf(finishedRows ? manifest.parts.map((p) => p.index) : held),
      missing: finishedRows ? 0 : manifest.parts.filter((p) => !held.has(p.index)).length,
      vaultKeyHeld: finishedRows || (await spool.hasSealedVaultKey()),
    }
  }

  async vaultKey(grant: ImportGrant, body: unknown): Promise<void> {
    if (grant.state !== 'receiving') {
      throw new ImportRefusal(
        409,
        grant.state === 'waiting' ? 'not-begun' : 'not-receiving',
        grant.state === 'waiting'
          ? 'Begin the import with its manifest first.'
          : 'The import takes no vault key now: it is finishing.',
      )
    }
    const parsed = VaultKeyBody.safeParse(body)
    if (!parsed.success) {
      throw new ImportRefusal(
        400,
        'invalid-request',
        'The vault key takes { ephemeralPublicKey, nonce, ciphertext }.',
      )
    }
    const { manifest, digest, spool } = await this.boundManifest(grant)
    if (manifest.vaultCheck === null) {
      throw new ImportRefusal(409, 'no-vault', 'This package has no vault; send no vault key.')
    }
    const dataKey = await openSealedVaultKey(this.deps.database, grant, spool, digest, parsed.data)
    try {
      if (vaultCheckValue(dataKey, vaultCheckContext(manifest.packageId)) !== manifest.vaultCheck) {
        throw new ImportRefusal(
          422,
          'vault-key',
          "The vault key is not the workspace's: its check value does not match the package.",
        )
      }
    } finally {
      dataKey.fill(0)
    }
    const kept = await spool.putSealedVaultKey(encoder.encode(JSON.stringify(parsed.data)))
    if (kept === 'different') {
      // Another seal of the same, checked key: the first one kept is as good.
      return
    }
  }

  async finish(grant: ImportGrant, body: unknown): Promise<ImportGrantState> {
    const parsed = FinishBody.safeParse(body)
    if (!parsed.success) {
      throw new ImportRefusal(400, 'invalid-request', 'Finish takes { moverMemberId }.')
    }
    const mover = parsed.data.moverMemberId
    if (grant.state === 'importing') {
      if (grant.moverMemberId !== mover) {
        throw new ImportRefusal(
          409,
          'importing',
          'The import is already running with another mover. Wait for it to finish or fail.',
        )
      }
      await this.deps.schedule(grant.workspaceId as WorkspaceId, grant.grantId)
      return 'importing'
    }
    const { manifest, spool } = await this.boundManifest(grant)
    const held = await spool.heldParts(manifest.parts.length)
    const missing = manifest.parts.filter((p) => !held.has(p.index)).length
    if (missing > 0) {
      throw new ImportRefusal(
        409,
        'incomplete',
        `${missing} of ${manifest.parts.length} parts are not here yet. Send them, then finish.`,
        { missing },
      )
    }
    if (manifest.vaultCheck !== null && !(await spool.hasSealedVaultKey())) {
      throw new ImportRefusal(
        409,
        'incomplete',
        "The workspace's vault key was not handed over yet. Send it, then finish.",
      )
    }
    // The hosted key may have changed since begin (a roll with a new key): the rotation must
    // still name it, or the source goes back to serving and starts again (POD-9045).
    const updateKey = moveUpdateKeyRefusal(manifest, this.deps.updatePubkey?.())
    if (updateKey !== null) {
      return await this.refuse(grant, new ImportRefusal(409, updateKey.code, updateKey.message))
    }
    const moved = await this.deps.grants.requestFinish(grant.grantId, mover)
    if (moved === 'closed') {
      throw new ImportRefusal(409, 'not-receiving', 'The import cannot finish from where it is.')
    }
    await this.deps.schedule(grant.workspaceId as WorkspaceId, grant.grantId)
    return 'importing'
  }

  async abort(grant: ImportGrant): Promise<ImportGrantState> {
    const answer = await this.deps.grants.requestAbort(grant.grantId)
    if (answer === 'finished') {
      throw new ImportRefusal(409, 'grant-used', GRANT_MESSAGES['grant-used'][1], {
        state: 'finished',
      })
    }
    await this.deps.schedule(grant.workspaceId as WorkspaceId, grant.grantId)
    return 'aborting'
  }
}

/** The wrap context of an import's handover key: never a workspace's data key context. */
export const handoverWrapContext = (workspaceId: string): string =>
  `workspace-import-handover/${workspaceId}`

/** The handover private key the spool keeps, unwrapped. The caller zeroes it after use. */
export async function openHandoverKey(
  database: StoreDatabase,
  workspaceId: string,
  kept: Uint8Array,
): Promise<Buffer> {
  const parsed = KeptHandoverKey.safeParse(JSON.parse(decoder.decode(kept)))
  if (!parsed.success) throw new Error('the import handover key in the spool is malformed')
  const provider = await database.vaultKeyProvider()
  return await provider.unwrap(
    Buffer.from(parsed.data.wrapped, 'base64'),
    parsed.data.keyId,
    handoverWrapContext(workspaceId),
  )
}

/** The vault data key a seal holds, opened with the spool's handover key. */
export async function openSealedVaultKey(
  database: StoreDatabase,
  grant: Pick<ImportGrant, 'workspaceId'>,
  spool: ImportSpool,
  packageDigest: string,
  sealed: SealedVaultKey,
): Promise<Buffer> {
  const kept = await spool.readHandoverKey()
  if (kept === undefined) {
    throw new ImportRefusal(409, 'not-begun', 'Begin the import with its manifest first.')
  }
  const privateKey = await openHandoverKey(database, grant.workspaceId, kept)
  try {
    return openVaultKeyHandover(privateKey, sealed, {
      workspaceId: grant.workspaceId,
      packageDigest,
    })
  } catch (error) {
    if (error instanceof HandoverRefusal) {
      throw new ImportRefusal(422, 'vault-key', `The vault key was refused: ${error.message}.`)
    }
    throw error
  } finally {
    privateKey.fill(0)
  }
}

export function formatBytes(bytes: number): string {
  const units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return unit === 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`
}

export { blobKey }
