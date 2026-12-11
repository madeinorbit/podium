/**
 * THE STEPS TABLE OF A MOVE, OVER ITS WHOLE DOMAIN (POD-8072 build step 3).
 *
 * Every move state (step × round × outcome × each side's abort) meets every end of every leg
 * (state × handed over × the named reasons × the facts read with a success). Each end of the leg
 * the move waits on is looked up in {@link EXPECTED}, written from the brief's table row by row:
 * a combination with no row fails, so a new step, leg or reason cannot go undecided. Every other
 * end must be late or an abort's recorded result. The cancel table and the refusals are
 * enumerated the same way.
 */
import { describe, expect, it } from 'vitest'
import type { MoveAbortState, MoveOutcome, MoveStep } from '../../../store/machine-moves'
import { MOVE_OUTCOMES, MOVE_STEPS } from '../../../store/machine-moves'
import {
  afterRefused,
  afterRunRefused,
  decideCancel,
  decideEnd,
  ENDED_STATES,
  isOpenLeg,
  type LegEnd,
  type LegToCreate,
  type MoveFacts,
  type MoveLeg,
  type MoveTransition,
  openLegsOf,
} from './move-table'

const ABORTS: readonly (MoveAbortState | null)[] = [null, 'open', 'ended', 'failed']
const REASONS = [
  null,
  'no-common-base',
  'retirement-unconfirmed',
  'machine-deleted',
  'access-ended',
  'timed-out',
] as const
const LEGS: readonly { leg: MoveLeg; round: 1 | 2 }[] = [
  { leg: 'clone', round: 1 },
  { leg: 'prepare', round: 1 },
  { leg: 'prepare', round: 2 },
  { leg: 'export', round: 1 },
  { leg: 'export', round: 2 },
  { leg: 'import', round: 1 },
  { leg: 'commit-source', round: 1 },
  { leg: 'commit-target', round: 1 },
  { leg: 'abort-source', round: 1 },
  { leg: 'abort-target', round: 1 },
]

/** Every move state, the impossible ones included: the table must answer them all. */
function* moves(): Generator<MoveFacts> {
  for (const step of MOVE_STEPS)
    for (const round of [1, 2] as const)
      for (const outcome of [null, ...MOVE_OUTCOMES] as const)
        for (const sourceAbort of ABORTS)
          for (const targetAbort of ABORTS)
            yield { step, round, outcome, reason: null, sourceAbort, targetAbort }
}

/**
 * Every end of one leg as `legEndOf` can read it: a success with each combination of the facts
 * read with it, and every other state, handed over or not, with each named reason.
 */
function* ends(leg: MoveLeg, round: 1 | 2): Generator<LegEnd> {
  for (const handedOver of [true, false]) {
    for (const resultReads of [true, false])
      for (const emptyHave of [true, false])
        for (const accessHeld of [true, false])
          yield {
            leg,
            round,
            state: 'succeeded',
            handedOver,
            reason: null,
            resultReads,
            emptyHave,
            accessHeld,
          }
    for (const state of ENDED_STATES.filter((s) => s !== 'succeeded'))
      for (const reason of REASONS)
        yield {
          leg,
          round,
          state,
          handedOver,
          reason,
          resultReads: false,
          emptyHave: false,
          accessHeld: false,
        }
  }
}

/** The brief's row an end belongs to. */
function group(end: LegEnd): string {
  if (end.state === 'succeeded') {
    if (!end.resultReads) return 'unreadable'
    if (end.leg === 'prepare' && end.round === 2 && end.emptyHave) return 'ok-empty'
    if (end.leg === 'import' && !end.accessHeld) return 'ok-no-access'
    return 'ok'
  }
  const named =
    end.reason === 'no-common-base' ||
    end.reason === 'retirement-unconfirmed' ||
    end.reason === 'machine-deleted'
      ? end.reason
      : 'other'
  // Only a FAILED export carries the export's named reasons; anything else with that text is
  // `other`.
  const reasonCounts = named === 'machine-deleted' || (end.state === 'failed' && named !== 'other')
  return `${end.handedOver ? 'handed' : 'unhanded'}:${reasonCounts ? named : 'other'}`
}

