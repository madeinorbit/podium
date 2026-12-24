import { existsSync, writeFileSync } from 'node:fs'
import { createLogger, describeError } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type {
  NewServerView,
  Operation as ProtocolOperation,
  ServerBindHost,
} from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { OperationEngine } from '../operations/engine'
import {
  ADOPTION_DEFERRED,
  type OperationKindDefinition,
  type StepOutcome,
} from '../operations/kinds'
import { LIFECYCLE_EXCLUSION_GROUP } from '../operations/lifecycle'
import {
  type MoveEnd,
  moveEnded,
  type ServerTransferCrashPoint,
  ServerTransferError,
  type ServerTransferService,
} from './service'
import type { ServerTransferOutcome, TransferJournalEntry, TransferRecord } from './types'
import {
  type ServerTransferAuthorization,
  type ServerTransferInput,
  TRANSFER_FAILURE_CODES,
} from './types'

const log = createLogger('server:server-transfer')

export const SERVER_MOVE_OPERATION_KIND = 'server-move'
export const SERVER_MOVE_RECOVERY_ACTION = 'server-move-recovery'

export interface ServerMoveContext {
  service: ServerTransferService
  engine: OperationEngine
  input: ServerTransferInput
  authorization: ServerTransferAuthorization
  authorizedBy: string
  transferId: string
  sourceMachineId: MachineId
  publicUrl: string
  bindHost: ServerBindHost
  port: number
  retryOf?: string
  crash?: (point: ServerTransferCrashPoint) => void | Promise<void>
  run?: ServerMoveRun
}

export interface ServerMoveReality {
  promoted?: {
    operationId: string
    transferId: string
    sourceMachineId: string
    targetMachineId: string
    manifestDigest: string
    publicUrl: string
    bindHost: ServerBindHost
    port: number
  } | null
  promoting?: {
    operationId: string
    transferId: string
    sourceMachineId: string
    targetMachineId: string
    manifestDigest: string
    publicUrl: string
    bindHost: ServerBindHost
    port: number
  } | null
  machineId?: string
  targetOnline?: boolean
  journal?: TransferJournalEntry
  now: number
}

type MovePhase = 'preflight' | 'stage' | 'transcripts' | 'validate'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

interface ServerMoveRun {
  promise: Promise<ServerTransferOutcome>
  /** The move reached its seal: its final record, for the fence step to write. */
  sealReady: Deferred<TransferRecord>
  /** What {@link settleSeal} decided, for the move that waits at its seal. */
  settled: Deferred<'sealed' | MoveEnd>
  seal: 'open' | 'sealed' | MoveEnd
  currentPhase: MovePhase
}

/**
 * THE SEAL OR THE OPERATION'S END, WHICHEVER COMES FIRST (POD-9201). The move waits at its seal
 * for the fence step, and an operation that ended never runs that step. So everything that ends
 * the operation settles this too, and the first answer stands: an end before the seal aborts the
 * move the normal way, and after the seal no end reaches it.
 */
function settleSeal(run: ServerMoveRun, as: 'sealed' | MoveEnd): boolean {
  if (run.seal !== 'open') return false
  run.seal = as
  run.settled.resolve(as)
  return true
}

/** Test-only evidence injected at the durable journal boundary, before target acknowledgement. */
export function serverMoveCommitEvidenceHook(
  env: NodeJS.ProcessEnv = process.env,
): (() => void) | undefined {
  const path = env.PODIUM_SERVER_MOVE_COMMIT_EVIDENCE_FILE
  return path ? () => writeFileSync(path, 'after-commit\n') : undefined
}

export function serverMoveFaultHook(
  env: NodeJS.ProcessEnv = process.env,
): ((point: ServerTransferCrashPoint) => void) | undefined {
  const crashPoint = env.PODIUM_SERVER_MOVE_CRASH_POINT
  const failPoint = env.PODIUM_SERVER_MOVE_FAIL_POINT
  const marker = env.PODIUM_SERVER_MOVE_FAULT_ONCE_FILE
  if (!crashPoint && !failPoint) return undefined
  return (point) => {
    if (point !== crashPoint && point !== failPoint) return
    if (marker && existsSync(marker)) return
    if (marker) writeFileSync(marker, `${point}\n`)
    if (point === crashPoint) process.exit(86)
    throw new ServerTransferError(
      TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED,
      `injected server-move failure at ${point}`,
    )
  }
}

