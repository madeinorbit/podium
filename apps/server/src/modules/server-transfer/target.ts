/**
 * WHERE A SERVER MOVE GOES (POD-9041): everything that is about the target, behind one
 * interface with two implementations.
 *
 *   - `machine-target.ts`: one of the workspace's own machines. The portable state is copied
 *     over the daemon link, a first time while the source still serves and again under the
 *     fence when it changed; the target's daemon promotes it to the server.
 *   - `hosted-target.ts`: the hosted service. The grant opens an import, the workspace package
 *     is exported under the fence and sent part by part over HTTPS, the vault key is handed
 *     sealed to the hosted side's key, and `finish` opens the workspace there.
 *
 * The driver (`service.ts`) keeps what is the same for both: the lock, the journal and its
 * steps, the fence, recovery, the endpoint handoff to every machine and the source's
 * retirement. It calls these methods in the same order for both targets.
 */

import type { MachineId } from '@podium/model'
import type { MoveStatement } from '@podium/runtime/move-statement'
import type {
  NewServerFact,
  ServerEndpointTarget,
  ServerMoveStep,
  ServerTransferApplyPhase,
  TransferRecord,
} from './types'

/** What a target is given to work on the move's record. */
export interface MoveRun {
  /** The record as the journal holds it now. */
  record(): TransferRecord
  /** Write a new record (fsync'd journal) and report it. */
  update(patch: Partial<TransferRecord>): TransferRecord
  /** Record `step` in the journal, then take it (the crash hook runs between). */
  step(step: ServerMoveStep): Promise<void>
  /** Acknowledged bytes and complete package parts so far; throws like `checkRunning`. */
  progress(bytesCopied: number, totalBytes: number, partsSent: number): void
  reauthorize(phase: ServerTransferApplyPhase): Promise<void>
  /** Throws when the move must stop here: it was canceled, or its operation ended. */
  checkRunning(): void
}

/** What the promote step learned. */
export type PromoteOutcome =
  /** The target is the server now (a machine served its proof; hosted finished the import). */
  | { kind: 'promoted' }
  /** The target refused BEFORE it changed anything: the commit never began, the move aborts. */
  | { kind: 'not-begun'; code: string; message: string }

/** What recovery learned of a commit whose answer was lost. */
export type InspectOutcome =
  | { kind: 'promoted' }
  /** The target holds the staged copy and can take the promote again. */
  | { kind: 'replayable' }
  /** The target holds nothing of the move: it can be aborted at the source. */
  | { kind: 'absent' }
  /** Not known; `newServer` says what is, when the target said something or gave no answer. */
  | { kind: 'uncertain'; newServer?: NewServerFact }

/** How the source retires after the commit. */
export interface SourceRetirement {
  /** The address the source's own daemon dials from now on. */
  serverUrl: string
  /** The hosted workspace it names there; absent for a machine target. */
  workspaceId?: string
  /** The hosted app address the old web address points people to. */
  appUrl?: string
  /** The moved workspace's slug there: the old address links its page (POD-9045). */
  workspaceSlug?: string
  /** Where the workspace went, signed: the old address serves it to machines (POD-9199). */
  statement?: MoveStatement
}

export interface MoveTarget {
  /** Is `record` this target, so a move in the journal can be resumed or reported? */
  sameAs(record: TransferRecord): boolean
  /** Check the target before the journal begins and return its fields for a new record. */
  preflight(): Promise<
    Pick<TransferRecord, 'targetMachineId' | 'hosted' | 'publicUrl' | 'bindHost' | 'port'>
  >
  /** Re-check the target before a phase that changes something (machine: still online). */
  assertReady(): Promise<void>
  /** `open`: what the target must do before anything is copied (hosted: spend the grant). */
  open(run: MoveRun): Promise<void>
  /** `stage`/`validate`: the copy while the source still serves; nothing when the target
   *  takes its copy only under the fence. */
  stage(run: MoveRun): Promise<void>
  /** A process-local pause does not survive a restart. Re-stage before probing machines. */
  resumeStage?(run: MoveRun): Promise<void>
  validate(run: MoveRun): Promise<void>
  /** Where machines are sent, once `open` (and, for a machine, the first stage) ran. */
  endpoint(record: TransferRecord): ServerEndpointTarget & {
    manifestDigest?: string
    minDaemonWireVersion?: number
  }
  /** `final-stage`/`final-validate`: the copy under the fence. */
  finalStage(run: MoveRun): Promise<void>
  finalValidate(run: MoveRun): Promise<void>
  /** `promote`: the commit. A throw is an unknown answer: the move is commit-uncertain. */
  promote(run: MoveRun): Promise<PromoteOutcome>
  /** After a lost commit answer: what the target holds now. */
  inspect(record: TransferRecord): Promise<InspectOutcome>
  /** Bounded cleanup after the commit; an answer left pending is reported, never fatal. */
  acknowledge(record: TransferRecord): Promise<{ result: 'pending'; detail: string } | undefined>
  /** Remove everything staged at the target. Throws when it cannot confirm. */
  abort(record: TransferRecord, reason: string): Promise<void>
  /** How the source retires after the commit. */
  retirement(record: TransferRecord): SourceRetirement
  /** The machine to leave out of the endpoint handoff (it is the target). */
  readonly handoffExcludes: MachineId | undefined
}
