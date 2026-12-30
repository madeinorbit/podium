/**
 * PER-SESSION PHASE HISTORY (POD-1854) — the durable on/off record behind the
 * Flight Deck waterfall's segmented bars.
 *
 * `AgentState` is a snapshot: `since` is overwritten on every flip and
 * `workingMsTotal` folds all past stretches into one integer, so "worked,
 * waited for review, worked again" is unreconstructable from `SessionMeta`.
 * The bus, however, already narrates every transition (`session.agentStateSaved`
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

import { type AgentState, agentWorks, type SessionId } from '@podium/model'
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
  /** What the agent did from then on (`activitySample` reads it): {@link sampled}, or a phase of
   *  the old detection on a row from before POD-9453. */
  phase: string
}

export interface SessionActivityHistoryResult {
  sampledAt: string
  /** Missing key = no recorded history for that session (NOT "always idle"). */
  sessions: Record<string, SessionPhaseSample[]>
}

/** The word a state is recorded as: `ended` is written by {@link closeSessionActivity}. */
const sampled = (state: AgentState): string => (agentWorks(state) ? 'working' : state.state)

function samplePhase(record: { payload: unknown; ts: string }): SessionPhaseSample | null {
  if (!record.payload || typeof record.payload !== 'object') return null
  const { phase } = record.payload as { phase?: unknown }
  if (typeof phase !== 'string' || phase.length === 0) return null
  if (!Number.isFinite(Date.parse(record.ts))) return null
  return { at: record.ts, phase }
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
  /** The last word we durably recorded per session — the dedupe for the state
   *  changes that keep it (a command that ended, a need restated). */
  private readonly lastRecorded = new Map<SessionId, ObservationDedupe<string>>()
  // Reserve a phase while its async append is outstanding so repeated events
  // cannot append it twice. Keep durable state separate so failed writes retry.
  private readonly recording = new Map<SessionId, { word: string }>()
  private readonly unsubscribe: () => void

  constructor(
    private readonly deps: {
      events: Pick<EventsRepository, 'appendEventGrouped'>
      bus: EventBus
      now: () => number
    },
  ) {
    this.unsubscribe = deps.bus.on('session.agentStateSaved', async ({ sessionId, prev, next }) => {
      await this.record(sessionId, sampled(next), prev && sampled(prev))
    })
  }

  dispose(): void {
    this.unsubscribe()
  }

  private async record(
    sessionId: SessionId,
    word: string,
    prev: string | undefined,
  ): Promise<void> {
    let lastRecorded = this.lastRecorded.get(sessionId)
    if (!lastRecorded) {
      lastRecorded = new ObservationDedupe<string>('session phase observation')
      if (this.lastRecorded.size >= PHASE_DEDUPE_LIMIT) {
        const oldest = this.lastRecorded.keys().next().value
        if (oldest !== undefined) this.lastRecorded.delete(oldest)
      }
    }
    this.lastRecorded.delete(sessionId)
    this.lastRecorded.set(sessionId, lastRecorded)
    const known = this.recording.get(sessionId)?.word ?? lastRecorded.read() ?? prev
    if (known === word) return
    const recording = { word }
    this.recording.set(sessionId, recording)
    try {
      // The report awaits this append inside its transaction; no second commit.
      await this.deps.events.appendEventGrouped({
        ts: new Date(this.deps.now()).toISOString(),
        kind: SESSION_PHASE_EVENT,
        subject: sessionId,
        payload: { phase: word, from: known ?? null },
      })
      lastRecorded.record(word)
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
  const from = (last && samplePhase(last)?.phase) ?? null
  if (from === 'ended') return
  await store.events.appendEvent({
    ts: new Date().toISOString(),
    kind: SESSION_PHASE_EVENT,
    subject: sessionId,
    payload: { phase: 'ended', from },
  })
}
