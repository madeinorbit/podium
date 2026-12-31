/**
 * WHICH TURN A TYPED MESSAGE OPENED (POD-9602).
 *
 * A Stop names the turn its person saw and, for a message they just sent, that message's delivery
 * row. The person's screen learns of a turn a moment after it started, so right after a send the
 * named turn is still the one before, and only this daemon can say whether the turn running now is
 * the message's. It hears both facts itself: the delivery journal says when a row is typed and how
 * it ended, the agent state owner says when a turn opens.
 *
 * - A row typed while no turn runs belongs to the next turn that opens.
 * - A row typed into a running turn (a steer) belongs to that turn. When that turn ended before the
 *   agent recorded the message, the agent runs it as its next turn: then it belongs to that one.
 * - A row keeps its turn for good, so a turn the agent starts by itself later is never taken for it.
 *
 * Memory only, the last few rows of each session: a Stop follows its send by seconds. After a
 * daemon restart nothing is known of the rows typed before it, and nothing is guessed.
 */
import type { DeliveryJournal } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import type { AgentState, SessionId } from '@podium/model'

const log = createLogger('daemon:row-turns')

/** How many rows are remembered per session. */
const ROWS_PER_SESSION = 20

export interface RowTurn {
  /** The `turnStartedAt` of the row's turn; absent until one opened. */
  readonly turn?: string
  /** Typed into that turn, and not recorded in it yet: the next turn may still be the row's. */
  readonly provisional?: true
  /** Typed completely: the agent holds the message, or has it in its conversation. */
  readonly taken?: true
  /** The agent has the message in its conversation: it runs, or ran. */
  readonly recorded?: true
  /** The row ended without reaching the agent: no turn of it will open. */
  readonly neverRan?: true
}

interface Entry {
  /** The turn marker when typing began. */
  readonly before: string | undefined
  turn?: string
  /** The turn is certain: no later one takes its place. */
  fixed: boolean
  taken?: true
  recorded?: true
  neverRan?: true
}

export interface RowTurns {
  /** What is known of a row typing started for; `undefined` for any other. */
  of(sessionId: SessionId, rowId: string): RowTurn | undefined
  /** `journal`, telling this what the session's delivery queue writes into it. */
  listening(sessionId: SessionId, journal: DeliveryJournal): DeliveryJournal
}

export interface RowTurnsDeps {
  state(sessionId: SessionId): AgentState | undefined
  onStateChange(listener: (sessionId: SessionId) => void): () => void
}

/** The marker of the turn running now. `unknown` is not evidence of one. */
const runningTurn = (state: AgentState | undefined): string | undefined =>
  state?.state === 'working' || state?.state === 'blocked' ? state.turnStartedAt : undefined

export function createRowTurns(deps: RowTurnsDeps): RowTurns {
  const sessions = new Map<SessionId, Map<string, Entry>>()

  deps.onStateChange((sessionId) => {
    const rows = sessions.get(sessionId)
    if (!rows || ![...rows.values()].some((entry) => !entry.fixed)) return
    const turn = runningTurn(deps.state(sessionId))
    if (turn === undefined) return
    for (const entry of rows.values()) {
      if (entry.fixed || turn === entry.before) continue
      entry.turn = turn
      entry.fixed = true
    }
  })

  const typed = (sessionId: SessionId, rowId: string): void => {
    let rows = sessions.get(sessionId)
    if (!rows) {
      rows = new Map()
      sessions.set(sessionId, rows)
    }
    const state = deps.state(sessionId)
    const turn = runningTurn(state)
    rows.delete(rowId)
    rows.set(rowId, {
      before: state?.turnStartedAt,
      ...(turn !== undefined ? { turn } : {}),
      fixed: false,
    })
    for (const oldest of rows.keys()) {
      if (rows.size <= ROWS_PER_SESSION) break
      rows.delete(oldest)
    }
  }

  return {
    of(sessionId, rowId) {
      const entry = sessions.get(sessionId)?.get(rowId)
      if (!entry) return undefined
      return {
        ...(entry.turn !== undefined ? { turn: entry.turn } : {}),
        ...(entry.turn !== undefined && !entry.fixed ? { provisional: true } : {}),
        ...(entry.taken ? { taken: true } : {}),
        ...(entry.recorded ? { recorded: true } : {}),
        ...(entry.neverRan ? { neverRan: true } : {}),
      }
    },
    listening(sessionId, journal) {
      return {
        ...journal,
        start(rowId) {
          journal.start(rowId)
          try {
            typed(sessionId, rowId)
          } catch (error) {
            // The state could not be read. A Stop for the row then judges by the turn it names.
            log.warn('could not note the turn of a typed message', { sessionId, err: error })
          }
        },
        clear(rowId) {
          journal.clear(rowId)
          // Proven not typed: the row waits again.
          sessions.get(sessionId)?.delete(rowId)
        },
        record(outcome) {
          journal.record(outcome)
          const entry = sessions.get(sessionId)?.get(outcome.rowId)
          if (!entry) return
          entry.taken = true
          if (outcome.outcome === 'accepted') return
          if (outcome.outcome === 'delivered') entry.recorded = true
          const mayHaveRun =
            outcome.outcome === 'delivered' ||
            (outcome.outcome === 'failed' && outcome.cause === 'unconfirmed')
          if (mayHaveRun) {
            // Recorded, or nobody will say: it belongs to the turn it was typed into.
            if (entry.turn !== undefined) entry.fixed = true
          } else {
            entry.neverRan = true
            entry.fixed = true
          }
        },
      }
    },
  }
}