function deferred<T>(): Deferred<T> {
  let settled = false
  let resolvePromise!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return {
    promise,
    resolve(value) {
      if (settled) return
      settled = true
      resolvePromise(value)
    },
  }
}

type MoveDetails = {
  transferId: string
  sourceMachineId: string
  /** A move to a machine; absent for a move to Podium Cloud. */
  targetMachineId?: string
  /** A move to Podium Cloud (POD-9041): the origin; never the grant. */
  hosted?: { origin: string; workspaceId?: string }
  publicUrl: string
  bindHost: ServerBindHost
  port: number
  manifestDigest?: string
  authorizedBy: string
  intent: {
    targetMachineId?: string
    hostedOrigin?: string
    publicUrl: string
    bindHost: ServerBindHost
    port: number
    confirmation: 'satisfied'
  }
  handoff?: Record<string, unknown>
  [key: string]: unknown
}

function detailsOf(operation: ProtocolOperation): MoveDetails | undefined {
  const details = operation.details as MoveDetails | undefined
  if (
    !details ||
    typeof details.transferId !== 'string' ||
    typeof details.sourceMachineId !== 'string' ||
    (typeof details.targetMachineId !== 'string' &&
      (typeof details.hosted !== 'object' || typeof details.hosted?.origin !== 'string')) ||
    typeof details.publicUrl !== 'string' ||
    (details.bindHost !== '127.0.0.1' && details.bindHost !== '0.0.0.0') ||
    typeof details.port !== 'number' ||
    typeof details.authorizedBy !== 'string' ||
    !details.intent ||
    typeof details.intent !== 'object' ||
    details.intent.targetMachineId !== details.targetMachineId ||
    details.intent.hostedOrigin !== details.hosted?.origin ||
    details.intent.publicUrl !== details.publicUrl ||
    details.intent.bindHost !== details.bindHost ||
    details.intent.port !== details.port ||
    details.intent.confirmation !== 'satisfied'
  ) {
    return undefined
  }
  return details
}

function patchStep(
  operation: ProtocolOperation,
  id: string,
  patch: Record<string, unknown>,
): ProtocolOperation {
  return {
    ...operation,
    steps: (operation.steps ?? []).map((step) => (step.id === id ? { ...step, ...patch } : step)),
  }
}

/** What is known of the new server, for the move screen: how long ago, not when (POD-9224). */
function newServerDetails(record: TransferRecord, now: number): { newServer?: NewServerView } {
  const fact = record.newServer
  if (!fact) return {}
  const ago = (at: number) => Math.max(0, Math.round(now - at))
  return {
    newServer: {
      state: fact.state,
      ageMs: ago(fact.at),
      ...(fact.startedAt !== undefined ? { runningMs: ago(fact.startedAt) } : {}),
      ...(fact.progressAt !== undefined ? { quietMs: ago(fact.progressAt) } : {}),
      ...(fact.step !== undefined ? { step: fact.step } : {}),
      ...(fact.failedStarts !== undefined ? { failedStarts: fact.failedStarts } : {}),
      ...(fact.error !== undefined ? { error: fact.error } : {}),
    },
  }
}

