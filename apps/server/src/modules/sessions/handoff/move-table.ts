/**
 * THE STEPS OF MOVING A SESSION, AS TABLES (POD-8072). Pure functions: no store, no clock. The
 * end handlers of `move.ts` read the facts, ask these tables what follows, and write it.
 *
 * - {@link decideEnd}: a leg ended. Total over step × round × leg × end state × `handedOver` ×
 *   the named reasons × the facts the deciding transaction read (a result that reads, an empty
 *   round-2 agreement, the accountable member's access). `move-table.test.ts` enumerates it.
 * - {@link afterRefused}: a next command the transition asked for was refused at creation.
 * - {@link afterRunRefused}: the run an END creates was refused.
 * - {@link decideCancel}: a person's cancel (the cancel writes first, then cancels).
 *
 * | Step (open leg)     | End of the open leg                                  | Next                                    |
 * |---------------------|------------------------------------------------------|-----------------------------------------|
 * | `cloning` (clone)   | succeeded                                            | `preparing` r1: prepare r1 on the target|
 * |                     | anything else                                        | END `failed` `clone-failed`             |
 * | `preparing` r       | succeeded, round 2 with no commit in common          | END `failed` `no-common-base`           |
 * |                     | succeeded                                            | `exporting` r: export r on the source   |
 * |                     | anything else                                        | END `failed` `prepare-<state>`          |
 * | `exporting` r       | succeeded, its package stored                        | `importing`: import on the target       |
 * |                     | failed `no-common-base`, round 1                     | `preparing` r2 with the source's tips   |
 * |                     | failed `no-common-base`, round 2                     | END `failed` `no-common-base`           |
 * |                     | failed `retirement-unconfirmed`                      | END `failed`, that reason, no run       |
 * |                     | not handed over                                      | END `failed` `export-<state>`           |
 * |                     | handed over: anything else                           | `aborting`: abort on the source         |
 * | `importing`         | succeeded, the member may still use both machines    | `committing-source`: commit on source   |
 * |                     | succeeded, access lost                               | `aborting`: both sides                  |
 * |                     | not handed over                                      | `aborting`: the source                  |
 * |                     | handed over: anything else                           | `aborting`: both sides                  |
 * | `committing-source` | any end                                              | `committing-target` (`source-commit-…`) |
 * | `committing-target` | succeeded                                            | END `done` with the re-home             |
 * |                     | `machine-deleted`                                    | END `failed` `target-gone`              |
 * |                     | anything else                                        | END `target-kept` (`adopt_move_id`)     |
 * | `aborting`          | the source's abort succeeded                         | END `rolled-back` with the rollback run |
 * |                     | the source's abort: anything else                    | END `rolled-back` `source-abort-<state>`|
 * |                     | the target's abort, any end                          | recorded in `target_abort`              |
 *
 * An end of a leg that is not the open one, or of a move that ended, is LATE: it changes nothing
 * but its own files, except an abort's result, which is recorded while that side's abort is
 * `open` (the one case recorded after the END).
 */
import type { MachineCommandState } from '@podium/protocol/daemon'
import type {
  MachineMoveRow,
  MoveAbortState,
  MoveOutcome,
  MoveStep,
} from '../../../store/machine-moves'

/** The legs of a move: its machine commands, and the clone before them. */
export const MOVE_LEGS = [
  'clone',
  'prepare',
  'export',
  'import',
  'commit-source',
  'commit-target',
  'abort-source',
  'abort-target',
] as const
export type MoveLeg = (typeof MOVE_LEGS)[number]

/** The legs the server creates (the clone is POD-8115's, created by the opening). */
export type CreatedLeg = Exclude<MoveLeg, 'clone'>

export type MoveSide = 'source' | 'target'

/** A leg to create, with its round where it has one. */
export type LegToCreate =
  | { readonly leg: 'prepare' | 'export'; readonly round: 1 | 2 }
  | { readonly leg: Exclude<CreatedLeg, 'prepare' | 'export'> }

/** The states a command ends in. */
export const ENDED_STATES = [
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'expired',
  'unknown',
] as const satisfies readonly MachineCommandState[]
export type EndedState = (typeof ENDED_STATES)[number]

/** What the deciding transaction read about one ended leg. */
export interface LegEnd {
  readonly leg: MoveLeg
  /** The leg's round (prepare and export); 1 for the others. */
  readonly round: 1 | 2
  readonly state: EndedState
  /** The command reached its machine (`sent_at`, POD-8060); never inferred from the reason. */
  readonly handedOver: boolean
  readonly reason: string | null
  /** Succeeded with a result that reads (and, for the export, its package stored whole). */
  readonly resultReads: boolean
  /** A round-2 prepare that succeeded with no commit in common. */
  readonly emptyHave: boolean
  /** An import that succeeded: the accountable member may still use both machines. */
  readonly accessHeld: boolean
}

