/**
 * THE MACHINE TARGET (POD-9041): a server move to one of the workspace's own machines, as it
 * always worked. The portable state is snapshotted (snapshot.ts) and copied over the daemon
 * link (legs.ts): a first time while the source still serves, and again under the fence only
 * when it changed. The target's daemon validates the copy and promotes it to the server, with
 * the vault's data keys handed in the promote request alone.
 */

import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import type { MachineId } from '@podium/model'
import type { ServerBindHost } from '@podium/protocol'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import { ServerTransferError } from './errors'
import {
  assertSnapshotCapacity,
  createPortableSnapshot,
  estimatePortableBytes,
  MAX_TRANSFER_BYTES,
  manifestWithDigest,
  TRANSFER_SPACE_MARGIN_BYTES,
} from './snapshot'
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

const CHUNK_BYTES = 512 * 1024

const fail = (code: ConstructorParameters<typeof ServerTransferError>[0], message: string) =>
  new ServerTransferError(code, message)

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
   * the vault's data key in promotion (epic Task 22). Absent reads as no.
   */
  vaultKeyHandover?: boolean
}

/** What the machine target needs from the source server. */
export interface MachineTargetDeps {
  stateRoot: string
  sourceMachineId(): MachineId
  sourceInstanceId: string
  sourceFeedIdentity: () =>
    | { feedId: string; feedEpoch: string }
    | Promise<{ feedId: string; feedEpoch: string }>
  sourceApplicationVersion: string
  sourceSchemaVersion: () => Promise<string>
  sourceWireSchemaDigest: string
  sourceCapable?(): Promise<boolean>
  sourceHealthy(): Promise<void>
  rpc: ServerTransferRpc
  targetState(machineId: MachineId): MachineTargetState | Promise<MachineTargetState>
  checkpoint(): Promise<void>
  snapshotAvailableBytes?: () => number | Promise<number>
  vault?: TransferVault
  targetLinkKind?(machineId: MachineId): Promise<string | undefined>
  uuid: () => string
}

export interface MachineTargetInput {
  machineId: MachineId
  publicUrl: string
  bindHost: ServerBindHost
  port: number
}

function proofMatches(
  proof: TransferProof | undefined,
  manifest: ServerTransferManifest,
  targetMachineId: MachineId,
): proof is TransferProof {
  return (
    proof !== undefined &&
    proof.operationId === manifest.operationId &&
    proof.transferId === manifest.transferId &&
    proof.manifestDigest === manifest.digest &&
    proof.targetMachineId === targetMachineId &&
    proof.feedId === manifest.sourceFeedId &&
    proof.feedEpoch === manifest.sourceFeedEpoch &&
    proof.schemaVersion === manifest.schemaVersion &&
    proof.buildVersion.length > 0
  )
}