const legsText = (legs: readonly LegToCreate[]): string =>
  legs.map((leg) => ('round' in leg ? `${leg.leg}${leg.round}` : leg.leg)).join('+')

/** A transition, shortly: what the brief's table says, without the reason's text. */
function summary(transition: MoveTransition): string {
  switch (transition.kind) {
    case 'late':
      return 'late'
    case 'record':
      return `record:${transition.side}:${transition.abort}`
    case 'step':
      return `step:${transition.step}:r${transition.round}:${legsText(transition.create)}`
    case 'end':
      return `end:${transition.outcome}:${transition.after}`
  }
}

// Shorthands for the rows.
const FAILED = 'end:failed:none'
const PREPARE2 = 'step:preparing:r2:prepare2'
const ABORT_SOURCE = 'step:aborting:r{r}:abort-source'
const ABORT_BOTH = 'step:aborting:r{r}:abort-source+abort-target'
const ALL_GROUPS = [
  'ok',
  'ok-empty',
  'ok-no-access',
  'unreadable',
  'handed:no-common-base',
  'handed:retirement-unconfirmed',
  'handed:machine-deleted',
  'handed:other',
  'unhanded:no-common-base',
  'unhanded:retirement-unconfirmed',
  'unhanded:machine-deleted',
  'unhanded:other',
]

/** One row of the brief's table: the open leg's end group → what follows. `*`: every other. */
type Row = Record<string, string>

/** THE BRIEF'S TABLE, keyed `<step>:r<round>:<leg>`. Written from the design, not the code. */
const EXPECTED: Record<string, Row> = {
  // cloning: succeeded → preparing round 1; anything else → END failed.
  'cloning:r1:clone': { ok: 'step:preparing:r1:prepare1', '*': FAILED },
  'cloning:r2:clone': { ok: 'step:preparing:r1:prepare1', '*': FAILED },
  // preparing: succeeded → exporting with the agreement; an empty round 2 is final.
  'preparing:r1:prepare': { ok: 'step:exporting:r1:export1', '*': FAILED },
  'preparing:r2:prepare': {
    ok: 'step:exporting:r2:export2',
    'ok-empty': FAILED,
    '*': FAILED,
  },
  // exporting.
  'exporting:r1:export': {
    ok: 'step:importing:r1:import',
    'handed:no-common-base': PREPARE2,
    'unhanded:no-common-base': PREPARE2,
    'handed:retirement-unconfirmed': FAILED,
    'unhanded:retirement-unconfirmed': FAILED,
    'unhanded:machine-deleted': FAILED,
    'unhanded:other': FAILED,
    unreadable: ABORT_SOURCE,
    'handed:machine-deleted': ABORT_SOURCE,
    'handed:other': ABORT_SOURCE,
  },
  'exporting:r2:export': {
    ok: 'step:importing:r2:import',
    'handed:no-common-base': FAILED,
    'unhanded:no-common-base': FAILED,
    'handed:retirement-unconfirmed': FAILED,
    'unhanded:retirement-unconfirmed': FAILED,
    'unhanded:machine-deleted': FAILED,
    'unhanded:other': FAILED,
    unreadable: ABORT_SOURCE,
    'handed:machine-deleted': ABORT_SOURCE,
    'handed:other': ABORT_SOURCE,
  },
  // importing: the point of no return is the source's commit.
  'importing:r{r}:import': {
    ok: 'step:committing-source:r{r}:commit-source',
    'ok-no-access': ABORT_BOTH,
    unreadable: ABORT_BOTH,
    'handed:no-common-base': ABORT_BOTH,
    'handed:retirement-unconfirmed': ABORT_BOTH,
    'handed:machine-deleted': ABORT_BOTH,
    'handed:other': ABORT_BOTH,
    'unhanded:no-common-base': ABORT_SOURCE,
    'unhanded:retirement-unconfirmed': ABORT_SOURCE,
    'unhanded:machine-deleted': ABORT_SOURCE,
    'unhanded:other': ABORT_SOURCE,
  },
  // committing-source: any end goes on to the target's commit.
  'committing-source:r{r}:commit-source': { '*': 'step:committing-target:r{r}:commit-target' },
  // committing-target: done with the re-home; machine-deleted is target-gone; else target-kept.
  'committing-target:r{r}:commit-target': {
    ok: 'end:done:rehome',
    unreadable: 'end:done:rehome',
    'handed:machine-deleted': FAILED,
    'unhanded:machine-deleted': FAILED,
    '*': 'end:target-kept:keep-target',
  },
  // aborting: the source's abort decides; the target's is only recorded.
  'aborting:r{r}:abort-source': {
    ok: 'end:rolled-back:rollback-run',
    unreadable: 'end:rolled-back:rollback-run',
    '*': 'end:rolled-back:none',
  },
  'aborting:r{r}:abort-target': {
    ok: 'record:target:ended',
    unreadable: 'record:target:ended',
    '*': 'record:target:failed',
  },
}

