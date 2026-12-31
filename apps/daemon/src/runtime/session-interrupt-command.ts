/**
 * STOPPING AN AGENT'S TURN IS ONE MACHINE COMMAND (POD-7675; ADR 15 D2, D5).
 *
 * The server hands over a `session.interrupt` command naming the session, the turn the person
 * saw (`turn`, the agent state's `turnStartedAt`) and how long to wait (`waitMs`). This daemon
 * owns the turn marker and the agent state, so it judges and waits here, and reports one result:
 *
 * - the named turn is already over: `already`, and nothing is sent to the agent, so a late or
 *   replayed stop never reaches the turn that runs now;
 * - otherwise the driver is asked to stop (`handle.interrupt()`), and the wait runs on this
 *   daemon's own agent state until that turn has ended or the session's process is gone:
 *   `stopped`;
 * - the driver refuses, or no driver holds the session: `refused`, with the driver's reason;
 * - the turn still runs when `waitMs` has passed: `deadline`.
 *
 * A stop that names no turn is for the turn running when it is asked: that turn is the one
 * waited for, so a queued send that starts the next turn does not hold the wait open.
 *
 * A STOP PRESSED RIGHT AFTER A SEND ALSO NAMES THE MESSAGE (`rowId`, POD-9602). The person's
 * screen still knows only the turn before, so `turn` may be over while the message is queued, being
 * typed, or running already. The stop is for the message's work then, by this daemon's own record
 * of which turn each typed row opened (`row-turns.ts`):
 * - the named turn, if it still runs, is stopped as ever;
 * - a message not typed yet is withdrawn from the delivery queue: `stopped`;
 * - a message being typed is never cut off half-way: its turn is waited for, then stopped;
 * - the message's turn is stopped if it runs. Any other turn (one the agent started itself, another
 *   person's message) is left alone: `already`.
 *
 * A SHELL has no turn and no driver (POD-8016): its stop is its abort key typed into its
 * terminal, which this daemon holds. Typed, the command succeeded (`stopped`); a shell with no
 * terminal here is `refused`. Nothing is waited for.
 *
 * AFTER A DAEMON RESTART the command runs again (`onRestart: repeat`). Asking again is harmless
 * because the turn is named: a named turn that ended meanwhile is `stopped` (the earlier run
 * asked for it), and no stop is sent to a later turn. Which turn a message opened is not known
 * after a restart: with a later turn running, a stop for a message is `refused`, saying so.
 */
