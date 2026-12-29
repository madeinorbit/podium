import type { SessionId } from '@podium/model'
import { machinePathBasename, standingText } from '@podium/model'
import { issueRefText } from '@podium/protocol'
import { relativeAgeText } from '../age'
import {
  type AttentionGroup,
  attentionGroup,
  attentionSummary,
  type StandingSource,
  viewStanding,
} from '../focus'
import type { SessionView } from '../session-values'
import type { IssueViewModel } from '../values/issue-type'
import { type DotTone, isUnstartedSession, panelLabel, sessionDotTone } from './session-status'

export interface SessionCardModel {
  sessionId: SessionId
  title: string
  subtitle: string
  stateLabel: string
  issueLabel: string | null
  summary: string | null
  group: AttentionGroup
  /** Canonical status-dot semantics, shared with the web (sessionDotTone). */
  dotTone: DotTone
  queuedCount?: number
}

export function sessionTitle(session: SessionView): string {
  const named = session.name?.trim() || session.title?.trim()
  if (named) return named
  const cwdName = machinePathBasename(session.cwd)
  return cwdName || session.agentKind
}

export function sessionStateLabel(session: StandingSource, now?: number): string {
  const standing = viewStanding(session)
  return standing.stale
    ? (session.standingLabel ?? standingText(standing, session.machineLastSeenAt, now))
    : standingText(standing)
}

export function sessionCardModel(
  session: SessionView,
  issue: Pick<IssueViewModel, 'seq' | 'title'> | undefined,
  now?: number,
): SessionCardModel {
  const stateLabel = sessionStateLabel(session, now)
  return {
    sessionId: session.sessionId,
    title: sessionTitle(session),
    stateLabel,
    subtitle: `${panelLabel(session.agentKind)} · ${stateLabel}${now === undefined || viewStanding(session).stale ? '' : ` · ${sessionActiveAgo(session, now)}`}`,
    issueLabel: issue ? `${issueRefText(issue.seq)} ${issue.title}` : null,
    summary: attentionSummary(session),
    group: attentionGroup(session),
    dotTone: sessionDotTone(session),
    queuedCount: session.queuedMessageCount,
  }
}

/**
 * When the session was last active (epoch ms), as a row or card shows it (POD-8049): the shared
 * model's activity time, the newer of the record's time and the activity reading's; a stored row
 * without the model answers its record time.
 */
export function sessionActivityMs(
  session: Pick<SessionView, 'lastActiveAt' | 'activityTimeMs'>,
): number {
  return session.activityTimeMs ?? Date.parse(session.lastActiveAt)
}

/** "Active x ago" of a session row or card: "5m ago", from {@link sessionActivityMs}. */
export function sessionActiveAgo(
  session: Pick<SessionView, 'lastActiveAt' | 'activityTimeMs'>,
  now: number,
): string {
  return relativeAgeText(sessionActivityMs(session), now)
}

/**
 * Strip a leading status/spinner glyph from a live terminal title. Claude Code
 * (and others) prefix the title with an animated marker — ✻ ✽ ✶ ● · … — that
 * churns every frame and just adds visual noise in the tab bar and sidebar. Only
 * leading "symbol" glyphs (and the bullet/middle-dot) are removed, so real titles
 * like `~/src/podium` or `[branch]` keep their leading punctuation.
 */
export function normalizeTitle(title: string): string {
  return title.replace(/^[\p{So}\p{Sk}·•\s]+/u, '').trim()
}

/** The display name for a session anywhere in the UI: user-set name beats the
 *  live title; a still-unstarted session reads "New session" (its kind already
 *  rides on the adjacent icon) rather than echoing the harness's boot title. */
export function sessionDisplayName(
  session: Pick<SessionView, 'name' | 'title' | 'agentKind' | 'cwd'>,
): string {
  if (isUnstartedSession(session)) return 'New session'
  return session.name?.trim() || normalizeTitle(session.title) || 'untitled'
}