function expectedOf(move: MoveFacts, end: LegEnd): string | undefined {
  const exact = `${move.step}:r${move.round}:${end.leg}`
  const any = `${move.step}:r{r}:${end.leg}`
  const row = EXPECTED[exact] ?? EXPECTED[any]
  if (!row) return undefined
  const cell = row[group(end)] ?? row['*']
  return cell?.replaceAll('{r}', String(move.round))
}

describe('the steps table (advanceMove)', () => {
  it('answers every end of the open leg as the brief says, and fails on a missing row', () => {
    const missing = new Set<string>()
    const wrong: string[] = []
    let open = 0
    for (const move of moves()) {
      if (move.outcome !== null) continue
      for (const { leg, round } of LEGS) {
        for (const end of ends(leg, round)) {
          if (!isOpenLeg(move, end)) continue
          open++
          const want = expectedOf(move, end)
          if (want === undefined) {
            missing.add(`${move.step}:r${move.round}:${leg}:${group(end)}`)
            continue
          }
          const got = summary(decideEnd(move, end))
          if (got !== want && wrong.length < 20) {
            wrong.push(
              `${move.step} r${move.round} ${leg} ${group(end)} ${end.state}: ${got} != ${want}`,
            )
          }
        }
      }
    }
    expect([...missing]).toEqual([])
    expect(wrong).toEqual([])
    // A canary: the walk met the open legs at all (every step, both rounds).
    expect(open).toBeGreaterThan(1000)
  })

  it('has a row for every group of every open leg', () => {
    for (const [key, row] of Object.entries(EXPECTED)) {
      if (row['*']) continue
      for (const name of ALL_GROUPS) {
        const relevant =
          (name === 'ok-empty' && !key.startsWith('preparing:r2')) ||
          (name === 'ok-no-access' && !key.startsWith('importing'))
        if (relevant) continue
        expect(row[name], `${key} ${name}`).toBeDefined()
      }
    }
  })

  it('a late end changes nothing; an abort result is recorded while its side waits on it', () => {
    for (const move of moves()) {
      for (const { leg, round } of LEGS) {
        for (const end of ends(leg, round)) {
          const got = decideEnd(move, end)
          const abortSide =
            leg === 'abort-source' ? 'source' : leg === 'abort-target' ? 'target' : undefined
          const waiting =
            abortSide === 'source'
              ? move.sourceAbort === 'open'
              : abortSide === 'target'
                ? move.targetAbort === 'open'
                : false
          if (abortSide && waiting) {
            const deciding =
              abortSide === 'source' && move.outcome === null && move.step === 'aborting'
            if (deciding) expect(got.kind).toBe('end')
            else
              expect(got).toEqual({
                kind: 'record',
                side: abortSide,
                abort: end.state === 'succeeded' ? 'ended' : 'failed',
              })
            continue
          }
          if (move.outcome !== null || !isOpenLeg(move, end)) expect(got).toEqual({ kind: 'late' })
        }
      }
    }
  })

  it('every step creates exactly the legs its next step waits on', () => {
    for (const move of moves()) {
      if (move.outcome !== null) continue
      // Before `aborting` no side has an abort: other abort states are not a real move.
      if (move.step !== 'aborting' && (move.sourceAbort !== null || move.targetAbort !== null))
        continue
      for (const { leg, round } of LEGS) {
        for (const end of ends(leg, round)) {
          const got = decideEnd(move, end)
          if (got.kind !== 'step') continue
          const next: MoveFacts = {
            step: got.step,
            round: got.round,
            outcome: null,
            reason: got.reason,
            sourceAbort: got.sourceAbort,
            targetAbort: got.targetAbort,
          }
          expect(openLegsOf(next)).toEqual(got.create)
          expect(got.create.length).toBeGreaterThan(0)
        }
      }
    }
  })

  it('past the point of no return the source never runs the session again', () => {
    for (const move of moves()) {
      if (move.outcome !== null) continue
      if (move.step !== 'committing-source' && move.step !== 'committing-target') continue
      for (const { leg, round } of LEGS)
        for (const end of ends(leg, round)) {
          const got = decideEnd(move, end)
          if (got.kind === 'end') expect(got.after).not.toBe('rollback-run')
          if (got.kind === 'step') expect(got.step).not.toBe('aborting')
        }
    }
  })

  it('names its reasons: retirement, no common base, the target gone, the source abort', () => {
    const at = (step: MoveStep, round: 1 | 2 = 1): MoveFacts => ({
      step,
      round,
      outcome: null,
      reason: null,
      sourceAbort: step === 'aborting' ? 'open' : null,
      targetAbort: null,
    })
    const failed = (leg: MoveLeg, reason: string, handedOver = true, round: 1 | 2 = 1): LegEnd => ({
      leg,
      round,
      state: 'failed',
      handedOver,
      reason,
      resultReads: false,
      emptyHave: false,
      accessHeld: false,
    })
    expect(decideEnd(at('exporting'), failed('export', 'retirement-unconfirmed'))).toMatchObject({
      kind: 'end',
      reason: 'retirement-unconfirmed',
      after: 'none',
    })
    expect(
      decideEnd(at('exporting', 2), failed('export', 'no-common-base', true, 2)),
    ).toMatchObject({
      kind: 'end',
      reason: 'no-common-base',
    })
    expect(
      decideEnd(at('committing-target'), failed('commit-target', 'machine-deleted')),
    ).toMatchObject({
      kind: 'end',
      reason: 'target-gone',
    })
    expect(
      decideEnd(at('aborting'), { ...failed('abort-source', 'x'), state: 'unknown' }),
    ).toMatchObject({
      kind: 'end',
      outcome: 'rolled-back',
      reason: 'source-abort-unknown',
    })
    expect(decideEnd(at('committing-source'), failed('commit-source', 'x'))).toMatchObject({
      kind: 'step',
      reason: 'source-commit-failed',
    })
    expect(
      decideEnd(at('exporting'), { ...failed('export', 'x', false), state: 'expired' }),
    ).toMatchObject({ kind: 'end', outcome: 'failed', reason: 'export-expired' })
  })
})

