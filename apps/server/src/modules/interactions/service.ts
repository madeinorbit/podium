/**
 * THE PendingInteraction AGGREGATE (POD-2020 / W2; spec §4).
 *
 * ---------------------------------------------------------------------------
 * WHAT IT IS FOR
 * ---------------------------------------------------------------------------
 * "Stuck" today means a blocking prompt nobody saw. Under this design a blocked
 * session is, by construction, a session with an OPEN PendingInteraction —
 * enumerable, escalatable, and answerable without attaching a terminal. That is
 * the entire claim, and everything here exists to make it true for the two
 * sources Podium has today.
 *
 * ---------------------------------------------------------------------------
 * IT OBSERVES; IT DOES NOT INTERCEPT
 * ---------------------------------------------------------------------------
 * The aggregate subscribes to `session.agentStateChanged` on the event bus and to
 * `session.exited`. It is downstream of every existing path: the chat card still
 * renders from `agentState`, the inbox still nudges, `issues.answerQuestion`
 * still works unchanged. Nothing in the old flow consults this module, which is
 * what makes W2's "existing UI behavior unchanged" a structural fact rather than
 * a thing to be careful about.
 *
 * Answering, conversely, routes THROUGH the old path: `deliverAnswerToSession`
 * is the one implementation of "is a live menu up, and which digits may touch
 * the PTY", and this service wraps it rather than reproducing its judgement.
 *
 * ---------------------------------------------------------------------------
 * AT-LEAST-ONCE, HELD IN ONE PLACE
 * ---------------------------------------------------------------------------
 * A classifier-sourced ask has no identity: a re-rendered menu is a fresh
 * observation of the same question. The fingerprint + partial unique index in
 * `store/interactions.ts` collapses the common case; the spec requires
 * consumers to tolerate it failing on the rest. Two consequences are visible
 * here: a collapsed duplicate does NOT re-publish an `asked` event (or every
 * re-render would ping every surface), and an answer to a stale id whose row is
 * already resolved returns the typed `already-answered` rather than typing a
 * second set of digits at whatever is on screen now.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createLogger, describeError } from '@podium/logger'
import type { AgentState, MachineId, SessionId, SessionMeta, UserId } from '@podium/model'
import type {
  InteractionAnswer,
  InteractionAnswerability,
  InteractionAnsweredBy,
  InteractionAnswerOutcome,
  InteractionEvent,
  InteractionKind,
  InteractionSource,
  PendingInteractionWire,
  QuestionPrompt,
  QuestionSelection,
  RecoveryAskReason,
} from '@podium/protocol'
import { hasTranscriptCard, isResumeTimeRecovery } from '@podium/protocol'
import type { TurnEvent } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import { afterCommit } from '../../store/executor/executor'
import type { InteractionRow, InteractionsRepository } from '../../store/interactions'
import { type AnswerDeliveryResult, asksQuestion } from '../interactions/answer-delivery'
import type { InboxPrincipalReference } from '../sessions/inbox'
import type { OrderAnswerInput } from './answer-command'
import { defaultAnswerFor, resolveAnswerText } from './answers'
import { sessionScopedInteractionId } from './identity'
import { materializeFailure } from './materialize'
import {
  asksForPlan,
  hasReliableIdentity,
  type InteractionAskSpec,
  interactionFingerprint,
  isPlanPermission,
  type QuestionPromptInput,
  synthesizeAsk,
} from './synthesis'

const log = createLogger('server:interactions')

/** How far back the transcript is read for a live menu's options — the same
 *  window `deliverAnswerToSession` uses, for the same reason (the last
 *  AskUserQuestion call carries them as structured `toolInputJson`). */
const TRANSCRIPT_TAIL = 50

/**
 * THE SOURCES THE STATE PATH OWNS.
 *
 * `onStateChanged` closes the session's open asks when the state stops being an
 * ask, and that half is load-bearing — without it a permission row answered at
 * the terminal would stay open forever and the list would lie about which
 * sessions are blocked. But it must close only what it SYNTHESIZED. A
 * protocol-sourced ask has its own resolution event coming from the driver that
 * raised it, and an ask materialized from a causal turn failure is closed by the
 * next turn boundary; wiping either one because an unrelated terminal
 * observation moved is how a session ends up blocked on a prompt whose row was
 * deleted out from under it (POD-2414).
 *
 * `hook` and `screen-classifier` are exactly the two `synthesizeAsk` can return.
 */
const STATE_DERIVED_SOURCES: ReadonlySet<InteractionSource> = new Set(['hook', 'screen-classifier'])

/**
 * THE KINDS A TURN BOUNDARY RESOLVES.
 *
 * A session that just started or finished a turn is demonstrably not waiting on
 * a credential or on a resume decision, so any open `login`/`recovery` row is
 * stale whoever opened it — the operator refreshed the token, answered the
 * resume prompt at the terminal, or the harness recovered by itself.
 *
 * The mid-turn kinds are deliberately absent. A `permission` or `question` ask
 * IS a turn in progress; closing those on a turn event would close them the
 * instant they were raised.
 */
const TURN_BOUNDARY_RESOLVES: ReadonlySet<InteractionKind> = new Set(['login', 'recovery'])

/** The refusal half of {@link InteractionAnswerOutcome} — the driver's own word
 *  for why it did not apply the answer. */
type AnswerRefusalReason = Extract<InteractionAnswerOutcome, { ok: false }>['reason']

/**
 * WHAT A TYPED REFUSAL DOES TO THE ROW (POD-2414 re-verdict, P0/1).
 *
 * This used to be one boolean — "proven" — and a boolean cannot express this
 * table, so it got the two dangerous cases backwards at once. The reasons are
 * not degrees of confidence; they are different facts about a different thing,
 * and each one has an answer the contract already states.
 *
 * KEEPS THE ASK OPEN. `delivery-failed` and `not-yet-supported` both say, in
 * the contract's own words, that "the ask stays OPEN": the first because the
 * reply failed in transit and a retry is exactly right, the second because this
 * driver cannot answer asks of this shape and a human must. Resolving either
 * one removes the only surface a still-blocked session has — the precise bug
 * this aggregate exists to prevent, reintroduced by the aggregate itself.
 *
 * RETIRES THE ASK. `already-answered` and `expired` say the request is gone:
 * somebody got there first, or the session did. Reopening those manufactures a
 * card no request can accept.
 *
 * NEITHER, deliberately: `unknown-interaction`. The driver does not have the
 * request, and that is consistent with a race in both directions — it may never
 * have had it, or it may have retired it a moment ago. Reopening on it can
 * resurrect a card after a session exit already failed to close its answered
 * form, leaving a permanently open ask with nothing able to accept it. So the
 * row stays as claimed and unverified, which is the one statement that is true
 * either way, and nothing manufactures `asked` from an absence.
 */
const REFUSAL_KEEPS_ASK_OPEN: ReadonlySet<AnswerRefusalReason> = new Set([
  'delivery-failed',
  'not-yet-supported',
])
const REFUSAL_RETIRES_ASK: ReadonlySet<AnswerRefusalReason> = new Set([
  'already-answered',
  'expired',
])

/**
 * THE SESSION'S ROW AS THE DECIDING WRITE TRANSACTION READS IT (POD-8108). Every write
 * transaction of a workspace takes the workspace's write lock first, so this is every earlier
 * commit of the session, whichever server process made it.
 */
export interface StoredSession {
  /** The session is gone or exited: nothing it asks is answerable any more. */
  readonly ended: boolean
  /** What the session does now, from its saved agent state; `undefined` when it is gone. */
  readonly agentState: AgentState | undefined
}

/**
 * THE MACHINE PROCESS'S DELIVERY OF AN ANSWER (POD-8167): the resident session's terminal and its
 * bound driver. Not a dependency of the service: the machine process passes it to
 * {@link InteractionService.answer} and {@link InteractionService.onStateChanged}, the two calls
 * it makes, and no other process holds one. An answer the driver does not apply is refused
 * without it, before its row is claimed.
 */
export interface InteractionDelivery {
  /**
   * THE EXISTING DELIVERY GATE, injected rather than imported so a test can
   * drive the aggregate without a session. This is `deliverAnswerToSession`
   * bound to the machine process's resident sessions — wrap, don't rewrite.
   */
  deliver(input: {
    sessionId: SessionId
    answer: string
    principal: InboxPrincipalReference
    textFallback?: boolean
  }): Promise<AnswerDeliveryResult>
  /**
   * IS THIS SESSION'S INPUT THE DRIVER'S TO WRITE (POD-3986)?
   *
   * Bound to the session's runtime ownership. A driver-owned question cannot
   * fall back to the server script when the headed text-delivery rollout is off.
   *
   * It exists because the ask's answerability alone cannot decide it. A
   * terminal ask is raised `keystroke-emulated` — honestly, because the answer
   * IS keystrokes — and the driver is the thing that types them. Without this
   * port the aggregate had only the ask's answerability to go on and reached
   * around the driver to write the PTY itself.
   *
   */
  contractRouted?(sessionId: SessionId): boolean | Promise<boolean>
  /**
   * THE MENU THE ASK ITSELF READ — see {@link deliverToNativeMenu}.
   *
   * {@link deliver} answers a question by re-deriving its options from the
   * transcript, which a screen-classified dialog has never been in. Bound at
   * the composition root to the same keystroke path the transcript route ends
   * in, differing only in where the options come from.
   */
  deliverNativeMenu?(input: {
    sessionId: SessionId
    questions: readonly QuestionPrompt[]
    selections: readonly QuestionSelection[]
    principal: InboxPrincipalReference
  }): { ok: boolean; reason?: string } | Promise<{ ok: boolean; reason?: string }>
}

