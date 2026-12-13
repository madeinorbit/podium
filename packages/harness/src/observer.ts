/**
 * THE GENERIC OBSERVER MACHINERY (POD-4472): the harness-free
 * reduction every terminal observation folds through.
 *
 * Per-harness hook/screen rules live in `adapters/<h>/state.ts` and
 * `adapters/<h>/instrumentation.ts`, one authoritative definition per harness
 * (spec §4). This module keeps only the generic reducers — cursor comparison,
 * event folding, the classifier engine — re-homed unchanged from
 * `agent-state/{causal,reducer,transcript-classifier}.ts`, and never names a
 * harness: every consumer passes per-harness rules in and reads verdicts out.
 * Other driver families import the same pure folding rather than growing a
 * second reducer that would drift from it.
 */
// ---------------------------------------------------------------------------
// From agent-state/causal.ts (POD-4472): unchanged, re-homed.
// ---------------------------------------------------------------------------

import type {
  AgentObservation,
  ObservationProvider,
  ObservationRejectionReason,
  ProviderCursor,
  SessionObservationCheckpointV1,
  TerminalFence,
} from '@podium/protocol'
import { ACCEPTED_TRANSITION_ID_WINDOW_SIZE } from '@podium/protocol'

export interface ObservationLease {
  provider: ObservationProvider
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  providerSessionId: string | null
  bindingVersion: number
  observationGeneration: number
}

export type CursorOrder = 'after' | 'same_or_before' | 'incomparable'

/**
 * Compare positions without inventing an order across provider segments or
 * channels. A successor is accepted only when it names the current segment as
 * its predecessor; within a segment every known vector component is monotonic.
 */
export function compareProviderCursor(
  current: ProviderCursor | null,
  next: ProviderCursor,
): CursorOrder {
  if (!current) return 'after'
  if (current.segmentId !== next.segmentId) {
    return next.predecessorSegmentId === current.segmentId ? 'after' : 'incomparable'
  }
  // A path replacement or file-identity change cannot inherit ordering merely
  // because an adapter reused its segment label. It must mint a successor that
  // explicitly names the delivered predecessor checkpoint. Timestamps never
  // participate in succession.
  for (const key of ['pathHint', 'device', 'inode'] as const) {
    if (current[key] !== next[key]) return 'incomparable'
  }

  let advanced = false
  const keys = new Set([...Object.keys(current.components), ...Object.keys(next.components)])
  for (const key of keys) {
    const before = current.components[key] ?? 0
    const after = next.components[key] ?? 0
    if (after < before) return 'same_or_before'
    if (after > before) advanced = true
  }
  return advanced ? 'after' : 'same_or_before'
}

/** A known vector regression. Equal positions and unrelated channels do not
 * prove that an adapter-authorized asynchronous result is obsolete. */
export function providerCursorRegressed(current: ProviderCursor, next: ProviderCursor): boolean {
  if (compareProviderCursor(current, next) !== 'same_or_before') return false
  const keys = new Set([...Object.keys(current.components), ...Object.keys(next.components)])
  return [...keys].some((key) => (next.components[key] ?? 0) < (current.components[key] ?? 0))
}

export type ObservationAcceptance =
  | {
      kind: 'snapshot_applied' | 'live_transition_accepted' | 'live_refresh_accepted'
      checkpoint: SessionObservationCheckpointV1
    }
  | { kind: 'rejected'; rejectionReason: ObservationRejectionReason }

function rejected(rejectionReason: ObservationRejectionReason): ObservationAcceptance {
  return { kind: 'rejected', rejectionReason }
}

function terminalFenceFor(observation: AgentObservation): TerminalFence | null {
  const { state } = observation
  let verdict: TerminalFence['verdict'] | undefined
  if (state.phase === 'idle' && state.idle) verdict = state.idle.kind
  else if (state.phase === 'errored') verdict = 'errored'
  else if (state.phase === 'ended') verdict = 'ended'
  if (!verdict) return null
  return {
    turnEpoch: observation.turnEpoch,
    providerCursor: observation.providerCursor,
    verdict,
    transitionId: observation.transitionId,
    ...(state.awaitingSubagents || state.nativeSubagentCount > 0 ? { closing: true } : {}),
  }
}

