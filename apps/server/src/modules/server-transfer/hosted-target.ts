/**
 * THE HOSTED TARGET (POD-9041): a server move to Podium Cloud, through the hosted import routes
 * (POD-9040; `@podium/protocol` workspace-import.ts). The import grant is the bearer of every
 * route; this server holds it sealed (`hosted-credentials.ts`) until the move ends.
 *
 *   preflight/open  before the fence: the hosted address answers, the grant is good and unused,
 *                   and, where the hosted `status` names them, its schema level, its largest
 *                   package and its oldest daemon. A refusal leaves the source serving.
 *   stage/validate  before the fence: copy the live lake, pause only the mirror, reconcile
 *                   the tail and verify the hosted set. The workspace still serves writes.
 *   (probe)         the driver has every machine reach the hosted address and check its own
 *                   wire version.
 *   final-stage     under the fence: the rows and manifest are written to the state directory,
 *                   `begin` sends its manifest and answers the hosted workspace and its handover
 *                   key, and every part the hosted side does not hold goes up, resumable from
 *                   what it answers it holds.
 *   final-validate  the vault's data key, sealed to the handover key, goes up; `status` must
 *                   show every part and the key held.
 *   promote         `finish` with the mover; `status` is polled until `finished` (the commit) or
 *                   `failed` (refused: the hosted side keeps nothing once aborted).
 *   retire          the source's daemon dials the hosted address with the hosted workspace, and
 *                   the old web address answers "This workspace moved to …".
 *
 * Abort before `finish`: the hosted `abort`, after which the grant is spent and the staged
 * files are removed. A transient pre-fence failure keeps the waiting grant and its staged
 * transcripts for a retry on the same grant; an explicit cancel aborts it too (POD-9179).
 * After `finish` there is no abort.
 */

import { join } from 'node:path'
import type { BlobStore } from '@podium/blob-store'
import {
  type TranscriptProof,
  type UpdateKeyRotation,
  WORKSPACE_IMPORT_HANDOVER_ALGORITHM,
} from '@podium/protocol'
import type { MoveFacts, MoveStatement } from '@podium/runtime/move-statement'
import { sealVaultKeyHandover } from '@podium/runtime/vault-key-handover'
import {
  MAX_PART_BYTES,
  type ManifestUpdateKey,
  type PackageManifest,
  type PartEntry,
} from '../workspace-package/format'
import type { PackageWriter } from '../workspace-package/package-io'
import { transferFailure as fail, ServerTransferError } from './errors'
import { checkSourceSpace, estimateWorkspaceBytes } from './estimate'
import { type HostedImportClient, HostedRefusal, type HostedStatus } from './hosted-client'
import type { HostedMoveCredentials } from './hosted-credentials'
import { SourcePackage } from './source-package'
import type { InspectOutcome, MoveRun, MoveTarget, PromoteOutcome } from './target'
import { copyTranscripts } from './transcript-copy'
import {
  type HostedTargetRecord,
  type ServerMoveStep,
  TRANSFER_FAILURE_CODES,
  type TransferRecord,
} from './types'

const FINISH_POLL_MS = 2_000
/** The import job of the largest workspace measured runs well inside this (POD-9039). */
const FINISH_TIMEOUT_MS = 6 * 60 * 60_000
const REQUEST_ATTEMPTS = 5
// Keep small parts moving across a long round trip without reading 16 large parts at once.
const UPLOAD_WORKERS = 16
const UPLOAD_BYTES = 4 * MAX_PART_BYTES
const PROGRESS_INTERVAL_MS = 500

/** The steps from which the hosted side may hold something of the move: `begin` and after. */
const BEGUN_STEPS: ReadonlySet<ServerMoveStep> = new Set([
  'final-stage',
  'final-validate',
  'promote',
  'endpoint-commit',
  'retire',
])

/**
 * The source's update key, to hand its machines over to the target's (POD-9045): the public key
 * they pin, a signer of one rotation from it, and a signer of where the workspace went, for the
 * machines that are offline now (POD-9199). The private key stays behind the signers.
 */
export interface UpdateKeyHandover {
  readonly publicKey: string
  signTo(to: string): UpdateKeyRotation
  signMove(facts: MoveFacts): MoveStatement
}

