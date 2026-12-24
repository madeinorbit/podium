/**
 * THE MACHINE TARGET (POD-9041, POD-9043): a server move to one of the workspace's own machines,
 * on the workspace package (docs/design/workspace-package.md, "A server move to a machine"), the
 * same mechanism as a move to Podium Cloud.
 *
 *   preflight  the source's room for rows and manifest and the target's space for the package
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
 *   promote    the target moves the candidate into place and restarts as the server. It is asked
 *              about until it serves or its machine says it failed, without a time limit: how
 *              long a first start takes depends on the workspace (POD-9224).
 *
 * Every client app keeps its sign-in (people, logins, sign-ins and the identity signing secret
 * travel), and a browser gets its relocation claim as before; each one reloads from the start,
 * because an imported workspace has a new feed identity.
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { BlobStore } from '@podium/blob-store'
import type { MachineId } from '@podium/model'
import {
  canonicalServerTransferManifest,
  SERVER_TRANSFER_FORMAT_VERSION,
  SERVER_TRANSFER_MAX_CHUNK_BYTES,
  type ServerBindHost,
  type ServerStartReport,
  type ServerTransferManifest as ServerTransferManifestBody,
} from '@podium/protocol'
import { vaultCheckValue } from '@podium/runtime/vault-key'
import type { PackageManifest, PartEntry } from '../workspace-package/format'
import type { PackageWriter } from '../workspace-package/package-io'
import { ServerTransferError } from './errors'
import { checkSourceSpace, estimateWorkspaceBytes, targetRequiredBytes } from './estimate'
import type { UpdateKeyHandover } from './hosted-target'
import { notConnectedYet } from './machine-state'
import { SourcePackage } from './source-package'
import type { InspectOutcome, MoveRun, MoveTarget, PromoteOutcome } from './target'
import {
  type NewServerFact,
  type ServerTransferManifest,
  type ServerTransferRpc,
  type TargetHealthProof,
  TRANSFER_FAILURE_CODES,
  type TransferProof,
  type TransferRecord,
  type TransferVault,
} from './types'

const CHUNK_BYTES = SERVER_TRANSFER_MAX_CHUNK_BYTES

const fail = (code: ConstructorParameters<typeof ServerTransferError>[0], message: string) =>
  new ServerTransferError(code, message)

export interface MachineTargetState {
  exists: boolean
  /** The name a person knows the machine by. */
  name?: string
  /** Its daemon is linked here now (`machine-state.ts`). */
  online: boolean
  capable: boolean
  /**
   * The machine's role: it is one that runs a Podium daemon (POD-2700). A transfer drives the
   * promotion THROUGH the target's daemon, so a machine without one can never become the server,
   * and "wait for it" is no way out. One whose daemon is only away keeps the role.
   */
  runsDaemon: boolean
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
  /** The same fenced file store the exporter reads. */
  files: BlobStore
  /** Export the fenced workspace with its installation section into `writer`. */
  exportPackage(writer: PackageWriter): Promise<{ manifest: PackageManifest; digest: string }>
  /** Free bytes beside the source's state; default: its file system's. */
  sourceAvailableBytes?: () => number | Promise<number>
  vault?: TransferVault
  /** This server's update key: signs where the server went, for the machines that are offline. */
  updateKey?: Pick<UpdateKeyHandover, 'signMove'>
  targetLinkKind?(machineId: MachineId): Promise<string | undefined>
  uuid: () => string
  sleep?: (ms: number) => Promise<void>
  /** How often the import at the target is asked about, and for how long. */
  validatePollMs?: number
  validateTimeoutMs?: number
  /** How long to wait before the promotion is asked about again. */
  promotePollMs?: number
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

/** The leg has no answer from the target: it is not connected, or its link closed or went quiet. */
function lostTarget(result: { ok: true } | { ok: false; error: { code: string } }): boolean {
  return (
    !result.ok &&
    (result.error.code === TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE ||
      result.error.code === TRANSFER_FAILURE_CODES.ANSWER_UNKNOWN)
  )
}