/**
 * Runs inside the insert transaction of {@link InteractionService.ask}, before the insert, with
 * the session's stored row: `false` refuses the ask (nothing is written), `true` lets it in. It
 * may write in that transaction (a superseded row).
 */
export type AskGuard = (stored: StoredSession) => Promise<boolean>

export interface InteractionServiceDeps {
  readonly store: InteractionsRepository
  now(): string
  /**
   * One write transaction of the session's workspace that first reads the session's row
   * ({@link StoredSession}): an ask, a reopen and a state handler's close decide in it, so the
   * order of two handlers is the database's, never a process's (POD-8108).
   */
  sessionWrite<T>(sessionId: SessionId, write: (stored: StoredSession) => Promise<T>): Promise<T>
  /**
   * The turn the session's runtime event stream is in: its stored checkpoint's `turn_epoch`
   * (`runtime_event_checkpoints`), saved with each event before the event is projected here.
   * `undefined` when the session has no checkpoint. Read inside the insert transaction of an ask
   * a failed turn opens: a later turn that started has closed that ask already.
   */
  turnEpochOf(sessionId: SessionId): Promise<number | undefined>
  /**
   * Optional post-commit observer. The durable feed is captured by the
   * repository in the source transaction; observers see committed changes only.
   */
  publish?(row: InteractionRow): Promise<void>
  /**
   * Does this session have a causal runtime-event stream? See
   * {@link InteractionService.causalStreamOwnsFailures} — provenance, so the
   * compatibility state shadow of a failure the driver already reported is not
   * materialized twice. Absent means "no causal stream", which is the honest
   * default for a build that has not wired one.
   */
  causalFailuresOwned?(sessionId: SessionId): boolean | Promise<boolean>
  /**
   * THE DECLARATION-RESOLVED DRIVER FAMILY for this session. The relay reads
   * the session's existing `driverFamily` projection, which comes from the
   * harness manifest rather than from a driver-name branch.
   *
   * `undefined` means the family is unknown, so state synthesis remains the
   * safe compatibility behavior. Only a proven server family owns its asks
   * through the protocol path and must skip the terminal classifier shadow.
   */
  driverFamilyForSession?(
    sessionId: SessionId,
  ): SessionMeta['driverFamily'] | Promise<SessionMeta['driverFamily']>
  /**
   * What a `login` ask names (credential management §7): the label of the
   * credential the session runs on, when it has one, so a person sees which
   * credential to renew. `undefined`: the harness's own naming.
   */
  loginProviderForSession?(sessionId: SessionId): Promise<string | undefined>
  /**
   * The session's stored agent state, outside any transaction; undefined for a session that
   * ended or has none. Read when a question's item is stored ({@link
   * InteractionService.onQuestionItemStored}).
   */
  storedAgentState?(sessionId: SessionId): Promise<AgentState | undefined>
  /** The transcript tail, for reading a live menu's options at synthesis time. */
  readTranscript(input: {
    sessionId: SessionId
    direction: 'before' | 'after'
    limit: number
  }): Promise<{ items: Array<{ role: string; toolName?: string; toolInputJson?: string }> }>
  /** The principal an auto-answer acts as. */
  policyPrincipal(): InboxPrincipalReference
  /**
   * THE DRIVER'S ANSWERS, AS MACHINE COMMANDS (POD-8064): an answer the session's driver applies
   * (a `structured` ask, or a menu the driver presses, {@link InteractionService.answeredByDriver})
   * is the machine command `session.answer`, created in the transaction that claims the row
   * (`answer-command.ts`). Rows only: any process serves it, an api process included.
   *
   * OPTIONAL, and the optionality is honest rather than defensive: a build with no machine
   * commands cannot deliver a driver's answer, and {@link unsupportedAnswerReason} refuses a
   * structured ask in that case. What must never happen is accepting the answer and doing
   * nothing, which is why the refusal is keyed on this being ABSENT.
   */
  driverAnswers?: {
    /**
     * The machine that holds the session, from its row; `undefined` when the session is not
     * running or starting (or has no owner): the answer can reach no driver.
     */
    machineOf(sessionId: SessionId): Promise<MachineId | undefined>
    /** Create the claim's command and the request's own writes, in the claim's transaction. */
    order(input: Omit<OrderAnswerInput, 'now'>): Promise<void>
  }
  /** The claim and its command commit together (the store's transaction). */
  transact?<T>(work: () => Promise<T>): Promise<T>
}

/**
 * IS `next` STILL THE SESSION'S STORED AGENT STATE (POD-8108)? Read inside a state handler's write
 * transaction: the same `state`, the same `since` and an equal `need`. Counters (the working time
 * total, the work left behind) do not make another state. An ended session, or one with no stored
 * state, has none of its states current. Both sides are read from the saved form.
 */
export function stillCurrent(stored: StoredSession, next: AgentState): boolean {
  if (stored.ended || stored.agentState === undefined) return false
  const was = stored.agentState
  return (
    was.state === next.state &&
    was.since === next.since &&
    isDeepStrictEqual(was.need ?? null, next.need ?? null)
  )
}

/** An answer only the resident session can type, asked of a process that holds none. */
const NO_DELIVERY_HERE =
  'this answer is typed into the session, and this server process does not hold it'

/** Everything a caller needs to answer, without knowing the payload union. */
export interface AnswerInput {
  id: string
  /** Free text, resolved against the ask's own options — the CLI's path. */
  text?: string
  /** An already-typed answer — a structured surface's path. */
  answer?: InteractionAnswer
  answeredBy: InteractionAnsweredBy
  /** Who presses the answer: the server, on the caller's behalf. */
  principal: InboxPrincipalReference
  /** The person who answered, when one did: an answer sent as a message is theirs. */
  person?: InboxPrincipalReference
}

export class InteractionService {
  constructor(private readonly deps: InteractionServiceDeps) {}

  /**
   * Announce a row AFTER the caller's span commits [POD-3806].
   *
   * `deps.publish` is an optional asynchronous observer.
   * It used to be typed `=> void`, so every call site here discarded a promise.
   * Under the async store executor that discarded transaction JOINS the span
   * this mutation is running inside, as a savepoint: the mutation's next
   * statement addresses a frame with an open child and is refused, and the
   * orphaned savepoint dies when the span closes. That is the lock bug
   * (POD-3802), and the ten call sites below are the same shape. The dep now
   * returns `Promise<void>` (POD-3820), so the hand-off below is the only shape
   * that type-checks.
   *
   * Deferring is also the more honest announcement: a mutation whose span rolls
   * back never happened, and a replica should not have been told it did. With no
   * span open `afterCommit` publishes now, exactly as before.
   */
  private announce(row: InteractionRow): void {
    if (this.deps.publish) afterCommit(() => this.deps.publish?.(row), 'interaction-publish')
  }

  /**
   * WHO OWNS FAILURES FOR THIS SESSION — PROVENANCE, NOT ARRIVAL ORDER
   * (POD-2414 re-verdict, P2/7).
   *
   * The two evidence paths disagree about the same failure and one of them
   * knows more. A causal driver emits `turn/failed` carrying an authoritative
   * `disposition`, and then the SAME failure reappears as an `errored` state
   * with only a boolean `retryable` — which the legacy arm reads as needs-human
   * and mints a `recovery` for, offering Resume against an outcome the driver
   * may already have called fatal.
   *
   * This used to be reconciled with an in-memory "the driver said fatal" bit,
   * and that was wrong twice over: it assumed the causal event was PROJECTED
   * before the compatibility state was fanned out (the board projector is one
   * asynchronous global drain, so nothing guarantees it), and a restart lost the
   * bit entirely.
   *
   * The durable question is "HAS THE CAUSAL STREAM REPORTED A FAILURE IN THIS
   * TURN". If it has, that stream owns the failure and the state shadow of it is
   * dropped unread — no ordering to lose, and the evidence is a persisted event,
   * so a restart does not change the answer.
   *
   * MY FIRST ANSWER WAS "DOES THIS SESSION HAVE A CAUSAL STREAM AT ALL", AND IT
   * WAS WRONG (POD-2414 third pass). Every accepted coarse event writes a
   * checkpoint and the checkpoint records no disposition, so a terminal
   * runtime-contract session that emits only `state` and `turn/completed` — and
   * never a `turn/failed` in its life — answered yes. Its `errored` recovery ask
   * was then suppressed as the duplicate of a causal failure that did not exist,
   * and a session waiting on a human went silent. The old in-memory
   * `driverDeclaredFatal` would never have been set for that shape; making the
   * bit durable must not also make it broader.
   *
   * Absent (hook-driven Claude, the uninstrumented kinds), this is false and the
   * state path remains the only evidence there is — which is exactly the case
   * this issue exists to serve.
   */
  private async causalStreamOwnsFailures(sessionId: SessionId): Promise<boolean> {
    return (await this.deps.causalFailuresOwned?.(sessionId)) ?? false
  }

