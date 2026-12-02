/**
 * A CONCERTMASTER RAISES ATTENTION (POD-7536).
 *
 * Its person reads the curated chat and should not have to watch it. Two
 * moments are worth a notification, and both go out through the one attention
 * path every session uses (`attention.raised`, which `NotifyService` turns into
 * the in-app `attentionEvent` under the person's web-notification setting, and
 * into their ntfy or Telegram push while no Podium window of theirs is
 * visible):
 *
 *  - AN ASK OPENS: the agent needs its person. One notice per ask, raised when
 *    the ask's write commits (the bus defers its listeners past the commit).
 *  - A TURN ENDS WITH A SAY: the result of what the person asked for. One
 *    notice per turn, naming the turn's last say; an ack never notifies. A
 *    turn that ended on a question or an approval the transcript shows is
 *    already notified by the agent-state path, so it adds nothing here.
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
import type { AgentRuntimeState, SessionId, UserId } from '@podium/model'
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
 * Whether a state change ends a turn the person did not end themselves: the
 * agent goes idle from anything else. An interrupt is the person's own doing.
 * `prev` is absent on the first report after a restart, which is no turn end.
 */
export function endsTurn(prev: AgentRuntimeState | undefined, next: AgentRuntimeState): boolean {
  if (prev === undefined || prev.phase === 'idle' || next.phase !== 'idle') return false
  return next.idle?.kind !== 'interrupted'
}

/** The agent-state path already notified this turn end (`attentionNotice`). */
const notifiedByState = (next: AgentRuntimeState): boolean =>
  next.idle?.kind === 'question' || next.idle?.kind === 'approval'

export class ConcertmasterAttention {
  constructor(private readonly deps: ConcertmasterAttentionDeps) {}

  /** An ask opened: its person is needed. Never fails the ask. */
  async asked(sessionId: SessionId, ask: { number: number; title: string }): Promise<void> {
    try {
      const session = await this.deps.session(sessionId)
      if (!session?.ownerUserId) return
      this.deps.raise({
        sessionId,
        ownerUserId: session.ownerUserId,
        title: `${session.name} needs you`,
        body: noticeLine(ask.title),
      })
    } catch (err) {
      log.warn('concertmaster ask notice failed', { err, sessionId, number: ask.number })
    }
  }

  /** A session's agent state changed: a turn that ended with a say notifies once. */
  async stateChanged(event: {
    sessionId: SessionId
    ownerUserId?: UserId
    prev: AgentRuntimeState | undefined
    next: AgentRuntimeState
  }): Promise<void> {
    const { sessionId, prev, next } = event
    if (!event.ownerUserId || !endsTurn(prev, next) || notifiedByState(next)) return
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
