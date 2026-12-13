/**
 * A RUNNING SESSION'S MODEL CHANGE AND ITS COMPACTION, AS MACHINE COMMANDS (POD-8065).
 *
 * The server hands over `session.configure` (change the model or the effort, a patch) and
 * `session.compact` (compact the context now). This daemon holds the session's driver, so it
 * asks it and reports one result: the driver's grant, or its typed refusal as the reason, with
 * the driver's own words kept in the result.
 *
 * TOO LATE. Each body carries `notAfter`, a minute after the person asked. A change applied
 * later would land on another turn than the one the person chose it for, and the server's
 * start limit only covers the time before the hand-over: a command can wait here behind
 * earlier work of the same session. So a handler that starts after `notAfter` ends `failed`
 * `too-late` and asks the driver nothing.
 *
 * ITS OWN LIMIT. Once asked, the driver has {@link SESSION_MODEL_CALL_LIMIT_MS}; after that the
 * command ends `failed` `timed-out` (the server writes nothing for it).
 *
 * AFTER A DAEMON RESTART a configure runs again (`repeat`): applying the same patch twice is
 * harmless, and the `notAfter` check still applies. A compaction is not repeated (`unknown`):
 * whether the driver took it cannot be told, and compacting twice is not harmless.
 *
 * WHAT THE DRIVER GRANTED (`granted`) is the patch it accepted: the server's end handler writes
 * it as the session's requested model and effort. `effective` is read AFTER the grant, off the
 * live binding's capability, so it describes the driver that actually holds the session;
 * `next-turn` is the conservative reading when it declares none.
 */
import { type AgentSessionHandle, isDriverRefusal } from '@podium/harness/driver/host'
import { asSessionId, type SessionId } from '@podium/model'
import {
  SessionCompactCommandBody,
  type SessionCompactCommandResult,
  SessionConfigureCommandBody,
  type SessionConfigureCommandResult,
  type SessionDriverRefusalResult,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'

/** How long the driver has to answer once it was asked. */
export const SESSION_MODEL_CALL_LIMIT_MS = 30_000

/** The driver refusals each kind names; any other is `refused`, its words in the result. */
const CONFIGURE_REASONS = new Set([
  'not_running',
  'needs_user',
  'unsupported',
  'invalid_value',
  'busy',
  'session_ended',
])
const COMPACT_REASONS = new Set(['busy', 'unsupported', 'not_running', 'needs_user'])

export interface SessionModelCommandDeps {
  /** The driver handle holding the session; `undefined` when this daemon does not drive it. */
  handle(sessionId: SessionId): Pick<AgentSessionHandle, 'configure' | 'compact'> | undefined
  /** When a granted change bites on the driver holding the session, as it declares it. */
  effective(sessionId: SessionId): 'immediate' | 'next-turn' | undefined
  now?: () => number
  callLimitMs?: number
}

type DriverAnswer = { ok: true } | { reason: string; detail?: string }

const refusalOutcome = (
  answer: { reason: string; detail?: string },
  named: ReadonlySet<string>,
): CommandRunOutcome => {
  const result: SessionDriverRefusalResult = {
    reason: answer.reason.slice(0, 64),
    ...(answer.detail !== undefined ? { detail: answer.detail.slice(0, 4096) } : {}),
  }
  return { state: 'failed', reason: named.has(answer.reason) ? answer.reason : 'refused', result }
}

/** A throw is the driver's refusal when it carries one, else the session is gone. */
function thrownAnswer(error: unknown): DriverAnswer {
  if (isDriverRefusal(error)) return error.refusal
  return { reason: 'not_running', detail: error instanceof Error ? error.message : String(error) }
}

/**
 * Ask the driver, within the kind's own limit and the command's signal. `timed-out` when the
 * limit passed first, `cancelled` when the server cancelled it.
 */
async function askDriver(
  ask: () => Promise<DriverAnswer>,
  context: CommandRunContext,
  limitMs: number,
): Promise<DriverAnswer | 'timed-out' | 'cancelled'> {
  if (context.signal.aborted) return 'cancelled'
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stop = new Promise<'timed-out' | 'cancelled'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), limitMs)
    timer.unref?.()
    onAbort = () => resolve('cancelled')
    context.signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([ask().catch(thrownAnswer), stop])
  } finally {
    clearTimeout(timer)
    if (onAbort) context.signal.removeEventListener('abort', onAbort)
  }
}

const TOO_LATE: CommandRunOutcome = { state: 'failed', reason: 'too-late' }
const TIMED_OUT: CommandRunOutcome = { state: 'failed', reason: 'timed-out' }
const CANCELLED: CommandRunOutcome = { state: 'cancelled' }

export function sessionConfigureCommand(
  deps: SessionModelCommandDeps,
): CommandKindDefinition<SessionConfigureCommandBody> {
  const now = deps.now ?? Date.now
  const limitMs = deps.callLimitMs ?? SESSION_MODEL_CALL_LIMIT_MS
  return {
    schema: SessionConfigureCommandBody,
    // Applying the same patch again is harmless; the `notAfter` check runs again too.
    onRestart: 'repeat',
    run: async (body, context) => {
      if (now() > body.notAfter) return TOO_LATE
      const sessionId = asSessionId(body.sessionId)
      const handle = deps.handle(sessionId)
      if (!handle) {
        return refusalOutcome(
          { reason: 'not_running', detail: 'session is not behind the runtime contract' },
          CONFIGURE_REASONS,
        )
      }
      // A PATCH: a field the person did not name is not sent, so it stays as it is.
      const patch = {
        ...(body.model !== undefined ? { model: body.model } : {}),
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
      }
      const answer = await askDriver(async () => await handle.configure(patch), context, limitMs)
      if (answer === 'timed-out') return TIMED_OUT
      if (answer === 'cancelled') return CANCELLED
      if (!('ok' in answer)) return refusalOutcome(answer, CONFIGURE_REASONS)
      const result: SessionConfigureCommandResult = {
        ok: true,
        effective: deps.effective(sessionId) ?? 'next-turn',
        granted: patch,
      }
      return { state: 'succeeded', result }
    },
  }
}

export function sessionCompactCommand(
  deps: SessionModelCommandDeps,
): CommandKindDefinition<SessionCompactCommandBody> {
  const now = deps.now ?? Date.now
  const limitMs = deps.callLimitMs ?? SESSION_MODEL_CALL_LIMIT_MS
  return {
    schema: SessionCompactCommandBody,
    // Whether the driver took it cannot be told after a restart: "check the conversation".
    onRestart: 'unknown',
    run: async (body, context) => {
      if (now() > body.notAfter) return TOO_LATE
      const handle = deps.handle(asSessionId(body.sessionId))
      if (!handle) return refusalOutcome({ reason: 'not_running' }, COMPACT_REASONS)
      const compact = handle.compact?.bind(handle)
      if (!compact) {
        return refusalOutcome(
          { reason: 'unsupported', detail: 'this driver cannot compact on request' },
          COMPACT_REASONS,
        )
      }
      const answer = await askDriver(async () => await compact(), context, limitMs)
      if (answer === 'timed-out') return TIMED_OUT
      if (answer === 'cancelled') return CANCELLED
      if (!('ok' in answer)) return refusalOutcome(answer, COMPACT_REASONS)
      const result: SessionCompactCommandResult = { ok: true }
      return { state: 'succeeded', result }
    },
  }
}