/** What the hosted target needs from the source server. */
export interface HostedTargetDeps {
  stateRoot: string
  credentials: HostedMoveCredentials
  client(origin: string): HostedImportClient
  sourceHealthy(): Promise<void>
  /** This build's package schema level (`buildSchemaLevel`). */
  schemaLevel(): string
  /** The same fenced file store the exporter reads. */
  files: BlobStore
  mirror: { pause(): Promise<void>; resume(): Promise<void> }
  /** Free bytes where the package is written (tests); the state directory's file system otherwise. */
  sourceAvailableBytes?: () => Promise<number>
  /** The workspace's active members and unrevoked machines: the plan's figures. */
  figures(): Promise<{ members: number; machines: number }>
  /** Export the fenced workspace into `writer` (`exportWorkspace`), with the move's update key. */
  exportPackage(
    writer: PackageWriter,
    updateKey: ManifestUpdateKey | undefined,
    transcripts: TranscriptProof,
  ): Promise<{ manifest: PackageManifest; digest: string }>
  /** This server's update key; absent when it has none (its machines pin nothing of it). */
  updateKey?: UpdateKeyHandover
  /** The workspace vault's data key, or null when it has none. The caller wipes it. */
  vaultDataKey(): Buffer | null
  sleep?: (ms: number) => Promise<void>
  finishPollMs?: number
  finishTimeoutMs?: number
}

export interface HostedTargetInput {
  origin: string
  grantSha256: string
  /** The member who moves the workspace: they become its owner there. */
  moverMemberId: string
}

