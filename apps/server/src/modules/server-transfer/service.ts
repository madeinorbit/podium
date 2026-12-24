/**
 * THE SERVER MOVE DRIVER (POD-9041). One move for two kinds of target: one of the workspace's
 * own machines (`machine-target.ts`) or the hosted service (`hosted-target.ts`). The driver
 * keeps what both share: the lock, the journal and its steps (`SERVER_MOVE_STEPS`), the fence,
 * recovery, the endpoint handoff that tells every machine the new address, and the retirement
 * of the source. Everything about the target is behind `MoveTarget` (`target.ts`).
 *
 * Every step is recorded in the journal before it is taken, so `recover()` can finish or abort
 * the move after a crash at any of them. Before `promote` the move aborts: the target drops what
 * it staged, the machines resume, the fence lifts and the source serves again. From `promote`
 * on it can only finish: the target is asked until it serves, however long its start takes, and
 * what stops that (it failed, or this process restarted) is `commit-uncertain` until somebody has
 * the target asked again (`check()`).
 */

import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger, describeError } from '@podium/logger'
import { asMachineId, type MachineId } from '@podium/model'
import { type MoveStatement, movesTo } from '@podium/runtime/move-statement'
import { validatePublicUrl } from '@podium/runtime/setup'
import type { DaemonLinkKind } from '../../gateway/daemon-link-kind'
import type { HostMachine } from '../../host-machine'
import { afterCommit } from '../../store/executor/executor'
import { removeMovePackage } from './cleanup'
import { transferFailure as fail, ServerTransferError } from './errors'
import type { UpdateKeyHandover } from './hosted-target'
import { isActiveTransfer, safelyRecoverableBeforeFence, TransferJournal } from './journal'
import { TransferLock, transferLockHeld } from './lock'
import { notConnectedYet } from './machine-state'
import { type MachineTargetDeps, type MachineTargetState, machineTarget } from './machine-target'
import type { MoveRun, MoveTarget, SourceRetirement } from './target'
import {
  HOSTED_TRANSFER_CONFIRMATION,
  type PromotedTargetMetadata,
  SERVER_TRANSFER_CONFIRMATION,
  type ServerEndpointHandoff,
  type ServerEndpointLegResult,
  type ServerMoveStep,
  type ServerTransferApplyPhase,
  type ServerTransferAuthorization,
  type ServerTransferInput,
  type ServerTransferOutcome,
  type ServerTransferRpc,
  TRANSFER_FAILURE_CODES,
  type TransferFailureCode,
  type TransferRecord,
  type TransferVault,
} from './types'

export { ServerTransferError }

const log = createLogger('server:server-transfer')

const TARGET_ACKNOWLEDGEMENT_TIMEOUT_MS = 5_000
/** How long a move that still serves waits for the link to this server's own machine. */
const OWN_LINK_WAIT_MS = 30_000
const OWN_LINK_POLL_MS = 100
/** How long a person who asks about the new server waits before they hear that it is still open. */
const CHECK_ANSWER_MS = 8_000

export type ServerTransferTargetState = MachineTargetState

/** What the driver needs to build a hosted target (`hosted-target.ts`); absent: none. */
export type HostedTargetFactory = (target: {
  origin: string
  grantSha256: string
  moverMemberId: string
}) => MoveTarget

export interface ServerTransferDeps {
  stateRoot: string
  sourceInstanceId: string
  hostMachine: HostMachine
  sourceApplicationVersion: string
  sourceSchemaVersion: () => Promise<string>
  sourceWireSchemaDigest: string
  sourceCapable?(): Promise<boolean>
  rpc: ServerTransferRpc
  /** Direct endpoint control; absent only in narrow legacy unit seams. */
  endpointHandoff?: ServerEndpointHandoff
  targetState(machineId: MachineId): ServerTransferTargetState | Promise<ServerTransferTargetState>
  /** {@link targetState} for a whole fleet: ONE machines read, then a pure
   *  function answering for any id (POD-3257). Total by construction, so a
   *  caller in a loop never falls back to the per-machine form — which is the
   *  point, since that form is what re-read the table. */
  targetStateResolver():
    | ((machineId: MachineId) => ServerTransferTargetState | Promise<ServerTransferTargetState>)
    | Promise<
        (machineId: MachineId) => ServerTransferTargetState | Promise<ServerTransferTargetState>
      >
  localPromotedTransfer():
    | PromotedTargetMetadata
    | undefined
    | Promise<PromotedTargetMetadata | undefined>
  sourceHealthy(): Promise<void>
  /**
   * The database owner's checkpoint, taken once every writer is fenced and before the package
   * is cut (POD-7368, condition 2).
   */
  checkpoint(): Promise<void>
  /**
   * The workspace package of a move to a machine (POD-9043): this build's schema level, the
   * workspace's file store, and its export with the installation section.
   */
  machinePackage: Pick<
    MachineTargetDeps,
    | 'schemaLevel'
    | 'files'
    | 'exportPackage'
    | 'sourceAvailableBytes'
    | 'sleep'
    | 'validatePollMs'
    | 'promotePollMs'
    | 'validateTimeoutMs'
  >
  /** This server's update key, for a move to a machine (`machine-target.ts`); none without one. */
  updateKey?: UpdateKeyHandover
  /**
   * Seal the stored secrets still in plain text (the job `secrets.seal`'s work), while the
   * source still writes: the package refuses a secret in plain text (POD-9043).
   */
  sealSecrets?(): Promise<void>
  /** Covers SQLite and every durable portable-file writer. */
  fence(): void | Promise<void>
  releaseFence(): void | Promise<void>
  /** Persist daemon mode/config without exiting the source process. */
  demoteSource(input: {
    transferId: string
    targetMachineId?: MachineId
    publicUrl: string
    workspaceId?: string
    appUrl?: string
    workspaceSlug?: string
    statement?: MoveStatement
  }): void | Promise<void>
  /** Called immediately after the committed journal has been fsync'd. */
  afterJournalCommitted?(): void
  /** Called only after the committed journal has been fsync'd. */
  afterCommitted?(input: SourceRetirement): void
  /** Bounds target cleanup before the committed source retires. */
  acknowledgementTimeoutMs?: number
  /** Bounds the wait for this server's own machine before the fence; tests shorten it. */
  ownLinkWaitMs?: number
  /** Restarts a recovery-only source after a proven pre-promotion abort. */
  afterRecoveredAbort?(): void
  /**
   * The source vault (credential management design §7, "Moving the server"). Its
   * data key goes to the target with the package, and its key file is deleted when the
   * transfer finalizes. Absent only in narrow legacy unit seams.
   */
  vault?: TransferVault
  /** How the target's daemon reaches this server, as the server judged it (§8). */
  targetLinkKind?(machineId: MachineId): Promise<DaemonLinkKind | undefined>
  /** Deletes the source's key file at finalize. Default: remove it; absent is fine. */
  removeVaultKeyFile?(path: string): Promise<void>
  /** Builds the hosted target; a server without it refuses a hosted move. */
  hostedTarget?: HostedTargetFactory
  now?: () => Date
  uuid?: () => string
}

