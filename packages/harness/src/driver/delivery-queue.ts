import { createLogger } from '@podium/logger'
import {
  type AgentRuntimeState,
  type HarnessRef,
  mergeHarnessRefs,
  type NotInConversationCause,
  type TranscriptItemRef,
} from '@podium/model'
import type { DeliveryFailureCause } from '@podium/protocol/daemon'
import type { AgentSessionHandle } from './driver.js'
import type { RuntimeEventBody } from './events.js'
import type { SendOptions, TurnInput, TurnReceipt } from './turns.js'

/**
 * Phases a row waits through with NO deadline: each ends on its own — a turn
 * finishes, a compaction completes, the human answers the question. The
 * message is durable on the server; the user sees it pending and can retract
 * it. Only the daemon decides when to type, so the queue waits for the turn
 * boundary however long that takes — except for a steer row into a program
 * that queues mid-turn input itself (POD-5855). Every other phase (`unknown`: no signal
 * at all; `errored` on a terminal driver; `ended`)
 * and a composer that never reports ready get the short
 * {@link STUCK_CEILING_MS}, so a row that cannot land is reported as
 * `agent not accepting input` rather than held forever. (A never-ready
 * composer reads `idle`, so it takes the short ceiling too.)
 *
 * The ceiling counts only a CONTINUOUS not-accepting stretch, never the time
 * since the row arrived (POD-4826): state readings are imperfect, so one
 * wrong reading after a long wait behind a busy turn must not fail the row.
 * Any reading of a live turn, or of an idle agent whose composer is ready,
 * ends the stretch.
 *
 * `errored` IS AT REST FOR A HEADLESS DRIVER (POD-7624). Nothing is typed into
 * a screen there: the next row opens a new turn through the program's own
 * protocol, which works after a failed turn exactly as after a finished one,
 * and that new turn is the only thing that ever leaves `errored`. Held back,
 * every row (a continue included) failed a minute later and the session was
 * stranded. A driver says so with `erroredTakesTurn`.
 *
 * A TERMINAL DRIVER DECIDES PER ROW (POD-9036). It reads `errored` off a
 * screen, and the CLI's prompt takes input again after a failed turn, so a
 * row whose sender means to answer the error is typed at once: an
 * auto-continue, and a person's own message. Every other sender (mail, the
 * steward, the system) keeps the short ceiling there. `erroredTakesTurn` is
 * then a predicate over the row's send options and the state read.
 */
const ENDS_ON_ITS_OWN: ReadonlySet<string> = new Set(['working', 'compacting', 'needs_user'])
const STUCK_CEILING_MS = 60_000
const log = createLogger('harness:delivery-queue')

/**
 * A ROW THAT FAILED BEFORE ANY BYTE WAS TYPED, AT THE STUCK CEILING (POD-9032). The server may
 * keep such a row and hand it over again later (mail written to wait), so a second hand-over
 * of the same row id is a new try, never a replay of that failure.
 */
const neverTypedForNoInput = (outcome: DeliveryOutcome | undefined): boolean =>
  outcome?.outcome === 'failed' && outcome.cause === 'not-accepting-input'
const EXACT_HISTORY_IDS: ReadonlySet<string> = new Set([
  'claude-uuid',
  'codex-client-message',
  'grok-prompt',
  'opencode-message',
  'opencode-part',
])

export type DeliveryOutcome = Extract<RuntimeEventBody, { t: 'delivery' }>

/** Whether an `errored` agent takes this row now: for every row, or decided per
 *  row from its send options and the state just read. */
export type ErroredTakesTurn =
  | boolean
  | ((options: SendOptions, state: AgentRuntimeState) => boolean)

/** The daemon's existing runtime-event journal, scoped to this session. A
 * retained stored record proves coverage of a row's first admission. A missing
 * record may predate this journal or mean it was lost, unless the server says
 * the row was first handed to this very journal ({@link DeliveryJournal.id}).
 * Outcomes are recorded before the event sink and pruned by the ordinary
 * server acknowledgement. */
export interface DeliveryJournal {
  /**
   * The identity of the store behind this journal (the daemon database's
   * `database_id`), when it has one. Every row any daemon on this store took
   * is recorded in it before the row is answered or typed, and a record goes
   * only after the server confirmed the row's final outcome. So a recovery
   * row the server first handed to THIS id, with no record here, never
   * reached a daemon (POD-7957).
   */
  readonly id?: string
  read(rowId: string): { typingStarted: boolean; outcome?: DeliveryOutcome } | undefined
  /** Record a fresh (never reserved before) row before admitting it to the queue. */
  store(rowId: string): void
  /** Must be durable before returning, before the driver's first byte. */
  start(rowId: string): void
  /** A driver refusal proved that this attempt wrote nothing. */
  clear(rowId: string): void
  record(outcome: DeliveryOutcome): void
  /**
   * The server will never hand this row over again (POD-9031: its issue ended, or it expired),
   * and has settled it from what {@link read} said: the record goes.
   */
  forget?(rowId: string): void
}