export function hostedTarget(deps: HostedTargetDeps, input: HostedTargetInput): MoveTarget {
  const { origin, grantSha256, moverMemberId } = input
  const client = deps.client(origin)
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const grant = () => deps.credentials.grant(grantSha256)

  const unreachable = (error: unknown) =>
    error instanceof ServerTransferError && error.code === TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE

  // Begin binds the same manifest digest and finish schedules the same grant for
  // the same mover. A lost reply can safely replay either request unchanged.
  async function retryUnreachable<T>(request: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await request()
      } catch (error) {
        if (!unreachable(error) || attempt >= REQUEST_ATTEMPTS) throw error
        await sleep(Math.min(30_000, 1_000 * 2 ** attempt))
      }
    }
  }

  const readStatus = () => retryUnreachable(() => client.status(grant()))

  const hostedOf = (record: TransferRecord): HostedTargetRecord => {
    if (!record.hosted) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the move is not hosted')
    return record.hosted
  }
  const updateHosted = (run: MoveRun, patch: Partial<HostedTargetRecord>): TransferRecord =>
    run.update({ hosted: { ...hostedOf(run.record()), ...patch } })

  /** The hosted facts a move needs before the fence, or the plain reason it cannot go. */
  const checkStatus = async (status: HostedStatus): Promise<void> => {
    if (status.state !== 'waiting') {
      throw fail(
        TRANSFER_FAILURE_CODES.GRANT_REFUSED,
        `the import grant is ${status.state} at Podium Cloud; ask the owner for a new grant`,
      )
    }
    const level = deps.schemaLevel()
    if (status.schemaLevel !== undefined && status.schemaLevel !== level) {
      throw fail(
        TRANSFER_FAILURE_CODES.SCHEMA_LEVEL,
        `Podium Cloud reads workspace packages of schema level ${status.schemaLevel} and this server writes ${level}; update this server first`,
      )
    }
    const { sourceBytes, packageBytes } = await estimateWorkspaceBytes(deps)
    if (status.maxPackageBytes !== undefined && packageBytes > status.maxPackageBytes) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_TOO_SMALL,
        `the workspace is about ${packageBytes} bytes; Podium Cloud takes at most ${status.maxPackageBytes}`,
      )
    }
    await checkSourceSpace(deps, sourceBytes)
  }

  /** The grant's state at the hosted side, with a used grant refused in plain words. */
  const statusOrRefusal = async (): Promise<HostedStatus> => {
    try {
      return await readStatus()
    } catch (error) {
      if (error instanceof HostedRefusal && error.finished) {
        throw fail(
          TRANSFER_FAILURE_CODES.GRANT_REFUSED,
          'this import grant was already used: Podium Cloud imported a workspace with it',
        )
      }
      throw error
    }
  }

  const stage = async (run: MoveRun) => {
    await run.reauthorize('stage')
    const transcripts = await copyTranscripts(run, {
      files: deps.files,
      client,
      grant,
      pause: () => deps.mirror.pause(),
      request: async (send) => {
        for (;;) {
          if (run.canceled()) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'server move canceled')
          try {
            return await retryUnreachable(send)
          } catch (error) {
            if (!(error instanceof HostedRefusal && error.refusal === 'rate-limited')) throw error
            await sleep(Math.max(1, error.retryAfterSeconds ?? 5) * 1_000)
          }
        }
      },
    })
    updateHosted(run, { transcripts })
  }

  const sendParts = async (
    run: MoveRun,
    source: SourcePackage,
    manifest: PackageManifest,
    held: ReadonlySet<number>,
  ): Promise<void> => {
    const pkg = hostedOf(run.record()).package
    if (!pkg) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the package was not exported')
    let sent = 0
    let partsSent = 0
    for (const part of manifest.parts) {
      if (held.has(part.index)) {
        sent += part.bytes
        partsSent++
      }
    }
    run.progress(sent, pkg.bytes, partsSent)
    let reportedAt = Date.now()
    const stop = new AbortController()
    const checkStopped = () => {
      stop.signal.throwIfAborted()
      if (run.canceled()) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'server move canceled')
    }

    // One lost connection can affect the whole window. A status request lists the spool,
    // so share it. A positive answer is final. A negative one from a request already in
    // flight may predate this PUT, so join or start a fresh read before replaying it.
    let checking: Promise<HostedStatus | undefined> | undefined
    const alreadyHeld = async (index: number) => {
      const includes = (status: HostedStatus | undefined) =>
        status?.held.some(([from, to]) => from <= index && index <= to)
      if (checking && includes(await checking)) return true
      checkStopped()
      checking ??= client
        .status(grant())
        .catch(() => undefined)
        .finally(() => {
          checking = undefined
        })
      return includes(await checking)
    }

    const upload = async (part: PartEntry) => {
      for (let attempt = 1; ; attempt += 1) {
        checkStopped()
        // A source mismatch fails the move immediately, outside the network retry handler.
        const bytes = await source.readForUpload(part)
        checkStopped()
        try {
          await client.putPart(grant(), part.index, bytes)
          return
        } catch (error) {
          checkStopped()
          if (error instanceof HostedRefusal && error.refusal === 'rate-limited') {
            await sleep(Math.max(1, error.retryAfterSeconds ?? 5) * 1_000)
            continue
          }
          // A refusal is an answer, and so is any other HTTP refusal (a front's size limit:
          // POD-9044). Only a lost request is tried again, after asking what the hosted side holds.
          const answered =
            error instanceof HostedRefusal ||
            (error instanceof ServerTransferError &&
              error.code === TRANSFER_FAILURE_CODES.TARGET_REJECTED)
          if (answered || attempt >= REQUEST_ATTEMPTS) throw error
          if (await alreadyHeld(part.index)) return
          checkStopped()
          await sleep(Math.min(30_000, 1_000 * 2 ** attempt))
        }
      }
    }

    // Claim a part and reserve its bytes before the first await. A slow part occupies just
    // its own slot. On failure stop dispatching, then drain every read and PUT before the
    // driver can abort the import, release the fence or remove the source package.
    let next = 0
    let reserved = 0
    const waiting: (() => void)[] = []
    const worker = async () => {
      while (!stop.signal.aborted) {
        const part = manifest.parts[next]
        if (!part) return
        if (held.has(part.index)) {
          next++
          continue
        }
        if (reserved + part.bytes > UPLOAD_BYTES) {
          await new Promise<void>((resume) => waiting.push(resume))
          continue
        }
        next++
        reserved += part.bytes
        try {
          await upload(part)
          checkStopped()
          sent += part.bytes
          partsSent++
          // A progress update fsyncs the journal. Only the receiver's held ranges decide
          // what to skip on resume, so intermediate display updates can be coalesced.
          const now = Date.now()
          if (partsSent === pkg.parts || now - reportedAt >= PROGRESS_INTERVAL_MS) {
            run.progress(sent, pkg.bytes, partsSent)
            reportedAt = now
          }
        } catch (error) {
          stop.abort(error)
        } finally {
          reserved -= part.bytes
          for (const resume of waiting.splice(0)) resume()
        }
      }
    }
    await Promise.all(Array.from({ length: UPLOAD_WORKERS }, worker))
    stop.signal.throwIfAborted()
  }

  const finishUntilDone = async (): Promise<PromoteOutcome> => {
    const deadline = Date.now() + (deps.finishTimeoutMs ?? FINISH_TIMEOUT_MS)
    try {
      await retryUnreachable(() => client.finish(grant(), moverMemberId))
    } catch (error) {
      if (error instanceof HostedRefusal && error.finished) return { kind: 'promoted' }
      if (error instanceof HostedRefusal) {
        // Refused before the import job began: nothing of it is the workspace yet.
        return { kind: 'not-begun', code: error.code, message: error.message }
      }
      throw error
    }
    const waitForPoll = async () => {
      if (Date.now() >= deadline) {
        throw fail(
          TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
          'Podium Cloud is still importing the workspace; check the move again later',
        )
      }
      await sleep(deps.finishPollMs ?? FINISH_POLL_MS)
    }
    for (;;) {
      let status: HostedStatus
      try {
        status = await client.status(grant())
      } catch (error) {
        if (error instanceof HostedRefusal && error.finished) return { kind: 'promoted' }
        if (unreachable(error)) {
          await waitForPoll()
          continue
        }
        // The owner cancelled the move on the account page (or the grant expired) while the
        // hosted side imported: it keeps nothing, as `inspect` reads the same answer (POD-9044).
        if (error instanceof HostedRefusal && error.grantGone) {
          return {
            kind: 'not-begun',
            code: TRANSFER_FAILURE_CODES.TARGET_REJECTED,
            message: `Podium Cloud aborted the import: ${error.message}`,
          }
        }
        throw error
      }
      if (status.state === 'finished') return { kind: 'promoted' }
      if (status.state === 'failed') {
        return {
          kind: 'not-begun',
          code: TRANSFER_FAILURE_CODES.TARGET_REJECTED,
          message: `Podium Cloud could not import the workspace: ${
            status.failure?.message ?? 'no reason given'
          }`,
        }
      }
      if (status.state === 'aborting' || status.state === 'aborted') {
        return {
          kind: 'not-begun',
          code: TRANSFER_FAILURE_CODES.TARGET_REJECTED,
          message: 'Podium Cloud aborted the import',
        }
      }
      await waitForPoll()
    }
  }

  return {
    handoffExcludes: undefined,

    sameAs: (record) =>
      record.hosted?.origin === origin && record.hosted.grantSha256 === grantSha256,

    async preflight() {
      await deps.sourceHealthy()
      if (!deps.credentials.holdsGrant(grantSha256)) {
        throw fail(
          TRANSFER_FAILURE_CODES.GRANT_REFUSED,
          'the import grant for this move is not held here; paste it again',
        )
      }
      const appUrl = await client.appUrl()
      await checkStatus(await statusOrRefusal())
      const url = new URL(origin)
      return {
        hosted: { kind: 'hosted', origin, appUrl, grantSha256, moverMemberId },
        publicUrl: origin,
        // A hosted target binds nothing here; the journal's shape keeps the fields.
        bindHost: '127.0.0.1',
        port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      }
    },

    async assertReady() {},

    async open(run) {
      const status = await statusOrRefusal()
      await checkStatus(status)
      updateHosted(run, {
        ...(status.schemaLevel !== undefined ? { schemaLevel: status.schemaLevel } : {}),
        ...(status.maxPackageBytes !== undefined
          ? { maxPackageBytes: status.maxPackageBytes }
          : {}),
        ...(status.minDaemonWireVersion !== undefined
          ? { minDaemonWireVersion: status.minDaemonWireVersion }
          : {}),
        ...(status.updatePubkey !== undefined ? { updatePubkey: status.updatePubkey } : {}),
      })
    },

    stage,
    resumeStage: stage,
    async validate(run) {
      await run.reauthorize('validate')
      // A revoked or expired grant must fail while this workspace still serves.
      const status = await statusOrRefusal()
      if (status.state !== 'waiting')
        throw fail(
          TRANSFER_FAILURE_CODES.GRANT_REFUSED,
          'The import grant is no longer waiting for this workspace.',
        )
    },

    endpoint: (record) => {
      const hosted = hostedOf(record)
      return {
        publicUrl: origin,
        ...(hosted.workspaceId ? { workspaceId: hosted.workspaceId } : {}),
        ...(hosted.minDaemonWireVersion !== undefined
          ? { minDaemonWireVersion: hosted.minDaemonWireVersion }
          : {}),
      }
    },

    async finalStage(run) {
      if (!hostedOf(run.record()).package) {
        const dir = join(
          deps.stateRoot,
          '.server-transfer',
          'snapshots',
          run.record().operationId,
          'package',
        )
        // Journal the spool before the first part, including a partial export on failure.
        run.update({ packageDir: dir, bytesCopied: 0, totalBytes: 0, partsSent: 0 })
        // THE MACHINES' UPDATE PIN MOVES WITH THE WORKSPACE (POD-9045): fenced, the source signs
        // one rotation from its key to the key Podium Cloud stated. The package carries it, the
        // target checks it names its current key before the switch and serves it in the hello.
        const target = hostedOf(run.record()).updatePubkey
        const own = deps.updateKey
        const updateKey: ManifestUpdateKey | undefined = own && {
          publicKey: own.publicKey,
          rotation: target === undefined || target === own.publicKey ? null : own.signTo(target),
        }
        const transcripts = hostedOf(run.record()).transcripts
        if (!transcripts)
          throw fail(
            TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING,
            'The transcript copy was not verified.',
          )
        const exported = await deps.exportPackage(
          new SourcePackage(dir, deps.files),
          updateKey,
          transcripts,
        )
        const bytes = exported.manifest.parts.reduce((sum, part) => sum + part.bytes, 0)
        const rows = exported.manifest.tables.reduce((sum, table) => sum + table.rows, 0)
        const max = hostedOf(run.record()).maxPackageBytes
        if (max !== undefined && bytes + transcripts.bytes > max) {
          throw fail(
            TRANSFER_FAILURE_CODES.TARGET_TOO_SMALL,
            `the workspace is ${bytes + transcripts.bytes} bytes; Podium Cloud takes at most ${max}`,
          )
        }
        updateHosted(run, {
          package: {
            dir,
            manifestSha256: exported.digest,
            packageId: exported.manifest.packageId,
            parts: exported.manifest.parts.length,
            bytes,
            rows,
            vault: exported.manifest.vaultCheck !== null,
          },
        })
        run.update({ totalBytes: bytes, bytesCopied: 0, partsSent: 0 })
      }
      const pkg = hostedOf(run.record()).package
      if (!pkg) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the package was not exported')
      const source = new SourcePackage(pkg.dir, deps.files)
      const manifestBytes = await source.manifestBytes(pkg.manifestSha256)
      const body = {
        manifest: Buffer.from(manifestBytes).toString('utf8'),
        figures: await deps.figures(),
      }
      const begun = await retryUnreachable(() => client.begin(grant(), body))
      if (begun.packageDigest !== pkg.manifestSha256) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_REJECTED,
          'Podium Cloud began another package than the one this server exported',
        )
      }
      if (begun.handoverKey.algorithm !== WORKSPACE_IMPORT_HANDOVER_ALGORITHM) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_REJECTED,
          `Podium Cloud asks for a vault key sealed with ${begun.handoverKey.algorithm}, which this server does not write`,
        )
      }
      updateHosted(run, {
        workspaceId: begun.workspaceId,
        slug: begun.slug,
        handoverKey: begun.handoverKey.publicKey,
      })
      await sendParts(
        run,
        source,
        JSON.parse(body.manifest) as PackageManifest,
        heldSet(begun.held),
      )
    },

    async finalValidate(run) {
      const hosted = hostedOf(run.record())
      const pkg = hosted.package
      if (!pkg || !hosted.workspaceId || !hosted.handoverKey) {
        throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the hosted import was not begun')
      }
      if (pkg.vault) {
        const key = deps.vaultDataKey()
        if (!key) {
          throw fail(
            TRANSFER_FAILURE_CODES.VAULT_CHECK_FAILED,
            "this server's workspace vault is not open, so its key cannot be handed over",
          )
        }
        try {
          const sealed = sealVaultKeyHandover(hosted.handoverKey, key, {
            workspaceId: hosted.workspaceId,
            packageDigest: pkg.manifestSha256,
          })
          await client.vaultKey(grant(), sealed)
        } finally {
          key.fill(0)
        }
      }
      const status = await readStatus()
      if (status.missing > 0) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING,
          `Podium Cloud is missing ${status.missing} of ${pkg.parts} parts of this package`,
        )
      }
      if (pkg.vault && !status.vaultKeyHeld) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING,
          'Podium Cloud does not show the vault key held',
        )
      }
      // THE MACHINES THAT ARE OFFLINE NOW (POD-9199): the last step before the commit signs where
      // the workspace goes. The journal keeps it, so a server that stops after the commit still
      // retires with it; its old address serves it, and nothing else ever shows it.
      const moveStatement = deps.updateKey?.signMove({
        kind: 'hosted',
        movedTo: origin,
        workspaceId: hosted.workspaceId,
        at: new Date().toISOString(),
      })
      run.update({
        ...(moveStatement ? { moveStatement } : {}),
        targetProof: true,
        phase: 'switching',
      })
    },

    promote: () => finishUntilDone(),

    async inspect(): Promise<InspectOutcome> {
      if (!deps.credentials.holdsGrant(grantSha256)) return { kind: 'uncertain' }
      try {
        const status = await readStatus()
        if (status.state === 'finished') return { kind: 'promoted' }
        if (
          status.state === 'failed' ||
          status.state === 'aborting' ||
          status.state === 'aborted'
        ) {
          return { kind: 'absent' }
        }
        if (status.state === 'importing') return { kind: 'replayable' }
        if (status.state === 'receiving' && status.missing === 0) return { kind: 'replayable' }
        return { kind: 'uncertain' }
      } catch (error) {
        if (error instanceof HostedRefusal && error.finished) return { kind: 'promoted' }
        if (error instanceof HostedRefusal && error.grantGone) return { kind: 'absent' }
        return { kind: 'uncertain' }
      }
    },

    async acknowledge() {
      deps.credentials.dropGrant(grantSha256)
      return undefined
    },

    async abort(record, reason) {
      const hosted = hostedOf(record)
      const begun =
        hosted.workspaceId !== undefined ||
        (record.step !== undefined && BEGUN_STEPS.has(record.step))
      // Before the fence a transient failure keeps the waiting grant so an explicit retry can
      // resume the pre-copy. An explicit cancel, however, tells Podium Cloud to remove the
      // staged transcripts and spend the grant, exactly as a revoke or expiry does.
      if (!begun && !/cancel/i.test(reason)) {
        await deps.mirror.resume()
        return
      }
      const abortHosted = async () => {
        if (!deps.credentials.holdsGrant(grantSha256)) {
          throw fail(
            TRANSFER_FAILURE_CODES.GRANT_REFUSED,
            'the import grant is no longer held here, so the hosted import cannot be aborted from this server',
          )
        }
        try {
          await client.abort(grant())
        } catch (error) {
          if (error instanceof HostedRefusal && error.finished) {
            throw fail(
              TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
              'Podium Cloud already finished the import; it cannot be aborted',
            )
          }
          // The grant is gone: the import was aborted before.
          if (!(error instanceof HostedRefusal && error.grantGone)) {
            throw error instanceof ServerTransferError
              ? error
              : fail(
                  TRANSFER_FAILURE_CODES.TARGET_REJECTED,
                  'Podium Cloud did not confirm the abort',
                )
          }
        }
        // An aborted import's grant is spent.
        deps.credentials.dropGrant(grantSha256)
      }
      if (!begun) {
        // releaseFence owns the mirror after the fence; before it, resume it once the
        // hosted cancellation has been sent (even if that send failed, the source serves).
        try {
          await abortHosted()
        } finally {
          await deps.mirror.resume()
        }
        return
      }
      await abortHosted()
    },

    retirement: (record) => {
      const hosted = hostedOf(record)
      if (!hosted.workspaceId) {
        throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the hosted import names no workspace')
      }
      return {
        serverUrl: origin,
        workspaceId: hosted.workspaceId,
        appUrl: hosted.appUrl,
        ...(hosted.slug ? { workspaceSlug: hosted.slug } : {}),
        ...(record.moveStatement ? { statement: record.moveStatement } : {}),
      }
    },
  }
}

/** The part indexes in `[[from, to], …]`. */
function heldSet(ranges: ReadonlyArray<readonly [number, number]>): Set<number> {
  const out = new Set<number>()
  for (const [from, to] of ranges) for (let i = from; i <= to; i += 1) out.add(i)
  return out
}