export function projectRecoveryOperation(
  operation: ProtocolOperation,
  journal: TransferJournalEntry | undefined,
  now: number,
  inFlightDrive = false,
  /** A check of the new server runs in this process. */
  checking = false,
): ProtocolOperation {
  if (!journal || journal.record.operationId !== operation.id) return operation
  // The sealed operation must stay frozen. The journal keeps advancing, even
  // when a machine swaps its reservation transfer ID for the final package ID.
  const { record } = journal
  if (inFlightDrive && journal.state === 'source-fenced') {
    const { bytesCopied, totalBytes, partsSent } = record
    const totalParts = record.hosted?.package?.parts ?? record.manifest?.package?.parts
    const uploading = record.step === 'final-stage' && totalBytes > 0
    const title =
      record.step === 'final-validate'
        ? 'Verifying the workspace'
        : uploading
          ? 'Uploading the workspace'
          : 'Preparing the workspace'
    const projected = patchStep(operation, 'fence', {
      state: 'running',
      title,
      detail: title,
      ...(uploading ? { progress: { done: bytesCopied, total: totalBytes } } : {}),
    })
    return {
      ...projected,
      details: {
        ...operation.details,
        bytesCopied,
        totalBytes,
        ...(totalParts !== undefined ? { partsSent: partsSent ?? 0, totalParts } : {}),
        ...(record.hosted?.package ? { rows: record.hosted.package.rows } : {}),
      },
    }
  }
  const ask = {
    id: SERVER_MOVE_RECOVERY_ACTION,
    required: true,
    title: "The switch's outcome is unknown",
    detail: 'Check the new server to reconcile the durable promotion proof.',
  }
  if (journal.state === 'source-fenced') {
    const projected = patchStep(
      patchStep(operation, 'fence', { state: 'done', detail: 'ready to switch' }),
      'cutover',
      { state: 'pending', detail: 'ready to switch' },
    )
    return { ...projected, ...(inFlightDrive ? {} : { awaiting: [ask] }) }
  }
  if (journal.state === 'committing') {
    const projected = patchStep(patchStep(operation, 'fence', { state: 'done' }), 'cutover', {
      state: 'running',
      detail: 'switching servers',
    })
    return {
      ...projected,
      details: { ...operation.details, ...newServerDetails(record, now) },
      ...(inFlightDrive ? {} : { awaiting: [ask] }),
    }
  }
  if (journal.state === 'commit-uncertain') {
    const details = { ...operation.details, ...newServerDetails(record, now) }
    if (checking) {
      const running = patchStep(patchStep(operation, 'fence', { state: 'done' }), 'cutover', {
        state: 'running',
        detail: 'checking the new server',
      })
      return { ...running, details, state: 'running', awaiting: [] }
    }
    const projected = patchStep(patchStep(operation, 'fence', { state: 'done' }), 'cutover', {
      state: 'stalled',
      detail: "the switch's outcome is unknown",
    })
    return { ...projected, details, state: 'waiting', awaiting: [ask] }
  }
  return operation
}

/**
 * The operation of a move that goes on after a restart. A seal of the stopped process is void:
 * the fence was not up. A step that had not finished gets its time again, as the wait for the
 * machines was nobody's work. A hosted copy is held still only while its process lives, so the
 * move checks it again (`resumeStage`), and its operation shows that from the copy on.
 */
function resumedPlan(
  operation: ProtocolOperation,
  journal: TransferJournalEntry,
): Pick<ProtocolOperation, 'steps' | 'details'> {
  const { _handoff: _staleSeal, ...details }: Record<string, unknown> = operation.details ?? {}
  const steps = operation.steps ?? []
  const copy =
    journal.record.hosted && journal.state !== 'preparing'
      ? steps.findIndex((step) => step.id === 'transcripts')
      : -1
  return {
    details,
    steps: steps.map((step, index) => {
      const again = copy >= 0 && index >= copy
      if (!again && step.state !== 'running' && step.state !== 'stalled') return step
      const {
        startedAt: _startedAt,
        finishedAt: _finishedAt,
        lastProgressAt: _lastProgressAt,
        ...rest
      } = step
      return again ? { ...rest, state: 'pending' } : rest
    }),
  }
}

