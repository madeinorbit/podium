/**
 * THE MACHINE TARGET (POD-9041, POD-9043): a server move to one of the workspace's own machines,
 * on the workspace package (docs/design/workspace-package.md, "A server move to a machine"), the
 * same mechanism as a move to Podium Cloud.
 *
 *   preflight  the source's room for the package and the target's free space for the package
 *              and the server it becomes, both from the workspace's measured size; a refusal
 *              names both figures. Nothing is changed.
 *   stage      before the fence: a RESERVATION at the target (a stage with no package), which
 *              opens its candidate listener so every machine can prove it reaches the target.
 *   final-stage  under the fence: the workspace package is exported, with its INSTALLATION
 *              SECTION (the people and their logins, the installation's keys), and streamed to
 *              the target's daemon over the move's chunk leg; the reservation gives way to the
 *              package's stage (a new transfer id, as a changed copy always did).
 *   final-validate  the vault keys are handed over in the validate request; the target imports
 *              the package into a candidate (a fresh database of the same schema level) and
 *              proves it. A refusal here is before the commit: the move aborts.
 *   promote    the target moves the candidate into place and restarts as the server.
 *
 * Every client app keeps its sign-in (people, logins, sign-ins and the identity signing secret
 * travel), and a browser gets its relocation claim as before; each one reloads from the start,
 * because an imported workspace has a new feed identity.
 */

import { createHash } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { MachineId } from '@podium/model'
import {
  canonicalServerTransferManifest,
  SERVER_TRANSFER_CAPACITY_MARGIN,
  SERVER_TRANSFER_FORMAT_VERSION,
  SERVER_TRANSFER_MAX_CHUNK_BYTES,
  type ServerBindHost,
  type ServerTransferManifest as ServerTransferManifestBody,
  type ServerTransferPart,
} from '@podium/protocol'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { DirectoryPackage } from '../workspace-package/directory'
import type { PackageManifest } from '../workspace-package/format'
import type { PackageWriter } from '../workspace-package/package-io'
import { ServerTransferError } from './errors'
import type { InspectOutcome, MoveRun, MoveTarget, PromoteOutcome } from './target'
import {
  type ServerTransferManifest,
  type ServerTransferRpc,
  type TargetHealthProof,
  TRANSFER_FAILURE_CODES,
  type TransferProof,
  type TransferRecord,
  type TransferVault,
} from './types'

const CHUNK_BYTES = SERVER_TRANSFER_MAX_CHUNK_BYTES
/** Room beyond the measured size: the database's own pages, the journal, the stage's files. */
const SPACE_FLOOR_BYTES = 64 * 1024 * 1024

const fail = (code: ConstructorParameters<typeof ServerTransferError>[0], message: string) =>
  new ServerTransferError(code, message)

/**
 * The free bytes a target needs for a workspace of `bytes`: the package it receives and the
 * database and files the import makes of it, with the capacity margin.
 */
export function targetRequiredBytes(bytes: number): number {
  return Math.ceil(2 * bytes * (1 + SERVER_TRANSFER_CAPACITY_MARGIN)) + SPACE_FLOOR_BYTES
}

/** The free bytes the source needs to export a workspace of `bytes` beside its live state. */
export function sourceRequiredBytes(bytes: number): number {
  return Math.ceil(bytes * (1 + SERVER_TRANSFER_CAPACITY_MARGIN)) + SPACE_FLOOR_BYTES
}

export interface MachineTargetState {
  exists: boolean
  online: boolean
  capable: boolean
  /**
   * The target durably runs a Podium daemon (POD-2700). A transfer drives the
   * promotion THROUGH the target's daemon, so a row without one can never
   * become the server — and reporting that as `offline` would offer "wait for
   * it" as the fix. Supplied by the composition root from the machine's
   * recorded components.
   */
  linkedHere: boolean
  /**
   * The target's daemon advertises `SERVER_MOVE_VAULT_KEY_CAPABILITY`: it can take
   * the vault's data key (epic Task 22). Absent reads as no.
   */
  vaultKeyHandover?: boolean
}