/** What follows the END, in the same transaction. */
export type EndThen =
  /** Nothing more: the session stays where it is. */
  | 'none'
  /** The re-home and the target's launch run (`adopt:<move>:target-launch`). */
  | 'rehome'
  /** The session row moves to the target with `adopt_move_id`; no run. */
  | 'keep-target'
  /** The source's rollback run (`adopt:<move>:source-rollback-launch`). */
  | 'rollback-run'

/** What one end, refusal or cancel does to the move. */
export type MoveTransition =
  /** A late end: nothing but the command's own files. */
  | { readonly kind: 'late' }
  /** An abort's result, recorded; the step stays. */
  | { readonly kind: 'record'; readonly side: MoveSide; readonly abort: MoveAbortState }
  /** The move goes on: a new step, the legs it creates, and a reason worth keeping. */
  | {
      readonly kind: 'step'
      readonly step: MoveStep
      readonly round: 1 | 2
      readonly create: readonly LegToCreate[]
      readonly reason: string | null
      readonly sourceAbort: MoveAbortState | null
      readonly targetAbort: MoveAbortState | null
    }
  /** The move ends. */
  | {
      readonly kind: 'end'
      readonly outcome: MoveOutcome
      readonly reason: string | null
      readonly after: EndThen
      readonly create: readonly LegToCreate[]
      readonly sourceAbort: MoveAbortState | null
      readonly targetAbort: MoveAbortState | null
    }

/** The facts of the move a table reads. */
export type MoveFacts = Pick<
  MachineMoveRow,
  'step' | 'round' | 'outcome' | 'reason' | 'sourceAbort' | 'targetAbort'
>

/** The daemon's reasons that a person can act on: a move's reason names them. */
const NAMED_REASONS: ReadonlySet<string> = new Set([
  'machine-deleted',
  'disk-full',
  'missing-repository',
])

/** How an end that is not a success is named in a reason: a named one, or its state. */
export const endWord = (end: Pick<LegEnd, 'state' | 'reason'>): string =>
  end.reason !== null && NAMED_REASONS.has(end.reason) ? end.reason : end.state

const step = (
  move: MoveFacts,
  next: MoveStep,
  create: readonly LegToCreate[],
  opts: { round?: 1 | 2; reason?: string | null } = {},
): Extract<MoveTransition, { kind: 'step' }> => ({
  kind: 'step',
  step: next,
  round: opts.round ?? move.round,
  create,
  reason: opts.reason === undefined ? move.reason : opts.reason,
  sourceAbort: create.some((leg) => leg.leg === 'abort-source') ? 'open' : move.sourceAbort,
  targetAbort: create.some((leg) => leg.leg === 'abort-target') ? 'open' : move.targetAbort,
})

const end = (
  move: MoveFacts,
  outcome: MoveOutcome,
  reason: string | null,
  after: EndThen = 'none',
  abort: { side: MoveSide; abort: MoveAbortState } | undefined = undefined,
): Extract<MoveTransition, { kind: 'end' }> => ({
  kind: 'end',
  outcome,
  reason,
  after,
  create: [],
  sourceAbort: abort?.side === 'source' ? abort.abort : move.sourceAbort,
  targetAbort: abort?.side === 'target' ? abort.abort : move.targetAbort,
})

const ABORT_SOURCE: LegToCreate = { leg: 'abort-source' }
const ABORT_BOTH: readonly LegToCreate[] = [{ leg: 'abort-source' }, { leg: 'abort-target' }]

/** Whether `ended` is the leg the move waits on now. */
export function isOpenLeg(move: MoveFacts, ended: Pick<LegEnd, 'leg' | 'round'>): boolean {
  if (move.outcome !== null) return false
  switch (move.step) {
    case 'cloning':
      return ended.leg === 'clone'
    case 'preparing':
      return ended.leg === 'prepare' && ended.round === move.round
    case 'exporting':
      return ended.leg === 'export' && ended.round === move.round
    case 'importing':
      return ended.leg === 'import'
    case 'committing-source':
      return ended.leg === 'commit-source'
    case 'committing-target':
      return ended.leg === 'commit-target'
    case 'aborting':
      return (
        (ended.leg === 'abort-source' && move.sourceAbort === 'open') ||
        (ended.leg === 'abort-target' && move.targetAbort === 'open')
      )
  }
}

