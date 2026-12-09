/**
 * A SESSION'S MODEL, MODE AND COLOUR STAY ON THE MACHINE UNTIL THEY CHANGE (POD-8002; ADR 15 D6).
 *
 * Every sighting comes here: the transcript tail and the native observer (`session-observers.ts`)
 * and the server-family drivers through their host port (`SessionFactsPort`, wired in
 * `host-runtime.ts`). Each call sets the session's current value of its kind (`sessionModel`,
 * `sessionMode`, `sessionColor`): an unchanged value stores nothing and sends nothing; a value set
 * while the link is down waits, and only the newest one of a session is sent after the reconnect.
 * Nothing else carries them to the server: no frame and no runtime event.
 *
 * A model without an effort keeps the stored effort (the kind's declaration in
 * `db/report-kinds.ts`). Over-long strings are cut to the kind's limit; an empty one is not a
 * sighting.
 *
 * A failed write is logged and loses this sighting only: the next change reports again.
 *
 * When the daemon no longer holds a session, its three values are removed (`drop`, `retain`),
 * with the session's other values (`host-runtime.ts` `sessionValues`). A report of one that
 * already waits is still sent.
 */
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  cutSessionFact,
  SESSION_FACT_NAME_MAX_CHARS,
  SESSION_MODEL_MAX_CHARS,
  type SessionColorReport,
  type SessionModelReport,
  type SessionModeReport,
} from '@podium/protocol/daemon'
import type { ReportValue, ReportValueInput } from './db'

const log = createLogger('daemon:session')

type Kind<Body> = Pick<ReportValue<Body>, 'set' | 'remove' | 'retain'>

export interface SessionFactsDeps {
  /** The three report kinds. Absent (tests without a database): nothing is reported. */
  readonly model?: Kind<SessionModelReport>
  readonly mode?: Kind<SessionModeReport>
  readonly color?: Kind<SessionColorReport>
}

export interface SessionFacts {
  /** The model producing the session's turns; without an effort the stored one stays. */
  model(sessionId: SessionId, model: string, effort?: string): void
  /** The permission mode the harness says the session is in. */
  mode(sessionId: SessionId, mode: string): void
  /** The agent's accent colour. */
  color(sessionId: SessionId, color: string): void
  /** The session ended, was parked or retired: remove its values. */
  drop(sessionId: SessionId): void
  /** Remove the values of every session not in `sessionIds` (the held sessions at start). */
  retain(sessionIds: ReadonlySet<string>): void
}

/** A trimmed, cut name; undefined for an empty one. */
function name(text: string | undefined, max: number): string | undefined {
  const trimmed = text?.trim()
  return trimmed ? cutSessionFact(trimmed, max) : undefined
}

export function createSessionFacts(deps: SessionFactsDeps): SessionFacts {
  const set = <Body>(
    kind: Kind<Body> | undefined,
    body: ReportValueInput<Body>,
    sessionId: SessionId,
  ): void => {
    try {
      kind?.set(body)
    } catch (err) {
      log.warn('session fact not stored', { err, sessionId })
    }
  }
  const kinds = (): Kind<unknown>[] =>
    [deps.model, deps.mode, deps.color].filter((kind) => kind !== undefined) as Kind<unknown>[]
  return {
    model(sessionId, raw, rawEffort) {
      const model = name(raw, SESSION_MODEL_MAX_CHARS)
      if (model === undefined) return
      const effort = name(rawEffort, SESSION_FACT_NAME_MAX_CHARS)
      set(deps.model, { sessionId, model, ...(effort !== undefined ? { effort } : {}) }, sessionId)
    },
    mode(sessionId, raw) {
      const mode = name(raw, SESSION_FACT_NAME_MAX_CHARS)
      if (mode !== undefined) set(deps.mode, { sessionId, mode }, sessionId)
    },
    color(sessionId, raw) {
      const color = name(raw, SESSION_FACT_NAME_MAX_CHARS)
      if (color !== undefined) set(deps.color, { sessionId, color }, sessionId)
    },
    drop(sessionId) {
      for (const kind of kinds()) {
        try {
          kind.remove(sessionId)
        } catch (err) {
          log.warn('could not remove a session fact', { err, sessionId })
        }
      }
    },
    retain(sessionIds) {
      for (const kind of kinds()) {
        try {
          kind.retain(sessionIds)
        } catch (err) {
          log.warn('could not forget the facts of sessions no longer held', { err })
        }
      }
    },
  }
}
