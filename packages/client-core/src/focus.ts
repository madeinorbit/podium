import {
  type SessionStanding,
  type SessionWordFacts,
  sessionStanding,
  standingGroup,
  type WorkState,
} from '@podium/model'
import { type SessionView, sessionActivityAt } from './session-values'

export { cardAge, cardAgeNextChangeAt, relativeTime, relativeTimeNextChangeAt } from './age'

/** Attention groups are a lookup on the shared session standing. */
export interface HomeGroups {
  needsYou: SessionView[]
  idle: SessionView[]
  working: SessionView[]
}

export type AttentionGroup = keyof HomeGroups

export type StandingSource = SessionWordFacts & {
  readonly standing?: SessionStanding | undefined
  readonly standingLabel?: string | undefined
  readonly machineLastSeenAt?: string | undefined
}

/** Use the shared model when present. A standalone row follows the same rule. */
export function viewStanding(session: StandingSource, issueClosed = false): SessionStanding {
  return (!issueClosed && session.standing) || sessionStanding(session, { issueClosed })
}

export function attentionGroup(s: StandingSource): AttentionGroup {
  return standingGroup(viewStanding(s))
}

/**
 * The one line under a session card: the agent's *actual* question when the
 * instrumentation captured one — far higher signal than a generic badge. A
 * needs-you card quotes it; a quiet card (an idle session that stopped with open
 * todos) prints it dim, which is the whole of what that verdict earns (POD-415).
 */
export function attentionSummary(s: SessionView): string | null {
  const state = s.agentState
  if (!state) return null
  const { word } = viewStanding(s)
  if (word === 'needs-you' && state.need) {
    if (state.need?.summary) return state.need.summary
    return state.need?.kind === 'question'
      ? 'Asked you a question.'
      : 'Waiting for permission to continue.'
  }
  if (word === 'error') {
    const cls = state.error?.class ?? 'unknown'
    return state.error?.retryable
      ? `Stopped on a retryable error (${cls}).`
      : `Stopped on an error (${cls}).`
  }
  if (word === 'idle') {
    switch (state.idle?.kind) {
      case 'question':
        return state.idle.summary ?? 'Ended its turn on a question.'
      case 'approval':
        return state.idle.summary ?? null
      case 'open_todos':
        return state.idle.summary ?? 'Stopped with unfinished todos.'
      default:
        return null
    }
  }
  return null
}

/**
 * A session's effective recency: the later of its activity time and its last
 * unsent-draft edit. Editing a prompt is recent user intent on that session, so a
 * freshly-drafted-but-otherwise-stale session belongs up with the just-active ones
 * (and reads as DRAFT). `draftUpdatedAt` is absent unless a non-empty draft exists.
 */
export function effectiveRecency(s: SessionView, now: number): string {
  // The activity time (POD-8048), so a session in a long turn stays near the top.
  let t = sessionActivityAt(s)
  if (s.draftUpdatedAt && s.draftUpdatedAt > t) t = s.draftUpdatedAt
  // A snooze whose deadline has already passed re-enters the attention queue *at
  // that moment*: surface the session by its expiry so a just-returned one sorts
  // near the top. A future deadline (still snoozed) must NOT count — that session
  // is filtered out of the attention list anyway.
  if (
    typeof s.snoozedUntil === 'string' &&
    Date.parse(s.snoozedUntil) <= now &&
    s.snoozedUntil > t
  ) {
    t = s.snoozedUntil
  }
  return t
}

/**
 * Recency comparator for session ordering (newest-active first). Effective recency
 * — the latest of last activity, draft edit, and an already-expired snooze deadline
 * — is the primary key; `createdAt` then `sessionId` break ties into a *total*
 * order, so sessions with equal timestamps (common right after a reattach, when
 * several rows carry the same persisted time) keep a fixed, deterministic order
 * instead of reshuffling with the input order frame to frame. `now` resolves the
 * "expired?" test for snoozes; it defaults to wall-clock for callers that sort
 * without a frame-stable clock.
 */
export function compareRecency(a: SessionView, b: SessionView, now: number = Date.now()): number {
  const byActive = effectiveRecency(b, now).localeCompare(effectiveRecency(a, now))
  if (byActive !== 0) return byActive
  const byCreated = b.createdAt.localeCompare(a.createdAt)
  if (byCreated !== 0) return byCreated
  return a.sessionId.localeCompare(b.sessionId)
}

/**
 * The command center triages *agents*, not shells. A shell sitting at its prompt
 * (or running a one-off command) is not something you steer from the board, so it
 * never belongs in the list, the kanban lanes, or the archived drawer. Filter it
 * out at the command-center boundary; the sidebar's worktree tree still lists
 * shells under their worktree.
 */
export function withoutShells(sessions: readonly SessionView[]): SessionView[] {
  return sessions.filter((s) => s.agentKind !== 'shell')
}

export function groupSessions(sessions: SessionView[]): HomeGroups {
  const groups: HomeGroups = { needsYou: [], idle: [], working: [] }
  for (const s of sessions) {
    if (s.archived) continue
    groups[attentionGroup(s)].push(s)
  }
  groups.needsYou.sort(compareRecency)
  groups.idle.sort(compareRecency)
  groups.working.sort(compareRecency)
  return groups
}

// Labels keyed by the protocol enum, so a `Record<WorkState, …>` makes adding a
// WorkState member a compile error here until it gets a column — the array form
// let the kanban silently drop a new state into "Unsorted".
const WORK_STATE_LABELS: Record<WorkState, string> = {
  planning: 'Planning',
  implementing: 'Implementing',
  testing: 'Testing',
  done: 'Done',
  icebox: 'Icebox',
}
export const WORK_STATE_COLUMNS: { key: WorkState; label: string }[] = (
  Object.keys(WORK_STATE_LABELS) as WorkState[]
).map((key) => ({ key, label: WORK_STATE_LABELS[key] }))

/** Kanban lanes: the five named columns plus an Unsorted inbox. Recency-ordered.
 *  Archived sessions are "filed away as done" — they always land in the Done lane
 *  (rather than vanishing from the board) so Archive reads as a board move. */
export function kanbanColumns(
  sessions: SessionView[],
): { key: WorkState | 'unsorted'; label: string; sessions: SessionView[] }[] {
  const lanes: { key: WorkState | 'unsorted'; label: string; sessions: SessionView[] }[] = [
    { key: 'unsorted', label: 'Unsorted', sessions: [] },
    ...WORK_STATE_COLUMNS.map((c) => ({ ...c, sessions: [] as SessionView[] })),
  ]
  const byKey = new Map(lanes.map((l) => [l.key as string, l]))
  for (const s of sessions) {
    const key = s.archived ? 'done' : (s.workState ?? 'unsorted')
    ;(byKey.get(key) ?? byKey.get('unsorted'))?.sessions.push(s)
  }
  for (const lane of lanes) lane.sessions.sort(compareRecency)
  return lanes
}
