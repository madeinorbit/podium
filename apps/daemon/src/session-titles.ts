/**
 * A SESSION'S TERMINAL TITLE STAYS ON THE MACHINE UNTIL IT CHANGES (POD-7671; ADR 15 D6).
 *
 * Every title a session's terminal sets comes here, from both sources: the PTY's title sequence
 * (`osc`, `control/session.ts`) and the harness observer's own reading (`native`,
 * `session-observers.ts`). A harness that animates its title sets one per spinner frame.
 *
 * {@link SessionTitles.seen} runs the stateless filters (`stableSessionTitle`: command-wrapper
 * text, a harness's `oscTitle: false`, the spinner frame, transient titles), cuts the title to
 * the kind's limit and sets the session's current `sessionTitle` value. The report store stores
 * nothing when the stable title did not change, so a spinning title sends nothing; a title set
 * while the link is down waits, and only the newest one of a session is sent after the
 * reconnect. The same stable title goes to the terminal driver in process, whose runtime event
 * stream carries it as a metadata change of kind `title`.
 */
import { harnessCapabilitiesFor } from '@podium/harness'
import type { TerminalTitleObservation } from '@podium/harness/driver/host'
import { stableSessionTitle } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import type { AgentKind, SessionId } from '@podium/model'
import {
  cutSessionTitle,
  type SessionTitleReport,
  type SessionTitleSource,
} from '@podium/protocol/daemon'
import type { ReportValue } from './db'

const log = createLogger('daemon:session')

export interface SessionTitles {
  /** A title the session's terminal set: filtered, cut, and reported when it changed. */
  seen(sessionId: SessionId, agentKind: AgentKind, title: string, source: SessionTitleSource): void
}

export interface SessionTitlesDeps {
  /** The `sessionTitle` report kind. Absent (tests without a database): nothing is reported. */
  readonly report?: Pick<ReportValue<SessionTitleReport>, 'set'> | undefined
  /** The terminal driver, handed each stable title in process. */
  readonly observe?: (observation: TerminalTitleObservation) => void
}

export function createSessionTitles(deps: SessionTitlesDeps): SessionTitles {
  return {
    seen(sessionId, agentKind, raw, source) {
      const stable = stableSessionTitle(raw, {
        source,
        oscTitle: harnessCapabilitiesFor(agentKind)?.oscTitle,
      })
      if (stable === undefined) return
      const title = cutSessionTitle(stable)
      try {
        deps.report?.set({ sessionId, title, source })
      } catch (err) {
        // A failed write loses this title only; the next change reports again.
        log.warn('session title not stored', { err, sessionId })
      }
      deps.observe?.({ type: 'terminalTitle', sessionId, title, source })
    },
  }
}