/** What the machine target needs from the source server. */
export interface MachineTargetDeps {
  stateRoot: string
  sourceMachineId(): MachineId
  sourceInstanceId: string
  sourceApplicationVersion: string
  /** The source database's newest migration: the target's candidate must have the same. */
  sourceSchemaVersion: () => Promise<string>
  sourceWireSchemaDigest: string
  sourceCapable?(): Promise<boolean>
  sourceHealthy(): Promise<void>
  /** The owner's checkpoint under the fence, before the export (POD-7368, condition 2). */
  checkpoint(): Promise<void>
  rpc: ServerTransferRpc
  targetState(machineId: MachineId): MachineTargetState | Promise<MachineTargetState>
  /** This build's package schema level (`buildSchemaLevel`). */
  schemaLevel(): string
  /** The workspace's size in bytes before the export: its rows and its files. */
  estimateBytes(): Promise<number>
  /** Export the fenced workspace with its installation section into `writer`. */
  exportPackage(writer: PackageWriter): Promise<{ manifest: PackageManifest; digest: string }>
  /** Free bytes beside the source's state; default: its file system's. */
  sourceAvailableBytes?: () => number | Promise<number>
  vault?: TransferVault
  targetLinkKind?(machineId: MachineId): Promise<string | undefined>
  uuid: () => string
  sleep?: (ms: number) => Promise<void>
  /** How often the import at the target is asked about, and for how long. */
  validatePollMs?: number
  validateTimeoutMs?: number
}

export interface MachineTargetInput {
  machineId: MachineId
  publicUrl: string
  bindHost: ServerBindHost
  port: number
}

function digestOf(body: ServerTransferManifestBody): string {
  return createHash('sha256').update(canonicalServerTransferManifest(body)).digest('hex')
}

function withDigest(body: ServerTransferManifestBody): ServerTransferManifest {
  return { ...body, digest: digestOf(body) }
}

function proofMatches(
  proof: TransferProof | undefined,
  manifest: ServerTransferManifest,
  targetMachineId: MachineId,
  schemaVersion: string,
): proof is TransferProof {
  return (
    proof !== undefined &&
    proof.operationId === manifest.operationId &&
    proof.transferId === manifest.transferId &&
    proof.manifestDigest === manifest.digest &&
    proof.targetMachineId === targetMachineId &&
    // The import starts a new feed: the candidate names its own, never the source's.
    proof.feedId.length > 0 &&
    proof.schemaVersion === schemaVersion &&
    proof.buildVersion.length > 0
  )
}

function healthProofMatches(
  proof: TargetHealthProof | undefined,
  manifest: ServerTransferManifest,
  targetMachineId: MachineId,
  schemaVersion: string,
  publicUrl: string,
  bindHost: ServerBindHost,
  port: number,
): proof is TargetHealthProof {
  return (
    proofMatches(proof, manifest, targetMachineId, schemaVersion) &&
    proof.health === 'serving' &&
    proof.publicUrl === publicUrl &&
    proof.bindHost === bindHost &&
    proof.port === port
  )
}

/** A key that was sent must come back proven; none sent, nothing to prove. */
function vaultCheckHolds(expected: string | undefined, observed: string | undefined): boolean {
  return expected === undefined || observed === expected
}

