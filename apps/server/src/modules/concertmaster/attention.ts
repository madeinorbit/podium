/**
 * A CONCERTMASTER RAISES ATTENTION (POD-7536).
 *
 * Its person reads the curated chat and should not have to watch it. Two
 * moments are worth a notification:
 *
 *  - AN ASK OPENS: the agent needs its person. The ask is a synced row every
 *    client of the person has, and a worker reaction on it keeps an inbox
 *    notice open while the ask is (`ask-attention.ts`, POD-8408, POD-8422),
 *    in whichever process the ask was written: the notices path pushes it and
 *    a hidden window raises it as a system notification.
 *  - A TURN ENDS WITH A SAY: the result of what the person asked for. It goes
 *    out through the one attention path every session uses (`attention.raised`,
 *    which `NotifyService` turns into the in-app `attentionEvent` under the
 *    person's web-notification setting, and into their ntfy push while no
 *    Podium window of theirs is visible). One
 *    notice per turn, naming the turn's last say; an ack never notifies. A
 *    request inside a turn, a plan to approve among them, is no turn's end: the
 *    agent-state path tells of it.
 *
 * ONE PER SAY, ACROSS RESTARTS AND REPEATS: the notice claims a notification
 * fact keyed on the say (the steward's arbiter table), so a second turn end
 * with no new say, or a repeated state report, finds the claim and stays
 * quiet. A say older than the claim's lifetime is never notified, so a claim
 * that expired cannot let an old say notify again.
 *
 * Everything here is behind the `concertmaster` feature: `isConcertmaster`
 * answers false while it is off.
 */

import { createLogger } from '@podium/logger'
import type { AgentState, SessionId, UserId } from '@podium/model'
import type { ConcertmasterEntryRow } from '../../store/concertmaster'

const log = createLogger('server:concertmaster:attention')

/** How long a say's notice is remembered, and so how old a say may be to notify. */
export const CONCERTMASTER_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** The notification fact a say's notice claims. */
export const concertmasterResultFact = (entryId: string): string =>
  `concertmaster.result:${entryId}`

/** How much of a message a notice carries. */
const NOTICE_BODY = 200

export interface ConcertmasterAttentionNotice {
  readonly sessionId: SessionId
  readonly ownerUserId: UserId
  readonly title: string
  readonly body: string
}

export interface ConcertmasterAttentionDeps {
  /** Marked, and the feature on. */
  isConcertmaster(sessionId: SessionId): Promise<boolean>
  /** Whose the session is, and the name a notice calls it by. */
  session(sessionId: SessionId): Promise<{ ownerUserId?: UserId; name: string } | undefined>
  latestSay(sessionId: SessionId): Promise<ConcertmasterEntryRow | undefined>
  /** Claim a notification fact; true only for the first claimant. */
  claim(factKey: string, target: string, ttlMs: number): Promise<boolean>
  /** The attention path (`attention.raised`). */
  raise(notice: ConcertmasterAttentionNotice): void
  now(): number
}

/** The first line of a message, capped for a notification. */
export function noticeLine(text: string): string {
  const line = (text.split('\n').find((part) => part.trim() !== '') ?? '').trim()
  return line.length > NOTICE_BODY ? `${line.slice(0, NOTICE_BODY - 1)}…` : line
}

/**
 * Whether a state change ends a turn the person did not end themselves: the agent goes idle from
 * anything else with a result, also while a command it started runs on. An interrupt is the
 * person's own doing. On a session's first report `prev` is absent or unknown: that is a turn end
 * only when it names one that `prev` does not.
 */
export function endsTurn(prev: AgentState | undefined, next: AgentState): boolean {
  if (prev === undefined || prev.state === 'idle') return false
  if (prev.state === 'unknown' && (next.turnFinishedAt ?? '') <= (prev.turnFinishedAt ?? ''))
    return false
  return next.state === 'idle' && next.outcome === 'done'
}

export class ConcertmasterAttention {
  constructor(private readonly deps: ConcertmasterAttentionDeps) {}

  /** A session's agent state changed: a turn that ended with a say notifies once. */
  async stateChanged(event: {
    sessionId: SessionId
    ownerUserId?: UserId
    prev: AgentState | undefined
    next: AgentState
  }): Promise<void> {
    const { sessionId, prev, next } = event
    if (!event.ownerUserId || !endsTurn(prev, next)) return
    try {
      if (!(await this.deps.isConcertmaster(sessionId))) return
      const say = await this.deps.latestSay(sessionId)
      if (say === undefined) return
      const age = this.deps.now() - Date.parse(say.createdAt)
      if (!(age <= CONCERTMASTER_RESULT_TTL_MS)) return
      const claimed = await this.deps.claim(
        concertmasterResultFact(say.id),
        sessionId,
        CONCERTMASTER_RESULT_TTL_MS,
      )
      if (!claimed) return
      const session = await this.deps.session(sessionId)
      this.deps.raise({
        sessionId,
        ownerUserId: event.ownerUserId,
        title: session?.name ?? 'Concertmaster',
        body: noticeLine(say.body),
      })
    } catch (err) {
      log.warn('concertmaster result notice failed', { err, sessionId })
    }
  }
}