function classified(
  error: unknown,
  fallback: TransferFailureCode = TRANSFER_FAILURE_CODES.INTERNAL,
) {
  if (error instanceof ServerTransferError) return { code: error.code, message: error.message }
  return { code: fallback, message: describeError(error) }
}

/** An explicit source cancellation is definite; other pre-fence failures may be retried. */
function abortReasonOf(detail: { code: string; message?: string }): string {
  if (
    detail.code === TRANSFER_FAILURE_CODES.INTERNAL &&
    detail.message === MOVE_END_MESSAGE.canceled
  )
    return 'canceled'
  return detail.code
}

function pendingCleanup(
  ...parts: Array<{ result: 'pending'; detail: string } | undefined>
): { result: 'pending'; detail: string } | undefined {
  const details = parts.flatMap((part) => (part ? [part.detail] : []))
  return details.length > 0 ? { result: 'pending', detail: details.join('; ') } : undefined
}

/** A machine move's address, checked. */
export function normalizedPublicUrl(input: { publicUrl: string; confirmation: string }): string {
  if (input.confirmation !== SERVER_TRANSFER_CONFIRMATION) {
    throw fail(
      TRANSFER_FAILURE_CODES.INVALID_CONFIRMATION,
      'server transfer confirmation is invalid',
    )
  }
  const checked = validatePublicUrl(input.publicUrl.trim())
  if (!checked.ok) throw fail(TRANSFER_FAILURE_CODES.INVALID_URL, checked.error)
  return checked.normalized
}

export function resolvedTransferPort(input: { port?: number }, publicUrl: string): number {
  if (input.port !== undefined) return input.port
  const parsed = new URL(publicUrl)
  return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
}

/** A hosted origin, checked: https, no path, no credentials. */
export function normalizedHostedOrigin(input: { origin: string; confirmation: string }): string {
  if (input.confirmation !== HOSTED_TRANSFER_CONFIRMATION) {
    throw fail(
      TRANSFER_FAILURE_CODES.INVALID_CONFIRMATION,
      'server transfer confirmation is invalid',
    )
  }
  let url: URL
  try {
    url = new URL(input.origin.trim())
  } catch {
    throw fail(TRANSFER_FAILURE_CODES.INVALID_URL, 'the Podium Cloud address is not a URL')
  }
  if (!movesTo(url)) {
    throw fail(TRANSFER_FAILURE_CODES.INVALID_URL, 'the Podium Cloud address must use https')
  }
  if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '')) {
    throw fail(TRANSFER_FAILURE_CODES.INVALID_URL, 'the Podium Cloud address is an origin only')
  }
  return url.origin
}

export type ServerTransferCrashPoint =
  | 'after-seal'
  | 'after-fence-pending'
  | 'after-physical-fence'
  | 'after-source-fenced'
  | 'after-final-snapshot'
  | 'after-committing'
  | 'after-promote'
  | 'after-demote'
  | 'after-commit'
  /** The journal recorded this step and the step was not taken yet. */
  | `step:${ServerMoveStep}`

export interface ServerTransferHooks {
  operationId?: string
  transferId?: string
  /**
   * Journal-record tick. PROMISE-TYPED BECAUSE IT WRITES THE STORE [POD-3820]:
   * the operation wiring persists the record and reports progress through the
   * operations engine. Typed `=> void` that wiring hid two dropped promises
   * behind a `void` signature — the POD-3802 shape. Handed to `afterCommit` at
   * both call sites so a per-chunk tick still does not block the upload and
   * never runs inside an open span.
   */
  onRecord?: (record: TransferRecord) => Promise<void>
  onPhase?: (
    phase: 'preflight' | 'stage' | 'validate',
    state: 'running' | 'done',
    record: TransferRecord,
  ) => void
  beforeFence?: (record: TransferRecord) => void | Promise<void>
  /**
   * Why the move must stop before its seal, once it must. Asked between steps. Never set once
   * the seal is durable: from there only the move itself ends the move.
   */
  ended?: () => Exclude<MoveEnd, 'stopped'> | undefined
  /** Resolves once the seal is written or can no longer come, with what ended the move. */
  settled?: Promise<'sealed' | MoveEnd>
  /** This server stops and the seal was not reached: what fails from now on says nothing. */
  stopping?: () => boolean
  crash?: (point: ServerTransferCrashPoint) => void | Promise<void>
}

/**
 * What ended a move before its seal: a person canceled it, its operation ended otherwise (a
 * failed step, a missed deadline), or this server stopped. Only a cancel tells the target it is
 * final (`abortReasonOf`): a hosted target keeps the waiting grant and what was copied for a
 * retry after any other end.
 */
export type MoveEnd = 'canceled' | 'ended' | 'stopped'

const MOVE_END_MESSAGE: Record<MoveEnd, string> = {
  canceled: 'server move canceled',
  ended: 'the server move ended before this server was paused',
  stopped: 'this server stopped before the move paused it',
}

export function moveEnded(how: MoveEnd): ServerTransferError {
  return fail(TRANSFER_FAILURE_CODES.INTERNAL, MOVE_END_MESSAGE[how])
}

/**
 * A failure while this server stops, before the seal: its database and links close under the
 * move. The journal keeps the move as it is, and the next start resumes it. The one stop that
 * ends a move is at its wait for the seal, which says so itself.
 */
function leftForNextStart(error: unknown, hooks: ServerTransferHooks): boolean {
  return hooks.stopping?.() === true && classified(error).message !== MOVE_END_MESSAGE.stopped
}

function checkRunning(hooks: ServerTransferHooks): void {
  const how = hooks.ended?.()
  if (how) throw moveEnded(how)
}

/** Raised by a refused promote: the commit never began, so the move aborts. */
class PromoteNotBegun extends ServerTransferError {}

export class ServerTransferService {
  private readonly journal: TransferJournal
  private readonly lock: TransferLock
  private readonly uuid: () => string

  constructor(private readonly deps: ServerTransferDeps) {
    const transferRoot = join(deps.stateRoot, '.server-transfer')
    this.journal = new TransferJournal(transferRoot, deps.now)
    this.lock = new TransferLock(join(transferRoot, 'source.lock'), deps.now)
    this.uuid = deps.uuid ?? randomUUID
  }