export function reconcileServerMoveOperation(
  operation: ProtocolOperation,
  reality: ServerMoveReality,
): ProtocolOperation | typeof ADOPTION_DEFERRED {
  const details = detailsOf(operation)
  if (!details) {
    return {
      ...operation,
      state: 'failed',
      error: { code: 'handoff-orphaned', message: 'The server move identity is incomplete.' },
      finishedAt: reality.now,
    }
  }
  const journal = reality.journal
  const journalDigest = journal?.record.manifest?.digest
  const exactResumableSource =
    journal &&
    ['preparing', 'staged', 'validated', 'fence-pending'].includes(journal.state) &&
    journal.record.operationId === operation.id &&
    journal.record.transferId === details.transferId &&
    journal.record.sourceMachineId === details.sourceMachineId &&
    journal.record.targetMachineId === details.targetMachineId &&
    journal.record.hosted?.origin === details.hosted?.origin &&
    journal.record.publicUrl === details.publicUrl &&
    journal.record.bindHost === details.bindHost &&
    journal.record.port === details.port &&
    (details.manifestDigest === undefined || journalDigest === details.manifestDigest) &&
    reality.machineId === details.sourceMachineId
  if (exactResumableSource) {
    if (reality.targetOnline === false) return ADOPTION_DEFERRED
    return { ...operation, ...resumedPlan(operation, journal), state: 'running' }
  }
  // A restart can land between the durable abort and the operation engine
  // reclaiming the sealed handoff. Keep the source's actual refusal in history.
  if (
    journal?.state === 'aborted' &&
    journal.error &&
    journal.record.operationId === operation.id &&
    journal.record.sourceMachineId === details.sourceMachineId &&
    reality.machineId === details.sourceMachineId
  ) {
    const switching = journal.record.step === 'promote'
    // A server that stopped at the seal can have written it: nothing is handed off any more.
    const { _handoff: _staleSeal, ...unsealed } = details
    const own = { ...operation, details: unsealed }
    const stopped = switching
      ? patchStep(own, 'fence', { state: 'done', finishedAt: reality.now })
      : own
    const failed = switching
      ? 'cutover'
      : stopped.steps?.find((step) => step.state === 'running')?.id
    const error = { code: journal.error.code, message: journal.error.message }
    return {
      ...(failed
        ? patchStep(stopped, failed, { state: 'failed', error, finishedAt: reality.now })
        : stopped),
      state: 'failed',
      awaiting: [],
      error,
      finishedAt: reality.now,
    }
  }
  const promoted = reality.promoted
  if (
    promoted &&
    promoted.operationId === operation.id &&
    promoted.sourceMachineId === details.sourceMachineId &&
    promoted.targetMachineId === details.targetMachineId &&
    (reality.machineId === undefined || reality.machineId === details.targetMachineId) &&
    promoted.publicUrl === details.publicUrl &&
    promoted.bindHost === details.bindHost &&
    promoted.port === details.port
  ) {
    let reconciled = patchStep(operation, 'fence', {
      state: 'done',
      detail: 'This server was paused for the move.',
      finishedAt: reality.now,
    })
    reconciled = patchStep(reconciled, 'cutover', {
      state: 'done',
      detail: 'This machine is now the server.',
      finishedAt: reality.now,
    })
    return {
      ...reconciled,
      state: 'done',
      details: {
        ...details,
        handoff: { ...(details.handoff ?? {}), role: 'completed-on-target' },
      },
      awaiting: [],
      error: null,
      finishedAt: reality.now,
    }
  }
  // Starting the target server is what the daemon health-checks, so the exact
  // target-owned stage can still be `promoting` on this first boot. Its
  // candidate proof is internally bound to the final transfer id and digest by
  // target-status; stable move identity binds that candidate to this imported
  // operation. This verdict deliberately writes and runs nothing.
  const promoting = reality.promoting
  if (
    promoting &&
    promoting.operationId === operation.id &&
    promoting.sourceMachineId === details.sourceMachineId &&
    promoting.targetMachineId === details.targetMachineId &&
    promoting.publicUrl === details.publicUrl &&
    promoting.bindHost === details.bindHost &&
    promoting.port === details.port &&
    reality.machineId === details.targetMachineId
  ) {
    return ADOPTION_DEFERRED
  }
  return {
    ...operation,
    state: 'failed',
    error: {
      code: 'handoff-orphaned',
      message: 'The promoted server proof does not match this move.',
    },
    finishedAt: reality.now,
  }
}

function transferDetails(record: TransferRecord): Record<string, unknown> {
  return {
    transferId: record.transferId,
    manifestDigest: record.manifest?.digest ?? record.hosted?.package?.manifestSha256,
    bytesCopied: record.bytesCopied,
    totalBytes: record.totalBytes,
    offlineMachineIds: record.offlineMachineIds ?? [],
    // The machines that proved they reach the new address and hold their reports for the move.
    reachedMachineIds: (record.quiescedMachineIds ?? []).filter(
      (id) => !record.offlineMachineIds?.includes(id),
    ),
    ...(record.hosted?.package ? { rows: record.hosted.package.rows } : {}),
    ...(record.hosted?.transcripts ? { transcripts: record.hosted.transcripts } : {}),
    ...(record.hosted
      ? {
          hosted: {
            origin: record.hosted.origin,
            transcriptFilesScanned: record.hosted.transcriptFilesScanned ?? 0,
            ...(record.hosted.workspaceId ? { workspaceId: record.hosted.workspaceId } : {}),
          },
        }
      : {}),
  }
}

