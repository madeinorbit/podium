import type { SessionView } from '../session-values'
/**
 * One unread rule for every surface that names an issue or a session.
 *
 * Issue unread is "activity after this issue's readAt" — never the OR of
 * children's own unread flags. A parent click stamps the parent's cursor and
 * must cover whatever is currently rolled into that row (own sessions, child
 * issues, child sessions). Children's own cursors stay independent so an
 * expanded Flight Deck strip can keep showing which session is still new.
 *
 * A session has a result only when its agent finished a turn or failed.
 * Sending input, stopping a turn and activity during a turn leave that time alone.
 */

import { isSessionWorking } from './session-status'

export function parseStamp(value: string | null | undefined): number | null {
  if (!value) return null
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : null
}

interface TurnResult {
  readonly turnFinishedAt?: string | null
}

/** A missing cursor leaves a result unread. A missing result never lights a dot. */
export function sessionUnread({
  readAt,
  turnFinishedAt,
  readPending,
}: TurnResult & { readonly readAt?: string | null; readonly readPending?: boolean }): boolean {
  const finished = parseStamp(turnFinishedAt)
  const read = parseStamp(readAt)
  return !readPending && finished !== null && (read === null || finished > read)
}

/** What an issue's read mark must cover, including every member's last result. */
export function latestActivityAt(updatedAt: string, sessions: readonly TurnResult[]): string {
  let latest = updatedAt
  for (const { turnFinishedAt } of sessions) {
    if (turnFinishedAt && Date.parse(turnFinishedAt) > Date.parse(latest)) latest = turnFinishedAt
  }
  return latest
}

/** True when `activityAt` is strictly after `readAt`. A missing readAt is unread. */
export function activityAfterRead(readAt: string | null | undefined, activityAt: string): boolean {
  const read = parseStamp(readAt)
  if (read === null) return true
  const activity = parseStamp(activityAt)
  return activity !== null && activity > read
}

/**
 * Issue-row activity the operator has not seen: the issue's own updatedAt, any
 * descendant's updatedAt, and every session in the supplied set (callers pass
 * own members, or the whole subtree for a collapsed / sidebar rollup).
 */
export function subtreeUnread(args: {
  readAt: string | null | undefined
  updatedAt: string
  descendantUpdatedAts?: readonly string[]
  sessions: readonly TurnResult[]
}): boolean {
  let latest = args.updatedAt
  for (const stamp of args.descendantUpdatedAts ?? []) {
    if (Date.parse(stamp) > Date.parse(latest)) latest = stamp
  }
  return activityAfterRead(args.readAt, latestActivityAt(latest, args.sessions))
}

/** Issue metadata only — member sessions speak for themselves on an expanded strip. */
export function issueOwnContentUnread(issue: {
  readAt?: string | null
  updatedAt: string
}): boolean {
  return activityAfterRead(issue.readAt, issue.updatedAt)
}

/** Session unread that is actually worth drawing. */
export function sessionUnreadEmphasized(session: SessionView): boolean {
  return session.unread === true && !isSessionWorking(session)
}