/** Disposable daemon delivery state. Admission belongs to the server; when to
 *  type, and in which order, belongs here [POD-4661].
 *
 *  ONE QUEUE, THREE DELIVERY MODES (POD-4795, POD-5855). Every durable row
 *  waits here under its row id; a row sent as `interrupt` or `steer` differs
 *  only in WHERE it waits and in what the drain does before typing it. An
 *  interrupt goes ahead of every row still waiting (after earlier interrupts),
 *  and when it reaches the head of a running turn the drain asks the driver to
 *  cut that turn, then types it at the boundary like any other row. A steer
 *  goes ahead of the rows waiting for the boundary (after interrupts and
 *  earlier steers), and when it reaches the head of a running turn it is
 *  handed to the driver at once if `steersBusyTurn` says the program takes
 *  input mid-turn into its own queue; otherwise it waits for the boundary like
 *  any row. The server never sends either around the queue, so dedupe by id,
 *  retraction and restart recovery are the same for every mode. */
export function withDeliveryQueue(
  handle: AgentSessionHandle,
  emit: (event: RuntimeEventBody) => void,
  ready: () => boolean = () => true,
  alive: () => boolean = () => true,
  journal?: DeliveryJournal,
  steersBusyTurn: () => boolean = () => false,
  erroredTakesTurn: ErroredTakesTurn = false,
  /** The driver's own readiness readings, logged when a row hits the stuck ceiling (POD-9032). */
  readiness?: () => Record<string, unknown>,
): AgentSessionHandle {
  const takesErroredTurn = (options: SendOptions, state: AgentRuntimeState): boolean =>
    typeof erroredTakesTurn === 'function' ? erroredTakesTurn(options, state) : erroredTakesTurn
  type Row = {
    input: TurnInput
    options: SendOptions
    abort: AbortController
    /** When the current continuous not-accepting stretch began; unset while
     *  the agent reads as busy or as ready to type. */
    stuckSince?: number
    /** Sent as `interrupt`: waits ahead of plain rows and cuts a running turn. */
    interrupt: boolean
    /** Sent as `steer`: waits ahead of plain rows and is typed into a running
     *  turn where the driver steers one. */
    steer: boolean
    /** The cut was asked for once; the row now waits for the boundary. */
    interruptRequested?: boolean
    /** Set the moment the driver is asked to type the row, cleared only by a
     *  refusal that proves nothing was typed. While set, a retract loses. */
    inFlight?: Promise<TurnReceipt>
    /** When the driver first refused the row as `not_running` while the
     *  session was still alive; unset by any other answer (POD-4839). */
    notRunningSince?: number
  }
  const rows = new Map<string, Row>()
  type Outcome = Extract<RuntimeEventBody, { t: 'delivery' }>
  const finished = new Map<string, Outcome>()
  const contradictionsReported = new Set<string>()
  // Terminal hooks may lend ids to a text match. Only the protocol drivers
  // bind these ids to their own history records; they all use family server.
  const isExactHistoryMatch = (
    item: TranscriptItemRef | undefined,
    refs: HarnessRef | undefined,
  ): boolean =>
    handle.binding?.family === 'server' &&
    !!item &&
    !!refs?.some((ref) => EXACT_HISTORY_IDS.has(ref.kind))

  function forwardContradiction(
    id: string,
    prior: Outcome,
    transcriptItem: TranscriptItemRef | undefined,
    harnessRef: HarnessRef | undefined,
  ): void {
    if (
      prior.outcome !== 'failed' ||
      prior.cause === 'unconfirmed' ||
      !isExactHistoryMatch(transcriptItem, harnessRef) ||
      contradictionsReported.has(id)
    )
      return
    contradictionsReported.add(id)
    // Report the observed history, preserving the final failed replay. The
    // server records the contradiction instead of changing its final status.
    emit({ t: 'delivery', rowId: id, outcome: 'delivered', transcriptItem, harnessRef })
  }
  /** Entries a driver named before its row settled (POD-4774). */
  const namedEarly = new Map<string, TranscriptItemRef>()
  /**
   * THE PROGRAM'S OWN IDS FOR A ROW NOT SETTLED YET (POD-4841): from its
   * receipt and from anything named beside its entry. They ride on the row's
   * outcome, whichever it is; learning one never moves the row.
   */
  const idsOf = new Map<string, HarnessRef>()
  function learn(id: string, harnessRef: HarnessRef | undefined): void {
    const merged = mergeHarnessRefs(idsOf.get(id), harnessRef)
    if (merged) idsOf.set(id, merged)
  }
  /**
   * TYPED, AND HELD BY THE PROGRAM WITHOUT A RECORD YET (POD-4849): rows whose
   * receipt said `held`, and how. Not delivered and not waiting: the next row
   * may be typed, a retract is too late, and the row settles on what the
   * driver says next — its entry, or, held in memory only, that it will not
   * be recorded. A durable hold (POD-4886) settles only on its entry; `watch`
   * ends the driver's renewed watch of one at teardown.
   */
  const held = new Map<string, { kind: 'memory' | 'durable'; watch?: AbortController }>()
  /**
   * THE SERVER HEARS THE HOLD (POD-4886): `accepted`, and how the program
   * holds it, with the program's ids known so far. Not a settlement — nothing
   * is recorded in `finished`, and the row's `delivered` or `failed` follows.
   * Whether the server can read it is the daemon link's to decide.
   */
  function hold(id: string, kind: 'memory' | 'durable'): void {
    held.set(id, { kind })
    const ids = idsOf.get(id)
    const event: Outcome = {
      t: 'delivery',
      rowId: id,
      outcome: 'accepted',
      held: kind,
      ...(ids ? { harnessRef: ids } : {}),
    }
    journal?.record(event)
    emit(event)
  }
  /** Rows the driver said it will not record before their receipt came back,
   *  and the program's proof of it when it had one (POD-4887). */
  const unrecordedEarly = new Map<string, { reason: string; proof?: NotInConversationCause }>()
  const send = handle.send.bind(handle)
  let draining = false
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
  function settle(
    id: string,
    outcome: 'delivered' | 'failed' | 'dropped',
    reason?: string,
    cause?: DeliveryFailureCause,
    transcriptItem?: TranscriptItemRef,
    harnessRef?: HarnessRef,
  ) {
    if (finished.has(id)) return
    if (outcome !== 'failed' || cause !== 'not-accepting-input') ceilingLogged.delete(id)
    const named = outcome === 'delivered' ? (transcriptItem ?? namedEarly.get(id)) : undefined
    const ids = mergeHarnessRefs(idsOf.get(id), harnessRef)
    namedEarly.delete(id)
    idsOf.delete(id)
    unrecordedEarly.delete(id)
    held.delete(id)
    const event: Outcome = {
      t: 'delivery',
      rowId: id,
      outcome,
      ...(reason ? { reason } : {}),
      ...(cause ? { cause } : {}),
      ...(named ? { transcriptItem: named } : {}),
      ...(ids ? { harnessRef: ids } : {}),
    }
    journal?.record(event)
    finished.set(id, event)
    rows.delete(id)
    emit(event)
  }
  /**
   * A DELIVERED ROW'S ENTRY, LEARNED LATE (POD-4774): a second `delivered`
   * outcome for the same id, now naming the entry. Forward-only like every
   * outcome — it never moves a row, only names the entry once — and the
   * `finished` replay carries it from here on.
   */
  function name(id: string, transcriptItem: TranscriptItemRef, harnessRef?: HarnessRef): void {
    if (held.has(id)) {
      // The record a held row waited for: this is its delivery.
      settle(id, 'delivered', undefined, undefined, transcriptItem, harnessRef)
      return
    }
    const prior = finished.get(id)
    if (!prior) {
      if (rows.has(id)) {
        namedEarly.set(id, transcriptItem)
        learn(id, harnessRef)
      }
      return
    }
    forwardContradiction(id, prior, transcriptItem, mergeHarnessRefs(prior.harnessRef, harnessRef))
    if (prior.outcome !== 'delivered' || prior.transcriptItem) return
    const ids = mergeHarnessRefs(prior.harnessRef, harnessRef)
    const event: Outcome = { ...prior, transcriptItem, ...(ids ? { harnessRef: ids } : {}) }
    journal?.record(event)
    finished.set(id, event)
    emit(event)
  }
  /**
   * A ROW THE PROGRAM WILL NOT RECORD (POD-4849): what held it ended first.
   * Unconfirmed — the server's `unknown` — and never `failed`: nothing here
   * proves the model did not see it, and a retry could run it twice.
   *
   * UNLESS THE PROGRAM PROVED IT (POD-4887; POD-4819 §6.1 N2b, N3, N4): its
   * own evidence says the message is not in its conversation. Then `failed`
   * with that cause, safe to resend: at once for a held row; on its receipt
   * for a row still being typed; and as a late "no" for a row that already
   * settled unconfirmed — the one outcome a proof may still move, as
   * `proveLate` moves it the other way. Whichever proof comes first wins.
   */
  function unrecorded(id: string, reason: string, proof?: NotInConversationCause): void {
    // A DURABLE HOLD HAS NO SUCH END (POD-4886): the program keeps the message
    // across the end of a turn, of the session, of its own process, and may
    // still run it. Only its record settles it.
    if (held.get(id)?.kind === 'durable') return
    if (held.has(id)) {
      settle(id, 'failed', reason, proof ?? 'unconfirmed')
      return
    }
    const prior = finished.get(id)
    if (prior) {
      if (proof && prior.outcome === 'failed' && prior.cause === 'unconfirmed') {
        const event: Outcome = { ...prior, reason, cause: proof }
        journal?.record(event)
        finished.set(id, event)
        emit(event)
      }
      return
    }
    if (rows.has(id)) unrecordedEarly.set(id, { reason, ...(proof ? { proof } : {}) })
  }
  /**
   * AN UNCONFIRMED ROW, PROVEN LATE (POD-4840): the driver's watch outlived
   * the window and the harness recorded the prompt after all. The row's
   * `failed`/`unconfirmed` outcome moves forward to `delivered`, once, and
   * the `finished` replay carries that from here on. Only that outcome moves:
   * a row that failed without being typed, or was dropped, has nothing a
   * late record could prove, and nothing ever leaves `delivered`. The driver
   * arms the late watch only after answering `unverified`, and the row
   * settles on that answer before any transcript read can resolve it.
   */
  function proveLate(
    id: string,
    transcriptItem?: TranscriptItemRef,
    harnessRef?: HarnessRef,
  ): void {
    const prior = finished.get(id)
    if (prior)
      forwardContradiction(
        id,
        prior,
        transcriptItem,
        mergeHarnessRefs(prior.harnessRef, harnessRef),
      )
    if (prior?.outcome !== 'failed' || prior.cause !== 'unconfirmed') return
    const ids = mergeHarnessRefs(prior.harnessRef, harnessRef)
    const event: Outcome = {
      t: 'delivery',
      rowId: id,
      outcome: 'delivered',
      ...(transcriptItem ? { transcriptItem } : {}),
      ...(ids ? { harnessRef: ids } : {}),
    }
    journal?.record(event)
    finished.set(id, event)
    emit(event)
  }
  /**
   * An interrupt row waits ahead of every other row, behind earlier
   * interrupts; a steer row ahead of every plain row, behind interrupts and
   * earlier steers, so a busy turn's plain rows never hold it back. A row the
   * driver is already typing keeps its own attempt — the drain holds it until
   * it settles — so the interrupt cuts the turn that row opens.
   */
  function admit(id: string, row: Row): void {
    if (!row.interrupt && !row.steer) {
      rows.set(id, row)
      return
    }
    const entries = [...rows]
    const at = entries.findIndex(([, waiting]) =>
      row.interrupt ? !waiting.interrupt : !waiting.interrupt && !waiting.steer,
    )
    entries.splice(at < 0 ? entries.length : at, 0, [id, row])
    rows.clear()
    for (const [key, value] of entries) rows.set(key, value)
  }
  /**
   * SAID WHEN A ROW GIVES UP AT THE CEILING (POD-9032): the state read and the readiness behind
   * it, so the next "not accepting input" names its own cause instead of leaving it to inference.
   */
  function logCeiling(id: string, why: 'stuck' | 'not-running', phase: string | undefined): void {
    // A row handed over again hits the ceiling once a minute while its agent stays stopped:
    // the first hit is a warning, the repeats are debug.
    const first = !ceilingLogged.has(id)
    ceilingLogged.add(id)
    let readings: Record<string, unknown> = {}
    try {
      readings = readiness?.() ?? {}
    } catch {
      // A reading that throws says nothing more; the failure itself is still logged.
    }
    log[first ? 'warn' : 'debug']('a queued row hit the stuck ceiling', {
      sessionId: handle.binding?.sessionId,
      rowId: id,
      why,
      phase,
      ready: ready(),
      alive: alive(),
      ceilingMs: STUCK_CEILING_MS,
      ...readings,
    })
  }
  /** Rows whose ceiling hit was said at warn already; forgotten when the row ends otherwise. */
  const ceilingLogged = new Set<string>()
  async function drain() {
    if (draining) return
    draining = true
    try {
      while (rows.size) {
        if (!alive()) {
          // Teardown discards delivery state, not durable work: a new owner
          // receives the durable rows again, so they are cleared silently.
          for (const row of rows.values()) row.abort.abort()
          rows.clear()
          return
        }
        let [id, row] = rows.entries().next().value!
        if (row.abort.signal.aborted) {
          rows.delete(id)
          continue
        }
        if (row.input.deliveryRecovery && row.input.held === 'durable') {
          // THE PROGRAM KEEPS IT ACROSS ITS OWN RESTART (POD-4886; POD-4819
          // §9), and an earlier owner saw it take it: nothing to type, nothing
          // to give up on. Watch for its record again; a driver that cannot
          // leaves it held, open, never unconfirmed.
          rows.delete(id)
          held.set(id, { kind: 'durable', watch: row.abort })
          handle.watchHeld?.(
            { ...row.input, rowId: undefined },
            {
              onTranscriptItem: (item, harnessRef) => name(id, item, harnessRef),
              signal: row.abort.signal,
            },
          )
          continue
        }
        // A stored, never-typed journal record proves a covered first admission.
        // Missing evidence, including an old or reset journal, remains ambiguous.
        if (row.input.deliveryRecovery) {
          settle(
            id,
            'failed',
            'previous delivery could not be confirmed; check the transcript before retrying',
            'unconfirmed',
          )
          continue
        }
        let receipt: TurnReceipt
        try {
          // These reads never leave the owning daemon. Drivers refuse a raced
          // busy/lease boundary for deliveryAttempt instead of creating a second queue.
          const state = await handle.state()
          if (row.abort.signal.aborted) continue
          let accepting =
            (state.phase === 'idle' ||
              (state.phase === 'errored' && takesErroredTurn(row.options, state))) &&
            ready()
          if (!accepting && state.phase === 'errored' && ready()) {
            // AN ANSWER TO THE ERROR DOES NOT WAIT BEHIND A ROW THAT CANNOT
            // LAND (POD-9036): mail at the head of an errored terminal session
            // waits out its ceiling, and a continue behind it would wait the
            // same minute. The first row the session takes now is typed
            // instead; the rows ahead keep their place and their own ceiling,
            // and the turn it opens lets them land at its end.
            const taker = [...rows].find(
              ([, waiting]) =>
                waiting !== row &&
                !waiting.abort.signal.aborted &&
                !waiting.input.deliveryRecovery &&
                takesErroredTurn(waiting.options, state),
            )
            if (taker) {
              row.stuckSince ??= Date.now()
              ;[id, row] = taker
              accepting = true
            }
          }
          // A STEER INTO A RUNNING TURN (POD-5855): the program takes input
          // mid-turn into its own queue and fits it in itself — at its next
          // step, or as the next turn — so holding the row for the boundary
          // would only make the person wait. A compaction or an open question
          // still waits, and so does every program the driver does not vouch
          // for.
          const steering =
            row.steer && !accepting && state.phase === 'working' && ready() && steersBusyTurn()
          if (accepting || ENDS_ON_ITS_OWN.has(state.phase)) delete row.stuckSince
          if (row.interrupt && !row.interruptRequested && ENDS_ON_ITS_OWN.has(state.phase)) {
            // CUT THE RUNNING TURN, ONCE, then wait for its boundary below
            // like any row. The driver owns the stop (its manifest key, its
            // idle guard); the typing that follows is the ordinary when-ready
            // attempt, so an interrupt is never typed over a turn that has
            // not ended and never takes a second pipeline.
            row.interruptRequested = true
            await handle.interrupt().catch(() => undefined)
            continue
          }
          if (!accepting && !steering) {
            if (ENDS_ON_ITS_OWN.has(state.phase)) {
              // A live turn ends on its own: wait for the boundary with no
              // deadline, however long the agent stays busy. The row is
              // durable on the server and retractable while it waits.
              await pause(200)
              continue
            }
            const now = Date.now()
            row.stuckSince ??= now
            if (now - row.stuckSince >= STUCK_CEILING_MS) {
              // The composer has been stuck for the whole ceiling, not
              // mid-turn: nothing will end this state on its own. The row's
              // failure stays recoverable for an operator retry.
              logCeiling(id, 'stuck', state.phase)
              settle(id, 'failed', 'agent not accepting input', 'not-accepting-input')
            } else {
              await pause(200)
            }
            continue
          }
          row.inFlight = send(
            { ...row.input, rowId: undefined },
            {
              ...row.options,
              delivery: steering ? 'steer' : 'when-ready',
              deliveryAttempt: true,
              signal: row.abort.signal,
              onTypingStarted: () => journal?.start(id),
              onTranscriptItem: (item, harnessRef) => name(id, item, harnessRef),
              onUnrecorded: (reason, proof) => unrecorded(id, reason, proof),
              onLateProof: ({ transcriptItem, harnessRef }) =>
                proveLate(id, transcriptItem, harnessRef),
            },
          )
          receipt = await row.inFlight
        } catch {
          receipt = {
            outcome: 'unverified',
            deliveredAs: 'when-ready',
            verificationWindowMs: 0,
            at: new Date().toISOString(),
          }
        }
        if (receipt.outcome === 'refused') journal?.clear(id)
        if (row.abort.signal.aborted) {
          // Teardown can win the wait after the driver already learned an
          // outcome. Keep that knowledge even when its live emitter is gone.
          if (receipt.outcome === 'accepted') {
            const transcriptItem = receipt.transcriptItem ?? namedEarly.get(id)
            const harnessRef = mergeHarnessRefs(idsOf.get(id), receipt.harnessRef)
            journal?.record({
              t: 'delivery',
              rowId: id,
              outcome: receipt.held && !transcriptItem ? 'accepted' : 'delivered',
              ...(receipt.held && !transcriptItem ? { held: receipt.held } : {}),
              ...(transcriptItem ? { transcriptItem } : {}),
              ...(harnessRef ? { harnessRef } : {}),
            })
          }
          continue
        }
        if (receipt.outcome !== 'refused' || receipt.refusal.reason !== 'not_running') {
          delete row.notRunningSince
        }
        if (receipt.outcome === 'accepted') {
          learn(id, receipt.harnessRef)
          if (receipt.held && !receipt.transcriptItem && !namedEarly.has(id)) {
            // TAKEN, NOT RECORDED (POD-4849): typed, so never typed again and
            // never retractable, but not delivered until the driver says so.
            const lost = receipt.held === 'memory' ? unrecordedEarly.get(id) : undefined
            if (lost !== undefined) {
              settle(id, 'failed', lost.reason, lost.proof ?? 'unconfirmed')
              continue
            }
            unrecordedEarly.delete(id)
            rows.delete(id)
            hold(id, receipt.held)
            continue
          }
          // The driver's pairing travels with the outcome, and a replay of it
          // (`finished`) carries the same item (POD-4774).
          settle(id, 'delivered', undefined, undefined, receipt.transcriptItem)
          continue
        }
        if (
          receipt.outcome === 'refused' &&
          ['busy', 'needs_user', 'lease_held'].includes(receipt.refusal.reason)
        ) {
          // The agent went busy between the state read and the send: the same
          // turn-boundary wait as above, with the same no-deadline rule.
          // Bounding this race would fail rows on long turns through the back
          // door. Re-checks the state on the next pass. Nothing was typed, so
          // the row is retractable again while it waits.
          delete row.inFlight
          await pause(200)
          continue
        }
        if (receipt.outcome === 'refused' && receipt.refusal.reason === 'not_running') {
          delete row.inFlight
          if (!alive()) {
            // THE SESSION ENDED UNDER THE ROW (POD-4839): hibernated, stopped,
            // or its process gone and torn down. Nothing was typed, and the
            // server still holds the row and forwards it again on the next
            // bind, so it waits there for the resume. The next pass clears it
            // with the teardown rule above.
            continue
          }
          // NO PROCESS, AND THE SESSION NOT TORN DOWN YET: the exit that
          // clears it usually follows at once. Until then the row waits like
          // a composer that is not accepting input, for the same ceiling, and
          // a reading of an idle agent does not restart that wait. The
          // ceiling is Phase C's to tune (POD-4820).
          const now = Date.now()
          row.notRunningSince ??= now
          if (now - row.notRunningSince >= STUCK_CEILING_MS) {
            logCeiling(id, 'not-running', undefined)
            settle(id, 'failed', 'agent not accepting input', 'not-accepting-input')
          } else {
            await pause(200)
          }
          continue
        }
        if (receipt.outcome === 'refused') {
          // A REFUSAL IS A PROVEN "NO" (POD-4839; POD-4819 §6.1 N1, N2). By
          // contract a driver refuses only before it writes a byte of the
          // message, or on the program's own explicit refusal of the request,
          // which records nothing (a Codex JSON-RPC error, an OpenCode 400 or
          // 404). A driver that may have written answers `unverified` or
          // throws instead, below. So the row was never typed: `failed`
          // without the `unconfirmed` cause, which the server reports as not
          // delivered and safe to resend (POD-4778).
          settle(
            id,
            'failed',
            receipt.refusal.detail ?? receipt.refusal.reason,
            receipt.refusal.cause,
          )
          continue
        }
        // A PROGRAM'S OWN "NO" THAT CAME BEFORE ITS RECEIPT (POD-4887): a hook
        // dropped it inside the window, say. Not delivered, safe to resend.
        const disproved = unrecordedEarly.get(id)
        if (disproved?.proof) {
          settle(id, 'failed', disproved.reason, disproved.proof)
          continue
        }
        // Neither an unverified write nor admission to another local queue
        // proves loss. Retyping either can open a duplicate turn. The durable
        // failure keeps the text recoverable for an explicit operator retry.
        settle(
          id,
          'failed',
          row.input.initialPrompt
            ? 'the creation prompt was not confirmed; it will not be typed again automatically'
            : 'delivery could not be confirmed; check the transcript before retrying',
          'unconfirmed',
        )
      }
    } finally {
      draining = false
    }
  }
  handle.send = async (input, options) => {
    if (!input.rowId) {
      // A direct send names its entry by its turn id, the id the server's
      // message carries, when the driver learns it after the receipt went
      // back (POD-4774). Same outcome frame as a row's, for the same reason.
      // A late proof of an `unverified` direct send says `delivered` under
      // the same id (POD-4840).
      const turnId = input.id
      if (turnId === undefined) return send(input, options)
      // The program's ids ride along (POD-4841): those the receipt named, and
      // any named with the entry, since the server keeps ids from outcomes.
      let known: HarnessRef | undefined
      let failed: Outcome | undefined
      const delivered = (transcriptItem?: TranscriptItemRef, harnessRef?: HarnessRef) => {
        const ids = mergeHarnessRefs(known, harnessRef)
        if (failed) {
          forwardContradiction(turnId, failed, transcriptItem, ids)
          return
        }
        emit({
          t: 'delivery',
          rowId: turnId,
          outcome: 'delivered',
          ...(transcriptItem ? { transcriptItem } : {}),
          ...(ids ? { harnessRef: ids } : {}),
        })
      }
      // A DIRECT SEND'S PROVEN "NO" (POD-4887) goes under the same id; one
      // without proof says nothing, as before: the server's own receipt
      // handling leaves it where the receipt put it.
      const disproved = (reason: string, proof?: NotInConversationCause) => {
        if (!proof) return
        failed = {
          t: 'delivery',
          rowId: turnId,
          outcome: 'failed',
          reason,
          cause: proof,
          ...(known ? { harnessRef: known } : {}),
        }
        emit(failed)
      }
      const receipt = await send(input, {
        ...options,
        onTranscriptItem: options.onTranscriptItem ?? delivered,
        onUnrecorded: options.onUnrecorded ?? disproved,
        onLateProof:
          options.onLateProof ??
          (({ transcriptItem, harnessRef }) => delivered(transcriptItem, harnessRef)),
      })
      if (receipt.outcome === 'accepted') known = receipt.harnessRef
      return receipt
    }
    // Durable delivery drains as when-ready, cuts in as an interrupt, or is
    // handed to a running turn as a steer. Never erase a boundary request.
    if (options.delivery === 'at-boundary') {
      return {
        outcome: 'refused',
        refusal: {
          reason: 'unsupported',
          detail: 'boundary delivery does not support durable rows',
        },
      }
    }
    // HANDED OVER AGAIN AFTER A NEVER-TYPED CEILING FAILURE (POD-9032): the server kept the row
    // for a later try. Nothing of it was typed, so this hand-over is a new try of the same row.
    const earlier = journal?.read(input.rowId)
    // A sandbox that slept before its first conversation has a new
    // process and a fresh server reservation for the same creation prompt.
    // Never retype an ordinary recovery, a live draft or a recorded turn.
    const freshPrompt =
      input.initialPrompt === true &&
      input.deliveryRecovery === false &&
      !handle.binding?.resume &&
      !finished.has(input.rowId) &&
      earlier?.outcome?.outcome === 'failed' &&
      earlier.outcome.cause === 'unconfirmed'
    const retry =
      !rows.has(input.rowId) &&
      !held.has(input.rowId) &&
      (freshPrompt ||
        (earlier?.typingStarted !== true &&
          neverTypedForNoInput(finished.get(input.rowId) ?? earlier?.outcome)))
    if (retry) finished.delete(input.rowId)
    // A RECOVERY ROW THIS JOURNAL NEVER SAW (POD-7957). The server reserves a
    // row before it forwards it, so a frame lost with a dying link comes back
    // as a recovery. When the server first handed it to this journal and the
    // journal has no record, no daemon ever took it: it is fresh.
    const unseen =
      !finished.has(input.rowId) &&
      !rows.has(input.rowId) &&
      !held.has(input.rowId) &&
      !journal?.read(input.rowId)
    const fresh =
      input.deliveryRecovery === false ||
      (input.deliveryRecovery === true &&
        input.held !== 'durable' &&
        unseen &&
        journal?.id !== undefined &&
        input.deliveryJournal === journal.id)
    if (fresh && unseen) journal?.store(input.rowId)
    const recovered = journal?.read(input.rowId)
    const recorded = recovered?.outcome
    const prior = retry
      ? undefined
      : (finished.get(input.rowId) ?? (recorded?.outcome !== 'accepted' ? recorded : undefined))
    if (prior) finished.set(input.rowId, prior)
    if (prior) emit(prior)
    if (!prior && !rows.has(input.rowId) && !held.has(input.rowId)) {
      // Answered `queued` AT ONCE: the reply must land inside the server's
      // RPC window, never after the turn the row waits on.
      admit(input.rowId, {
        input: retry
          ? { ...input, deliveryRecovery: false }
          : journal
            ? {
                ...input,
                deliveryRecovery:
                  recovered?.typingStarted === true ||
                  recorded?.outcome === 'accepted' ||
                  (!fresh && (!recovered || input.held === 'durable')),
                ...(recorded?.outcome === 'accepted' && recorded.held === 'durable'
                  ? { held: 'durable' }
                  : {}),
              }
            : input,
        options,
        abort: new AbortController(),
        interrupt: options.delivery === 'interrupt',
        steer: options.delivery === 'steer',
      })
      void drain()
    }
    return {
      outcome: 'queued',
      position: Math.max(1, [...rows.keys()].indexOf(input.rowId) + 1),
      deliveredAs: 'queue',
      at: new Date().toISOString(),
    }
  }
  /**
   * A RETRACT WINS ONLY BEFORE TYPING (POD-4776; POD-4720 §4 rule 5).
   *
   * A row still waiting is dropped and never typed: `ok`, and the `dropped`
   * outcome goes to the server on the durable path like any other. Once the
   * driver has been asked to type it, nothing is withdrawn — aborting a send
   * mid-way is how a paste was left in the agent's prompt without its Enter —
   * so the row runs to its own outcome and the answer says how far it got.
   * An id never seen keeps a `dropped` tombstone, so a delayed admission of
   * the same row cannot type what was retracted.
   */
  handle.cancelDelivery = async (id) => {
    const row = rows.get(id)
    if (row?.inFlight || held.has(id)) {
      return { reason: 'busy', detail: 'typing already started', tooLate: 'typing' }
    }
    if (row) {
      row.abort.abort()
      settle(id, 'dropped')
      return { ok: true }
    }
    const recovered = journal?.read(id)
    const recorded = recovered?.outcome
    const prior = finished.get(id) ?? (recorded?.outcome !== 'accepted' ? recorded : undefined)
    if (!prior && recovered && (recovered.typingStarted || recorded))
      return { reason: 'busy', detail: 'typing already started', tooLate: 'typing' }
    if (!prior) {
      settle(id, 'dropped')
      return { ok: true }
    }
    if (prior.outcome === 'dropped') return { ok: true }
    // The retract lost to an outcome the server may not have yet: say it again.
    emit(prior)
    return prior.outcome === 'delivered'
      ? { reason: 'busy', detail: 'the row was already delivered', tooLate: 'delivered' }
      : { reason: 'busy', detail: 'the row already settled as a failure', tooLate: 'failed' }
  }
  // WHAT THE QUEUE HOLDS (POD-9031), for the server's custody check: a row it handed over and this
  // lacks was lost here (a dropped hand-over, a queue a restart replaced) and goes again.
  handle.heldDeliveries = () => [...new Set([...rows.keys(), ...held.keys()])]
  // A ROW THE SERVER RELEASED (POD-9031): it will never be handed over again and its message
  // ends on the server. Taken out silently, with no `dropped` event that would race that end;
  // too late once typing began.
  handle.releaseDelivery = (id) => {
    const row = rows.get(id)
    if (row?.inFlight || held.has(id)) return 'typing'
    row?.abort.abort()
    rows.delete(id)
    namedEarly.delete(id)
    idsOf.delete(id)
    unrecordedEarly.delete(id)
    ceilingLogged.delete(id)
    return 'released'
  }
  for (const method of ['stop', 'kill', 'hibernate'] as const) {
    if (!handle[method]) continue
    const original = handle[method].bind(handle)
    // Teardown discards delivery state, not durable work. A new owner receives
    // remaining rows again; only explicit cancel produces a dropped outcome.
    ;(handle as any)[method] = async () => {
      if (method === 'hibernate' && !handle.binding.resume) return original()
      for (const row of rows.values()) row.abort.abort()
      rows.clear()
      for (const entry of held.values()) entry.watch?.abort()
      held.clear()
      unrecordedEarly.clear()
      idsOf.clear()
      return original()
    }
  }
  return handle
}