/** The target half of a move's plan details: a machine, or Podium Cloud's origin. */
function targetDetails(input: ServerTransferInput): {
  details: { targetMachineId: string } | { hosted: { origin: string } }
  intent: { targetMachineId: string } | { hostedOrigin: string }
} {
  if (input.target.kind === 'hosted') {
    return {
      details: { hosted: { origin: input.target.origin } },
      intent: { hostedOrigin: input.target.origin },
    }
  }
  return {
    details: { targetMachineId: input.target.machineId },
    intent: { targetMachineId: input.target.machineId },
  }
}

function ensureMoveRun(operation: ProtocolOperation, context: ServerMoveContext): ServerMoveRun {
  if (context.run) return context.run

  const sealReady = deferred<TransferRecord>()
  const settled = deferred<'sealed' | MoveEnd>()
  const run: ServerMoveRun = {
    promise: Promise.resolve(undefined as never),
    sealReady,
    settled,
    seal: 'open',
    currentPhase: 'preflight',
  }
  context.run = run
  // A failed step, a missed deadline, a stopped engine. A cancel settles it itself: its cleanup
  // waits for the move, before the operation ends (`onCancel`).
  const unwatch = context.engine.onEnded(operation.id, (how) => void settleSeal(run, how))

  const recordDetails = async (record: TransferRecord) => {
    await context.engine.recordDetails(operation.id, transferDetails(record))
  }
  const reportDetailsFailure = (err: unknown): void => {
    // Once handed off, this source no longer owns progress reporting. As with
    // shutdown, a late background callback must not produce stale warnings.
    if (run.seal === 'sealed') return
    log.warn('server move detail write failed', {
      operationId: operation.id,
      transferId: context.transferId,
      err,
    })
  }
  run.promise = context.service.transfer(context.input, context.authorization, {
    operationId: operation.id,
    transferId: context.transferId,
    // A stopping server ends only the wait at the seal: a move it interrupts earlier stays in
    // the journal for the next start to resume.
    ended: () => (run.seal === 'canceled' || run.seal === 'ended' ? run.seal : undefined),
    stopping: () => run.seal === 'stopped',
    settled: settled.promise,
    ...(context.crash ? { crash: context.crash } : {}),
    // AWAITED, not fired and forgotten [POD-3820]. Both calls are store writes;
    // the `void`-typed hook let them be dropped, which is the shape POD-3802
    // diagnosed. The transfer service hands this to `afterCommit`, so a
    // per-chunk tick still does not block the copy loop — it is deferred, not
    // discarded, and a failure is reported instead of orphaned.
    onRecord: async (record) => {
      await recordDetails(record).catch(reportDetailsFailure)
      if (run.currentPhase === 'stage' || run.currentPhase === 'transcripts') {
        await context.engine.recordProgress(operation.id, run.currentPhase, {
          state: 'running',
          progress: { done: record.bytesCopied, total: record.totalBytes },
          detail: record.hosted ? 'Copying transcripts' : 'Copying server state',
        })
      }
    },
    onPhase: (phase, state, record) => {
      run.currentPhase =
        phase === 'stage' && operation.steps?.some((step) => step.id === 'transcripts')
          ? 'transcripts'
          : phase
      void recordDetails(record).catch(reportDetailsFailure)
      void context.engine.recordProgress(operation.id, run.currentPhase, {
        state,
        ...(phase === 'stage'
          ? {
              progress: { done: record.bytesCopied, total: record.totalBytes },
              detail: record.hosted
                ? state === 'done'
                  ? 'Transcripts verified.'
                  : 'Copying transcripts'
                : state === 'done'
                  ? 'Server state copied.'
                  : 'Copying server state',
            }
          : {
              detail:
                state === 'done'
                  ? phase === 'preflight'
                    ? 'The move can start.'
                    : 'The copy was verified.'
                  : phase === 'preflight'
                    ? 'Checking the source and target.'
                    : 'Verifying the copy',
            }),
      })
    },
    beforeFence: async (record) => {
      // Supply the final record to the chain owner. The service still waits for the seal,
      // settled only after durable details and seal, or once it can no longer come.
      sealReady.resolve(record)
      const how = await settled.promise
      if (how !== 'sealed') throw moveEnded(how)
    },
  })
  void run.promise.then(unwatch, unwatch)
  /**
   * The move stopped by itself: fail the step it is at. That is the first one not finished when
   * this report's turn comes, behind the reports before it, and not always the last phase the
   * move announced (a resumed move can stop before it announces any). Each report for a finished
   * step is ignored, and the first that counts ends the operation. The fence step hears it itself.
   */
  const reportStopped = (error: { code: string; message: string }): void => {
    if (run.seal === 'sealed') return
    for (const step of operation.steps ?? []) {
      if (step.id === 'fence') break
      void context.engine.recordProgress(operation.id, step.id, { state: 'failed', error })
    }
  }
  void run.promise.then(
    (outcome) => {
      if (outcome.state !== 'aborted') return
      reportStopped(
        outcome.error ?? {
          code: TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED,
          message: 'The server move stopped before promotion.',
        },
      )
    },
    (error) =>
      reportStopped({ code: TRANSFER_FAILURE_CODES.INTERNAL, message: describeError(error) }),
  )
  return run
}

