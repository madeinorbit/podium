import { createLogger } from '@podium/logger'
import type { ControlMessage } from '@podium/protocol/daemon'
import { driverTiming } from '../runtime/driver-timing'
import type { DaemonContext } from './context'

const log = createLogger('native-terminal-input')
type InputMetadata = Pick<
  Extract<ControlMessage, { type: 'input' }>,
  'sessionId' | 'inputOrigin' | 'input'
>

/**
 * Host attachment transport, not a turn-delivery API. Both negotiated binary
 * input and legacy base64 frames converge here. The server admits the current
 * human controller; a headed client additionally requires a live Native request
 * and an accepting client generation. A stream descriptor alone grants no input.
 *
 * Bound agents accept automation through runtime send/answer/continue verbs.
 * Shell/login terminals use this same human path without any runtime handle.
 * Rollout compatibility belongs to legacy-terminal-input, never this boundary.
 */
export function dispatchNativeInputBytes(
  ctx: DaemonContext,
  metadata: InputMetadata,
  bytes: Uint8Array,
): void {
  if (bytes.byteLength === 0) return
  const receipt = metadata.input
  if (!receipt) {
    writeNativeInput(ctx, metadata, bytes)
    return
  }
  if (!receipt.clientId) return
  const session = ctx.sessions.get(metadata.sessionId)
  const outcome =
    session?.inputReceipts.receive(receipt, () => writeNativeInput(ctx, metadata, bytes)) ?? 'retry'
  ctx.send({
    type: 'terminalInputResult',
    sessionId: metadata.sessionId,
    clientId: receipt.clientId,
    input: { stream: receipt.stream, seq: receipt.seq },
    outcome,
  })
}

function writeNativeInput(ctx: DaemonContext, metadata: InputMetadata, bytes: Uint8Array): boolean {
  if (metadata.inputOrigin !== 'human') {
    log.warn('discarding non-human native terminal bytes', {
      sessionId: metadata.sessionId,
      inputOrigin: metadata.inputOrigin,
    })
    return false
  }

  const terminal = ctx.sessions.get(metadata.sessionId)?.terminal
  const bridge = terminal?.kind === 'headed' ? terminal : undefined
  // The activity keeper sees a person's keystrokes before the session does (POD-7679): its value
  // is numbered before any agent state the input leads to.
  const handed =
    bridge !== undefined ||
    (ctx.sessions.get(metadata.sessionId)?.nativeRequested === true &&
      ctx.clientTerminals !== undefined)
  if (handed) ctx.activity?.input(metadata.sessionId, metadata.inputOrigin, bytes)
  if (bridge) {
    bridge.write(bytes)
  } else if (
    ctx.sessions.get(metadata.sessionId)?.nativeRequested !== true ||
    !ctx.clientTerminals?.input(metadata.sessionId, bytes)
  ) {
    // Release revokes the request and the client generation before awaiting
    // disposal. Warm masters are resources, never authority to accept input.
    return false
  }

  // Human keystrokes on either transport count as "ever typed" (POD-7681).
  ctx.hibernation?.input(metadata.sessionId)
  const submitted = bytes.includes(0x0d) || bytes.includes(0x0a)
  if (submitted) ctx.observers.recordInputOrigin(metadata.sessionId, metadata.inputOrigin)
  if (bridge && metadata.inputOrigin === 'human' && submitted) {
    driverTiming.nativePromptSubmitted(metadata.sessionId)
  }
  return true
}