function healthProofMatches(
  proof: TargetHealthProof | undefined,
  manifest: ServerTransferManifest,
  targetMachineId: MachineId,
  publicUrl: string,
  bindHost: ServerBindHost,
  port: number,
): proof is TargetHealthProof {
  return (
    proofMatches(proof, manifest, targetMachineId) &&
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

async function uploadSnapshot(
  packageDir: string,
  manifest: ServerTransferManifest,
  targetMachineId: MachineId,
  rpc: ServerTransferRpc,
  onProgress: (bytesCopied: number, totalBytes: number) => void,
  resumeBytes = 0,
): Promise<void> {
  if (resumeBytes > manifest.packageBytes) {
    throw fail(TRANSFER_FAILURE_CODES.TARGET_REJECTED, 'target resume offset exceeds the snapshot')
  }
  let copied = 0
  let remainingResume = resumeBytes
  for (let fileIndex = 0; fileIndex < manifest.files.length; fileIndex += 1) {
    const entry = manifest.files[fileIndex]
    if (!entry) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'manifest file index is missing')
    let offset = Math.min(remainingResume, entry.size)
    remainingResume -= offset
    copied += offset
    if (offset === entry.size) continue
    for await (const part of createReadStream(join(packageDir, ...entry.path.split('/')), {
      highWaterMark: CHUNK_BYTES,
      start: offset,
    })) {
      const data = Buffer.isBuffer(part) ? part : Buffer.from(part)
      const result = await rpc.serverTransferChunk(
        {
          transferId: manifest.transferId,
          manifestDigest: manifest.digest,
          fileIndex,
          offset,
          expectedLength: data.length,
          data,
        },
        targetMachineId,
      )
      if (
        !result.ok ||
        result.state !== 'staging' ||
        result.manifestDigest !== manifest.digest ||
        result.path !== entry.path ||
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
      onProgress(copied, manifest.packageBytes)
    }
    if (offset !== entry.size) {
      throw fail(TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED, 'snapshot size changed during upload')
    }
  }
}

export function machineTarget(deps: MachineTargetDeps, input: MachineTargetInput): MoveTarget {
  const { machineId, publicUrl, bindHost, port } = input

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

  const snapshot = async (record: TransferRecord, packageDir: string) => {
    const identity = await deps.sourceFeedIdentity()
    return await createPortableSnapshot({
      stateRoot: deps.stateRoot,
      packageDir,
      operationId: record.operationId,
      transferId: record.transferId,
      sourceInstanceId: record.sourceInstanceId,
      sourceMachineId: deps.sourceMachineId(),
      targetMachineId: machineId,
      sourceFeedId: identity.feedId,
      sourceFeedEpoch: identity.feedEpoch,
      sourceApplicationVersion: deps.sourceApplicationVersion,
      sourceSchemaVersion: await deps.sourceSchemaVersion(),
      checkpoint: deps.checkpoint,
    })
  }

  const stageManifest = async (
    run: MoveRun,
    manifest: ServerTransferManifest,
    packageDir: string,
  ): Promise<void> => {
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
        packageLimits: { totalBytes: manifest.packageBytes, maxChunkBytes: CHUNK_BYTES },
      },
      machineId,
    )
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
    if (
      !result.space.sufficient ||
      result.space.availableBytes < manifest.packageBytes * 2 + TRANSFER_SPACE_MARGIN_BYTES
    ) {
      throw fail(TRANSFER_FAILURE_CODES.DISK_FULL, 'target has insufficient transfer space')
    }
    await uploadSnapshot(
      packageDir,
      manifest,
      machineId,
      deps.rpc,
      (copied, total) => run.progress(copied, total),
      result.receivedBytes,
    )
  }

  const validateManifest = async (manifest: ServerTransferManifest): Promise<void> => {
    const result = await deps.rpc.serverTransferValidate(
      { transferId: manifest.transferId, manifestDigest: manifest.digest },
      machineId,
    )
    if (
      !result.ok ||
      result.state !== 'validated' ||
      !proofMatches(result.proof, manifest, machineId)
    ) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_PROOF_MISSING,
        result.ok ? 'target candidate proof is invalid' : result.error.detail,
      )
    }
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
   * The vault fields of one promote request (credential management design §7).
   * The data key is read for this request only and wiped here; the base64 copy
   * lives in the request alone, never in the record or the journal.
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
      const portableBytes = await estimatePortableBytes(deps.stateRoot)
      if (portableBytes > MAX_TRANSFER_BYTES) {
        throw fail(
          TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED,
          'portable state exceeds the transfer limit',
        )
      }
      const available = await deps.snapshotAvailableBytes?.()
      await assertSnapshotCapacity(deps.stateRoot, portableBytes, available)
    },

    initialRecord: () => ({ targetMachineId: machineId, publicUrl, bindHost, port }),

    assertReady: assertTarget,

    // A machine has nothing to open: its daemon takes the copy as it comes.
    async open() {},

    async stage(run) {
      let record = run.record()
      if (!record.manifest) {
        const manifest = await snapshot(record, record.packageDir)
        record = run.update({
          manifest,
          phase: 'copying',
          bytesCopied: 0,
          totalBytes: manifest.packageBytes,
        })
      }
      await run.reauthorize('stage')
      await assertTarget()
      await stageManifest(run, manifestOf(record), record.packageDir)
    },

    async validate(run) {
      await run.reauthorize('validate')
      await assertTarget()
      await validateManifest(manifestOf(run.record()))
    },

    endpoint: (record) => ({
      publicUrl,
      targetMachineId: machineId,
      manifestDigest: manifestOf(record).digest,
    }),

    async finalStage(run) {
      let record = run.record()
      const initial = manifestOf(record)
      const finalPackageDir = join(
        deps.stateRoot,
        '.server-transfer',
        'snapshots',
        record.operationId,
        'final',
      )
      let finalManifest = await snapshot(record, finalPackageDir)
      if (finalManifest.digest === initial.digest) {
        run.update({ manifest: finalManifest, phase: 'switching', targetProof: true })
        return
      }
      await abortStaged(
        { transferId: initial.transferId, manifestDigest: initial.digest },
        'final-snapshot-changed',
      )
      const finalTransferId = deps.uuid()
      finalManifest = manifestWithDigest({ ...finalManifest, transferId: finalTransferId })
      record = run.update({
        phase: 'copying',
        bytesCopied: 0,
        totalBytes: finalManifest.packageBytes,
        transferId: finalTransferId,
        idempotencyKey: finalTransferId,
        packageDir: finalPackageDir,
        manifest: finalManifest,
        probe: { transferId: initial.transferId, manifestDigest: initial.digest },
        targetProof: false,
      })
      await run.reauthorize('stage')
      await assertTarget()
      await stageManifest(run, finalManifest, finalPackageDir)
      run.update({ phase: 'validating' })
      await run.reauthorize('validate')
      await assertTarget()
      await validateManifest(finalManifest)
      run.update({ phase: 'switching', targetProof: true })
    },

    async finalValidate() {},

    async promote(run): Promise<PromoteOutcome> {
      const record = run.record()
      const manifest = manifestOf(record)
      const vault = vaultFields(manifest.transferId)
      const promoted = await deps.rpc.serverTransferPromote(
        {
          transferId: manifest.transferId,
          manifestDigest: manifest.digest,
          publicUrl,
          bindHost,
          port,
          targetMode: 'server',
          idempotencyKey: record.idempotencyKey,
          ...vault,
        },
        machineId,
      )
      if (!promoted.ok && promoted.notSent === true) {
        // Refused at the send, never queued: the target saw no promote and no key,
        // so the commit never began and the transfer aborts.
        return {
          kind: 'not-begun',
          code: TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
          message: promoted.error.detail,
        }
      }
      if (
        !promoted.ok &&
        vault.vaultCheck !== undefined &&
        promoted.state === 'validated' &&
        promoted.vaultCheck !== undefined &&
        promoted.vaultCheck !== vault.vaultCheck
      ) {
        // The target refused before changing anything: the commit never began.
        return {
          kind: 'not-begun',
          code: TRANSFER_FAILURE_CODES.VAULT_CHECK_FAILED,
          message: 'the target could not open the vault key it was given, so the server stays here',
        }
      }
      if (
        !promoted.ok ||
        promoted.state !== 'promoted' ||
        !healthProofMatches(promoted.proof, manifest, machineId, publicUrl, bindHost, port)
      ) {
        throw fail(
          TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
          promoted.ok ? 'target promotion proof is missing' : promoted.error.detail,
        )
      }
      if (!vaultCheckHolds(vault.vaultCheck, promoted.vaultCheck)) {
        throw fail(
          TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
          'the promoted target did not prove it holds the vault key',
        )
      }
      return { kind: 'promoted' }
    },

    async inspect(record): Promise<InspectOutcome> {
      if (!record.manifest) return { kind: 'uncertain' }
      const vault = vaultFields(record.transferId)
      try {
        const status = await deps.rpc.inspectServerTransfer(
          { transferId: record.transferId, manifestDigest: record.manifest.digest },
          machineId,
        )
        if (
          status.ok &&
          (status.state === 'prepared' ||
            status.state === 'staging' ||
            status.state === 'validated') &&
          status.transferId === record.transferId &&
          status.manifestDigest === record.manifest.digest &&
          status.publicUrl === record.publicUrl &&
          status.port === record.port
        ) {
          return { kind: 'replayable' }
        }
        if (
          status.ok &&
          status.state === 'promoted' &&
          status.transferId === record.transferId &&
          status.manifestDigest === record.manifest.digest &&
          vaultCheckHolds(vault.vaultCheck, status.vaultCheck) &&
          healthProofMatches(
            status.proof,
            record.manifest,
            machineId,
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
