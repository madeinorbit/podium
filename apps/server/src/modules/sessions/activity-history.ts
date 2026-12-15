/**
 * PER-SESSION PHASE HISTORY (POD-1854) — the durable on/off record behind the
 * Flight Deck waterfall's segmented bars.
 *
 * `AgentRuntimeState` is a snapshot: `since` is overwritten on every flip and
 * `workingMsTotal` folds all past stretches into one integer, so "worked,
 * waited for review, worked again" is unreconstructable from `SessionMeta`.
 * The bus, however, already narrates every transition (`session.stateRecorded`
 * carries prev AND next), and `podium_events` is subject-indexed. This module
 * mirrors the fleet-level `AgentConcurrencyHistory` recorder one level down:
 * one `session.phase_sample` event per real phase flip, keyed by the session id.
 *
 * The log is observational. Append failures are swallowed for the same reason
 * the concurrency recorder swallows them: a full or read-only event store must
 * never interfere with the agent-state transition it is watching. Absence of
 * rows is a legal state (sessions born before this feature, pruned history) —
 * readers must treat "no samples" as "no segmentation known", not as idle.
 */

import type { AgentPhase, SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { EventsRepository } from '../../store/events'
import type { EventBus } from '../bus'
import { ObservationDedupe } from './observation-dedupe'

export const SESSION_PHASE_EVENT = 'session.phase_sample'
/** Matches the waterfall's maximum lookback; older history is clipped anyway. */
export const SESSION_ACTIVITY_WINDOW_MS = 48 * 60 * 60 * 1_000
const PHASE_DEDUPE_LIMIT = 4_096

export interface SessionPhaseSample {
  /** ISO timestamp of the transition. */
  at: string
  phase: AgentPhase
}

export interface SessionActivityHistoryResult {
  sampledAt: string
  /** Missing key = no recorded history for that session (NOT "always idle"). */
  sessions: Record<string, SessionPhaseSample[]>
}

function samplePhase(record: { payload: unknown; ts: string }): SessionPhaseSample | null {
  if (!record.payload || typeof record.payload !== 'object') return null
  const phase = (record.payload as { phase?: unknown }).phase
  if (typeof phase !== 'string' || phase.length === 0) return null
  if (!Number.isFinite(Date.parse(record.ts))) return null
  return { at: record.ts, phase: phase as AgentPhase }
}

/**
 * THE WINDOWED READ (`sessions.activityHistory`), from the saved events only, in any process
 * (POD-8408): each session's samples of the window, and the one carried into it.
 */
export async function readSessionActivityHistory(
  events: Pick<EventsRepository, 'listKindSubjectSinceWithPrior'>,
  sessionIds: readonly SessionId[],
  nowMs: number,
): Promise<SessionActivityHistoryResult> {
  const since = new Date(nowMs - SESSION_ACTIVITY_WINDOW_MS).toISOString()
  const sessions: Record<string, SessionPhaseSample[]> = {}
  for (const sessionId of new Set(sessionIds)) {
    const rows = await events.listKindSubjectSinceWithPrior(SESSION_PHASE_EVENT, sessionId, since)
    const samples = rows
      .map(samplePhase)
      .filter((sample): sample is SessionPhaseSample => sample !== null)
    if (samples.length > 0) sessions[sessionId] = samples
  }
  return { sampledAt: new Date(nowMs).toISOString(), sessions }
}

/** The durable per-session phase-transition recorder, in the machine process. */
export class SessionActivityHistory {
  /** Last phase we durably recorded per session — the dedupe for the state
   *  changes that keep the phase (a subagent count, a need restated). */
  private readonly lastRecorded = new Map<SessionId, ObservationDedupe<AgentPhase>>()
  // Reserve a phase while its async append is outstanding so repeated events
  // cannot append it twice. Keep durable state separate so failed writes retry.
  private readonly recording = new Map<SessionId, { phase: AgentPhase }>()
  private readonly unsubscribe: () => void

  constructor(
    private readonly deps: {
      events: Pick<EventsRepository, 'appendEventGrouped'>
      bus: EventBus
      now: () => number
    },
  ) {
    this.unsubscribe = deps.bus.on('session.stateRecorded', async ({ sessionId, prev, next }) => {
      await this.record(sessionId, next.phase, prev?.phase)
    })
  }

  dispose(): void {
    this.unsubscribe()
  }

  private async record(
    sessionId: SessionId,
    phase: AgentPhase,
    prev: AgentPhase | undefined,
  ): Promise<void> {
    let lastRecorded = this.lastRecorded.get(sessionId)
    if (!lastRecorded) {
      lastRecorded = new ObservationDedupe<AgentPhase>('session phase observation')
      if (this.lastRecorded.size >= PHASE_DEDUPE_LIMIT) {
        const oldest = this.lastRecorded.keys().next().value
        if (oldest !== undefined) this.lastRecorded.delete(oldest)
      }
    }
    this.lastRecorded.delete(sessionId)
    this.lastRecorded.set(sessionId, lastRecorded)
    const known = this.recording.get(sessionId)?.phase ?? lastRecorded.read() ?? prev
    if (known === phase) return
    const recording = { phase }
    this.recording.set(sessionId, recording)
    try {
      // The report awaits this append inside its transaction; no second commit.
      await this.deps.events.appendEventGrouped({
        ts: new Date(this.deps.now()).toISOString(),
        kind: SESSION_PHASE_EVENT,
        subject: sessionId,
        payload: { phase, from: known ?? null },
      })
      lastRecorded.record(phase)
    } catch {
      // Observational log; the transition it describes must proceed regardless.
    } finally {
      if (this.recording.get(sessionId) === recording) this.recording.delete(sessionId)
    }
  }
}

/** Close the last segment once, including after a worker or writer restarts. */
export async function closeSessionActivity(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  const [last] = await store.events.listEventsSince(0, {
    kinds: [SESSION_PHASE_EVENT],
    subject: sessionId,
    order: 'desc',
    limit: 1,
  })
  const previous = last === undefined ? null : samplePhase(last)
  if (previous?.phase === 'ended') return
  await store.events.appendEvent({
    ts: new Date().toISOString(),
    kind: SESSION_PHASE_EVENT,
    subject: sessionId,
    payload: { phase: 'ended', from: previous?.phase ?? null },
  })
}