function checkpointFrom(
  observation: AgentObservation,
  generation: number,
  acceptedAt: string,
  previous: SessionObservationCheckpointV1 | null,
): SessionObservationCheckpointV1 {
  const live = observation.provenance === 'live'
  const inferredFence = terminalFenceFor(observation)
  const previousTransitionIds =
    previous?.acceptedTransitionIds ??
    (previous?.lastTransitionId ? [previous.lastTransitionId] : [])
  return {
    schemaVersion: 1,
    podiumSessionId: observation.podiumSessionId,
    provider: observation.provider,
    providerSessionId: observation.providerSessionId,
    bindingVersion: observation.bindingVersion,
    lifecycleObservationGeneration: generation,
    providerCursor: observation.providerCursor,
    bootstrapCursor: live ? (previous?.bootstrapCursor ?? null) : observation.providerCursor,
    lastAcceptedLiveCursor: live
      ? observation.providerCursor
      : (previous?.lastAcceptedLiveCursor ?? null),
    turnEpoch: observation.turnEpoch,
    providerTurnId: observation.providerTurnId,
    providerPromptId: observation.providerPromptId,
    turnState: observation.state,
    terminalFence:
      observation.transitionKind === 'turn_opened' ||
      (previous !== null && observation.turnEpoch > previous.turnEpoch && inferredFence === null)
        ? null
        : (inferredFence ?? previous?.terminalFence ?? null),
    providerAt: observation.providerAt,
    acceptedAt,
    lastLiveReceiptAt: live ? observation.receivedAt : (previous?.lastLiveReceiptAt ?? null),
    lastTransitionId: observation.transitionId,
    acceptedTransitionIds: [
      observation.transitionId,
      ...previousTransitionIds.filter((id) => id !== observation.transitionId),
    ].slice(0, ACCEPTED_TRANSITION_ID_WINDOW_SIZE),
  }
}

/**
 * The shared durable acceptance gate. It is deliberately independent of
 * provider parsing: adapters own semantic classification; this gate owns lease,
 * binding, cursor, epoch, terminal-fence, and effect eligibility.
 */
export function acceptAgentObservation(
  checkpoint: SessionObservationCheckpointV1 | null,
  lease: ObservationLease,
  observation: AgentObservation,
  acceptedAt: string,
): ObservationAcceptance {
  if (observation.observerGeneration !== lease.observationGeneration) {
    return rejected('stale_observer_generation')
  }
  if (observation.nextPhase !== observation.state.phase) {
    return rejected('noncausal_epoch_open')
  }
  if (observation.provenance === 'live' && observation.transitionKind === 'snapshot') {
    return rejected('bootstrap_has_no_live_effects')
  }
  if (
    observation.provider !== lease.provider ||
    observation.bindingVersion !== lease.bindingVersion ||
    (lease.providerSessionId !== null && observation.providerSessionId !== lease.providerSessionId)
  ) {
    return rejected('provider_binding_mismatch')
  }
  if (observation.providerAt !== null && !Number.isFinite(Date.parse(observation.providerAt))) {
    return rejected('invalid_provider_timestamp')
  }
  if (
    checkpoint?.lastTransitionId === observation.transitionId ||
    checkpoint?.acceptedTransitionIds?.includes(observation.transitionId)
  ) {
    return rejected('duplicate_transition')
  }

  const cursorOrder = compareProviderCursor(
    checkpoint?.providerCursor ?? null,
    observation.providerCursor,
  )
  if (cursorOrder === 'incomparable') return rejected('unproven_segment_rotation')
  if (cursorOrder === 'same_or_before') return rejected('cursor_not_after_checkpoint')

  if (observation.provenance === 'replay') return rejected('replay_has_no_live_effects')
  if (observation.provenance === 'bootstrap') {
    if (checkpoint && observation.turnEpoch < checkpoint.turnEpoch) {
      return rejected(checkpoint.terminalFence ? 'terminal_epoch_closed' : 'noncausal_epoch_open')
    }
    if (
      checkpoint?.terminalFence &&
      observation.turnEpoch === checkpoint.turnEpoch &&
      terminalFenceFor(observation) === null &&
      !(checkpoint.terminalFence.closing === true && observation.state.awaitingSubagents === true)
    ) {
      return rejected('terminal_epoch_closed')
    }
    return {
      kind: 'snapshot_applied',
      checkpoint: checkpointFrom(observation, lease.observationGeneration, acceptedAt, checkpoint),
    }
  }

  if (!checkpoint) {
    if (observation.transitionKind !== 'turn_opened') return rejected('noncausal_epoch_open')
  } else {
    if (observation.priorPhase !== checkpoint.turnState.phase) {
      return rejected('noncausal_epoch_open')
    }
    if (observation.turnEpoch < checkpoint.turnEpoch) {
      return rejected(checkpoint.terminalFence ? 'terminal_epoch_closed' : 'noncausal_epoch_open')
    }
    if (observation.turnEpoch > checkpoint.turnEpoch) {
      if (
        observation.turnEpoch !== checkpoint.turnEpoch + 1 ||
        observation.transitionKind !== 'turn_opened'
      ) {
        return rejected('noncausal_epoch_open')
      }
    } else {
      if (observation.transitionKind === 'turn_opened') {
        return rejected('noncausal_epoch_open')
      }
      if (checkpoint.terminalFence) {
        const canCloseChildren =
          checkpoint.terminalFence.closing === true &&
          observation.transitionKind === 'subagent_bookkeeping' &&
          observation.state.nativeSubagentCount <= checkpoint.turnState.nativeSubagentCount
        if (!canCloseChildren) return rejected('terminal_epoch_closed')
      }
    }
  }

  const next = checkpointFrom(observation, lease.observationGeneration, acceptedAt, checkpoint)
  // Once matching child bookkeeping reaches zero it settles the closing fence
  // at this transition rather than preserving the earlier provisional terminal.
  if (
    checkpoint?.terminalFence?.closing &&
    observation.transitionKind === 'subagent_bookkeeping' &&
    observation.state.nativeSubagentCount === 0
  ) {
    next.terminalFence = terminalFenceFor(observation) ?? {
      ...checkpoint.terminalFence,
      providerCursor: observation.providerCursor,
      transitionId: observation.transitionId,
      closing: false,
    }
  }

  return {
    kind:
      checkpoint?.turnState.phase === observation.state.phase
        ? 'live_refresh_accepted'
        : 'live_transition_accepted',
    checkpoint: next,
  }
}