  private async reopen(row: InteractionRow, answeredBy: InteractionAnsweredBy): Promise<boolean> {
    return await this.deps.sessionWrite(row.sessionId, async (stored) =>
      stored.ended ? false : await this.deps.store.reopen(row.id, answeredBy),
    )
  }

  // -- reads ----------------------------------------------------------------

  /** The durable row → the wire shape. Exposed because the feed publisher needs
   *  it and must not own a second copy of the projection. */
  wireOf(row: InteractionRow): PendingInteractionWire {
    return toWire(row)
  }

  async listOpen(sessionId?: SessionId): Promise<PendingInteractionWire[]> {
    return (await this.deps.store.listOpen(sessionId)).map(toWire)
  }

  /** Every open ask of the sessions this person owns (POD-8700): a member's enumeration. */
  async listOpenOwnedBy(ownerUserId: UserId): Promise<PendingInteractionWire[]> {
    return (await this.deps.store.listOpenOwnedBy(ownerUserId)).map(toWire)
  }

  async get(id: string): Promise<PendingInteractionWire | null> {
    const row = await this.deps.store.get(id)
    return row ? toWire(row) : null
  }

  async listForSession(sessionId: SessionId, limit?: number): Promise<PendingInteractionWire[]> {
    return (await this.deps.store.listForSession(sessionId, limit)).map(toWire)
  }

  // -- synthesis ------------------------------------------------------------

  /**
   * THE INGRESS — record an ask, whoever observed it.
   *
   * This is the seam W5's opencode driver and W6's codex driver land on, and it
   * is public for that reason: a driver that watched a `permission.updated`
   * event knows strictly more than the bus subscription does, and must be able
   * to say so rather than have the server re-derive a worse version.
   *
   * THE CALLER'S IDENTITY SURVIVES. `id` is taken as given — W3's terminal
   * driver mints `ask:<transitionId>`, a server driver has a provider request id
   * — because that id is what the driver will need to answer THROUGH later. Only
   * a caller that supplies none gets a server mint.
   *
   * `fingerprint` is likewise the caller's when supplied: a driver with reliable
   * ask identity should not have the server guess a digest for it. When absent
   * the server computes one, and consults it only where the source says identity
   * is unreliable (see {@link hasReliableIdentity}).
   *
   * Returns the row now open for this ask — the fresh one, or the duplicate it
   * collapsed into — or `null` when `guard` refused it.
   *
   * `guard` (POD-8108) is the internal callers' check, run inside the insert's transaction with
   * the session's stored row ({@link AskGuard}): a state handler asks only while the stored state
   * is still the state it was called for. A driver passes none. What follows the insert (the
   * announcement, a default answer) runs after its commit, as without one.
   */
  async ask(input: {
    interaction: InteractionAskSpec & {
      id?: string
      sessionId: SessionId
      source: InteractionSource
      answerable: InteractionAnswerability
      askedAt?: string
      expiresAt?: string
      fingerprint?: string
    }
    guard?: AskGuard
    /** The machine process's delivery, for a default answer the policy types (POD-8167). */
    delivery?: InteractionDelivery
  }): Promise<{ row: PendingInteractionWire; inserted: boolean } | null> {
    const a = input.interaction
    const spec = { kind: a.kind, payload: a.payload } as InteractionAskSpec
    const fingerprint =
      a.fingerprint ??
      interactionFingerprint(
        a.sessionId,
        spec,
        // A caller with reliable identity and no fingerprint of its own still
        // must not have two distinct asks merged; its supplied id is the
        // discriminator, and falling back to the ask instant covers a mint.
        hasReliableIdentity(a.source) ? (a.id ?? this.deps.now()) : undefined,
      )
    const recorded = await this.deps.sessionWrite(a.sessionId, async (stored) => {
      if (input.guard && !(await input.guard(stored))) return null
      const saved = await this.deps.store.insert({
        id: a.id === undefined ? `ixn_${randomUUID()}` : await this.rowIdFor(a.sessionId, a.id),
        sessionId: a.sessionId,
        kind: a.kind,
        payload: a.payload,
        source: a.source,
        answerable: a.answerable,
        fingerprint,
        askedAt: a.askedAt ?? this.deps.now(),
        ...(a.expiresAt ? { expiresAt: a.expiresAt } : {}),
      })
      if (!stored.ended) return saved
      await this.deps.store.closeSession(a.sessionId, 'expired', this.deps.now())
      return { ...saved, row: (await this.deps.store.get(saved.row.id)) ?? saved.row }
    })
    if (recorded === null) return null
    const { row, inserted } = recorded
    // A collapsed duplicate must not re-announce — see the header.
    if (inserted && row.status === 'asked') {
      this.announce(row)
      await this.applyDefaultAnswer(row, spec, input.delivery)
    }
    const settled = (await this.deps.store.get(row.id)) ?? row
    return { row: toWire(settled), inserted }
  }

  /**
   * THIS SESSION'S ROW FOR A DRIVER'S ASK ID (POD-7763) — see `./identity`.
   *
   * The driver's id when no other session owns it, else the session-scoped id.
   * `row` is this session's existing row under that id, if any. `null` only when
   * both ids belong to other sessions, which no driver produces: the caller
   * treats it as an ask it cannot place.
   */
  private async ownRow(
    sessionId: SessionId,
    driverId: string,
  ): Promise<{ id: string; row: InteractionRow | null } | null> {
    const direct = await this.deps.store.get(driverId)
    if (!direct || direct.sessionId === sessionId) return { id: driverId, row: direct }
    const scopedId = sessionScopedInteractionId(sessionId, driverId)
    const scoped = await this.deps.store.get(scopedId)
    if (!scoped || scoped.sessionId === sessionId) return { id: scopedId, row: scoped }
    return null
  }

  private async rowIdFor(sessionId: SessionId, driverId: string): Promise<string> {
    const own = await this.ownRow(sessionId, driverId)
    if (own) return own.id
    throw new TRPCError({ code: 'CONFLICT', message: 'interaction identity collision' })
  }

  /**
   * A session's agent state moved: open an ask if the new state is one, close the open ones if it
   * is not. Called once per stored live state, after its commit (`agentStateReactions`).
   *
   * THE ORDER OF TWO HANDLERS IS THE DATABASE'S (POD-8108). A handler reads slowly first (the
   * driver family, the routing, a question's options from the transcript, the login provider)
   * and writes nothing; then ONE write transaction reads the session's stored agent state and
   * acts only while it is still the state this handler was called for ({@link stillCurrent}).
   * A newer stored state makes this handler stale: it writes nothing, and the newer state's own
   * handler makes the rows right. So a slow "asks" cannot insert behind a "works again" that
   * already ran (a card on a running session), and a slow "works again" cannot close the row of
   * a newer "asks" (a blocked session with no card), in one process or across two during a
   * machine link's move. No fingerprint is recomputed in the transaction: a question's
   * fingerprint hashes the transcript's options, which only the slow read has.
   *
   * BOTH HALVES MATTER. Opening without closing would leave a permission ask
   * open forever after the operator answered it in the terminal — the aggregate
   * would then be lying about which sessions are blocked, which is worse than
   * not having it. Leaving `blocked` is the observable proof the ask is gone,
   * whoever resolved it.
   */
  async onStateChanged(
    input: {
      sessionId: SessionId
      next: AgentState
    },
    /** The machine process's delivery: whether the session's driver owns its asks. */
    delivery?: InteractionDelivery,
  ): Promise<void> {
    try {
      // The protocol driver already owns server-family asks; don't synthesize
      // a terminal classifier shadow. Unknown families keep legacy behavior.
      if ((await this.deps.driverFamilyForSession?.(input.sessionId)) === 'server') {
        await this.closeForState(
          input.sessionId,
          input.next,
          'server-family interactions are owned by the protocol driver',
          (row) => STATE_DERIVED_SOURCES.has(row.source),
        )
        return
      }
      const driverOwned = await delivery?.contractRouted?.(input.sessionId)
      // The driver raises its session's questions and permission requests itself, also one it
      // cannot read. A plan and a sign-in come from the state alone.
      const { state, need } = input.next
      if (driverOwned && state === 'blocked' && !asksForPlan(need) && need?.kind !== 'auth') return
      const questionOptions =
        input.next.state === 'blocked' && input.next.need?.kind === 'question'
          ? await this.readQuestionOptions(input.sessionId)
          : undefined
      const provider =
        input.next.state === 'error' || input.next.need?.kind === 'auth'
          ? await this.deps.loginProviderForSession?.(input.sessionId)
          : undefined
      const ask = synthesizeAsk(input.sessionId, input.next, {
        questionOptions,
        ...(provider ? { provider } : {}),
      })
      // THE CAUSAL STREAM OWNS THIS FAILURE — see {@link causalStreamOwnsFailures}.
      // The `errored` state is the compatibility shadow of a turn the driver has
      // already reported with a disposition the legacy arm cannot see.
      if (
        ask?.spec.kind === 'recovery' &&
        input.next.state === 'error' &&
        (await this.causalStreamOwnsFailures(input.sessionId))
      ) {
        return
      }
      // Scoped to what this path synthesized — see {@link STATE_DERIVED_SOURCES}. A driver's
      // own ask is not this path's to close or supersede.
      const owns = (row: InteractionRow): boolean =>
        STATE_DERIVED_SOURCES.has(row.source) &&
        !(driverOwned && (row.kind === 'question' || row.kind === 'permission'))
      // A TERMINAL DRIVER THAT RESTARTED NO LONGER KNOWS ITS OWN MENU: it raises the one that stands
      // under a new id, or none when it was answered meanwhile, so it never closes this row. A
      // state that began after the menu and asks nothing is proof that the menu is gone.
      const outlived = (row: InteractionRow): boolean =>
        driverOwned === true &&
        state !== 'unknown' &&
        row.answerable === 'keystroke-emulated' &&
        (row.kind === 'question' || row.kind === 'permission') &&
        Date.parse(row.askedAt) < Date.parse(input.next.since)
      if (!ask) {
        // SUPERSEDED, not expired: the overwhelmingly common cause is a person
        // answering at the terminal, which is a resolution. A list that
        // reported those as expirations would read as a pile of failures.
        await this.closeForState(
          input.sessionId,
          input.next,
          'the session left the asking state',
          (row) => owns(row) || outlived(row),
        )
        return
      }
      // ONE INTERNAL CALLER of the public ingress: the bus path has no more
      // authority than a driver does, and routing it through `ask()` is what
      // keeps the two from growing separate insert/publish/auto-answer logic.
      await this.ask({
        delivery,
        interaction: {
          ...ask.spec,
          sessionId: input.sessionId,
          source: ask.source,
          answerable: ask.answerable,
          fingerprint: ask.fingerprint,
        },
        guard: async (stored) => {
          if (!stillCurrent(stored, input.next)) {
            log.debug('a newer agent state was stored; this ask is not opened', {
              sessionId: input.sessionId,
              state: input.next.state,
            })
            return false
          }
          // A state that re-reports the SAME ask leaves the open row alone; a state
          // that reports a DIFFERENT one closes the stale row first, because two
          // open asks on one terminal session would both claim the same menu.
          for (const open of await this.deps.store.listOpen(input.sessionId)) {
            if (owns(open) && open.fingerprint !== ask.fingerprint) await this.supersede(open.id)
          }
          return true
        },
      })
    } catch (err) {
      // NEVER THROWS INTO THE BUS. This is an observer; a fault here must not
      // break the state-change fan-out that the badge and the inbox ride on.
      log.warn('interaction synthesis failed', { err, sessionId: input.sessionId })
    }
  }