  sourceMachineId(): MachineId {
    if (!this.deps.hostMachine)
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        'Server move is unavailable on this server: it has no host machine.',
      )
    return this.deps.hostMachine.id
  }

  mintTransferId(): string {
    return this.uuid()
  }

  status() {
    return this.journal.read()
  }

  /** This server's own machine runs a daemon here: a move needs its link (`prepareEndpointHandoff`). */
  async needsOwnMachine(): Promise<boolean> {
    const known = await this.deps.endpointHandoff?.registeredMachineIds()
    return known?.includes(this.sourceMachineId()) === true
  }

  /** The machine target for a move to `machineId`. */
  private machine(input: {
    machineId: MachineId
    publicUrl: string
    bindHost: TransferRecord['bindHost']
    port: number
  }): MoveTarget {
    return machineTarget(
      {
        stateRoot: this.deps.stateRoot,
        sourceMachineId: () => this.sourceMachineId(),
        sourceInstanceId: this.deps.sourceInstanceId,
        sourceApplicationVersion: this.deps.sourceApplicationVersion,
        sourceSchemaVersion: this.deps.sourceSchemaVersion,
        sourceWireSchemaDigest: this.deps.sourceWireSchemaDigest,
        ...(this.deps.sourceCapable ? { sourceCapable: this.deps.sourceCapable } : {}),
        sourceHealthy: this.deps.sourceHealthy,
        checkpoint: this.deps.checkpoint,
        rpc: this.deps.rpc,
        targetState: this.deps.targetState,
        ...this.deps.machinePackage,
        ...(this.deps.vault ? { vault: this.deps.vault } : {}),
        ...(this.deps.updateKey ? { updateKey: this.deps.updateKey } : {}),
        ...(this.deps.targetLinkKind ? { targetLinkKind: this.deps.targetLinkKind } : {}),
        uuid: this.uuid,
      },
      input,
    )
  }

  private hosted(target: Parameters<HostedTargetFactory>[0]): MoveTarget {
    if (!this.deps.hostedTarget) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNSUPPORTED,
        'moving to Podium Cloud is not available on this server',
      )
    }
    return this.deps.hostedTarget(target)
  }

  /** The target an input names. Checks its confirmation and address first. */
  private targetFor(input: ServerTransferInput): MoveTarget {
    if (input.target.kind === 'hosted') {
      const origin = normalizedHostedOrigin({
        origin: input.target.origin,
        confirmation: input.confirmation,
      })
      return this.hosted({
        origin,
        grantSha256: input.target.grantSha256,
        moverMemberId: input.target.moverMemberId,
      })
    }
    const machineInput = input as Extract<ServerTransferInput, { target: { kind: 'machine' } }>
    const publicUrl = normalizedPublicUrl(machineInput)
    return this.machine({
      machineId: machineInput.target.machineId,
      publicUrl,
      bindHost: machineInput.bindHost,
      port: resolvedTransferPort(machineInput, publicUrl),
    })
  }

  /** The target a journal record names. */
  private targetOf(record: TransferRecord): MoveTarget {
    if (record.hosted) return this.hosted(record.hosted)
    if (!record.targetMachineId)
      throw fail(TRANSFER_FAILURE_CODES.HANDOFF_ORPHANED, 'the move names no target')
    return this.machine({
      machineId: record.targetMachineId,
      publicUrl: record.publicUrl,
      bindHost: record.bindHost,
      port: record.port,
    })
  }

  /** A run over the journal, for a target to work on. */
  private moveRun(
    authorization: ServerTransferAuthorization,
    hooks: ServerTransferHooks,
    emitRecord: (record: TransferRecord) => void = () => {},
  ): MoveRun {
    const current = (): TransferRecord => {
      const entry = this.journal.read()
      if (!entry) throw fail(TRANSFER_FAILURE_CODES.INTERNAL, 'the move journal is gone')
      return entry.record
    }
    const update = (patch: Partial<TransferRecord>): TransferRecord => {
      const next = { ...current(), ...patch }
      this.journal.updateRecord(next)
      emitRecord(next)
      return next
    }
    return {
      record: current,
      update,
      step: async (step) => {
        update({ step })
        await hooks.crash?.(`step:${step}`)
      },
      progress: (bytesCopied, totalBytes, partsSent) => {
        checkRunning(hooks)
        update({ phase: 'copying', bytesCopied, totalBytes, partsSent })
      },
      reauthorize: async (phase: ServerTransferApplyPhase) => {
        await authorization.reauthorize(phase)
      },
      checkRunning: () => checkRunning(hooks),
    }
  }

  /** Settled once this process let go of the move's lock (`afterLast`). */
  private releasing: Promise<void> = Promise.resolve()

  // The host command and an already signed-in client can check the same move concurrently.
  private recovery?: ReturnType<ServerTransferService['recoverJournal']>

  recover() {
    this.recovery ??= this.recoverJournal().finally(() => {
      this.recovery = undefined
    })
    return this.recovery
  }

  /** A check of the new server runs now. */
  get checking(): boolean {
    return this.recovery !== undefined
  }

  /**
   * `recover()` for a person who asked and waits (POD-9224): its outcome, or `checking` when the
   * new server needs longer. The check then goes on and finishes the move by itself; the journal's
   * record says meanwhile what is known (`newServer`).
   */
  async check(answerMs = CHECK_ANSWER_MS): Promise<{
    outcome: 'resolved-committed' | 'resolved-aborted' | 'still-uncertain' | 'checking'
    detail?: string
  }> {
    const recovery = this.recover()
    const settled = await Promise.race([
      recovery,
      new Promise<undefined>((resolve) => {
        setTimeout(() => resolve(undefined), answerMs).unref?.()
      }),
    ])
    if (!settled) {
      recovery.catch((error: unknown) =>
        log.warn('the check of the new server stopped', { err: error }),
      )
      return { outcome: 'checking' }
    }
    if (settled.outcome !== 'still-uncertain') return settled
    const detail = this.journal.read()?.record.newServer?.error
    return { ...settled, ...(detail ? { detail } : {}) }
  }

  /** The switch stopped open for a reason the target did not give itself. */
  private noteUnfinished(error: { message: string }): void {
    const record = this.journal.read()?.record
    if (!record || record.newServer?.state === 'failed') return
    this.journal.updateRecord({
      ...record,
      newServer: { state: 'unfinished', at: Date.now(), error: error.message },
    })
  }

  private async cleanAbortedPackage(
    record: TransferRecord,
    cleanup: NonNullable<ServerTransferOutcome['cleanup']>,
  ): Promise<NonNullable<ServerTransferOutcome['cleanup']>> {
    try {
      await removeMovePackage(record, this.deps.stateRoot)
      return cleanup
    } catch (error) {
      return { result: 'pending', detail: classified(error).message }
    }
  }

  private async recoverJournal(): Promise<{
    outcome: 'resolved-committed' | 'resolved-aborted' | 'still-uncertain'
  }> {
    const entry = this.journal.read()
    if (!entry) return { outcome: 'still-uncertain' }
    if (entry.state === 'committed') return { outcome: 'resolved-committed' }
    if (entry.state === 'aborted') {
      // An abort whose target cleanup was left pending (a crash, a boot that aborted a stale
      // pre-fence move): ask the target again, and resume any machine still holding.
      const pending = entry.cleanup?.result === 'pending'
      if (!pending && !entry.record.quiescedMachineIds?.length)
        return { outcome: 'resolved-aborted' }
      const record = await this.resumeHeld(entry.record)
      if (!pending) return { outcome: 'resolved-aborted' }
      try {
        await this.targetOf(record).abort(
          record,
          entry.error ? abortReasonOf(entry.error) : 'operator-recovery',
        )
        this.journal.recordAbortCleanup(
          await this.cleanAbortedPackage(record, { result: 'cleaned' }),
        )
      } catch (error) {
        this.journal.recordAbortCleanup({ result: 'pending', detail: classified(error).message })
      }
      return { outcome: 'resolved-aborted' }
    }
    if (
      entry.state === 'preparing' ||
      entry.state === 'staged' ||
      entry.state === 'validated' ||
      entry.state === 'fence-pending'
    ) {
      // Nothing was fenced for good: the target drops what it staged, the machines resume.
      await this.resumeHeld(entry.record)
      await this.deps.endpointHandoff?.cancelClientRelocations(entry.record.operationId)
      let cleanup: { result: 'cleaned' | 'pending'; detail?: string } = { result: 'cleaned' }
      try {
        await this.targetOf(entry.record).abort(entry.record, 'operator-recovery')
      } catch (error) {
        cleanup = { result: 'pending', detail: classified(error).message }
      }
      this.journal.abort(
        { code: 'boot-recovery', message: `the move was aborted in ${entry.state}` },
        cleanup,
      )
      return { outcome: 'resolved-aborted' }
    }
    if (entry.state === 'source-fenced') {
      await this.targetOf(entry.record).abort(entry.record, 'operator-recovery')
      await this.resumeHeld(entry.record)
      await this.deps.releaseFence()
      this.journal.abort(
        { code: 'boot-recovery', message: 'the fenced move was safely aborted before promotion' },
        await this.cleanAbortedPackage(entry.record, { result: 'cleaned' }),
      )
      this.deps.afterRecoveredAbort?.()
      return { outcome: 'resolved-aborted' }
    }
    // A process that stopped while committing: the answer of the target is unknown here.
    if (entry.state === 'committing') {
      this.journal.commitUncertain({
        code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
        message: 'the server stopped while the move was committing',
      })
    }
    const result = await this.inspectUncertain(entry.record, { reauthorize: async () => {} })
    if (result.state === 'committed') return { outcome: 'resolved-committed' }
    if (result.state === 'aborted') return { outcome: 'resolved-aborted' }
    return { outcome: 'still-uncertain' }
  }

  async publicStatus(machines: ReadonlyArray<{ id: string }>) {
    const entry = this.journal.read()
    const promoted = entry ? undefined : await this.deps.localPromotedTransfer()
    const promotedSourceConnected = promoted
      ? (await this.deps.targetState(promoted.sourceMachineId)).online
      : false
    // ONE machines read for the whole fleet (POD-3257). `targetState` reads the
    // WHOLE machines table to find one row, so asking it per machine inside the
    // map below was a full-table scan per machine — quadratic in fleet size, and
    // a round trip per machine on a networked backend.
    const targetOf = await this.deps.targetStateResolver()
    return {
      sourceMachineId: promoted?.sourceMachineId ?? this.deps.hostMachine?.id ?? null,
      /** A hosted move can be offered here (POD-9041). */
      hostedAvailable: this.deps.hostedTarget !== undefined && this.deps.hostMachine !== null,
      targetEligibility: await Promise.all(
        machines.map(async ({ id }) => {
          if (!this.deps.hostMachine)
            return { targetMachineId: id, eligible: false, reason: 'unsupported' } as const
          if (id === this.deps.hostMachine.id) {
            return { targetMachineId: id, eligible: false, reason: 'current-server' } as const
          }
          const target = await targetOf(asMachineId(id))
          // Structural before live, the canonical ordering of POD-2700 §3.2.
          if (!target.runsDaemon) {
            return { targetMachineId: id, eligible: false, reason: 'no-daemon' } as const
          }
          if (!target.online) {
            return { targetMachineId: id, eligible: false, reason: 'offline' } as const
          }
          if (!target.capable) {
            return { targetMachineId: id, eligible: false, reason: 'unsupported' } as const
          }
          return { targetMachineId: id, eligible: true } as const
        }),
      ),
      transfer: entry
        ? {
            transferId: entry.record.transferId,
            ...(entry.record.targetMachineId
              ? { targetMachineId: entry.record.targetMachineId }
              : {}),
            ...(entry.record.hosted
              ? {
                  hosted: {
                    origin: entry.record.hosted.origin,
                    ...(entry.record.hosted.workspaceId
                      ? { workspaceId: entry.record.hosted.workspaceId }
                      : {}),
                  },
                }
              : {}),
            publicUrl: entry.record.publicUrl,
            state: entry.state,
            sourceFenced:
              entry.state === 'source-fenced' ||
              entry.state === 'committing' ||
              entry.state === 'committed' ||
              entry.state === 'commit-uncertain',
            phase: entry.record.phase,
            bytesCopied: entry.record.bytesCopied,
            totalBytes: entry.record.totalBytes,
            targetProof: entry.record.targetProof,
            sourceConnected: entry.record.sourceConnected,
            ...(entry.error ? { error: entry.error } : {}),
            ...(entry.cleanup ? { cleanup: entry.cleanup } : {}),
          }
        : promoted
          ? {
              transferId: promoted.transferId,
              targetMachineId: promoted.targetMachineId,
              publicUrl: promoted.publicUrl,
              state: 'committed' as const,
              sourceFenced: true,
              phase: promotedSourceConnected ? ('connected' as const) : ('switching' as const),
              targetProof: true,
              sourceConnected: promotedSourceConnected,
            }
          : null,
    }
  }

  async transfer(
    input: ServerTransferInput,
    authorization: ServerTransferAuthorization,
    hooks: ServerTransferHooks = {},
  ): Promise<ServerTransferOutcome> {
    const target = this.targetFor(input)
    // A move that a restart interrupted has a journal of its own, which only its turn can end.
    const begun = () => {
      const entry = this.journal.read()
      return (
        entry !== undefined &&
        entry.record.operationId === hooks.operationId &&
        isActiveTransfer(entry.state)
      )
    }
    let waiting = true
    const turn = this.afterLast(async () => {
      waiting = false
      if (!begun()) {
        checkRunning(hooks)
        if (hooks.stopping?.()) throw moveEnded('stopped')
      }
      return await this.transferLocked(target, authorization, hooks)
    })
    if (!hooks.settled) return await turn
    // Ended while it waited for the last move's cleanup: it did nothing, and says so at once.
    const endedWaiting = hooks.settled.then((how) => {
      if (how !== 'sealed' && waiting && !begun()) throw moveEnded(how)
      return turn
    })
    return await Promise.race([turn, endedWaiting])
  }

  private async transferLocked(
    target: MoveTarget,
    authorization: ServerTransferAuthorization,
    hooks: ServerTransferHooks,
  ): Promise<ServerTransferOutcome> {
    await this.lock.acquire()
    try {
      const existing = this.journal.read()
      if (existing?.state === 'committed') {
        if (target.sameAs(existing.record)) {
          return this.outcome(existing.record, true, 'committed')
        }
        throw fail(
          TRANSFER_FAILURE_CODES.ACTIVE_TRANSFER,
          'the server was already transferred to another target',
        )
      }
      if (existing?.state === 'commit-uncertain' || existing?.state === 'committing') {
        return await this.inspectUncertain(existing.record, authorization)
      }
      const resumable =
        existing !== undefined &&
        ['preparing', 'staged', 'validated', 'fence-pending'].includes(existing.state) &&
        existing.record.operationId === hooks.operationId &&
        target.sameAs(existing.record)
          ? existing
          : undefined
      if (existing && isActiveTransfer(existing.state) && !resumable) {
        throw fail(
          TRANSFER_FAILURE_CODES.ACTIVE_TRANSFER,
          `a server transfer is already ${existing.state}`,
        )
      }

      let targetFields: Awaited<ReturnType<MoveTarget['preflight']>>
      try {
        await authorization.reauthorize('prepare')
        targetFields = await target.preflight()
        checkRunning(hooks)
      } catch (error) {
        // A new move has touched nothing yet. A resumed one has a journal, machines and a stage.
        if (!resumable || leftForNextStart(error, hooks)) throw error
        return await this.abortMove(target, resumable.record, error)
      }

      const operationId = resumable?.record.operationId ?? hooks.operationId ?? this.uuid()
      const probeTransferId = resumable?.record.transferId ?? hooks.transferId ?? this.uuid()
      const initialPackageDir =
        resumable?.record.packageDir ??
        join(this.deps.stateRoot, '.server-transfer', 'snapshots', operationId, 'initial')
      let record: TransferRecord = resumable?.record ?? {
        operationId,
        phase: 'preparing',
        bytesCopied: 0,
        totalBytes: 0,
        transferId: probeTransferId,
        ...targetFields,
        sourceMachineId: this.sourceMachineId(),
        sourceInstanceId: this.deps.sourceInstanceId,
        packageDir: initialPackageDir,
        manifest: null,
        idempotencyKey: probeTransferId,
        targetProof: false,
        sourceConnected: false,
        reachabilityToken: this.uuid() + this.uuid(),
        quiescedMachineIds: [],
        endpointCommittedMachineIds: [],
        offlineMachineIds: [],
      }
      if (!resumable) this.journal.begin(record)
      hooks.onPhase?.('preflight', 'done', record)
      if (!resumable || resumable.state === 'preparing' || target.resumeStage) {
        hooks.onPhase?.('stage', 'running', record)
      } else {
        hooks.onPhase?.('stage', 'done', record)
        if (resumable.state === 'staged') hooks.onPhase?.('validate', 'running', record)
        else hooks.onPhase?.('validate', 'done', record)
      }

      /**
       * THE ONE HAND-OFF for `hooks.onRecord` [POD-3820].
       *
       * The dep persists the record and reports progress through the operations
       * engine — both store writes. It is called from a per-chunk upload tick,
       * so it must not be awaited there: that would serialise a journal write
       * and an engine write into the copy loop. `afterCommit` is the honest
       * middle: with a span open the tick waits for its COMMIT and runs at the
       * root, so the write can never JOIN the caller's span as a savepoint (the
       * POD-3802 refusal); with no span open it runs now, as before. The
       * rejection is caught here rather than left to surface from the drain,
       * because a progress tick must not fail a transfer.
       */
      const emitRecord = (tick: TransferRecord): void => {
        const onRecord = hooks.onRecord
        if (!onRecord) return
        afterCommit(async () => {
          try {
            await onRecord(tick)
          } catch (err) {
            log.warn('server transfer record hook failed', { err, operationId })
          }
        }, 'server-transfer-record')
      }
      const run = this.moveRun(authorization, hooks, emitRecord)
      let fenceHeld = false
      try {
        if (resumable && resumable.state !== 'preparing' && target.resumeStage) {
          await target.resumeStage(run)
          hooks.onPhase?.('stage', 'done', run.record())
          if (resumable.state !== 'staged') {
            hooks.onPhase?.('validate', 'running', run.record())
            await target.validate(run)
            hooks.onPhase?.('validate', 'done', run.record())
          }
        }
        if (this.journal.read()?.state === 'preparing') {
          await run.step('open')
          await target.open(run)
          await run.step('stage')
          await target.stage(run)
          run.checkRunning()
          this.journal.transition('staged')
          record = run.record()
          hooks.onPhase?.('stage', 'done', record)
        }

        if (this.journal.read()?.state === 'staged') {
          record = run.update({ phase: 'validating' })
          hooks.onPhase?.('validate', 'running', record)
          await run.step('validate')
          await target.validate(run)
          this.journal.transition('validated')
          hooks.onPhase?.('validate', 'done', record)
        }

        // From here to the seal the operation can end while one of these waits on a machine or a
        // key: each is asked about as soon as it answers.
        run.checkRunning()
        await run.step('probe')
        record = await this.prepareEndpointHandoff(run.record(), target, run.checkRunning, {
          stopping: () => hooks.stopping?.() === true,
        })
        // Only a machine imports the installation's claim hashes. Hosted users sign in there.
        if (record.targetMachineId) {
          await this.deps.endpointHandoff?.prepareClientRelocations(record.operationId)
          run.checkRunning()
        }
        // So is every secret sealed: an upgraded database may hold one the job has not reached.
        await this.deps.sealSecrets?.()
        run.checkRunning()
        await authorization.reauthorize('fence')
        await hooks.beforeFence?.(run.record())
        await hooks.crash?.('after-seal')
        await target.assertReady()
        await run.step('fence')
        record = run.update({ phase: 'switching' })
        // The journal first records intent without claiming the physical fence
        // exists. Only the completed fence may advance to source-fenced.
        this.journal.transition('fence-pending')
        await hooks.crash?.('after-fence-pending')
        await this.deps.fence()
        await hooks.crash?.('after-physical-fence')
        fenceHeld = true
        this.journal.transition('source-fenced')
        await hooks.crash?.('after-source-fenced')

        await run.step('final-stage')
        await target.finalStage(run)
        await hooks.crash?.('after-final-snapshot')
        await run.step('final-validate')
        await target.finalValidate(run)

        record = await this.prepareEndpointHandoff(run.record(), target, run.checkRunning)

        await authorization.reauthorize('commit')
        await target.assertReady()
        await run.step('promote')
        this.journal.transition('committing')
        await hooks.crash?.('after-committing')
        const promoted = await target.promote(run)
        if (promoted.kind === 'not-begun') {
          throw new PromoteNotBegun(promoted.code as TransferFailureCode, promoted.message)
        }

        await hooks.crash?.('after-promote')
        await run.step('endpoint-commit')
        record = await this.commitEndpointHandoff(run.record(), target)
        await run.step('retire')
        record = run.record()
        await this.demote(record, target.retirement(record))
        await hooks.crash?.('after-demote')
        record = { ...record, targetProof: true, sourceConnected: false }
        this.journal.commit(record)
        this.deps.afterJournalCommitted?.()
        const keyFileCleanup = await this.retireVaultKeyFile()
        await hooks.crash?.('after-commit')
        fenceHeld = false
        const acknowledgementCleanup = this.persistAcknowledgementCleanup(
          pendingCleanup(await this.acknowledgeWithinDeadline(target, record), keyFileCleanup),
        )
        this.deps.afterCommitted?.(target.retirement(record))
        return this.outcome(record, true, 'committed', undefined, acknowledgementCleanup)
      } catch (error) {
        if (leftForNextStart(error, hooks)) throw error
        const current = this.journal.read()
        record = current?.record ?? record
        const detail = classified(error)
        const refusedPromotion = current?.state === 'committing' && error instanceof PromoteNotBegun
        if (current?.state === 'committing' && !refusedPromotion) {
          this.journal.commitUncertain({
            code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
            message: detail.message,
          })
          this.noteUnfinished(detail)
          return this.outcome(record, false, 'commit-uncertain', {
            code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
            message: detail.message,
          })
        }

        return await this.abortMove(target, record, error, { fenceHeld, refusedPromotion })
      }
    } finally {
      await this.lock.release()
      this.releaseConnected()
    }
  }

  /**
   * END A MOVE BEFORE ITS COMMIT, the one way: the machines resume, the target drops what it
   * staged, the fence lifts, and the journal says `aborted` with the reason. What cannot be done
   * now is on record for later: the machines still holding (`resumeHeld`) and the cleanup.
   */
  private async abortMove(
    target: MoveTarget,
    record: TransferRecord,
    error: unknown,
    at: { fenceHeld?: boolean; refusedPromotion?: boolean } = {},
  ): Promise<ServerTransferOutcome> {
    const detail = classified(error)
    record = await this.resumeHeld(record)
    let cleanup: { result: 'cleaned' | 'pending'; detail?: string } = { result: 'cleaned' }
    try {
      await target.abort(record, abortReasonOf(detail))
    } catch (abortError) {
      cleanup = { result: 'pending', detail: classified(abortError).message }
    }
    if (at.fenceHeld) {
      try {
        await this.deps.releaseFence()
      } catch (releaseError) {
        cleanup = { result: 'pending', detail: classified(releaseError).message }
      }
    }
    // The claims are rows: discarded once the fence is down, or the write is refused and the
    // abort never reaches its journal (POD-9044).
    try {
      await this.deps.endpointHandoff?.cancelClientRelocations(record.operationId)
    } catch (cancelError) {
      cleanup = { result: 'pending', detail: classified(cancelError).message }
    }
    cleanup = await this.cleanAbortedPackage(record, cleanup)
    if (at.refusedPromotion) this.journal.abortRefusedPromotion(detail, cleanup)
    else this.journal.abort(detail, cleanup)
    return this.outcome(record, false, 'aborted', detail, cleanup)
  }

  /**
   * End the move of an operation that has ended, when no run holds it (POD-9201): a move that a
   * restart interrupted and that nothing resumes. Without this its journal stays active and
   * refuses every later move. The cleanup's outcome; undefined when there is nothing to end.
   */
  async abandon(
    operationId: string,
    how: MoveEnd,
  ): Promise<NonNullable<ServerTransferOutcome['cleanup']> | undefined> {
    const interrupted = () => {
      const entry = this.journal.read()
      return entry?.record.operationId === operationId && safelyRecoverableBeforeFence(entry.state)
        ? entry.record
        : undefined
    }
    // Held: the move runs, here or in another process, and ends itself.
    if (!interrupted() || transferLockHeld(this.lock.path)) return undefined
    return await this.afterLast(async () => {
      await this.lock.acquire()
      try {
        const record = interrupted()
        if (!record) return undefined
        return (await this.abortMove(this.targetOf(record), record, moveEnded(how))).cleanup
      } finally {
        await this.lock.release()
        this.releaseConnected()
      }
    })
  }

  /**
   * A machine connected. If it is the new server's and the switch is still open, it is asked how
   * that went, as a person would with "Check the new server": this server restarted meanwhile, or
   * stopped asking after a failure that a restart over there may have ended (POD-9224).
   *
   * If the last move aborted while it was away, it may still hold its reports
   * for that move, or a copy the move staged on it: release both now, under the move's lock. A
   * move that runs has its own say over the machines, and one that starts meanwhile waits.
   */
  async machineConnected(machineId: MachineId): Promise<void> {
    const open = this.journal.read()
    if (open?.state === 'commit-uncertain' && open.record.targetMachineId === machineId) {
      await this.check().catch((error: unknown) => {
        log.warn('the new server could not be checked', { machineId, err: error })
      })
      return
    }
    if (!this.owes(machineId)) return
    await this.afterLast(async () => {
      if (!this.owes(machineId) || transferLockHeld(this.lock.path)) return
      await this.lock.acquire()
      try {
        await this.recover()
      } finally {
        await this.lock.release()
      }
    }).catch((error: unknown) => {
      log.warn('a machine could not be released from an aborted server move', {
        machineId,
        err: error,
      })
    })
  }

  /**
   * One use of the move's lock at a time in this process, each after the last one let go of it.
   * An operation can end, and the person start the next move, while the last move still undoes
   * what it did (POD-9201). Another process that holds the lock refuses, as before.
   */
  private afterLast<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.releasing.then(work)
    this.releasing = turn.then(
      () => undefined,
      () => undefined,
    )
    return turn
  }

  /** The aborted move of the journal still has something to undo on this machine. */
  private owes(machineId: MachineId): boolean {
    const entry = this.journal.read()
    if (entry?.state !== 'aborted') return false
    return (
      entry.record.quiescedMachineIds?.includes(machineId) === true ||
      (entry.cleanup?.result === 'pending' && entry.record.targetMachineId === machineId)
    )
  }

  /** Machines that came back while their move was still aborting: nothing else asks them again. */
  private releaseConnected(): void {
    const entry = this.journal.read()
    if (entry?.state !== 'aborted') return
    const { quiescedMachineIds = [], targetMachineId } = entry.record
    for (const machineId of new Set([
      ...quiescedMachineIds,
      ...(targetMachineId ? [targetMachineId] : []),
    ])) {
      if (this.deps.endpointHandoff?.linkedHere(machineId)) void this.machineConnected(machineId)
    }
  }

  private async demote(record: TransferRecord, retirement: SourceRetirement): Promise<void> {
    await this.deps.demoteSource({
      transferId: record.transferId,
      ...(record.targetMachineId ? { targetMachineId: record.targetMachineId } : {}),
      publicUrl: retirement.serverUrl,
      ...(retirement.workspaceId ? { workspaceId: retirement.workspaceId } : {}),
      ...(retirement.appUrl ? { appUrl: retirement.appUrl } : {}),
      ...(retirement.workspaceSlug ? { workspaceSlug: retirement.workspaceSlug } : {}),
      ...(retirement.statement ? { statement: retirement.statement } : {}),
    })
  }

  private async acknowledgeWithinDeadline(
    target: MoveTarget,
    record: TransferRecord,
  ): Promise<{ result: 'pending'; detail: string } | undefined> {
    const timeoutMs = Math.max(
      0,
      this.deps.acknowledgementTimeoutMs ?? TARGET_ACKNOWLEDGEMENT_TIMEOUT_MS,
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<{ result: 'pending'; detail: string }>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            result: 'pending',
            detail: `target acknowledgement did not settle within ${timeoutMs}ms`,
          }),
        timeoutMs,
      )
    })
    const cleanup = await Promise.race([target.acknowledge(record), timeout])
    if (timer) clearTimeout(timer)
    return cleanup
  }

  private persistAcknowledgementCleanup(
    cleanup: { result: 'pending'; detail: string } | undefined,
  ): { result: 'pending'; detail: string } | undefined {
    if (!cleanup) return undefined
    try {
      this.journal.recordCleanup(cleanup)
      return cleanup
    } catch (error) {
      return {
        result: 'pending',
        detail: `${cleanup.detail}; cleanup status could not be persisted: ${classified(error).message}`,
      }
    }
  }

  /**
   * This server's own machine is linked, or the move fails. A server that stops loses every link
   * at once, some seconds before its move hears of it: the machines would count as offline and be
   * left behind. Its own machine is on this very host, so a missing link to it says that this is
   * no moment to tell who is offline. That link can also drop for a moment while its daemon is
   * busy: `wait` gives it time to come back. Without it (the server is paused) it fails at once.
   */
  private async ownLink(
    endpoint: ServerEndpointHandoff,
    machineId: MachineId,
    checkRunning: () => void,
    wait: { stopping: () => boolean } | undefined,
  ): Promise<void> {
    const until = Date.now() + (wait ? (this.deps.ownLinkWaitMs ?? OWN_LINK_WAIT_MS) : 0)
    while (!endpoint.linkedHere(machineId)) {
      checkRunning()
      if (wait?.stopping() || Date.now() >= until) {
        const { name } = await this.deps.targetState(machineId)
        throw fail(TRANSFER_FAILURE_CODES.SOURCE_UNHEALTHY, notConnectedYet(name ?? machineId))
      }
      await new Promise((resolve) => setTimeout(resolve, OWN_LINK_POLL_MS))
    }
  }

  private async prepareEndpointHandoff(
    record: TransferRecord,
    target: MoveTarget,
    checkRunning: () => void,
    wait?: { stopping: () => boolean },
  ): Promise<TransferRecord> {
    const endpoint = this.deps.endpointHandoff
    if (!endpoint) return record
    const reachabilityToken = record.reachabilityToken
    if (!reachabilityToken)
      throw fail(TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE, 'target reachability token is missing')
    const request = { ...target.endpoint(record), transferId: record.transferId, reachabilityToken }
    try {
      await endpoint.probeCandidate(request)
    } catch (error) {
      throw fail(
        TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
        `the proposed target URL is not reachable from the server: ${classified(error).message}`,
      )
    }
    const known = await endpoint.registeredMachineIds()
    if (known.includes(record.sourceMachineId)) {
      await this.ownLink(endpoint, record.sourceMachineId, checkRunning, wait)
    }
    const registered = known.filter(
      (id) => id !== record.sourceMachineId && id !== target.handoffExcludes,
    )
    const online = new Set(endpoint.linkedHereIds())
    const offlineMachineIds = registered.filter((id) => !online.has(id))
    const required = registered.filter((id) => online.has(id))
    const quiesced = new Set(record.quiescedMachineIds ?? [])
    record = { ...record, offlineMachineIds }
    this.journal.updateRecord(record)
    for (const machineId of required) {
      // The journal names every machine held so far, so the abort resumes them.
      checkRunning()
      let result: ServerEndpointLegResult
      try {
        result = await endpoint.probeMachine(request, machineId)
      } catch (error) {
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
          `machine ${machineId} cannot reach the proposed target: ${classified(error).message}`,
        )
      }
      if (!result.ok) {
        // It was asked and its answer was lost: it may hold its reports. The abort resumes it.
        if (result.answer === 'unknown')
          this.journal.updateRecord({ ...record, quiescedMachineIds: [...quiesced, machineId] })
        throw fail(
          TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE,
          `machine ${machineId} cannot reach the proposed target: ${result.error ?? 'probe failed'}`,
        )
      }
      quiesced.add(machineId)
      record = { ...record, quiescedMachineIds: [...quiesced] }
      this.journal.updateRecord(record)
    }
    checkRunning()
    return record
  }

  /**
   * Release every machine that holds its reports for the move. One that did not answer may still
   * hold them, for as long as its daemon runs: the journal keeps naming it, and it is asked again
   * when it connects (`machineConnected`).
   */
  private async resumeHeld(record: TransferRecord): Promise<TransferRecord> {
    const endpoint = this.deps.endpointHandoff
    const holding = record.quiescedMachineIds ?? []
    if (!endpoint || holding.length === 0) return record
    const answers = await Promise.allSettled(
      holding.map((machineId) => endpoint.resumeMachine(record.transferId, machineId)),
    )
    const still = holding.filter((_, index) => {
      const answer = answers[index]
      if (answer?.status !== 'fulfilled') return true
      const { value } = answer
      return !value.ok && (value.answer === 'not-sent' || value.answer === 'unknown')
    })
    const next = { ...record, quiescedMachineIds: still }
    this.journal.updateRecord(next)
    return next
  }

  /**
   * TELL EVERY PROBED MACHINE WHERE THE SERVER WENT (POD-8122): one commit per machine, never
   * a second one sent blind. The journal names the machine `commit-sent` BEFORE its commit goes
   * out. A commit answered is `committed`; one the daemon refused, or that never went out, is
   * cleared and the move stops uncertain as before. One whose answer was lost stays
   * `commit-sent`, and a later pass (the operator's recovery, or a restart) learns what the
   * daemon did before it sends anything: the daemon offers no endpoint inspect, but a daemon
   * that commits answers and then closes its link to this server at once. So no link here means
   * it left (recorded, nothing sent). A link still here is asked to resume: a daemon that did
   * commit and has not yet closed the link answers "already committed" to this move's URL and
   * stays committed, so it left too; one that did not switch resumes, and is probed before a
   * fresh commit. A hosted move's commit also names the hosted workspace (POD-9041).
   */
  private async commitEndpointHandoff(
    record: TransferRecord,
    target: MoveTarget,
  ): Promise<TransferRecord> {
    const endpoint = this.deps.endpointHandoff
    if (!endpoint) return record
    const committed = new Set(record.endpointCommittedMachineIds ?? [])
    const sent = new Set(record.endpointCommitSentMachineIds ?? [])
    const left = new Set(record.endpointLeftMachineIds ?? [])
    const save = () => {
      record = {
        ...record,
        endpointCommitSentMachineIds: [...sent],
        endpointCommittedMachineIds: [...committed],
        endpointLeftMachineIds: [...left],
      }
      this.journal.updateRecord(record)
    }
    const uncertain = (machineId: MachineId, leg: string, error: string) =>
      fail(
        TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
        `machine ${machineId} did not confirm the endpoint switch (${leg}): ${error}`,
      )
    const { manifestDigest, minDaemonWireVersion, ...where } = target.endpoint(record)
    // Away at the last probe: probed before (a move that a restart interrupted), and not here to
    // be told. It learns the new address from the old one, like every machine that is offline.
    const away = new Set(record.offlineMachineIds ?? [])
    for (const machineId of record.quiescedMachineIds ?? []) {
      if (committed.has(machineId) || left.has(machineId)) continue
      if (away.has(machineId) && !sent.has(machineId)) continue
      if (sent.has(machineId)) {
        if (!endpoint.linkedHere(machineId)) {
          sent.delete(machineId)
          left.add(machineId)
          save()
          continue
        }
        const resumed = await endpoint.resumeMachine(record.transferId, machineId)
        if (
          !resumed.ok &&
          resumed.answer === 'committed' &&
          resumed.publicUrl === record.publicUrl
        ) {
          sent.delete(machineId)
          left.add(machineId)
          save()
          continue
        }
        if (!resumed.ok) throw uncertain(machineId, 'resume', resumed.error)
        const reachabilityToken = record.reachabilityToken
        if (!reachabilityToken)
          throw uncertain(machineId, 'probe', 'the move has no reachability token')
        const probed = await endpoint.probeMachine(
          {
            ...where,
            transferId: record.transferId,
            manifestDigest,
            reachabilityToken,
            ...(minDaemonWireVersion !== undefined ? { minDaemonWireVersion } : {}),
          },
          machineId,
        )
        if (!probed.ok) throw uncertain(machineId, 'probe', probed.error)
      } else {
        sent.add(machineId)
        save()
      }
      const result = await endpoint.commitMachine(
        { ...where, transferId: record.transferId },
        machineId,
      )
      if (!result.ok) {
        // Refused or never sent: the daemon did not switch, and may be asked again. Lost: it
        // stays `commit-sent` for the next pass to read.
        if (result.answer !== 'unknown') {
          sent.delete(machineId)
          save()
        }
        throw uncertain(machineId, 'commit', result.error)
      }
      sent.delete(machineId)
      committed.add(machineId)
      save()
    }
    endpoint.relocateClients({
      transferId: record.transferId,
      ...(record.hosted
        ? {
            publicUrl: record.hosted.appUrl,
            ...(record.hosted.slug ? { workspaceSlug: record.hosted.slug } : {}),
          }
        : { publicUrl: record.publicUrl, operationId: record.operationId }),
    })
    return record
  }

  /**
   * The old server keeps no way into the vault: once the transfer is committed,
   * its key file goes. One it cannot delete (a mounted secret) is reported and
   * does not fail the transfer. A locked vault's file opens nothing and stays.
   */
  private async retireVaultKeyFile(): Promise<{ result: 'pending'; detail: string } | undefined> {
    const vault = this.deps.vault
    if (!vault) return undefined
    try {
      if (vault.state() === 'locked') return undefined
      const path = vault.loadedStatus().keyPath
      try {
        await (this.deps.removeVaultKeyFile ?? ((file) => rm(file, { force: true })))(path)
        return undefined
      } catch (error) {
        const reason = describeError(error)
        log.warn('server transfer could not delete the vault key file', { path, reason })
        return {
          result: 'pending',
          detail: `the vault key file ${path} could not be deleted (${reason}); this machine no longer needs it, delete it by hand`,
        }
      }
    } catch (error) {
      return {
        result: 'pending',
        detail: `the vault key file was not checked: ${describeError(error)}`,
      }
    }
  }

  private async inspectUncertain(
    record: TransferRecord,
    authorization: ServerTransferAuthorization,
  ): Promise<ServerTransferOutcome> {
    await authorization.reauthorize('commit')
    let target: MoveTarget
    try {
      target = this.targetOf(record)
    } catch (error) {
      return this.outcome(record, false, 'commit-uncertain', {
        code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
        message: classified(error).message,
      })
    }
    // What an earlier look learned says nothing about this one.
    record = { ...(this.journal.read()?.record ?? record), newServer: undefined }
    this.journal.updateRecord(record)
    try {
      let seen = await target.inspect(record)
      if (seen.kind === 'replayable') {
        const replay = await target.promote(this.moveRun(authorization, {}))
        if (replay.kind === 'promoted') {
          const committed = await this.finishRecoveredCommit(
            this.journal.read()?.record ?? record,
            target,
          )
          return this.outcome(committed, true, 'committed')
        }
        // Refused: what the target holds now decides (a hosted finish that failed keeps nothing).
        seen = await target.inspect(record)
      }
      if (seen.kind === 'promoted') {
        const committed = await this.finishRecoveredCommit(record, target)
        return this.outcome(committed, true, 'committed')
      }
      if (seen.kind === 'absent') {
        // The target proved it holds nothing of the move: the commit did not happen, so the
        // source serves again (a hosted import that failed its finish: its leftovers go).
        let cleanup: { result: 'cleaned' | 'pending'; detail?: string } = { result: 'cleaned' }
        try {
          await target.abort(record, TRANSFER_FAILURE_CODES.TARGET_REJECTED)
        } catch (abortError) {
          cleanup = { result: 'pending', detail: classified(abortError).message }
        }
        await this.resumeHeld(record)
        await this.deps.releaseFence()
        const error = {
          code: TRANSFER_FAILURE_CODES.TARGET_REJECTED,
          message: 'the target holds nothing of the move; this server serves again',
        }
        cleanup = await this.cleanAbortedPackage(record, cleanup)
        this.journal.abortUncertainAbsent(error, cleanup)
        this.deps.afterRecoveredAbort?.()
        return this.outcome(record, false, 'aborted', error, cleanup)
      }
      if (seen.kind === 'uncertain' && seen.newServer)
        this.journal.updateRecord({ ...record, newServer: seen.newServer })
    } catch (error) {
      // A missing/mismatched proof or failed source cutover stays uncertain.
      this.noteUnfinished(classified(error))
    }
    return this.outcome(record, false, 'commit-uncertain', {
      code: TRANSFER_FAILURE_CODES.COMMIT_UNCERTAIN,
      message: 'target commit remains uncertain; operator recovery is required',
    })
  }

  private async finishRecoveredCommit(
    record: TransferRecord,
    target: MoveTarget,
  ): Promise<TransferRecord> {
    const endpointRecord = await this.commitEndpointHandoff(record, target)
    await this.demote(endpointRecord, target.retirement(endpointRecord))
    const committed = {
      ...endpointRecord,
      phase: 'switching' as const,
      targetProof: true,
      sourceConnected: false,
    }
    this.journal.resolveCommitted(committed)
    this.deps.afterJournalCommitted?.()
    const keyFileCleanup = await this.retireVaultKeyFile()
    this.persistAcknowledgementCleanup(
      pendingCleanup(await this.acknowledgeWithinDeadline(target, committed), keyFileCleanup),
    )
    this.deps.afterCommitted?.(target.retirement(committed))
    return committed
  }

  private outcome(
    record: TransferRecord,
    ok: boolean,
    state: 'aborted' | 'committed' | 'commit-uncertain',
    error?: { code: string; message: string },
    cleanup?: { result: 'cleaned' | 'pending'; detail?: string },
  ): ServerTransferOutcome {
    return {
      ok,
      transferId: record.transferId,
      state,
      ...(record.targetMachineId ? { targetMachineId: record.targetMachineId } : {}),
      ...(record.hosted?.workspaceId ? { workspaceId: record.hosted.workspaceId } : {}),
      publicUrl: record.publicUrl,
      ...(error ? { error } : {}),
      ...(cleanup ? { cleanup } : {}),
    }
  }
}