describe('a refused next command', () => {
  /** Every transition the table and the cancel can ask to create legs for. */
  function* asking(): Generator<{ move: MoveFacts; transition: MoveTransition }> {
    for (const move of moves()) {
      if (move.outcome !== null) continue
      for (const { leg, round } of LEGS)
        for (const end of ends(leg, round)) {
          const transition = decideEnd(move, end)
          if ((transition.kind === 'step' || transition.kind === 'end') && transition.create.length)
            yield { move, transition }
        }
      for (const handed of [true, false]) {
        const cancel = decideCancel(move, handed)
        if (cancel.kind !== 'refused') yield { move, transition: cancel.transition }
      }
    }
  }

  const EXPECTED_REFUSAL: Record<string, (t: MoveTransition) => void> = {
    prepare: (t) => expect(summary(t)).toBe(FAILED),
    export: (t) => expect(summary(t)).toBe(FAILED),
    import: (t) => expect(summary(t)).toMatch(/^step:aborting:r[12]:abort-source$/),
    'commit-source': (t) =>
      expect(summary(t)).toMatch(/^step:committing-target:r[12]:commit-target$/),
    'commit-target': (t) => expect(summary(t)).toBe('end:target-kept:keep-target'),
    'abort-source': (t) => {
      expect(t.kind).toBe('end')
      if (t.kind === 'end') {
        expect(t.outcome).toBe('rolled-back')
        expect(t.after).toBe('none')
        expect(t.sourceAbort).toBe('failed')
      }
    },
    'abort-target': (t) => {
      expect(t.kind === 'step' || t.kind === 'end').toBe(true)
      if (t.kind === 'step' || t.kind === 'end') expect(t.targetAbort).toBe('failed')
    },
  }

  it('every refusal of every leg any transition creates has an answer, and drops that leg', () => {
    let seen = 0
    for (const { move, transition } of asking()) {
      if (transition.kind !== 'step' && transition.kind !== 'end') continue
      for (const leg of transition.create) {
        const after = afterRefused(transition, leg, move)
        const check = EXPECTED_REFUSAL[leg.leg]
        expect(check, leg.leg).toBeDefined()
        check!(after)
        if (after.kind === 'step' || after.kind === 'end') expect(after.create).not.toContain(leg)
        seen++
      }
    }
    expect(seen).toBeGreaterThan(100)
  })

  it('a refused run: the rollback names the source gone, the launch keeps the target', () => {
    const end = (after: 'rollback-run' | 'rehome', outcome: MoveOutcome) =>
      ({
        kind: 'end',
        outcome,
        reason: null,
        after,
        create: [],
        sourceAbort: null,
        targetAbort: null,
      }) as const
    expect(afterRunRefused(end('rollback-run', 'rolled-back'), 'machine-unknown')).toMatchObject({
      outcome: 'rolled-back',
      reason: 'source-gone',
      after: 'none',
    })
    expect(afterRunRefused(end('rehome', 'done'), 'machine-backlog-full')).toMatchObject({
      outcome: 'target-kept',
      reason: 'run-refused:machine-backlog-full',
    })
  })
})