  /**
   * A QUESTION'S ITEM WAS STORED (POD-9056). The synthesis of a question reads its options from
   * the store, and a state change can arrive before the question's item is stored: the question
   * was then opened without them. The machine role calls this once the item is stored, and the
   * stored state's handler runs again: its ask now has the options, a different fingerprint, so
   * it supersedes the optionless one. A session no longer asking a question is left alone; a
   * state that moved meanwhile has its own handler.
   */
  async onQuestionItemStored(sessionId: SessionId, delivery?: InteractionDelivery): Promise<void> {
    let state: AgentState | undefined
    try {
      state = await this.deps.storedAgentState?.(sessionId)
    } catch (err) {
      log.warn('stored state read failed; the question keeps the options it has', {
        err,
        sessionId,
      })
      return
    }
    if (!state || !asksQuestion(state)) return
    await this.onStateChanged({ sessionId, next: state }, delivery)
  }

  /**
   * A state handler's close (POD-8108): in one write transaction, only while `next` is still the
   * session's stored state ({@link stillCurrent}).
   *
   * A SESSION WITH NOTHING THIS CLOSER OWNS OPENS NO TRANSACTION: most state changes ask nothing
   * and have nothing open, and this keeps them at the one read they cost before. Skipping is
   * safe because the rows it owns (`hook`, `screen-classifier`) are inserted by a state handler
   * only while its own state is the stored one (a terminal driver's row it missed is closed by
   * the driver, or by the next state). If this state is current, such an insert after
   * the read is this state's own (none: it asks nothing); if it is stale, it closes nothing.
   */
  private async closeForState(
    sessionId: SessionId,
    next: AgentState,
    why: string,
    only: (row: InteractionRow) => boolean,
  ): Promise<void> {
    if (!(await this.deps.store.openOrUnsettled(sessionId)).some(only)) return
    await this.deps.sessionWrite(sessionId, async (stored) => {
      if (!stillCurrent(stored, next)) {
        log.debug('a newer agent state was stored; its handler closes the asks', {
          sessionId,
          state: next.state,
        })
        return
      }
      await this.closeOpen(sessionId, 'superseded', why, only)
    })
  }

  /**
   * THE FAILURE INGRESS — a causal turn event, from the runtime event gate
   * (POD-2414; spec §3 "Failure semantics").
   *
   * This is the second half of the routing rule the contract states as an
   * invariant: needs-human failures materialize as PendingInteractions. The
   * classification is `materialize.ts`'s, shared with the state path, so a
   * driver that reports `TurnFailed{disposition:'needs-human'}` and a daemon
   * that reports an `errored` phase produce the same ask for the same cause.
   *
   * BOTH DIRECTIONS ARE HERE, and the closing half matters as much as the
   * opening one. A turn that STARTS or COMPLETES is proof the session is not
   * waiting on a credential or a resume decision any more — whoever fixed it —
   * so the stale row closes. Without that, the first billing failure of a
   * session's life would pin a row open for the rest of it.
   *
   * THE OPENING HALF ASKS ONLY WHILE NO LATER TURN IS STORED (POD-8108): its insert transaction
   * reads the session's runtime event checkpoint ({@link InteractionServiceDeps.turnEpochOf}),
   * which the gate saves with every event before projecting it. A later turn's start, already
   * projected or not, has moved it past the failed turn, and that start closes such an ask, so
   * a slow failure handler never opens one behind it.
   *
   * DEDUPE IS BY FINGERPRINT AND DELIBERATELY HAS NO OCCURRENCE DISCRIMINATOR.
   * A session hitting the same wall on three consecutive turns is one blocked
   * session, not three asks; the partial unique index collapses them while the
   * first is still open, and a genuinely new failure after the first is answered
   * opens a fresh row.
   *
   * SAFE TO REPEAT, because the gate's board projector may replay it: the
   * durable event-id cursor advances only after this resolves, so a crash
   * between commit and projection re-delivers the event. Insert-on-conflict and
   * a close that no-ops on an already-closed row are what make that harmless.
   */
  async onTurnEvent(
    input: {
      sessionId: SessionId
      ev: TurnEvent
      at: string
      /** The harness a `login` ask should name as the provider, when the caller
       *  knows it. */
      provider?: string
    },
    /** The machine process's delivery, for a default answer to the ask a failure opens. */
    delivery?: InteractionDelivery,
  ): Promise<void> {
    try {
      if (input.ev.ev !== 'failed') {
        await this.transact(
          async () =>
            await this.closeOpen(
              input.sessionId,
              'superseded',
              'a turn boundary passed, so the session is no longer blocked on it',
              (row) => TURN_BOUNDARY_RESOLVES.has(row.kind),
            ),
        )
        return
      }
      const failedTurn = input.ev.turnEpoch
      const provider =
        (await this.deps.loginProviderForSession?.(input.sessionId)) ?? input.provider
      const spec = materializeFailure({
        evidence: 'turn-failed',
        reason: input.ev.reason,
        disposition: input.ev.disposition,
        ...(input.ev.detail ? { detail: input.ev.detail } : {}),
        ...(provider ? { provider } : {}),
      })
      if (!spec) return
      await this.ask({
        delivery,
        interaction: {
          ...spec,
          sessionId: input.sessionId,
          // THE DRIVER OBSERVED IT. `protocol` is the provenance of a causal
          // event off the contract stream, and it is what keeps this row out of
          // the state path's supersede sweep.
          source: 'protocol',
          // NOT `structured`, and the distinction is the honest one: the ask
          // came over a protocol, but the ANSWER is prose the durable send path
          // delivers ("continue where you left off"), not a reply to a request
          // id the harness is holding open. Claiming `structured` would route it
          // to a driver with nothing to reply to.
          answerable: 'keystroke-emulated',
          askedAt: input.at,
          fingerprint: interactionFingerprint(input.sessionId, spec),
        },
        guard: async () => {
          const turn = await this.deps.turnEpochOf(input.sessionId)
          if (turn === undefined || turn <= failedTurn) return true
          log.debug('a later turn was stored; the failed turn opens no ask', {
            sessionId: input.sessionId,
            failedTurn,
            turn,
          })
          return false
        },
      })
    } catch (err) {
      // Never throws into the projector — a fault here must not stall the
      // board's durable cursor behind an interaction the aggregate could not
      // record. The event is logged and the stream keeps moving.
      log.warn('failure materialization failed', { err, sessionId: input.sessionId })
    }
  }

