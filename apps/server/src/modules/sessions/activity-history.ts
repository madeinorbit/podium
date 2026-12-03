/**
 * PER-SESSION PHASE HISTORY (POD-1854) — the durable on/off record behind the
 * Flight Deck waterfall's segmented bars.
 *
 * `AgentRuntimeState` is a snapshot: `since` is overwritten on every flip and
 * `workingMsTotal` folds all past stretches into one integer, so "worked,
 * waited for review, worked again" is unreconstructable from `SessionMeta`.
 * The bus, however, already narrates every transition (`session.stateChanged`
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

/**
 * This recorder OWNS its kind, exactly as the fleet concurrency recorder owns
 * `fleet.agent_concurrency`. It must not reuse `session.phase` (POD-3331): that
 * kind is the notification service's semantic transition log, whose readers
 * (steward triggers, the superagent's turn watcher) expect one row per real
 * flip carrying `agentKind`/`cwd`/`verdict`. Sharing it appended a SECOND row
 * per transition and — because this recorder deliberately keeps the opening
 * edge a waterfall segment starts from — a prev-undefined seed row that the
 * semantic log is designed never to contain.
 */
export const SESSION_PHASE_EVENT = 'session.phase_sample'
/** Matches the waterfall's maximum lookback; older history is clipped anyway. */
export const SESSION_ACTIVITY_WINDOW_MS = 48 * 60 * 60 * 1_000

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

/** Durable per-session phase-transition recorder + windowed read model. */
export class SessionActivityHistory {
  /** Last phase we durably recorded per session — the dedupe for the frequent
   *  same-phase refreshes (`stateSource: poll` re-asserts the current phase). */
  private readonly lastRecorded = new Map<SessionId, AgentPhase>()
  // Reserve a phase while its async append is outstanding so repeated events
  // cannot append it twice. Keep durable state separate so failed writes retry.
  private readonly recording = new Map<SessionId, { phase: AgentPhase }>()
  private readonly unsubscribe: () => void

  constructor(
    private readonly deps: {
      events: Pick<EventsRepository, 'appendEventGrouped' | 'listKindSubjectSinceWithPrior'>
      bus: EventBus
      now: () => number
    },
  ) {
    this.unsubscribe = deps.bus.on('session.stateChanged', async ({ sessionId, prev, next }) => {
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
    const known = this.recording.get(sessionId)?.phase ?? this.lastRecorded.get(sessionId) ?? prev
    if (known === phase) return
    const recording = { phase }
    this.recording.set(sessionId, recording)
    try {
      // Grouped: notify appends this transition's `session.phase` from the same
      // emit, and the two share one commit (POD-6233).
      await this.deps.events.appendEventGrouped({
        ts: new Date(this.deps.now()).toISOString(),
        kind: SESSION_PHASE_EVENT,
        subject: sessionId,
        payload: { phase, from: known ?? null },
      })
      this.lastRecorded.set(sessionId, phase)
    } catch {
      // Observational log; the transition it describes must proceed regardless.
    } finally {
      if (this.recording.get(sessionId) === recording) this.recording.delete(sessionId)
    }
  }

  async history(sessionIds: readonly SessionId[]): Promise<SessionActivityHistoryResult> {
    const nowMs = this.deps.now()
    const since = new Date(nowMs - SESSION_ACTIVITY_WINDOW_MS).toISOString()
    const sessions: Record<string, SessionPhaseSample[]> = {}
    for (const sessionId of new Set(sessionIds)) {
      const rows = await this.deps.events.listKindSubjectSinceWithPrior(
        SESSION_PHASE_EVENT,
        sessionId,
        since,
      )
      if (rows.length === 0) continue
      const samples = rows
        .map(samplePhase)
        .filter((sample): sample is SessionPhaseSample => sample !== null)
      if (samples.length > 0) sessions[sessionId] = samples
    }
    return { sampledAt: new Date(nowMs).toISOString(), sessions }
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