// ---------------------------------------------------------------------------
// From agent-state/reducer.ts (POD-4472): unchanged, re-homed.
// ---------------------------------------------------------------------------

import type { AgentCompactingFrom, AgentNeed } from '@podium/model'
import { isTurnOpen, withTurnMarker } from '@podium/model'
import type { AgentStateEvent, ObservedAgentState } from './agent-state/types.js'

/**
 * Is this the same wait, restated? A harness may announce one wait on several
 * channels (Claude Code names an interview on PreToolUse AND again on
 * PermissionRequest), and a restatement must not restamp `since` — the user is
 * shown how long the agent has been waiting, and that clock starts at the first
 * announcement, not the last echo of it.
 */
function sameNeed(a: AgentNeed, b: AgentNeed): boolean {
  return (
    a.kind === b.kind &&
    a.summary === b.summary &&
    a.ask?.toolName === b.ask?.toolName &&
    a.ask?.detail === b.ask?.detail &&
    a.ask?.canAlwaysAllow === b.ask?.canAlwaysAllow
  )
}

/** Stronger observations suppress lower-confidence reports for one live-transition window. */
export const STATE_CHANNEL_STALENESS_MS = 5_000

function stateProvenance(
  event: AgentStateEvent,
  now: string,
): Pick<ObservedAgentState, 'stateSource' | 'stateConfidence' | 'stateObservedAt'> {
  if (event.source === undefined || event.confidence === undefined) return {}
  return {
    stateSource: event.source,
    stateConfidence: event.confidence,
    stateObservedAt: event.observedAt ?? now,
  }
}

function lowerConfidenceIsStale(
  prev: ObservedAgentState,
  event: AgentStateEvent,
  now: string,
): boolean {
  if (event.confidence === undefined || prev.stateConfidence === undefined) return false
  if (event.confidence >= prev.stateConfidence) return false
  const previousObserved = Date.parse(prev.stateObservedAt ?? prev.since)
  const nextObserved = Date.parse(event.observedAt ?? now)
  if (!Number.isFinite(previousObserved) || !Number.isFinite(nextObserved)) return false
  const age = nextObserved - previousObserved
  return age >= 0 && age <= STATE_CHANNEL_STALENESS_MS
}