  /**
   * Admitted interaction events share the runtime gate's durable projection.
   * Asked events preserve the driver's identity and enrich that same row;
   * resolution events retire it. Terminal evidence remains keystroke-emulated.
   *
   * SUPERSEDED, NOT ANSWERED, for the `answered` arm — the aggregate did not
   * record the decision and must not claim to know what it was. `expired` is
   * expired: the harness withdrew the ask and nobody decided anything.
   *
   * Safe to repeat: `close` guards on `status = 'asked'`, so a row this
   * aggregate already answered is untouched, which is exactly the common case —
   * an answer the driver applied (`session.answer`) comes straight back as an
   * `answered` event from the driver that applied it. Such a row whose delivery
   * is not proven yet is marked overtaken: the driver settled the ask, so a
   * failed delivery must not reopen it (POD-8064).
   *
   * Each arm writes in one transaction (POD-8108): the replacement menu's close and its insert
   * in the ask's, the resolution's close of its named row in its own.
   */
  async onInteractionResolved(
    input: {
      sessionId: SessionId
      ev: InteractionEvent
    },
    /** The machine process's delivery, for a default answer to the ask it opens. */
    delivery?: InteractionDelivery,
  ): Promise<void> {
    if (input.ev.ev !== 'asked') {
      await this.transact(async () => await this.applyInteractionResolved(input))
      return
    }
    const interaction = input.ev.interaction
    if (interaction.sessionId !== input.sessionId)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'interaction session mismatch' })
    // A plan on a terminal is one card, and the session's state raises it ({@link asksForPlan}).
    if (interaction.answerable === 'keystroke-emulated' && isPlanPermission(interaction)) return
    // ANOTHER SESSION'S ID IS NOT A CONFLICT (POD-7763): this session's ask
    // takes its session-scoped id, a distinct interaction. Refusing it
    // stalled the board projection on 2026-11-30.
    const own = await this.ownRow(input.sessionId, interaction.id)
    if (!own) {
      log.warn('interaction id owned by other sessions; ask not recorded', {
        sessionId: input.sessionId,
        interactionId: interaction.id,
      })
      return
    }
    const existing = own.row
    if (existing) {
      if (
        existing.status === 'asked' &&
        JSON.stringify(existing.payload) !== JSON.stringify(interaction.payload)
      ) {
        if (!(await this.deps.store.enrich(existing.id, interaction.payload))) return
        const row = await this.deps.store.get(existing.id)
        if (row) this.announce(row)
      }
      return
    }
    await this.ask({
      delivery,
      interaction: {
        ...interaction,
        id: own.id,
        // Driver identity is authoritative even when its evidence is classified.
        // Equal-looking replacement menus must not inherit the old answer authority.
        fingerprint: `runtime:${own.id}`,
      },
      guard: async () => {
        // The same ask delivered twice at once: the first insert stands, and the second must
        // not close it as a replacement menu.
        if (await this.deps.store.get(own.id)) return false
        if (interaction.answerable === 'keystroke-emulated') {
          await this.closeOpen(
            input.sessionId,
            'superseded',
            'the driver observed a replacement menu',
            (row) => row.kind === 'question' || row.kind === 'permission',
          )
        }
        return true
      },
    })
  }

  private async applyInteractionResolved(input: {
    sessionId: SessionId
    ev: InteractionEvent
  }): Promise<void> {
    if (input.ev.ev === 'asked') return
    const row = (await this.ownRow(input.sessionId, input.ev.id))?.row
    // A resolution for a row this server never saw is not an error: the ask may
    // predate the aggregate's knowledge of the session, or belong to a replica.
    if (!row) return
    if (row.status === 'answered') {
      await this.deps.store.overtake(row.id, this.deps.now())
      return
    }
    if (
      !(await this.deps.store.close(
        row.id,
        input.ev.ev === 'expired' ? 'expired' : 'superseded',
        this.deps.now(),
      ))
    )
      return
    const settled = await this.deps.store.get(row.id)
    if (settled) this.announce(settled)
  }

  /**
   * Close the session's open asks the closer owns, in the caller's transaction. An ANSWERED row
   * of the same set whose delivery is not proven yet (`ordered`, `unverified`) cannot be closed,
   * and the session is past it all the same: it is marked overtaken
   * (`InteractionsRepository.overtake`), so a delivery that fails afterwards does not reopen it
   * on a session that moved on (POD-8064). A session's exit is the reaction
   * `interactions.close-for-ended-session` (`reactions.ts`), not this.
   */
  private async closeOpen(
    sessionId: SessionId,
    status: 'expired' | 'superseded',
    why: string,
    only: (row: InteractionRow) => boolean,
  ): Promise<void> {
    // Row by row rather than in one statement. The set is at most a handful — an open ask means
    // a session is blocked — and a predicate the caller owns cannot be pushed into SQL without
    // this module deciding for every future caller which columns a filter may name.
    for (const row of await this.deps.store.openOrUnsettled(sessionId)) {
      if (!only(row)) continue
      if (row.status === 'answered') {
        await this.deps.store.overtake(row.id, this.deps.now())
        continue
      }
      if (!(await this.deps.store.close(row.id, status, this.deps.now()))) continue
      const settled = await this.deps.store.get(row.id)
      if (settled) this.announce(settled)
      log.debug('interaction closed', { id: row.id, status, why })
    }
  }

  private async supersede(id: string): Promise<void> {
    if (!(await this.deps.store.close(id, 'superseded', this.deps.now()))) return
    const row = await this.deps.store.get(id)
    if (row) this.announce(row)
  }

  /** The transcript tail's last AskUserQuestion, as raw prompts. */
  private async readQuestionOptions(
    sessionId: SessionId,
  ): Promise<QuestionPromptInput[] | undefined> {
    // THE READ IS AN ENRICHMENT, NEVER A PRECONDITION (POD-2414 review, P0/1).
    //
    // This returns the OPTIONS on a live menu. Letting it throw took the whole
    // synthesis down with it — `onStateChanged`'s outer catch logged and
    // returned — so one transient RPC rejection left a session sitting on a
    // native menu with NO enumerable row, and nothing later was obliged to
    // re-report the same state. That is precisely the bug this aggregate
    // exists to prevent, reintroduced through its own code path.
    //
    // Undefined instead: the caller synthesizes the optionless question, which
    // says "this session is blocked and Podium could not read the prompt" —
    // true, visible, and honest about what it does not know.
    let items: Awaited<ReturnType<InteractionServiceDeps['readTranscript']>>['items']
    try {
      ;({ items } = await this.deps.readTranscript({
        sessionId,
        direction: 'before',
        limit: TRANSCRIPT_TAIL,
      }))
    } catch (err) {
      log.warn('transcript read failed; synthesizing the ask without its options', {
        err,
        sessionId,
      })
      return undefined
    }
    const q = [...items]
      .reverse()
      .find((i) => i.role === 'tool' && i.toolName === 'AskUserQuestion' && i.toolInputJson)
    if (!q?.toolInputJson) return undefined
    try {
      const parsed = JSON.parse(q.toolInputJson) as { questions?: unknown }
      return Array.isArray(parsed.questions)
        ? (parsed.questions as QuestionPromptInput[])
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The default answer table, applied at ask time.
   *
   * Only kinds WITH a default are touched, and the recorded `answeredBy` is
   * `policy` so the audit trail distinguishes "a human decided this" from "a
   * default did". A failed auto-answer leaves the row open — escalating to a
   * human is the correct outcome of a policy that could not act.
   */
  private async applyDefaultAnswer(
    row: InteractionRow,
    spec: InteractionAskSpec,
    delivery: InteractionDelivery | undefined,
  ): Promise<void> {
    const answer = defaultAnswerFor(spec)
    if (!answer) return
    const outcome = await this.answer(
      {
        id: row.id,
        answer,
        answeredBy: 'policy',
        principal: this.deps.policyPrincipal(),
      },
      delivery,
    )
    // ORDERED: the driver applies it, and the end of its `session.answer` command decides the
    // rest, a default that could not be applied included (`answer-command.ts`).
    if (outcome.ok) return
    // ACCEPTED BUT UNDELIVERED IS THE CASE THAT SWALLOWS THE ASK (POD-2414).
    //
    // `answer()` claims the row BEFORE delivering, so a delivery that fails
    // afterwards leaves it `answered` with `deliveredVia: 'unverified'`. For a
    // human that is the honest report — your answer was recorded and could not
    // be proven to land. For the POLICY it is wrong: the row leaves `listOpen`
    // and the feed, so a session that stalled at a prompt the default could not
    // deliver becomes a session stalled with nothing on any surface. §4's order
    // is policy, then triage, then a human — so a policy that could not act
    // hands it back.
    //
    // THE ROW'S OWN STATE DECIDES THAT, NOT THE OUTCOME. A refusal that never
    // claimed the row (or that reopened it) leaves it open, which IS the
    // escalation and needs nothing; a claimed row with an unproven delivery is
    // the one to hand back.
    if (outcome.reason === 'partial-delivery') return
    const settled = await this.deps.store.get(row.id)
    if (settled?.status !== 'answered' || settled.deliveredVia !== 'unverified') {
      log.debug('default answer declined', { id: row.id, reason: outcome.reason })
      return
    }
    // OVERTAKEN WHILE DELIVERING: a turn boundary, a state change or the
    // driver's own resolution passed while this answer was out, and marked the
    // row (`expiredAt`, see {@link closeOpen}). The session is not blocked on it
    // any more, so reopening would invent a card on a running session. The
    // reopen below guards on the same mark, in its own statement.
    if (settled.expiredAt !== null) return
    // A FRESH DUPLICATE IS ALREADY THE ESCALATION. Between the claim and here a
    // re-observation can have opened another row for the same fingerprint, and
    // the partial unique index would refuse a second open one — correctly, since
    // the session is visibly blocked either way.
    if (await this.deps.store.openByFingerprint(row.sessionId, row.fingerprint)) return
    if (!(await this.reopen(row, 'policy'))) return
    const reopened = await this.deps.store.get(row.id)
    if (reopened) this.announce(reopened)
    log.info('default answer could not be delivered; escalating to a human', {
      id: row.id,
      kind: row.kind,
      detail: outcome.detail,
    })
  }

  // -- answering ------------------------------------------------------------

  /**
   * Answer an ask. IDEMPOTENT: the second call gets a typed error, never a
   * second delivery.
   *
   * ORDER MATTERS AND IS DELIBERATE — the row is claimed BEFORE the answer is
   * delivered. Delivering first would leave a window in which two concurrent
   * answers both pass the status check and both type digits at the menu, which
   * on a `keystroke-emulated` session is not recoverable. Claiming first can
   * instead leave a row marked answered whose delivery then failed; that case is
   * recorded honestly as `deliveredVia: 'unverified'` and surfaced, rather than
   * silently reopened. The spec's own send vocabulary draws the same line for
   * the same reason.
   */
  async answerChoices(
    input: {
      sessionId: SessionId
      interactionId?: string
      choices?: import('../sessions/inbox').AnswerChoice[]
      skip?: boolean
      principal: InboxPrincipalReference
    },
    /** The machine process's delivery (see {@link answer}). */
    delivery?: InteractionDelivery,
  ): Promise<InteractionAnswerOutcome> {
    if (!input.interactionId) return { ok: false, reason: 'unknown-interaction' }
    const row = (await this.ownRow(input.sessionId, input.interactionId))?.row
    if (row?.kind !== 'question') {
      return { ok: false, reason: 'unknown-interaction' }
    }
    return await this.answer(
      {
        id: row.id,
        answer: {
          kind: 'question',
          ...(input.skip ? { skip: true as const } : {}),
          selections: (input.choices ?? []).map((choice) =>
            'freeText' in choice
              ? {
                  optionIndices: choice.otherIndex === undefined ? [] : [choice.otherIndex],
                  text: choice.freeText,
                }
              : { optionIndices: choice.optionIndices },
          ),
        },
        principal: input.principal,
        answeredBy:
          input.principal.kind === 'user'
            ? 'human'
            : input.principal.kind === 'agent'
              ? 'agent'
              : 'policy',
      },
      delivery,
    )
  }

  async answer(
    input: AnswerInput,
    /**
     * The machine process's delivery (POD-8167): an answer the driver does not apply is typed
     * through it. Without it such an answer is refused before its row is claimed.
     */
    delivery?: InteractionDelivery,
  ): Promise<InteractionAnswerOutcome & { detail?: string }> {
    const row = await this.deps.store.get(input.id)
    if (!row) return { ok: false, reason: 'unknown-interaction' }
    if (row.status === 'answered') return { ok: false, reason: 'already-answered' }
    if (row.status === 'expired') return { ok: false, reason: 'expired' }

    // SUPERSEDED READS AS ALREADY-ANSWERED, not expired, and the distinction is
    // the caller's not ours: the overwhelmingly common way a row supersedes is a
    // person answering at the terminal. "Expired" would tell an operator their
    // answer was too late for an ask nobody handled; "already answered" tells
    // them the true thing, which is that somebody got there first.
    if (row.status === 'superseded') return { ok: false, reason: 'already-answered' }

    // ---------------------------------------------------------------------
    // THE UNSHIPPED PATHS REFUSE HERE — BEFORE THE ROW IS CLAIMED.
    // ---------------------------------------------------------------------
    // Order is the whole point. Refusing after the claim would mark the ask
    // ANSWERED and drop it out of `listOpen`, so a session that is still sitting
    // on a permission prompt would vanish from the one list whose promise is
    // that a blocked session appears in it. The ask stays open and the refusal
    // is typed.
    const unsupported = unsupportedAnswerReason(row, {
      structuredDelivery: this.deps.driverAnswers !== undefined,
    })
    if (unsupported) return { ok: false, reason: 'not-yet-supported', detail: unsupported }

    const spec = { kind: row.kind, payload: row.payload } as InteractionAskSpec
    let answer: InteractionAnswer
    if (input.answer) {
      if (input.answer.kind !== row.kind) {
        return {
          ok: false,
          reason: 'unknown-interaction',
          detail: `answer is for a ${input.answer.kind} ask; this one is ${row.kind}`,
        }
      }
      answer = input.answer
    } else {
      const resolved = resolveAnswerText(spec, input.text ?? '')
      if (!resolved.ok)
        return { ok: false, reason: 'unknown-interaction', detail: resolved.message }
      answer = resolved.answer
    }

    // THE DRIVER APPLIES IT: the claim and its `session.answer` command commit together, and the
    // caller hears "ordered", not "delivered" (POD-8064).
    if (await this.answeredByDriver(row, answer, delivery))
      return await this.orderDriverAnswer(row, answer, input)
    // Typed by the resident session only: a process that holds none refuses before the claim.
    if (delivery === undefined) {
      return { ok: false, reason: 'not-yet-supported', detail: NO_DELIVERY_HERE }
    }

    const claimed = await this.deps.store.answer({
      id: row.id,
      answer,
      answeredBy: input.answeredBy,
      // Provisional; corrected below once delivery reports. A row that crashes
      // between here and there reads as "answered, delivery unproven", which is
      // the true statement.
      deliveredVia: 'unverified',
      at: this.deps.now(),
    })
    // Lost the race with a concurrent answer — the other one is the answer.
    if (!claimed) return { ok: false, reason: 'already-answered' }

    const delivered = await this.deliver(row, answer, input, delivery)
    /**
     * A TYPED REFUSAL, AND THE REASON DECIDES (POD-2414 re-verdict, P0/1).
     *
     * The server's own routes reach here with a reason only for a PRE-SEND
     * refusal: nothing was typed. A THROWN send never does — the digits may or
     * may not have landed on the menu, and reopening on a guess could produce a
     * second set of keystrokes at a menu that already moved. `unverified` is the
     * honest record there, and it stays. The driver's own answers never come
     * here: they are the `session.answer` command, whose end applies the same
     * table (`answer-command.ts`, POD-8064).
     */
    if (!delivered.ok && delivered.refusal) {
      if (REFUSAL_KEEPS_ASK_OPEN.has(delivered.refusal)) {
        if (await this.reopen(row, input.answeredBy)) {
          const reopened = await this.deps.store.get(row.id)
          if (reopened) this.announce(reopened)
        }
        // The refusal is reported as itself, not flattened to one word: a
        // surface renders a permanent limitation differently from a lost reply,
        // and a caller retries only one of them.
        return { ok: false, reason: delivered.refusal, detail: delivered.detail }
      }
      if (REFUSAL_RETIRES_ASK.has(delivered.refusal)) {
        // The request is gone. `expired` is the session ending under the ask;
        // `already-answered` is somebody reaching it first — which is a
        // supersession, not an expiry, and the row says so.
        const closed = await this.deps.store.retireClaimed(
          row.id,
          delivered.refusal === 'expired' ? 'expired' : 'superseded',
          this.deps.now(),
          input.answeredBy,
        )
        if (closed) {
          const retired = await this.deps.store.get(row.id)
          if (retired) this.announce(retired)
        }
        return { ok: false, reason: delivered.refusal, detail: delivered.detail }
      }
      // `unknown-interaction` keeps the row as claimed — see the table — but it
      // is still a refusal, and reporting `ok: true` for it would tell an
      // operator their answer landed on a request the driver just said it does
      // not have. Record the (unverified) delivery, then say what happened.
      await this.deps.store.recordDelivery(row.id, delivered.via)
      const unresolved = await this.deps.store.get(row.id)
      if (unresolved) this.announce(unresolved)
      return { ok: false, reason: delivered.refusal, detail: delivered.detail }
    }
    // `recordDelivery`, not a second `answer`: that one guards on
    // `status = 'asked'` — the guard IS the claim above — so it would update
    // nothing here and leave every delivered answer recorded as unverified.
    await this.deps.store.recordDelivery(row.id, delivered.via)
    const settled = await this.deps.store.get(row.id)
    if (settled) this.announce(settled)
    if (delivered.ok) return { ok: true }
    /**
     * THE UNTYPED FAILURE, REPORTED AS A FAILURE (POD-2414 third pass).
     *
     * This arm used to return `ok: true` with an apologetic detail string, which
     * is the aggregate telling an operator their answer landed when all it knows
     * is that delivery did not report success. Everything reaching here THREW on
     * the way out — the reply may have been applied and the transport lost on
     * the way back — so the row stays claimed and `unverified` rather than
     * risking a second application, and that half of the old behaviour is
     * deliberate and unchanged. What changes is what the CALLER is told.
     */
    return {
      ok: false,
      reason: 'delivery-failed',
      detail: `recorded, but delivery failed: ${delivered.detail}`,
    }
  }

  /**
   * CLAIM THE ROW AND ORDER ITS ANSWER, IN ONE TRANSACTION (POD-8064).
   *
   * The claim writes `deliveredVia: 'ordered'`, and the `session.answer` command that applies it
   * on the session's machine is created with it. A second answer loses the claim and creates
   * nothing; the command id is the row's, so the same claim never makes two commands. When the
   * mechanism refuses the command (a full backlog, a revoked machine) the claim rolls back with
   * it and the question stays open. A session that runs nowhere answers as the old delivery
   * did: the claim retires as `expired`.
   */
  private async orderDriverAnswer(
    row: InteractionRow,
    answer: InteractionAnswer,
    input: AnswerInput,
  ): Promise<InteractionAnswerOutcome & { detail?: string }> {
    const driver = this.deps.driverAnswers
    if (!driver) {
      return {
        ok: false,
        reason: 'not-yet-supported',
        detail: 'the authoritative answer gateway is unavailable',
      }
    }
    const at = this.deps.now()
    let ordered: 'ordered' | 'expired' | 'already-answered'
    try {
      ordered = await this.transact(async () => {
        const machineId = await driver.machineOf(row.sessionId)
        const claimed = await this.deps.store.answer({
          id: row.id,
          answer,
          answeredBy: input.answeredBy,
          deliveredVia: machineId === undefined ? 'unverified' : 'ordered',
          at,
        })
        if (!claimed) return 'already-answered'
        if (machineId === undefined) {
          await this.deps.store.retireClaimed(row.id, 'expired', at, input.answeredBy)
          return 'expired'
        }
        await driver.order({
          row,
          answer,
          answeredBy: input.answeredBy,
          answeredAt: at,
          principal: input.principal,
          machineId,
        })
        return 'ordered'
      })
    } catch (err) {
      // Nothing was claimed: the transaction rolled back with the refused command.
      return {
        ok: false,
        reason: 'delivery-failed',
        detail: `the answer could not be sent to its machine: ${describeError(err)}`,
      }
    }
    if (ordered === 'already-answered') return { ok: false, reason: 'already-answered' }
    const settled = await this.deps.store.get(row.id)
    if (settled) this.announce(settled)
    return ordered === 'expired' ? { ok: false, reason: 'expired' } : { ok: true, ordered: true }
  }

  private async transact<T>(work: () => Promise<T>): Promise<T> {
    return this.deps.transact === undefined ? await work() : await this.deps.transact(work)
  }

  /**
   * DOES THIS ANSWER BELONG TO THE DRIVER (POD-3986)?
   *
   * Two ways an ask reaches the driver's own `answer()`, through the machine
   * command `session.answer` ({@link orderDriverAnswer}, POD-8064):
   *
   * `structured` — the ask came from a protocol driver holding a request id
   * open, and answering means replying over that protocol. Unchanged.
   *
   * `keystroke-emulated` ON A CONTRACT SESSION — the ask is a live MENU, and
   * the driver that owns the session's input is the thing that presses it. The
   * server used to type those digits itself through `deliverNativeMenu` /
   * `deliver`, both of which write PTY bytes with no contract gate in front of
   * them; on a contract-routed session that is the server reaching around the
   * driver. The driver refuses an answer it cannot type and nothing is sent —
   * see the terminal driver's `answer()`, whose refusal keeps the ask open.
   *
   * PROSE IS EXCLUDED, and it is not a hedge. A `login` or
   * `recovery` answer is not a menu selection — it is text delivered as an
   * ordinary turn over the durable send path, which is why these two are the
   * exact set {@link deliver} gives `textFallback`. The synthesis that raises
   * them says the same thing in the other direction: they are deliberately NOT
   * `structured` because "the ANSWER is prose the durable send path delivers,
   * not a reply to a request id the harness is holding open. Claiming
   * `structured` would route it to a driver with nothing to reply to." Routing
   * them here would do precisely that.
   *
   * A keystroke `permission` or `plan-approval` answer never reaches this function
   * at all: {@link unsupportedAnswerReason} refuses it before the row is claimed.
   */
  private async answeredByDriver(
    row: InteractionRow,
    answer: InteractionAnswer,
    delivery: Pick<InteractionDelivery, 'contractRouted'> | undefined,
  ): Promise<boolean> {
    if (row.answerable === 'structured') return true
    if (row.answerable !== 'keystroke-emulated') return false
    if (answer.kind === 'login' || answer.kind === 'recovery') return false
    // Persisted provenance, independent of a later binding's delivery mode.
    // These fingerprints are minted only by the admitted runtime ingress.
    if (row.fingerprint === `runtime:${row.id}`) return true
    if (delivery?.contractRouted === undefined) return false
    return await delivery.contractRouted(row.sessionId)
  }

  /**
   * Hand the typed answer to the server's own delivery machinery: an answer the
   * driver does not apply ({@link answeredByDriver}). Every arm ends in text that
   * `deliverAnswerToSession` resolves against the live menu (or, with
   * `textFallback`, sends as an ordinary message), or in the native menu's keys.
   */
  private async deliver(
    row: InteractionRow,
    answer: InteractionAnswer,
    { principal, person }: Pick<AnswerInput, 'principal' | 'person'>,
    delivery: InteractionDelivery,
  ): Promise<{
    ok: boolean
    via: NonNullable<PendingInteractionWire['deliveredVia']>
    detail?: string
    /** The typed reason of a pre-send refusal. Absent when the send threw,
     *  where the failure is genuinely unknowable. {@link REFUSAL_KEEPS_ASK_OPEN}
     *  decides what it does to the row. */
    refusal?: AnswerRefusalReason
  }> {
    // The stored payload is opaque by design — see {@link InteractionRow} — and
    // the cast is the same one {@link unsupportedAnswerReason} makes for the
    // one field it reads. An ask with no readable options falls THROUGH to the
    // established route, which refuses it exactly as it did before: the
    // optionless "go look" card is unchanged.
    const readOptions =
      row.kind === 'question'
        ? ((row.payload as { questions?: readonly QuestionPrompt[] } | null | undefined)
            ?.questions ?? [])
        : []

    /**
     * THE MENU THIS ASK READ ITSELF (POD-2414).
     *
     * The route below answers a question by handing the delivery gate PROSE,
     * which it matches back against the transcript's last AskUserQuestion to
     * recover the digits. A screen-classified dialog has no such tool call —
     * Claude's onboarding and trust prompts are drawn by the CLI — so that
     * route refuses it with "no pending AskUserQuestion found in the transcript
     * tail", and the session stays blocked on a menu the app can see and cannot
     * press. {@link hasTranscriptCard} is the contract's own predicate for
     * "does a transcript item exist behind this", and it is what both shells
     * use to decide the same question about rendering.
     *
     * The options are taken from the ROW, which is the only place they exist
     * and also the safer place: matching against the transcript here could
     * resolve an answer against a stale AskUserQuestion whose menu has already
     * been replaced by this dialog.
     */
    if (
      answer.kind === 'question' &&
      readOptions.length > 0 &&
      readOptions.some((question) => question.options.length > 0) &&
      !hasTranscriptCard(row) &&
      delivery.deliverNativeMenu
    ) {
      const typed = await delivery.deliverNativeMenu({
        sessionId: row.sessionId,
        questions: readOptions,
        selections: answer.selections,
        principal,
      })
      if (typed.ok) return { ok: true, via: 'menu' }
      // PRE-SEND, ALL OF IT: the menu gate, the mapping, and the keystroke
      // path's own deliverability check all refuse before a byte moves, and
      // the keystroke path types nothing until every choice is expressible. So
      // this is a refusal the ask can be reopened on, not an unprovable send.
      return {
        ok: false,
        via: 'unverified',
        detail: typed.reason ?? 'the session would not take the answer',
        refusal: 'delivery-failed',
      }
    }
    const text = deliverableText(answer)
    if (text === null) {
      // TYPED, because this one is knowable: there is no keystroke form for this
      // answer kind here, so nothing was attempted and nothing can have landed.
      // The ask must stay open — the session is still blocked on it.
      return {
        ok: false,
        via: 'unverified',
        detail: `a ${answer.kind} answer has no keystroke form on this session`,
        refusal: 'not-yet-supported',
      }
    }
    const isMessage = answer.kind === 'login' || answer.kind === 'recovery'
    // These asks come from a turn that failed. A terminal agent then takes a person's words at
    // once and holds the server's back (POD-9036), so the person's answer goes out as theirs.
    // "Stop waiting" does not: sent at once it would only start the next failing turn.
    const asPerson = isMessage && !(answer.kind === 'login' && answer.outcome === 'cancelled')
    try {
      const result = await delivery.deliver({
        sessionId: row.sessionId,
        answer: text,
        principal: asPerson ? (person ?? principal) : principal,
        // A login report is PROSE, not menu digits: there is
        // no native menu for it, and the durable resumeAndSend path is how
        // it reaches the agent. A permission or question answer must hit the
        // live menu, so it gets no fallback — free text landing on top of an
        // open menu is the failure the delivery gate exists to prevent.
        //
        // A `recovery` verdict joins it (POD-2414): a resume decision and a
        // failure acknowledgement are prose too, and the ask that carries them
        // is raised precisely when there is no menu — at startup, or after a
        // turn died. `resumeAndSend` is the path that wakes a parked session and
        // queues while one is still starting, which is what makes a STARTING
        // recovery answerable instead of deadlocked.
        ...(isMessage ? { textFallback: true } : {}),
      })
      // ALSO TYPED, and this is the correction that matters (POD-2414 third
      // pass). Every `ok: false` from the delivery gate is a PRE-SEND refusal —
      // unknown session, no pending question, no parseable options, no match,
      // an index outside the menu's 1-9, or `answerAskUserQuestion` declining
      // outright. None of them type anything. The older comment here assumed
      // "the digits may already have landed" and kept the row resolved on that
      // basis; that is true of a THROWN send (below) and false of a refused
      // one, so a refused send now reopens the ask instead of leaving a card
      // gone from a session still sitting at the menu.
      if (!result.ok) {
        return {
          ok: false,
          via: 'unverified',
          detail: result.message,
          refusal: 'delivery-failed',
        }
      }
      return { ok: true, via: result.via }
    } catch (err) {
      return {
        ok: false,
        via: 'unverified',
        detail: describeError(err),
      }
    }
  }
}

/**
 * WHY THIS ASK CANNOT BE ANSWERED YET, or `null` if it can.
 *
 * Two paths are specified and deliberately unshipped, and both refuse rather
 * than degrade.
 *
 * PERMISSION BY KEYSTROKE — POD-707. The evidence file
 * (`docs/agents/evidence/pod-707-permission-menu.md` §5) lists what a PTY run
 * still has to establish: whether `1` approves an ordinary Bash ask or lands in
 * a `yesInputMode` field, whether Esc rejects cleanly, and whether the reject
 * path needs a settle delay. Until those are answered the ordinals are not
 * known to be stable per ask, which means a "deny" keystroke can approve. The
 * always-allow rows are worse: they are conditional and ordered per tool, so
 * they must never be pressed programmatically — `canAlwaysAllow` exists so a
 * surface can SAY the option is in the terminal, not so anything can reach it.
 *
 * STRUCTURED, ANY KIND — no protocol driver exists yet. W5/W6 land the first
 * one; this refusal is the clean seam they replace.
 *
 * Refusing leaves the session visibly blocked and a human answers at the
 * terminal, which is strictly better than a silent wrong keystroke reported as
 * success.
 */
export function unsupportedAnswerReason(
  row: {
    kind: InteractionRow['kind']
    answerable: InteractionRow['answerable']
    /** Only the `recovery` arm reads it, and only for its `reason` — the whole
     *  payload rather than that one field because this takes a stored ROW, and
     *  narrowing it here would make every caller destructure for one branch. */
    payload?: InteractionRow['payload']
  },
  capabilities: { structuredDelivery: boolean } = { structuredDelivery: false },
): string | null {
  if (row.answerable === 'structured') {
    // W5 (POD-2023) SHIPPED THE FIRST PROTOCOL DRIVER, so this is no longer a
    // blanket refusal — it is a refusal for a build with no route to one. An
    // opencode server session's ask is answered over REST against the harness's
    // own request id, which is the whole reason its `answerable` says
    // `structured` in the first place.
    return capabilities.structuredDelivery
      ? null
      : 'structured answering needs a protocol driver, and no structured delivery route is wired on this server'
  }
  // A RESUME-TIME RECOVERY HAS NO KEYSTROKE ROUTE (POD-2414 review, P0/2).
  //
  // `cache-miss` / `trust-prompt` are asked while the handle is still STARTING,
  // and answering one means resolving the prompt that is HOLDING it there. The
  // keystroke path cannot do that: every answer it can make is prose over the
  // durable send path, which queues an ordinary user turn behind the very
  // prompt that is blocking startup. Delivering it would report a resume that
  // never happened, so it refuses and stays open.
  //
  // The failure-materialized reasons (`context-overflow`, `unknown`) are NOT
  // refused: nothing is holding a handle open for those — the turn already
  // died — so "continue where you left off" over the durable path is exactly
  // what the answer means. The producer for the resume-time kinds is W3's
  // terminal resume path, and this refusal is the seam it must replace with a
  // real route rather than silently inherit prose.
  // (Reached only on the keystroke path: the structured arm above has already
  // returned, which is why there is no answerability check here.)
  if (row.kind === 'recovery') {
    const reason = (row.payload as { reason?: RecoveryAskReason } | null | undefined)?.reason
    if (reason !== undefined && isResumeTimeRecovery(reason)) {
      return (
        'this is a resume-time prompt holding the session in startup, and Podium has no ' +
        'keystroke route that resolves it — answer it at the terminal'
      )
    }
  }
  if (row.kind === 'permission') {
    return (
      'answering a permission prompt by keystroke is not shipped (POD-707): the native menu’s ' +
      'ordinals vary per ask, so a denial can approve, and the always-allow rows must never be ' +
      'pressed programmatically. Answer it at the terminal.'
    )
  }
  // A PLAN DIALOG TAKES NO PROSE. A terminal reports a plan only while its dialog stands, and a
  // message goes in only once the dialog is gone: a verdict sent as one closed the card, reached
  // nobody and was dropped. Its rows vary like a permission's, so nothing presses them either.
  if (row.kind === 'plan-approval') {
    return (
      'a plan waiting in a terminal dialog cannot be answered from outside: a message cannot ' +
      'reach the agent while the dialog is open. Answer it at the terminal.'
    )
  }
  return null
}

/**
 * The typed answer → the string the delivery gate takes.
 *
 * `null` means this answer has no keystroke form. That is not a gap to be
 * filled with a guess: an elicitation is a form, and typing something at a
 * terminal that is waiting for structured content would be worse than refusing.
 *
 * A `permission` or a `plan-approval` has none either: {@link unsupportedAnswerReason}
 * refuses both before they get here.
 */
function deliverableText(answer: InteractionAnswer): string | null {
  switch (answer.kind) {
    case 'permission':
    case 'plan-approval':
      return null
    case 'question': {
      // The digit path takes 1-based indices; `matchAnswerToOptions` reads a
      // bare comma-separated list of them, which is the single form that works
      // for both single- and multi-select.
      const first = answer.selections[0]
      if (!first) return null
      if (first.text !== undefined) return first.text
      return first.optionIndices.join(',')
    }
    case 'login':
      return answer.outcome === 'completed'
        ? 'The credential has been refreshed — please retry.'
        : 'Stop waiting on the login; abandon this turn.'
    /**
     * THE RESUME VERDICT AS PROSE, not as its enum name.
     *
     * `answer.choice` used to be returned verbatim, which meant a delivered
     * recovery answer typed the literal string `full-resume` at an agent. The
     * choice is a CONTRACT token for the surfaces; what reaches the session has
     * to be a sentence it can act on, exactly as the `login` arm above already
     * decided for the same reason.
     *
     * `fresh-session` has no prose form and returns null: it means spawn a NEW
     * session, which is a different verb with different ownership, and a
     * sentence asking an agent to do it would be delivered as if it had. The
     * refusal is honest and the ask stays open.
     */
    case 'recovery':
      switch (answer.choice) {
        case 'full-resume':
          return 'Continue where you left off.'
        case 'summary-resume':
          return 'Continue from a summary of the conversation so far.'
        // NO PROSE FOR `abandon`. It is not offered by anything this server
        // mints (see FAILURE_RECOVERY_CHOICES), and the sentence it used to
        // send was delivered by WAKING the session it claimed to stop. A
        // harness that genuinely offers it needs a route that dismisses rather
        // than one that resumes, so this refuses instead of guessing.
        case 'abandon':
          return null
        case 'fresh-session':
          return null
      }
      return null
    case 'elicitation':
      return null
  }
}

/** The durable row → the wire shape. The `as` is the one cast this module makes:
 *  the payload column is validated on the way IN (the synthesizer produces a
 *  typed spec) and the kind/payload pairing is what the discriminated union
 *  encodes, which SQLite cannot express. */
export function interactionWireOf(row: InteractionRow): PendingInteractionWire {
  return toWire(row)
}

function toWire(row: InteractionRow): PendingInteractionWire {
  return {
    id: row.id,
    sessionId: row.sessionId,
    kind: row.kind,
    payload: row.payload,
    askedAt: row.askedAt,
    source: row.source,
    answerable: row.answerable,
    status: row.status,
    fingerprint: row.fingerprint,
    ...(row.policyVerdict ? { policyVerdict: row.policyVerdict } : {}),
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    ...(row.answeredAt ? { answeredAt: row.answeredAt } : {}),
    ...(row.answeredBy ? { answeredBy: row.answeredBy } : {}),
    ...(row.answer ? { answer: row.answer } : {}),
    ...(row.deliveredVia ? { deliveredVia: row.deliveredVia } : {}),
    ...(row.expiredAt ? { expiredAt: row.expiredAt } : {}),
  } as PendingInteractionWire
}