/** The failed step of a move that stopped before it was promoted, with the move's own reason. */
function failedOutcome(outcome: ServerTransferOutcome): StepOutcome {
  return {
    state: 'failed',
    error: outcome.error ?? {
      code: TRANSFER_FAILURE_CODES.SNAPSHOT_FAILED,
      message: 'The server move stopped before promotion.',
    },
  }
}

export function serverMoveOperationKind(
  service: ServerTransferService,
): OperationKindDefinition<ServerMoveContext, ServerMoveReality> {
  return {
    kind: SERVER_MOVE_OPERATION_KIND,
    exclusionGroup: LIFECYCLE_EXCLUSION_GROUP,
    plan: (context) => ({
      steps: [
        { id: 'preflight', title: 'Checking the move' },
        context.input.target.kind === 'hosted'
          ? { id: 'transcripts', title: 'Copying transcripts' }
          : { id: 'stage', title: 'Copying server state' },
        { id: 'validate', title: 'Verifying the copy' },
        { id: 'fence', title: 'Pausing this server' },
        { id: 'cutover', title: 'Switching servers' },
      ],
      details: {
        transferId: context.transferId,
        sourceMachineId: context.sourceMachineId,
        ...targetDetails(context.input).details,
        publicUrl: context.publicUrl,
        bindHost: context.bindHost,
        port: context.port,
        bytesCopied: 0,
        totalBytes: 0,
        authorizedBy: context.authorizedBy,
        intent: {
          ...targetDetails(context.input).intent,
          publicUrl: context.publicUrl,
          bindHost: context.bindHost,
          port: context.port,
          confirmation: 'satisfied',
        },
      },
      ...(context.retryOf ? { retryOf: context.retryOf } : {}),
    }),
    reconcile: reconcileServerMoveOperation,
    runners: {
      preflight: {
        reversible: true,
        ensure: async ({ operation, context }) => {
          ensureMoveRun(operation, context)
          return { state: 'running', detail: 'Checking the source and target.' }
        },
      },
      stage: {
        reversible: true,
        ensure: async ({ operation, context }) => {
          ensureMoveRun(operation, context)
          return { state: 'running', detail: 'Copying server state' }
        },
      },
      transcripts: {
        reversible: true,
        ensure: async ({ operation, context }) => {
          ensureMoveRun(operation, context)
          return { state: 'running', detail: 'Copying transcripts' }
        },
      },
      validate: {
        reversible: true,
        ensure: async ({ operation, context }) => {
          ensureMoveRun(operation, context)
          return { state: 'running', detail: 'Verifying the copy' }
        },
      },
      fence: {
        ensure: async ({ operation, context }) => {
          // A move resumed after its validation starts its run here.
          const run = ensureMoveRun(operation, context)
          // A move that stops before its seal never gets here: its own reason ends this step.
          const reached = await Promise.race([
            run.sealReady.promise.then((record) => ({ record })),
            run.promise.then((outcome) => ({ record: undefined, outcome })),
          ])
          if (!reached.record) return failedOutcome(reached.outcome)
          const record = reached.record
          // Only this runner owns the chain. beforeFence is a background service
          // callback and can arrive before or during this runner; queueing its
          // write there makes this runner wait for work queued behind itself.
          await context.engine.recordDetailsLocked(operation.id, transferDetails(record))
          await context.engine.sealForHandoff(operation.id, 'fence', {
            step: { detail: 'pausing' },
            detailsPatch: {
              transferId: record.transferId,
              manifestDigest: record.manifest?.digest,
              bytesCopied: record.bytesCopied,
              totalBytes: record.totalBytes,
              handoff: {
                role: 'source',
                transferId: record.transferId,
                ...(record.targetMachineId ? { targetMachineId: record.targetMachineId } : {}),
                ...(record.hosted ? { hostedOrigin: record.hosted.origin } : {}),
                publicUrl: record.publicUrl,
                bindHost: record.bindHost,
                port: record.port,
                sealedAt: Date.now(),
              },
            },
          })
          // Only a stopping engine can be ahead of a seal that was written: the runner holds the
          // operation's chain, so no cancel runs, and no deadline counts while it seals.
          // The move then aborts, and the next start reads that from its journal.
          if (!settleSeal(run, 'sealed')) return failedOutcome(await run.promise)

          let outcome: ServerTransferOutcome
          try {
            outcome = await run.promise
          } catch (error) {
            const journalState = context.service.status()?.state
            if (
              journalState === 'committing' ||
              journalState === 'commit-uncertain' ||
              journalState === 'committed'
            ) {
              return { state: 'handed-off' }
            }
            context.engine.reclaimHandoff(operation.id)
            return {
              state: 'failed',
              error: {
                code: TRANSFER_FAILURE_CODES.INTERNAL,
                message: describeError(error),
              },
            }
          }
          if (outcome.state === 'aborted') {
            const journalState = context.service.status()?.state
            if (journalState !== 'aborted') return { state: 'handed-off' }
            context.engine.reclaimHandoff(operation.id)
            return failedOutcome(outcome)
          }
          return { state: 'handed-off' }
        },
      },
    },
    deadlines: {
      preflight: { silenceMs: 60_000, totalMs: 5 * 60_000 },
      stage: { silenceMs: 3 * 60_000, totalMs: 30 * 60_000 },
      // A live transcript copy can take hours. The waiting grant still expires independently.
      transcripts: { silenceMs: 10 * 60_000, totalMs: 24 * 60 * 60_000 },
      validate: { silenceMs: 60_000, totalMs: 5 * 60_000 },
      fence: { silenceMs: 2 * 60_000, totalMs: 10 * 60_000 },
      '#cancel': { totalMs: 60_000 },
    },
    projectSealed: (operation, projection) =>
      projectRecoveryOperation(
        operation,
        service.status(),
        Date.now(),
        projection.inFlightDrive,
        service.checking,
      ),
    onAction: async ({ actionId }) => {
      if (actionId !== SERVER_MOVE_RECOVERY_ACTION) return { outcome: 'not-offered' }
      try {
        return await service.check()
      } catch (error) {
        // After a restart the machines come back a moment after this server does. Nothing was
        // asked of the target, so nothing changed and the question stays open.
        if (
          error instanceof ServerTransferError &&
          error.code === TRANSFER_FAILURE_CODES.TARGET_UNREACHABLE
        ) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'The machine this server was moving to is not connected yet. Nothing was changed. Try again once it is connected.',
            cause: error,
          })
        }
        throw error
      }
    },
    onCancel: async ({ operation, context }) => {
      // No run: a restart interrupted the move and it still waits for its machines (the context
      // of an operation another server handed over may be missing altogether).
      const run = (context as ServerMoveContext | undefined)?.run
      if (run) settleSeal(run, 'canceled')
      try {
        const cleanup = run
          ? (await run.promise).cleanup
          : await service.abandon(operation.id, 'canceled')
        if (cleanup?.result === 'pending') {
          return {
            cleanup: 'pending',
            pending: [{ what: cleanup.detail ?? 'target stage cleanup', retryable: true }],
          }
        }
        return { cleanup: 'complete' }
      } catch {
        return { cleanup: 'complete' }
      }
    },
  }
}