export function initialAgentState(now: string): ObservedAgentState {
  return { phase: 'unknown', since: now, workingMsTotal: 0, nativeSubagentCount: 0 }
}

/**
 * Compacting counts as working time only when it interrupted work. A compaction
 * Claude runs between turns (idle auto-compaction, manual /compact) is the
 * harness housekeeping while the agent waits; counting it would grow a stopped
 * session's motion timer with no turn the user can see.
 */
function countsAsWorking(state: ObservedAgentState): boolean {
  if (state.phase === 'working') return true
  if (state.phase !== 'compacting') return false
  return state.compactingFrom === undefined || state.compactingFrom.phase === 'working'
}

function workingMsAt(prev: ObservedAgentState, nextSince: string): number {
  const total = prev.workingMsTotal ?? 0
  if (!countsAsWorking(prev)) return total
  const from = Date.parse(prev.since)
  const to = Date.parse(nextSince)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return total
  return total + Math.max(0, to - from)
}

/**
 * What a compaction starting now interrupts, for its end to restore. Undefined
 * for a running turn (and for `unknown`, which has nothing to go back to): the
 * end then resumes plain `working`, as mid-turn auto-compaction always has.
 */
function compactionResumePoint(prev: ObservedAgentState): AgentCompactingFrom | undefined {
  switch (prev.phase) {
    case 'compacting':
      return prev.compactingFrom
    case 'working':
      return prev.awaitingSubagents ? { phase: 'working', awaitingSubagents: true } : undefined
    case 'idle':
      return { phase: 'idle', ...(prev.idle ? { idle: prev.idle } : {}) }
    case 'needs_user':
      return { phase: 'needs_user', ...(prev.need ? { need: prev.need } : {}) }
    case 'errored':
      return { phase: 'errored', ...(prev.error ? { error: prev.error } : {}) }
    case 'unknown':
    case 'ended':
      return undefined
  }
}

/** Carry the identity list only when non-empty (field is optional/additive). */
function withSubagents(list: NonNullable<ObservedAgentState['nativeSubagents']> | undefined): {
  nativeSubagents?: NonNullable<ObservedAgentState['nativeSubagents']>
} {
  return list && list.length > 0 ? { nativeSubagents: list } : {}
}

/**
 * THE carried set: everything a transcript rebuild cannot reconstruct.
 *
 * A reconnect rebuilds the turn from `initialAgentState` plus transcript-derived
 * boot events, which is legitimate for what the transcript actually records —
 * phase, turn boundaries, verdicts. It is destructive for everything else, and
 * "everything else" is exactly two things:
 *
 *  - The live subagents. `nativeSubagents` moves on SubagentStart/Stop alone, so
 *    a rebuild reports no children whether or not any are running. That erasure
 *    is permanent: with the identity list gone the real SubagentStop reduces to
 *    nothing (see {@link applyTaskDelta}'s anonymous floor), so the count never
 *    comes back. Terminal proof reads the count to refuse a verdict while a
 *    child is live, and every subagent surface reads the pair.
 *  - The accumulated working time. {@link workingMsAt} can only ADD to `prev`,
 *    so a rebuilt zero is proof of a reseed rather than a measurement — it
 *    resets the user-visible clocks and reorders attention ranking with them.
 *
 * Add any future field the transcript cannot rebuild here, in this one place.
 * [POD-1130]
 *
 * The rebuild keeps its phase, with one exception: idle. A parent whose children
 * are live is not idle — that is the hold `turn_completed` already applies while
 * the count is positive, restated here because a rebuild reaches
 * idle without the reducer ever seeing the count (the classifier resolves the
 * turn from the transcript, and often resolves no verdict at all). Leaving the
 * idle in place is the other half of the reported symptom: the parent reads idle
 * while it is still waiting on the child.
 *
 * Idempotent, so callers layered over one another (the daemon builds the state,
 * the observer inherits it) cannot double-count: the clock takes the greater of
 * the two totals rather than their sum.
 */
export function carryAcrossRebuild(
  next: ObservedAgentState,
  prev: ObservedAgentState | undefined,
): ObservedAgentState {
  return carryTurnMarker(carryLiveFields(next, prev), prev)
}