/** The target's word on its server's start, on this server's clock. */
function startingFact(start: ServerStartReport | undefined): NewServerFact {
  const at = Date.now()
  if (!start) return { state: 'starting', at }
  return {
    state: 'starting',
    at,
    startedAt: at - start.runningMs,
    progressAt: at - start.quietMs,
    failedStarts: start.failedStarts,
    ...(start.step ? { step: start.step } : {}),
    ...(start.error ? { error: start.error } : {}),
  }
}

const targetLost = (detail: string): string =>
  `the connection to the target machine was lost (${detail}). Nothing was moved; start the move again.`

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
    if (!target.runsDaemon) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_NO_DAEMON,
        'target machine runs no Podium daemon and cannot become the server',
      )
    }
    // Before every check of what the machine is or can: those are about a machine that is here.
    if (!target.online)
      throw fail(TRANSFER_FAILURE_CODES.TARGET_OFFLINE, notConnectedYet(target.name ?? machineId))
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
        lostTarget(result)
          ? TRANSFER_FAILURE_CODES.TARGET_OFFLINE
          : TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        result.ok
          ? 'target prepare proof is incomplete'
          : lostTarget(result)
            ? targetLost(result.error.detail)
            : result.error.detail,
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
    source: SourcePackage,
    manifestBytes: Uint8Array,
    parts: readonly PartEntry[],
    resumeBytes: number,
  ): Promise<void> => {
    const pkg = manifest.package
    if (pkg === null) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the stage carries no package')
    const total = pkg.manifestBytes + pkg.partBytes
    if (resumeBytes > total) {
      throw fail(TRANSFER_FAILURE_CODES.TARGET_REJECTED, 'target resume offset exceeds the package')
    }
    const stream = [{ index: 'manifest' as const, bytes: pkg.manifestBytes }, ...parts]
    let copied = 0
    for (const entry of stream) {
      const { index: part, bytes } = entry
      if (bytes > 0 && copied + bytes <= resumeBytes) {
        copied += bytes
        continue
      }
      // Check even an empty file. The daemon creates its part without a chunk.
      const body = 'kind' in entry ? await source.readForUpload(entry) : manifestBytes
      if (bytes === 0) continue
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
    run.progress(total, total, parts.length)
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
      // Nothing went out: the target is not connected, and asking again later can work.
      const unreachable =
        !result.ok && result.error.code === TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE
      throw fail(
        unreachable
          ? TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE
          : TRANSFER_FAILURE_CODES.TARGET_REJECTED,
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
      const sourceId = deps.sourceMachineId()
      // The connections first, of both machines: right after a start they are still coming back,
      // and nothing below may take that for a wrong version or a missing capability.
      const source = await deps.targetState(sourceId)
      if (!source.online) {
        throw fail(
          TRANSFER_FAILURE_CODES.SOURCE_UNHEALTHY,
          source.runsDaemon
            ? notConnectedYet(source.name ?? sourceId)
            : "this server's machine runs no Podium daemon, so the server cannot be moved from it",
        )
      }
      await assertTarget()
      // AWAITED. With a bare call this reads a Promise, which is never `=== false`,
      // so the refusal could never fire and an incapable source would proceed.
      if ((await deps.sourceCapable?.()) === false) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
          'update this machine to the same Podium version as the target first',
        )
      }
      await deps.sourceHealthy()
      const { sourceBytes, packageBytes } = await estimateWorkspaceBytes(deps)
      await checkSourceSpace(deps, sourceBytes)
      const status = await deps.rpc.inspectServerTransfer(
        { requiredBytes: targetRequiredBytes(packageBytes) },
        machineId,
      )
      if (!status.ok) {
        throw fail(
          lostTarget(status)
            ? TRANSFER_FAILURE_CODES.TARGET_OFFLINE
            : TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
          lostTarget(status) ? targetLost(status.error.detail) : status.error.detail,
        )
      }
      checkSpace(status.space)
      return { targetMachineId: machineId, publicUrl, bindHost, port }
    },

    assertReady: assertTarget,

    // A machine has nothing to open: its daemon takes the package as it comes.
    async open() {},

    /** The reservation: no package yet, the target's listener and space. */
    async stage(run) {
      let record = run.record()
      if (!record.manifest) {
        const { packageBytes } = await estimateWorkspaceBytes(deps)
        const manifest = withDigest(
          manifestBody(record, record.transferId, null, targetRequiredBytes(packageBytes)),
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
      const source = new SourcePackage(packageDir, deps.files)
      const exported = await deps.exportPackage(source)
      const manifestBytes = await source.manifestBytes(exported.digest)
      const { parts } = exported.manifest
      const total = parts.reduce((sum, part) => sum + part.bytes, 0)
      const finalTransferId = deps.uuid()
      const finalManifest = withDigest(
        manifestBody(
          record,
          finalTransferId,
          {
            digest: exported.digest,
            manifestBytes: manifestBytes.byteLength,
            parts: parts.length,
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
      await upload(run, finalManifest, source, manifestBytes, parts, received)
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
          run.checkRunning()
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
        // The last step before the commit, as a hosted move does it (POD-9199).
        const moveStatement = deps.updateKey?.signMove({
          kind: 'machine',
          movedTo: publicUrl,
          at: new Date().toISOString(),
        })
        run.update({
          ...(moveStatement ? { moveStatement } : {}),
          phase: 'switching',
          targetProof: true,
        })
        return
      }
    },

    async promote(run): Promise<PromoteOutcome> {
      const record = run.record()
      const manifest = manifestOf(record)
      const schemaVersion = await deps.sourceSchemaVersion()
      // The same request each time: the target runs one promotion, and says how far it is.
      for (let sent = false; ; sent = true) {
        if (sent) await sleep(deps.promotePollMs ?? 1_000)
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
        if (promoted.ok && promoted.state === 'promoting') {
          run.update({ newServer: startingFact(promoted.serverStart) })
          continue
        }
        if (!promoted.ok && promoted.notSent === true && !sent) {
          // Refused at the send, never queued: the target saw no promote, so the commit never
          // began and the transfer aborts.
          return {
            kind: 'not-begun',
            code: TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
            message: promoted.error.detail,
          }
        }
        if (!promoted.ok && (promoted.notSent === true || promoted.unanswered === true)) {
          // The target may have the promotion, and gives no answer: only it can say how that
          // ended, and it can run it again. `at` stays the time the answers stopped.
          if (run.record().newServer?.state !== 'unreachable')
            run.update({
              newServer: { state: 'unreachable', at: Date.now(), error: promoted.error.detail },
            })
          continue
        }
        if (
          promoted.ok &&
          healthProofMatches(
            promoted.proof,
            manifest,
            machineId,
            schemaVersion,
            publicUrl,
            bindHost,
            port,
          )
        ) {
          return { kind: 'promoted' }
        }
        const error = promoted.ok ? 'target promotion proof is missing' : promoted.error.detail
        run.update({ newServer: { state: 'failed', at: Date.now(), error } })
        throw fail(TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN, error)
      }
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
        // `promoting`: the target stopped halfway. Each step of its promotion can be run again, and
        // nothing else ends the move: the target can no longer drop it (POD-9212).
        if (
          ours &&
          (status.state === 'validated' || status.state === 'promoting') &&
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
        return {
          kind: 'uncertain',
          newServer: {
            state: lostTarget(status) ? 'unreachable' : 'failed',
            at: Date.now(),
            ...(status.ok ? {} : { error: status.error.detail }),
          },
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

    retirement: (record) => ({
      serverUrl: publicUrl,
      ...(record.moveStatement ? { statement: record.moveStatement } : {}),
    }),
  }
}