import { type AgentSessionHandle, isDriverRefusal } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import { type AgentState, asSessionId, hasTurnEnded, type SessionId } from '@podium/model'
import {
  SessionInterruptCommandBody,
  type SessionInterruptCommandResult,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import type { RowTurns } from './row-turns'

const log = createLogger('daemon:session-interrupt')

/** How often the wait checks that the session's process is still there. */
export const SESSION_INTERRUPT_PROCESS_CHECK_MS = 500

export interface SessionInterruptCommandDeps {
  /** The driver handle holding the session; `undefined` once its process is gone. */
  handle(
    sessionId: SessionId,
  ): Pick<AgentSessionHandle, 'interrupt' | 'cancelDelivery' | 'heldDeliveries'> | undefined
  /** This daemon's stored agent state of the session. */
  state(sessionId: SessionId): AgentState | undefined
  /** Hear every change of a stored agent state. Returns the unsubscribe. */
  onStateChange(listener: (sessionId: SessionId) => void): () => void
  /**
   * A shell's stop: type its abort key into its terminal. `typed`, or `no-terminal` when this
   * daemon holds none for it; `undefined` for a session that is not a shell.
   */
  shellAbort(sessionId: SessionId): Promise<'typed' | 'no-terminal' | undefined>
  /** Which turn each typed message opened. */
  rowTurns: Pick<RowTurns, 'of'>
  processCheckMs?: number
}

const result = (ended: SessionInterruptCommandResult['ended']): SessionInterruptCommandResult => ({
  ended,
})

const ALREADY: CommandRunOutcome = { state: 'succeeded', result: result('already') }
const RESTARTED = 'the daemon restarted while it was stopping the agent, which may still be working'
const STOPPED: CommandRunOutcome = { state: 'succeeded', result: result('stopped') }
const refused = (reason: string): CommandRunOutcome => ({
  state: 'failed',
  reason,
  result: result('refused'),
})

/** The driver's own words for a refusal, as the chat composer prints them. */
function refusalReason(error: unknown): string {
  if (isDriverRefusal(error)) {
    const { reason, detail } = error.refusal
    return detail ? `${reason}: ${detail}` : reason
  }
  const message = error instanceof Error ? error.message : String(error)
  return message ? `not_running: ${message}` : 'not_running'
}

/** The turn has ended, by this daemon's state. A session with no state yet cannot say: no. */
const turnEnded = (state: AgentState | undefined, turn: string | undefined): boolean =>
  state !== undefined && hasTurnEnded(state, turn)

export function sessionInterruptCommand(
  deps: SessionInterruptCommandDeps,
): CommandKindDefinition<SessionInterruptCommandBody> {
  const processCheckMs = deps.processCheckMs ?? SESSION_INTERRUPT_PROCESS_CHECK_MS

  /**
   * The turn this daemon last asked each session to stop: a second press finds it over because the
   * first one stopped it, which is `stopped` and not `already`.
   */
  const lastAsked = new Map<SessionId, string>()

  const run = async (
    body: SessionInterruptCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    const sessionId = asSessionId(body.sessionId)
    const shell = await deps.shellAbort(sessionId)
    if (shell === 'typed') return STOPPED
    if (shell === 'no-terminal') return refused('not_running')
    const until = Date.now() + body.waitMs
    const deadline = (): CommandRunOutcome => {
      log.info('a stopped turn did not end within its wait', { sessionId, waitMs: body.waitMs })
      return {
        state: 'failed',
        reason: `The agent did not stop within ${Math.round(body.waitMs / 1000)} s.`,
        result: result('deadline'),
      }
    }
    /** An ended turn's outcome: nothing is sent now, but a stop may have ended it before. */
    const over = (turn: string): CommandRunOutcome => {
      const asked = lastAsked.get(sessionId)
      const same = asked !== undefined && Date.parse(asked) === Date.parse(turn)
      return same ? STOPPED : ALREADY
    }

    // Listen BEFORE asking, so an end that is stored in between is not missed.
    let wake: () => void = () => undefined
    const off = deps.onStateChange((changed) => {
      if (changed === sessionId) wake()
    })

    /** Wait until `check` answers; it looks at every state change and at a slow tick. */
    const waitUntil = async (
      check: () => CommandRunOutcome | 'go-on' | undefined,
    ): Promise<CommandRunOutcome | 'go-on'> =>
      await new Promise((resolve) => {
        let done = false
        const finish = (outcome: CommandRunOutcome | 'go-on') => {
          if (done) return
          done = true
          clearInterval(tick)
          clearTimeout(timer)
          context.signal.removeEventListener('abort', onAbort)
          wake = () => undefined
          resolve(outcome)
        }
        const look = () => {
          try {
            const answer = check()
            if (answer !== undefined) finish(answer)
          } catch (error) {
            // A state read that failed answers nothing; the next check or the deadline will.
            log.warn('could not read whether a stopped turn ended', { sessionId, err: error })
          }
        }
        const onAbort = () => finish({ state: 'cancelled' })
        const tick = setInterval(look, processCheckMs)
        tick.unref?.()
        const timer = setTimeout(() => finish(deadline()), Math.max(0, until - Date.now()))
        timer.unref?.()
        wake = look
        context.signal.addEventListener('abort', onAbort, { once: true })
        if (context.signal.aborted) onAbort()
        look()
      })

    /** Ask the driver to stop, and wait until `turn` has ended or the process is gone. */
    const stopTurn = async (turn: string | undefined): Promise<CommandRunOutcome | 'go-on'> => {
      const handle = deps.handle(sessionId)
      if (!handle) return refused('not_running')
      if (turn !== undefined) lastAsked.set(sessionId, turn)
      try {
        await handle.interrupt()
      } catch (error) {
        return refused(refusalReason(error))
      }
      return await waitUntil(() =>
        turnEnded(deps.state(sessionId), turn) || !deps.handle(sessionId) ? 'go-on' : undefined,
      )
    }

    /** The turn running now, by its marker; `undefined` when none runs or it has no marker. */
    const running = (): string | undefined => {
      const state = deps.state(sessionId)
      return state !== undefined && !hasTurnEnded(state, undefined)
        ? state.turnStartedAt
        : undefined
    }

    const stopMessage = async (rowId: string): Promise<CommandRunOutcome> => {
      let stopped = false
      let withdrawn = false
      for (;;) {
        if (context.signal.aborted) return { state: 'cancelled' }
        const handle = deps.handle(sessionId)
        let row = deps.rowTurns.of(sessionId, rowId)
        // Typed, or being typed, and its turn is still to open.
        let coming = row !== undefined && (row.turn === undefined || row.provisional === true)
        if (row === undefined && !withdrawn && handle?.cancelDelivery) {
          // A driver without a delivery queue has the row as its running turn or not at all:
          // asking it withdraws nothing.
          const unqueued = handle.heldDeliveries === undefined
          if (body.queued || unqueued) {
            const answer = await handle.cancelDelivery(rowId)
            if ('ok' in answer) withdrawn = true
            else if (unqueued && answer.tooLate === 'delivered') {
              const turn = running()
              if (turn === undefined) coming = true
              else row = { turn }
            } else if (answer.tooLate === 'typing') coming = true
          }
        }
        // The turn the person saw comes first. A stop that names none sees whatever turn runs, as
        // long as the message has no turn of its own.
        const now = running()
        const named = body.turn ?? (row === undefined && !stopped ? now : undefined)
        const target = [named, row?.turn].find(
          (turn) => turn !== undefined && !turnEnded(deps.state(sessionId), turn),
        )
        if (target !== undefined) {
          const outcome = await stopTurn(now ?? target)
          if (outcome !== 'go-on') return outcome
          if (!deps.handle(sessionId)) return STOPPED
          stopped = true
          continue
        }
        if (stopped || withdrawn) return STOPPED
        if (row?.neverRan) return ALREADY
        if (row !== undefined && !handle) return STOPPED
        if (!coming && row?.turn !== undefined) return over(row.turn)
        if (!coming && !(body.queued && !handle)) {
          if (context.repeated) return now === undefined ? STOPPED : refused(RESTARTED)
          // Not known here: whatever became of it, this stop did not stop it.
          return ALREADY
        }
        // Being typed, or its session is still starting: look again at the next change or tick.
        let looked = false
        const waited = await waitUntil(() => {
          if (looked) return 'go-on'
          looked = true
          return undefined
        })
        if (waited !== 'go-on') return waited
      }
    }

    try {
      if (body.rowId !== undefined) return await stopMessage(body.rowId)
      const before = deps.state(sessionId)
      if (body.turn !== undefined && turnEnded(before, body.turn)) {
        // Over: nothing is sent. A repeat after a restart asked for it before the restart.
        return context.repeated ? STOPPED : over(body.turn)
      }
      if (context.repeated && body.turn === undefined && turnEnded(before, undefined)) {
        return STOPPED
      }
      // A stop that names no turn waits for the turn running now. With none running it still asks,
      // since the state may lag, but it stopped nothing.
      const idle = before !== undefined && hasTurnEnded(before, undefined)
      const outcome = await stopTurn(body.turn ?? (idle ? undefined : before?.turnStartedAt))
      return outcome !== 'go-on' ? outcome : idle ? ALREADY : STOPPED
    } finally {
      off()
    }
  }

  return { schema: SessionInterruptCommandBody, onRestart: 'repeat', run }
}