/**
 * THE TURN MARKER ACROSS A REBUILD (POD-6397). A rebuild replays the turn from
 * the transcript, often from its middle, so the turn it reads as opening may be
 * the one already named. The marker the session had stays while that turn is
 * still open; a turn the rebuild saw open AFTER the last state we knew of is a
 * new turn and keeps its own. A rebuild with no turn keeps the last turn's.
 */
function carryTurnMarker(
  next: ObservedAgentState,
  prev: ObservedAgentState | undefined,
): ObservedAgentState {
  const marker = prev?.turnStartedAt
  if (marker === undefined || marker === next.turnStartedAt) return next
  if (isTurnOpen(next)) {
    if (!isTurnOpen(prev)) return next
    const rebuilt = next.turnStartedAt
    if (rebuilt !== undefined && prev !== undefined && rebuilt > prev.since) return next
    return { ...next, turnStartedAt: marker }
  }
  return next.turnStartedAt === undefined ? { ...next, turnStartedAt: marker } : next
}

function carryLiveFields(
  next: ObservedAgentState,
  prev: ObservedAgentState | undefined,
): ObservedAgentState {
  if (!prev) return next
  const workingMsTotal = Math.max(next.workingMsTotal ?? 0, prev.workingMsTotal ?? 0)
  if (prev.nativeSubagentCount <= 0) {
    return workingMsTotal === (next.workingMsTotal ?? 0) ? next : { ...next, workingMsTotal }
  }
  const carried = {
    ...next,
    workingMsTotal,
    nativeSubagentCount: prev.nativeSubagentCount,
    ...withSubagents(prev.nativeSubagents),
  }
  if (carried.phase !== 'idle') return carried
  const { idle: _resolved, ...held } = carried
  return { ...held, phase: 'working', awaitingSubagents: true }
}

/**
 * Apply a task_delta to the identity list + count.
 * Identity mode (non-empty nativeSubagents): list is the single source of truth;
 * nativeSubagentCount = list.length. Anonymous deltas (no agentId) are ignored so
 * the two count rules cannot silently diverge. Unknown-id Stop is a no-op.
 * Anonymous mode (empty/undefined list — Grok / dead Claude TaskCreated): pure ±1
 * on the count only.
 */
function applyTaskDelta(
  prev: ObservedAgentState,
  event: Extract<AgentStateEvent, { kind: 'task_delta' }>,
): {
  nativeSubagentCount: number
  nativeSubagents?: NonNullable<ObservedAgentState['nativeSubagents']>
} | null {
  const prevList = prev.nativeSubagents ?? []
  const identityMode = prevList.length > 0
  if (event.agentId) {
    if (event.delta > 0) {
      if (prevList.some((s) => s.id === event.agentId)) return null // duplicate start
      const nextList = [
        ...prevList,
        {
          id: event.agentId,
          ...(event.agentType !== undefined ? { type: event.agentType } : {}),
        },
      ]
      return { nativeSubagentCount: nextList.length, ...withSubagents(nextList) }
    }
    // delta < 0
    if (!prevList.some((s) => s.id === event.agentId)) {
      // Unknown id: ignore in identity mode; else treat as anonymous floor.
      if (identityMode) return null
      const nativeSubagentCount = Math.max(0, prev.nativeSubagentCount + event.delta)
      if (nativeSubagentCount === prev.nativeSubagentCount) return null
      return { nativeSubagentCount }
    }
    const nextList = prevList.filter((s) => s.id !== event.agentId)
    return { nativeSubagentCount: nextList.length, ...withSubagents(nextList) }
  }
  // Anonymous count-only path. Once identity mode is active the list owns the
  // count — ignore so a stray TaskCreated/Completed cannot diverge it.
  if (identityMode) return null
  const nativeSubagentCount = Math.max(0, prev.nativeSubagentCount + event.delta)
  if (nativeSubagentCount === prev.nativeSubagentCount) return null
  return { nativeSubagentCount }
}

/**
 * Pure transition. Returns `prev` (same reference) when the event changes
 * nothing, so callers can dedupe wire sends by identity. Detail fields
 * (idle/need/error/awaitingSubagents) never leak across phases: each
 * transition rebuilds the state from scratch via `base` (unless it deliberately
 * spreads `prev`, as task_delta does while the count is still live).
 */