/** A LEG ENDED: what follows, from the move as the deciding transaction read it. */
export function decideEnd(move: MoveFacts, ended: LegEnd): MoveTransition {
  const ok = ended.state === 'succeeded' && ended.resultReads
  // An abort's result is recorded while its side waits on it, the move open or ended.
  if (ended.leg === 'abort-source' || ended.leg === 'abort-target') {
    const side: MoveSide = ended.leg === 'abort-source' ? 'source' : 'target'
    const waiting = side === 'source' ? move.sourceAbort : move.targetAbort
    if (waiting !== 'open') return { kind: 'late' }
    const abort: MoveAbortState = ended.state === 'succeeded' ? 'ended' : 'failed'
    if (side === 'target' || move.outcome !== null || move.step !== 'aborting') {
      return { kind: 'record', side, abort }
    }
    return ended.state === 'succeeded'
      ? end(move, 'rolled-back', move.reason, 'rollback-run', { side, abort })
      : end(move, 'rolled-back', `source-abort-${endWord(ended)}`, 'none', { side, abort })
  }
  if (!isOpenLeg(move, ended)) return { kind: 'late' }
  switch (move.step) {
    case 'cloning':
      return ok
        ? step(move, 'preparing', [{ leg: 'prepare', round: 1 }], { round: 1 })
        : end(move, 'failed', ended.reason === 'disk-full' ? 'clone-disk-full' : 'clone-failed')
    case 'preparing':
      if (!ok) return end(move, 'failed', `prepare-${endWord(ended)}`)
      if (move.round === 2 && ended.emptyHave) return end(move, 'failed', 'no-common-base')
      return step(move, 'exporting', [{ leg: 'export', round: move.round }])
    case 'exporting':
      if (ok) return step(move, 'importing', [{ leg: 'import' }])
      if (ended.state === 'failed' && ended.reason === 'no-common-base') {
        // Answered before anything was stopped or claimed.
        return move.round === 1
          ? step(move, 'preparing', [{ leg: 'prepare', round: 2 }], { round: 2 })
          : end(move, 'failed', 'no-common-base')
      }
      if (ended.state === 'failed' && ended.reason === 'retirement-unconfirmed') {
        // A second process must not start while the first owner's end is unknown: no run.
        return end(move, 'failed', 'retirement-unconfirmed')
      }
      if (
        ended.state === 'failed' &&
        ended.handedOver &&
        (ended.reason === 'missing-transcript' || ended.reason === 'package-too-large')
      ) {
        return step(move, 'aborting', [ABORT_SOURCE], { reason: `export-${ended.reason}` })
      }
      // A success reached its machine; any other end that did not was never stopped or claimed.
      if (ended.state !== 'succeeded' && !ended.handedOver) {
        return end(move, 'failed', `export-${endWord(ended)}`)
      }
      return step(move, 'aborting', [ABORT_SOURCE], { reason: `export-${endWord(ended)}` })
    case 'importing':
      if (ok) {
        return ended.accessHeld
          ? step(move, 'committing-source', [{ leg: 'commit-source' }])
          : step(move, 'aborting', ABORT_BOTH, { reason: 'access-ended' })
      }
      if (ended.state !== 'succeeded' && !ended.handedOver) {
        return step(move, 'aborting', [ABORT_SOURCE], { reason: `import-${endWord(ended)}` })
      }
      return step(move, 'aborting', ABORT_BOTH, {
        reason: `import-${ended.state === 'succeeded' ? 'unreadable' : endWord(ended)}`,
      })
    case 'committing-source':
      // The point of no return is behind: the target wins whatever the source answered.
      return step(move, 'committing-target', [{ leg: 'commit-target' }], {
        reason: ended.state === 'succeeded' ? move.reason : `source-commit-${endWord(ended)}`,
      })
    case 'committing-target':
      if (ended.state === 'succeeded') return end(move, 'done', move.reason, 'rehome')
      if (ended.reason === 'machine-deleted') return end(move, 'failed', 'target-gone')
      return end(move, 'target-kept', `target-commit-${endWord(ended)}`, 'keep-target')
    case 'aborting':
      // Only the abort legs are open while aborting (above).
      return { kind: 'late' }
  }
}

/**
 * A NEXT COMMAND WAS REFUSED at creation (`MachineCommandRefusedError`): what the transition that
 * asked for it becomes. An abort refused is that side's abort `failed`; a refused commit on the
 * target keeps the session there.
 */