describe("a person's cancel", () => {
  const EXPECTED_CANCEL: Record<MoveStep, (handed: boolean) => string> = {
    cloning: () => 'end-then-cancel:end:cancelled:none',
    preparing: () => 'end-then-cancel:end:cancelled:none',
    exporting: (handed) =>
      handed ? 'go-on:step:aborting:r{r}:abort-source' : 'end-then-cancel:end:cancelled:none',
    importing: () => 'go-on:step:aborting:r{r}:abort-source+abort-target',
    'committing-source': () => 'go-on:step:committing-target:r{r}:commit-target',
    'committing-target': () => 'refused:nothing-to-cancel',
    aborting: () => 'refused:nothing-to-cancel',
  }

  it('does what the cancel table says in every step, and refuses an ended move', () => {
    for (const move of moves())
      for (const handed of [true, false]) {
        const got = decideCancel(move, handed)
        const text =
          got.kind === 'refused'
            ? `refused:${got.refusal}`
            : `${got.kind}:${summary(got.transition)}`
        const want =
          move.outcome !== null
            ? 'refused:nothing-to-cancel'
            : EXPECTED_CANCEL[move.step](handed).replaceAll('{r}', String(move.round))
        expect(text, `${move.step} r${move.round} ${move.outcome} handed=${handed}`).toBe(want)
      }
  })

  it('a cancel in preparing ends cancelled, not failed (acceptance 9a)', () => {
    const got = decideCancel(
      {
        step: 'preparing',
        round: 1,
        outcome: null,
        reason: null,
        sourceAbort: null,
        targetAbort: null,
      },
      false,
    )
    expect(got).toMatchObject({ kind: 'end-then-cancel', transition: { outcome: 'cancelled' } })
  })
})