export function machineTarget(deps: MachineTargetDeps, input: MachineTargetInput): MoveTarget {
  const { machineId, publicUrl, bindHost, port } = input
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

  const assertTarget = async (): Promise<void> => {
    if (machineId === deps.sourceMachineId()) {
      throw fail(TRANSFER_FAILURE_CODES.TARGET_IS_SOURCE, 'target machine is the current server')
    }
    const target = await deps.targetState(machineId)
    if (!target.exists)
      throw fail(TRANSFER_FAILURE_CODES.TARGET_NOT_FOUND, 'target machine is unavailable')
    if (!target.linkedHere) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_NO_DAEMON,
        'target machine runs no Podium daemon and cannot become the server',
      )
    }
    if (!target.online)
      throw fail(TRANSFER_FAILURE_CODES.TARGET_OFFLINE, 'target machine is offline')
    if (!target.capable) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        'target does not support server transfer',
      )
    }
    // The server judged this link itself; nothing the daemon says about it counts.
    if ((await deps.targetLinkKind?.(machineId)) === 'plain') {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_LINK_NOT_ENCRYPTED,
        "the target machine's connection to this server is not encrypted, so the server and its stored credentials do not move to it. Connect it over wss, or declare its network trusted.",
      )
    }
    if (deps.vault?.state() === 'ready' && target.vaultKeyHandover !== true) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        'the target cannot take over the key to the stored credentials; update Podium on it first',
      )
    }
  }

  /** The target's space for `requiredBytes`, refused with both figures. */
  const checkSpace = (space: { availableBytes: number; requiredBytes: number } | undefined) => {
    if (space === undefined) {
      throw fail(TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED, 'the target did not report its space')
    }
    if (space.availableBytes < space.requiredBytes) {
      throw fail(
        TRANSFER_FAILURE_CODES.DISK_FULL,
        `the target machine has ${space.availableBytes} bytes free; the move needs ${space.requiredBytes}`,
      )
    }
  }

  const manifestBody = (
    record: TransferRecord,
    transferId: string,
    pkg: ServerTransferManifestBody['package'],
    requiredBytes: number,
  ): ServerTransferManifestBody => ({
    formatVersion: SERVER_TRANSFER_FORMAT_VERSION,
    operationId: record.operationId,
    transferId,
    sourceInstanceId: record.sourceInstanceId,
    sourceMachineId: deps.sourceMachineId(),
    targetMachineId: machineId,
    appVersion: deps.sourceApplicationVersion,
    schemaLevel: deps.schemaLevel(),
    package: pkg,
    requiredBytes,
  })

  /** Prepare `manifest` at the target; the bytes it already holds. */
  const prepare = async (run: MoveRun, manifest: ServerTransferManifest): Promise<number> => {
    const record = run.record()
    const reachabilityToken = record.reachabilityToken ?? manifest.transferId + manifest.transferId
    const result = await deps.rpc.serverTransferPrepare(
      {
        transferId: manifest.transferId,
        sourceMachineId: deps.sourceMachineId(),
        manifest,
        publicUrl,
        bindHost,
        port,
        reachabilityToken,
      },
      machineId,
    )
    if (!result.ok && result.error.code === 'capacity-exceeded') {
      throw fail(TRANSFER_FAILURE_CODES.DISK_FULL, result.error.detail)
    }
    if (
      !result.ok ||
      result.state !== 'prepared' ||
      result.manifestDigest !== manifest.digest ||
      result.targetMachineId !== machineId ||
      result.targetCapability !== 'server-only' ||
      result.wireSchemaDigest !== deps.sourceWireSchemaDigest ||
      result.buildVersion.length === 0
    ) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        result.ok ? 'target prepare proof is incomplete' : result.error.detail,
      )
    }
    checkSpace(result.space)
    return result.receivedBytes
  }

  /**
   * Stream the package to the target: its manifest, then every part, from `resumeBytes` on.
   * A part of no bytes is not sent; the target makes it.
   */
  const upload = async (
    run: MoveRun,
    manifest: ServerTransferManifest,
    packageDir: string,
    partBytes: readonly number[],
    resumeBytes: number,
  ): Promise<void> => {
    const pkg = manifest.package
    if (pkg === null) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the stage carries no package')
    const total = pkg.manifestBytes + pkg.partBytes
    if (resumeBytes > total) {
      throw fail(TRANSFER_FAILURE_CODES.TARGET_REJECTED, 'target resume offset exceeds the package')
    }
    const reader = new DirectoryPackage(packageDir)
    const stream: { part: ServerTransferPart; bytes: number }[] = [
      { part: 'manifest', bytes: pkg.manifestBytes },
      ...partBytes.map((bytes, index) => ({ part: index, bytes })),
    ]
    let copied = 0
    for (const { part, bytes } of stream) {
      if (copied + bytes <= resumeBytes) {
        copied += bytes
        continue
      }
      const body = part === 'manifest' ? await reader.readManifest() : await reader.readPart(part)
      if (body === undefined || body.byteLength !== bytes) {
        throw fail(TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED, `the exported package lacks ${part}`)
      }
      let offset = Math.max(0, resumeBytes - copied)
      copied += offset
      while (offset < bytes) {
        run.progress(copied, total, part === 'manifest' ? 0 : part)
        const data = Buffer.from(body.subarray(offset, Math.min(bytes, offset + CHUNK_BYTES)))
        const result = await deps.rpc.serverTransferChunk(
          {
            transferId: manifest.transferId,
            manifestDigest: manifest.digest,
            part,
            offset,
            expectedLength: data.length,
            data,
          },
          machineId,
        )
        if (
          !result.ok ||
          result.state !== 'staging' ||
          result.manifestDigest !== manifest.digest ||
          result.part !== part ||
          result.offset !== offset ||
          result.receivedBytes !== data.length
        ) {
          throw fail(
            TRANSFER_FAILURE_CODES.TARGET_REJECTED,
            result.ok ? 'target returned an invalid chunk acknowledgement' : result.error.detail,
          )
        }
        offset += data.length
        copied += data.length
      }
    }
    run.progress(total, total, partBytes.length)
  }

  const abortStaged = async (
    prepared: { transferId: string; manifestDigest: string },
    reason: string,
  ): Promise<void> => {
    const result = await deps.rpc.serverTransferAbort(
      { transferId: prepared.transferId, manifestDigest: prepared.manifestDigest, reason },
      machineId,
    )
    if (
      !result.ok ||
      result.state !== 'aborted' ||
      result.transferId !== prepared.transferId ||
      result.manifestDigest !== prepared.manifestDigest ||
      result.cleanup !== 'cleaned'
    ) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_REJECTED,
        result.ok ? 'target cleanup was not confirmed' : result.error.detail,
      )
    }
  }

  /**
   * The vault fields of one validate request (credential management design §7). The data keys
   * are read for this request only and wiped here; the base64 copy lives in the request alone,
   * never in the record or the journal.
   */
  const vaultFields = (
    transferId: string,
  ): {
    vaultDataKey?: string | null
    vaultCheck?: string
    installVaultDataKey?: string | null
    installVaultCheck?: string
  } => {
    const vault = deps.vault
    if (!vault) return {}
    const handed = (key: Buffer | null) => {
      if (!key) return null
      try {
        return { key: key.toString('base64'), check: vaultCheckValue(key, transferId) }
      } finally {
        key.fill(0)
      }
    }
    // The install's secrets are sealed under their own data key (POD-8454): it moves too.
    const workspace = handed(vault.exportDataKey())
    const install = handed(vault.exportInstallDataKey())
    return {
      ...(workspace
        ? { vaultDataKey: workspace.key, vaultCheck: workspace.check }
        : { vaultDataKey: null }),
      ...(install
        ? { installVaultDataKey: install.key, installVaultCheck: install.check }
        : { installVaultDataKey: null }),
    }
  }

  /** The check value the target must report for the workspace vault key; none without one. */
  const expectedVaultCheck = (transferId: string): string | undefined => {
    const key = deps.vault?.exportDataKey() ?? null
    if (key === null) return undefined
    try {
      return vaultCheckValue(key, transferId)
    } finally {
      key.fill(0)
    }
  }

  const manifestOf = (record: TransferRecord): ServerTransferManifest => {
    if (!record.manifest) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the move has no manifest')
    return record.manifest
  }

  return {
    handoffExcludes: machineId,

    sameAs: (record) =>
      record.targetMachineId === machineId &&
      record.publicUrl === publicUrl &&
      record.bindHost === bindHost &&
      record.port === port,

    async preflight() {
      deps.sourceMachineId()
      // AWAITED. With a bare call this reads a Promise, which is never `=== false`,
      // so the refusal could never fire and an incapable source would proceed.
      if ((await deps.sourceCapable?.()) === false) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
          'update this machine to the same Podium version as the target first',
        )
      }
      await assertTarget()
      await deps.sourceHealthy()
      const bytes = await deps.estimateBytes()
      const sourceNeeds = sourceRequiredBytes(bytes)
      const sourceHas = deps.sourceAvailableBytes
        ? await deps.sourceAvailableBytes()
        : await statfs(deps.stateRoot).then((fs) => fs.bavail * fs.bsize)
      if (sourceHas < sourceNeeds) {
        throw fail(
          TRANSFER_FAILURE_CODES.DISK_FULL,
          `this server has ${sourceHas} bytes free for the workspace package; it needs ${sourceNeeds}`,
        )
      }
      const status = await deps.rpc.inspectServerTransfer(
        { requiredBytes: targetRequiredBytes(bytes) },
        machineId,
      )
      if (!status.ok) {
        throw fail(TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED, status.error.detail)
      }
      checkSpace(status.space)
    },

    initialRecord: () => ({ targetMachineId: machineId, publicUrl, bindHost, port }),

    assertReady: assertTarget,

    // A machine has nothing to open: its daemon takes the package as it comes.
    async open() {},

    /** The reservation: no package yet, the target's listener and space. */
    async stage(run) {
      let record = run.record()
      if (!record.manifest) {
        const bytes = await deps.estimateBytes()
        const manifest = withDigest(
          manifestBody(record, record.transferId, null, targetRequiredBytes(bytes)),
        )
        record = run.update({ manifest, phase: 'copying', bytesCopied: 0, totalBytes: 0 })
      }
      await run.reauthorize('stage')
      await assertTarget()
      await prepare(run, manifestOf(record))
    },

    async validate(run) {
      await run.reauthorize('validate')
      await assertTarget()
    },

    endpoint: (record) => ({
      publicUrl,
      targetMachineId: machineId,
      manifestDigest: manifestOf(record).digest,
    }),

    async finalStage(run) {
      let record = run.record()
      const reservation = manifestOf(record)
      if (reservation.package !== null) {
        throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the package was staged before the fence')
      }
      const packageDir = join(
        deps.stateRoot,
        '.server-transfer',
        'snapshots',
        record.operationId,
        'package',
      )
      // Every writer is fenced (the owner's first, then this process's): the owner checkpoints,
      // then the package is cut.
      await deps.checkpoint()
      const exported = await deps.exportPackage(new DirectoryPackage(packageDir))
      const manifestBytes = await new DirectoryPackage(packageDir).readManifest()
      if (manifestBytes === undefined) {
        throw fail(TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED, 'the package has no manifest')
      }
      const partBytes = exported.manifest.parts.map((part) => part.bytes)
      const total = partBytes.reduce((sum, bytes) => sum + bytes, 0)
      const finalTransferId = deps.uuid()
      const finalManifest = withDigest(
        manifestBody(
          record,
          finalTransferId,
          {
            digest: exported.digest,
            manifestBytes: manifestBytes.byteLength,
            parts: partBytes.length,
            partBytes: total,
            workspaceId: exported.manifest.workspaceId,
          },
          targetRequiredBytes(manifestBytes.byteLength + total),
        ),
      )
      // The reservation gives way to the package's stage.
      await abortStaged(
        { transferId: reservation.transferId, manifestDigest: reservation.digest },
        'final-package',
      )
      record = run.update({
        phase: 'copying',
        bytesCopied: 0,
        totalBytes: manifestBytes.byteLength + total,
        transferId: finalTransferId,
        idempotencyKey: finalTransferId,
        packageDir,
        manifest: finalManifest,
        probe: { transferId: reservation.transferId, manifestDigest: reservation.digest },
        targetProof: false,
      })
      await run.reauthorize('stage')
      await assertTarget()
      const received = await prepare(run, finalManifest)
      await upload(run, finalManifest, packageDir, partBytes, received)
      run.update({ phase: 'validating' })
    },

    /** The import at the target, asked about until its candidate is proven. */
    async finalValidate(run) {
      await run.reauthorize('validate')
      await assertTarget()
      const manifest = manifestOf(run.record())
      const schemaVersion = await deps.sourceSchemaVersion()
      const pollMs = deps.validatePollMs ?? 2_000
      const deadline = Date.now() + (deps.validateTimeoutMs ?? 6 * 60 * 60 * 1000)
      for (;;) {
        const vault = vaultFields(manifest.transferId)
        const result = await deps.rpc.serverTransferValidate(
          { transferId: manifest.transferId, manifestDigest: manifest.digest, ...vault },
          machineId,
        )
        if (result.ok && result.state === 'importing') {
          if (Date.now() > deadline) {
            throw fail(
              TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING,
              'the import at the target did not finish',
            )
          }
          if (run.canceled()) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'server move canceled')
          await sleep(pollMs)
          continue
        }
        if (!result.ok) {
          if (
            vault.vaultCheck !== undefined &&
            result.vaultCheck !== undefined &&
            result.vaultCheck !== vault.vaultCheck
          ) {
            throw fail(
              TRANSFER_FAILURE_CODES.VAULT_CHECK_FAILED,
              'the target could not open the vault key it was given, so the server stays here',
            )
          }
          // Not sent (no link, or refused at the send): the target never saw the keys.
          const code =
            result.error.code === TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE
              ? TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE
              : TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING
          throw fail(code, result.error.detail)
        }
        if (
          !proofMatches(result.proof, manifest, machineId, schemaVersion) ||
          !vaultCheckHolds(vault.vaultCheck, result.vaultCheck)
        ) {
          throw fail(
            TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING,
            'target candidate proof is invalid',
          )
        }
        run.update({ phase: 'switching', targetProof: true })
        return
      }
    },

    async promote(run): Promise<PromoteOutcome> {
      const record = run.record()
      const manifest = manifestOf(record)
      const promoted = await deps.rpc.serverTransferPromote(
        {
          transferId: manifest.transferId,
          manifestDigest: manifest.digest,
          publicUrl,
          bindHost,
          port,
          targetMode: 'server',
          idempotencyKey: record.idempotencyKey,
        },
        machineId,
      )
      if (!promoted.ok && promoted.notSent === true) {
        // Refused at the send, never queued: the target saw no promote, so the commit never
        // began and the transfer aborts.
        return {
          kind: 'not-begun',
          code: TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
          message: promoted.error.detail,
        }
      }
      if (
        !promoted.ok ||
        promoted.state !== 'promoted' ||
        !healthProofMatches(
          promoted.proof,
          manifest,
          machineId,
          await deps.sourceSchemaVersion(),
          publicUrl,
          bindHost,
          port,
        )
      ) {
        throw fail(
          TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
          promoted.ok ? 'target promotion proof is missing' : promoted.error.detail,
        )
      }
      return { kind: 'promoted' }
    },

    async inspect(record): Promise<InspectOutcome> {
      if (!record.manifest) return { kind: 'uncertain' }
      try {
        const status = await deps.rpc.inspectServerTransfer(
          { transferId: record.transferId, manifestDigest: record.manifest.digest },
          machineId,
        )
        const ours =
          status.ok &&
          status.transferId === record.transferId &&
          status.manifestDigest === record.manifest.digest
        if (
          ours &&
          status.state === 'validated' &&
          status.publicUrl === record.publicUrl &&
          status.port === record.port &&
          vaultCheckHolds(expectedVaultCheck(record.transferId), status.vaultCheck)
        ) {
          return { kind: 'replayable' }
        }
        if (
          ours &&
          status.state === 'promoted' &&
          vaultCheckHolds(expectedVaultCheck(record.transferId), status.vaultCheck) &&
          healthProofMatches(
            status.proof,
            record.manifest,
            machineId,
            await deps.sourceSchemaVersion(),
            record.publicUrl,
            record.bindHost,
            record.port,
          )
        ) {
          return { kind: 'promoted' }
        }
      } catch {
        // A missing/mismatched proof stays uncertain.
      }
      return { kind: 'uncertain' }
    },

    async acknowledge(record) {
      const manifest = manifestOf(record)
      try {
        const result = await deps.rpc.serverTransferAcknowledge(
          { transferId: manifest.transferId, manifestDigest: manifest.digest },
          machineId,
        )
        if (
          result.ok &&
          result.state === 'promoted' &&
          result.transferId === manifest.transferId &&
          result.manifestDigest === manifest.digest &&
          result.acknowledged === true
        ) {
          return undefined
        }
        return {
          result: 'pending',
          detail: result.ok ? 'target acknowledgement was not confirmed' : result.error.detail,
        }
      } catch (error) {
        return {
          result: 'pending',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async abort(record, reason) {
      if (!record.manifest) return
      await abortStaged(
        { transferId: record.manifest.transferId, manifestDigest: record.manifest.digest },
        reason,
      )
    },

    retirement: () => ({ serverUrl: publicUrl, movedNotice: false }),
  }
}
