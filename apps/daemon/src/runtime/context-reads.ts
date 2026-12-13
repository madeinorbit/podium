import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  admitContextReadResult,
  type ContextReadResult,
  contextReadFailure,
  type SessionContextReadInput,
} from '@podium/protocol/daemon'
import type { DaemonContext } from '../control/context'
import { registerQueryKind } from '../machine-queries/kinds'

/** A live session's context, from its bound driver. Completed answers are not cached and no
 * session, process, extension or watch is created here. */
async function read(
  agentRuntime: DaemonContext['agentRuntime'],
  msg: SessionContextReadInput,
  signal: AbortSignal,
): Promise<ContextReadResult> {
  const request = msg.read
  const fail = (status: Parameters<typeof contextReadFailure>[1], code: string, message: string) =>
    contextReadFailure(request, status, code, message)
  const handle = agentRuntime?.handleFor(msg.sessionId)
  if (!handle) return fail('unavailable', 'not-running', 'No live context session is bound')
  if (handle.binding.sessionId !== msg.sessionId)
    return fail('refused', 'wrong-session', 'Context handle names another session')
  const capability = agentRuntime?.capabilitiesFor(msg.sessionId)?.context
  if (
    !handle.context ||
    !capability?.supported ||
    (request.intent === 'breakdown' && capability.value.detail !== 'on-demand')
  )
    return fail(
      'unsupported',
      'unsupported',
      'This bound driver does not support the requested context read',
    )
  const binding = () =>
    JSON.stringify([
      handle.binding.bindingVersion,
      handle.binding.driver,
      handle.binding.harness,
      handle.binding.resume?.kind,
      handle.binding.resume?.value,
      handle.binding.process.key,
    ])
  const capturedBinding = binding()
  const currentHandle = () =>
    agentRuntime?.handleFor(msg.sessionId) === handle && binding() === capturedBinding
  if (
    request.intent === 'breakdown' &&
    handle.binding.bindingVersion !== request.sample.bindingVersion
  )
    return fail(
      'superseded',
      'binding-changed',
      'The requested context binding is no longer current',
    )
  if (signal.aborted) return fail('cancelled', 'cancelled', 'Context read cancelled')
  if (!(await handle.health()).alive || !currentHandle())
    return fail('unavailable', 'not-running', 'The native context session is no longer running')
  signal.throwIfAborted()
  if (request.intent === 'summary') {
    const result = await handle.context.summary({ timeoutMs: request.timeoutMs, signal })
    if (!currentHandle())
      return fail('superseded', 'binding-changed', 'The context binding changed')
    signal.throwIfAborted()
    return admitContextReadResult(request, { intent: 'summary', result })
  }
  // Never snapshot here: a snapshot can replay/refresh native telemetry.
  // context.detail owns cached sample/model admission before and after its IO.
  signal.throwIfAborted()
  const result = await handle.context.detail({ ...request, signal })
  signal.throwIfAborted()
  if (!currentHandle()) return fail('superseded', 'binding-changed', 'The context binding changed')
  return admitContextReadResult(request, { intent: 'breakdown', result })
}

/**
 * `session.context-read` (POD-8163): the runner applies the caller's time limit and cancels
 * the handler with it; a read that ends early answers its own refusal in the result.
 */
registerQueryKind(MACHINE_QUERY_KINDS.sessionContextRead, async (request, context) => {
  const signal = context.signal
  const cancelled = () =>
    contextReadFailure(request.read, 'cancelled', 'cancelled', 'Context read cancelled')
  let result: ContextReadResult
  try {
    result = await read(context.agentRuntime, request, signal)
  } catch {
    result = signal.aborted
      ? cancelled()
      : contextReadFailure(
          request.read,
          'unavailable',
          'read-failed',
          'Context read did not complete',
        )
  }
  return { sessionId: request.sessionId, result }
})