export function afterRefused(
  transition: MoveTransition,
  leg: LegToCreate,
  move: MoveFacts,
): MoveTransition {
  if (transition.kind !== 'step' && transition.kind !== 'end') return transition
  const rest = transition.create.filter((other) => other !== leg)
  const base: MoveFacts = {
    ...move,
    reason: transition.reason,
    sourceAbort: transition.sourceAbort,
    targetAbort: transition.targetAbort,
    round: transition.kind === 'step' ? transition.round : move.round,
  }
  switch (leg.leg) {
    case 'prepare':
    case 'export':
      // Nothing was stopped or claimed yet.
      return end(base, 'failed', `${leg.leg}-refused`)
    case 'import':
      return step(base, 'aborting', [ABORT_SOURCE], { reason: 'import-refused' })
    case 'commit-source':
      return step(base, 'committing-target', [{ leg: 'commit-target' }], {
        reason: 'source-commit-refused',
      })
    case 'commit-target':
      return end(base, 'target-kept', 'target-commit-refused', 'keep-target')
    case 'abort-source':
      // The source holds a claim nobody can undo now: the session stays parked there.
      return transition.kind === 'end'
        ? { ...transition, create: rest, sourceAbort: 'failed' }
        : {
            ...end(base, 'rolled-back', 'source-abort-refused', 'none', {
              side: 'source',
              abort: 'failed',
            }),
            create: rest,
          }
    case 'abort-target':
      return { ...transition, create: rest, targetAbort: 'failed' }
  }
}

/**
 * THE RUN AN END CREATES WAS REFUSED: the rollback's (`machine-unknown`: the source is gone) or
 * the target's launch (the session stays on the target, kept for a resume there).
 */
export function afterRunRefused(
  transition: Extract<MoveTransition, { kind: 'end' }>,
  refusal: string,
): Extract<MoveTransition, { kind: 'end' }> {
  switch (transition.after) {
    case 'rollback-run':
      return { ...transition, reason: 'source-gone', after: 'none' }
    case 'rehome':
      return { ...transition, outcome: 'target-kept', reason: `run-refused:${refusal}` }
    default:
      return transition
  }
}

/** What a person's cancel does, by step; `handedOver` is the open leg's. */
export type CancelDecision =
  /** END `cancelled`, then cancel the open leg (definite: it never reached its machine). */
  | { readonly kind: 'end-then-cancel'; readonly transition: MoveTransition }
  /** The move goes on as `transition` says; nothing is cancelled. */
  | { readonly kind: 'go-on'; readonly transition: MoveTransition }
  | { readonly kind: 'refused'; readonly refusal: 'nothing-to-cancel' }

/** A PERSON'S CANCEL. The caller writes the transition FIRST, then cancels the open leg. */
export function decideCancel(move: MoveFacts, openLegHandedOver: boolean): CancelDecision {
  if (move.outcome !== null) return { kind: 'refused', refusal: 'nothing-to-cancel' }
  switch (move.step) {
    case 'cloning':
    case 'preparing':
      return { kind: 'end-then-cancel', transition: end(move, 'cancelled', 'cancelled') }
    case 'exporting':
      return openLegHandedOver
        ? {
            // Queued behind the export in the session's partition: it runs when the source is back.
            kind: 'go-on',
            transition: step(move, 'aborting', [ABORT_SOURCE], { reason: 'cancelled' }),
          }
        : { kind: 'end-then-cancel', transition: end(move, 'cancelled', 'cancelled') }
    case 'importing':
      // No claim is final before a commit: the server decides alone, and the source resumes when
      // ITS abort ended; the target's abort queues behind the import.
      return {
        kind: 'go-on',
        transition: step(move, 'aborting', ABORT_BOTH, { reason: 'cancelled' }),
      }
    case 'committing-source':
      // The target wins: its commit goes now; the source's stays open and runs when it connects.
      return {
        kind: 'go-on',
        transition: step(move, 'committing-target', [{ leg: 'commit-target' }], {
          reason: 'cancelled-after-claim',
        }),
      }
    case 'committing-target':
    case 'aborting':
      return { kind: 'refused', refusal: 'nothing-to-cancel' }
  }
}

/** The leg a move waits on in its step, for a cancel and for the record's text. */
export function openLegsOf(move: MoveFacts): readonly LegToCreate[] | 'clone' {
  switch (move.step) {
    case 'cloning':
      return 'clone'
    case 'preparing':
      return [{ leg: 'prepare', round: move.round }]
    case 'exporting':
      return [{ leg: 'export', round: move.round }]
    case 'importing':
      return [{ leg: 'import' }]
    case 'committing-source':
      return [{ leg: 'commit-source' }]
    case 'committing-target':
      return [{ leg: 'commit-target' }]
    case 'aborting':
      return [
        ...(move.sourceAbort === 'open' ? [ABORT_SOURCE] : []),
        ...(move.targetAbort === 'open' ? [{ leg: 'abort-target' } as const] : []),
      ]
  }
}

/** The machine a leg runs on. */
export const sideOfLeg = (leg: CreatedLeg | 'clone'): MoveSide =>
  leg === 'export' || leg === 'commit-source' || leg === 'abort-source' ? 'source' : 'target'