/**
 * Stamp a record's source timestamp onto translated events so the reducer can use
 * it as the phase `since`. Recency then reflects when the agent actually acted, not
 * when we observed it — so a poller replaying its recent tail on reattach carries
 * the original (old) times and can't restamp every session to "now". No-op for
 * events that already set `at`, and when no event-time is available (→ falls back
 * to `now` downstream).
 */
export function withEventTime(
  events: AgentStateEvent[],
  at: string | undefined,
): AgentStateEvent[] {
  if (!at) return events
  return events.map((e) => (e.at === undefined ? { ...e, at } : e))
}

/**
 * THE TRANSITION, WITH ITS TURN (POD-6397). Every state names the turn it
 * belongs to (`turnStartedAt`): a state that opens a turn is marked with its
 * own `since`, every other keeps the marker of the turn before it. Stamped
 * here, where the daemon folds what its harness reports, so the daemon owns
 * the marker and the server only carries it.
 */
export function reduceAgentState(
  prev: ObservedAgentState,
  event: AgentStateEvent,
  now: string,
): ObservedAgentState {
  const next = reduceAgentPhase(prev, event, now)
  return next === prev ? prev : withTurnMarker(prev, next)
}

function reduceAgentPhase(
  prev: ObservedAgentState,
  event: AgentStateEvent,
  now: string,
): ObservedAgentState {
  // The driver already arbitrated its private observation channels. Preserve
  // their phase time and identity list, but keep the consumer's durable timer.
  if (event.kind === 'state_snapshot') {
    return { ...event.state, workingMsTotal: workingMsAt(prev, event.state.since) }
  }
  if (lowerConfidenceIsStale(prev, event, now)) return prev
  const since = event.at ?? now
  // Intentionally omits awaitingSubagents / idle / need / error so non-hold
  // transitions clear the held-working flag and phase detail. Identity list
  // and count both survive phase transitions (subagents outlive a single phase).
  const base = {
    since,
    workingMsTotal: workingMsAt(prev, since),
    nativeSubagentCount: prev.nativeSubagentCount,
    ...withSubagents(prev.nativeSubagents),
    ...stateProvenance(event, now),
  }
  switch (event.kind) {
    case 'session_started':
      return { phase: 'idle', ...base }
    case 'observation_gap':
      // A weaker channel must not erase state another channel genuinely
      // observed. It does replace classifier-seeded idle: that idle was only a
      // boot assumption and the gap is direct evidence that Podium cannot know.
      if (prev.stateConfidence !== undefined && prev.stateConfidence > (event.confidence ?? -1))
        return prev
      return { phase: 'unknown', ...base, observationGap: { reason: event.reason } }
    case 'prompt_submitted':
      return { phase: 'working', ...base }
    case 'activity':
      // Genuine tool activity while held (awaitingSubagents) means the parent
      // is working again — clear the flag. Same-phase no-op only when already
      // genuinely working.
      if (prev.phase === 'working' && !prev.awaitingSubagents) {
        if (event.confidence !== undefined && event.confidence > (prev.stateConfidence ?? -1)) {
          return { ...prev, ...stateProvenance(event, now) }
        }
        return prev
      }
      return { phase: 'working', ...base }
    case 'needs_user': {
      // A subjectless event names nothing it waits on, so it must not overwrite a
      // need a better-informed channel already described. Claude Code announces
      // one interview three times — PreToolUse (the question), PermissionRequest
      // (the tool), then a boilerplate "Claude needs your permission" dialog
      // Notification — and last-write-wins let the emptiest of the three decide,
      // which is what turned every interview into a permission prompt.
      // It still OPENS a wait: dialogs that touch no tool arrive only here.
      if (event.subjectless && prev.phase === 'needs_user' && prev.need) return prev
      const need: AgentNeed = {
        kind: event.need,
        ...(event.summary !== undefined ? { summary: event.summary } : {}),
        ...(event.ask !== undefined ? { ask: event.ask } : {}),
        ...(event.interview !== undefined ? { interview: event.interview } : {}),
      }
      // Same wait restated on a second channel — hold the original `since`.
      if (prev.phase === 'needs_user' && prev.need && sameNeed(prev.need, need)) {
        // …unless the restatement brings the ask ITSELF. Claude Code announces
        // an interview on two channels and the chat cannot draw a card from the
        // one-line summary alone, so a channel carrying the questions upgrades
        // the need in place. The clock still belongs to the first announcement.
        if (prev.need.interview === undefined && need.interview !== undefined) {
          return { ...prev, need, ...stateProvenance(event, now) }
        }
        if (event.confidence !== undefined && event.confidence > (prev.stateConfidence ?? -1)) {
          return { ...prev, ...stateProvenance(event, now) }
        }
        return prev
      }
      return { phase: 'needs_user', ...base, need }
    }
    case 'turn_completed': {
      // nativeSubagentCount is the live native-subagent count (Task hooks),
      // NOT open todos — the reducer has no openTodoCount. A positive count
      // means the parent is still effectively working: hold idle and mark
      // awaitingSubagents so a later task_delta→0 can settle.
      if (prev.nativeSubagentCount > 0) {
        return { phase: 'working', ...base, awaitingSubagents: true }
      }
      const verdict = event.verdict ?? { kind: 'done' as const }
      return { phase: 'idle', ...base, idle: verdict }
    }
    case 'turn_failed':
      return {
        phase: 'errored',
        ...base,
        error: {
          class: event.errorClass,
          retryable: event.retryable,
          ...(event.detail ? { detail: event.detail } : {}),
        },
      }
    case 'compaction': {
      if (event.phase === 'start') {
        const compactingFrom = compactionResumePoint(prev)
        return { phase: 'compacting', ...base, ...(compactingFrom ? { compactingFrom } : {}) }
      }
      // An end with no compaction open restates nothing: re-promoting here is
      // what turned an end-only report (OpenCode's session.compacted) into work.
      if (prev.phase !== 'compacting') return prev
      // Return to what the compaction interrupted. Only a running turn resumes
      // working; an idle compaction goes back to idle with its verdict.
      const { phase, ...detail } = prev.compactingFrom ?? { phase: 'working' as const }
      return { phase, ...base, ...detail }
    }
    case 'task_delta': {
      const applied = applyTaskDelta(prev, event)
      if (!applied) return prev
      const { nativeSubagentCount } = applied
      // Turn already completed but idle was deferred for live subagents — once
      // they all finish, settle to idle (hooks have no ordering guarantee, so
      // TaskCompleted/SubagentStop may arrive after turn_completed with no further turn).
      if (nativeSubagentCount === 0 && prev.awaitingSubagents) {
        return {
          phase: 'idle',
          since,
          workingMsTotal: workingMsAt(prev, since),
          nativeSubagentCount: 0,
          ...stateProvenance(event, now),
          idle: { kind: 'done' as const },
        }
      }
      return {
        ...prev,
        nativeSubagentCount,
        // Drop the key when empty so wire payloads stay lean / back-compat.
        nativeSubagents: applied.nativeSubagents,
        ...stateProvenance(event, now),
      }
    }
    case 'session_ended':
      // Terminal: drop live-subagent bookkeeping so identities / holds never
      // leak into an ended session (base would otherwise carry them forward).
      return {
        phase: 'ended',
        since,
        workingMsTotal: workingMsAt(prev, since),
        nativeSubagentCount: 0,
        ...stateProvenance(event, now),
      }
  }
}

// ---------------------------------------------------------------------------
// From agent-state/transcript-classifier.ts (POD-4472): unchanged, re-homed.
// ---------------------------------------------------------------------------

/**
 * Harness-neutral transcript classifier engine.
 *
 * It knows only how to run an owning manifest's feature extractor and rule set;
 * provider keywords, transcript shapes, excerpts, and identities never enter core.
 * This module is intentionally absent from the package public barrel.
 */
export interface TranscriptClassifierRuleSet<Context, Features, Verdict> {
  extract(records: unknown[], context: Context): Features
  classify(features: Features): Verdict
}

export interface TranscriptClassifier<Context, Features, Verdict> {
  extract(records: unknown[], context: Context): Features
  classify(records: unknown[], context: Context): Verdict
}

export function createTranscriptClassifier<Context, Features, Verdict>(
  rules: TranscriptClassifierRuleSet<Context, Features, Verdict>,
): TranscriptClassifier<Context, Features, Verdict> {
  return {
    extract: (records, context) => rules.extract(records, context),
    classify: (records, context) => rules.classify(rules.extract(records, context)),
  }
}
