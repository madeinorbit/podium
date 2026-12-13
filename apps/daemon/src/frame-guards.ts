import { createLogger } from '@podium/logger'
import type { DaemonPtyInputMetadata } from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { carriesSecret, encodeDaemonMessage, parseControlMessage } from '@podium/protocol/daemon'
import type { RawData, WebSocket } from 'ws'
import type { DaemonContext } from './control/context'
import { dispatchInputBytes } from './control/legacy-terminal-input'
import { dispatchControlMessage } from './control/registry'
import { beginControlTurn, timeTask } from './loop-attribution'

const log = createLogger('daemon:frames')
const LARGE_FRAME_CHARS = 1024 * 1024

/** A real control payload is far smaller; this bounds synchronous parse cost. */
export const MAX_CONTROL_FRAME_BYTES = 64 * 1024 * 1024
const WARN_THROTTLE_MS = 1_000

export function controlFrameByteLength(raw: RawData): number {
  if (Buffer.isBuffer(raw)) return raw.length
  if (Array.isArray(raw)) return raw.reduce((total, chunk) => total + chunk.length, 0)
  return (raw as ArrayBuffer).byteLength
}

export interface FrameGuard {
  receiveBinaryInput(metadata: DaemonPtyInputMetadata, payload: Uint8Array): void
  receive(raw: RawData): void
  send(socket: Pick<WebSocket, 'readyState' | 'send'> | undefined, msg: DaemonMessage): boolean
}

/**
 * The daemon's permanent application-frame boundary.
 *
 * Historical scar tissue: a durable reattach can produce one schema-invalid
 * frame while its attach client settles. That one malformed-frame-per-reattach
 * is BENIGN and must be dropped rather than closing the connection. We still
 * warn (throttled), because repeated malformed frames can mean protocol drift.
 */
export function createFrameGuard(
  ctx: DaemonContext,
  deps: {
    now?: () => number
    warn?: (msg: string, fields?: Record<string, unknown>) => void
  } = {},
): FrameGuard {
  const now = deps.now ?? Date.now
  const warn =
    deps.warn ?? ((msg: string, fields?: Record<string, unknown>) => log.warn(msg, fields))
  let lastWarnAt = Number.NEGATIVE_INFINITY
  const warnDropped = (err: unknown, direction: 'inbound' | 'outbound'): void => {
    const at = now()
    if (at - lastWarnAt < WARN_THROTTLE_MS) return
    lastWarnAt = at
    warn('dropped a malformed control frame', { direction, err })
  }

  const warnDroppedByType = (type: string, err: unknown): void => {
    const at = now()
    if (at - lastWarnAt < WARN_THROTTLE_MS) return
    lastWarnAt = at
    warn('dropped a malformed control frame', {
      direction: 'inbound',
      type,
      paths: issuePaths(err),
    })
  }

  return {
    receive(raw) {
      const finish = beginControlTurn()
      if (controlFrameByteLength(raw) > MAX_CONTROL_FRAME_BYTES) {
        finish('<oversized>')
        warn('dropping an oversized control frame', {
          bytes: controlFrameByteLength(raw),
          maxBytes: MAX_CONTROL_FRAME_BYTES,
        })
        return
      }
      const text = raw.toString()
      let msg: ControlMessage
      try {
        msg = timeTask('controlParse', () => parseControlMessage(text))
      } catch (error) {
        finish('<invalid>')
        // NEVER LOGGED (credential management §7, §8): a frame that can carry a
        // secret (an access or the vault key) is named by its type and failing paths
        // only, never by an error that may quote its fields.
        const type = envelopeType(text)
        if (type !== undefined && carriesSecret(type)) warnDroppedByType(type, error)
        else warnDropped(error, 'inbound')
        return
      }
      if (
        'sessionId' in msg &&
        typeof msg.sessionId === 'string' &&
        ctx.bindingStore.isQuarantined(msg.sessionId)
      ) {
        finish(msg.type)
        return
      }
      const killStartedAt = msg.type === 'kill' ? performance.now() : undefined
      if (msg.type === 'kill') {
        log.info('session kill received', {
          sessionId: msg.sessionId,
          hasBridge: ctx.sessions.get(msg.sessionId)?.terminal?.kind === 'headed',
          hasDurableLabel: ctx.sessions.has(msg.sessionId),
        })
      }
      try {
        timeTask(`controlDispatch(${msg.type})`, () => dispatchControlMessage(ctx, msg))
      } finally {
        finish(msg.type)
        if (msg.type === 'kill' && killStartedAt !== undefined) {
          // Dispatch returns before asynchronous reap completion. Do not label
          // this as process death or conflate it with the loop-stall interval.
          log.info('session kill dispatch returned', {
            sessionId: msg.sessionId,
            durationMs: performance.now() - killStartedAt,
          })
        }
      }
    },
    receiveBinaryInput(metadata, payload) {
      if (payload.byteLength === 0 || ctx.bindingStore.isQuarantined(metadata.sessionId)) return
      const finish = beginControlTurn()
      try {
        timeTask('controlDispatch(input)', () => dispatchInputBytes(ctx, metadata, payload))
      } finally {
        finish('input')
      }
    },
    send(socket, msg) {
      if (socket?.readyState !== 1) return false
      try {
        const text = encodeDaemonMessage(msg)
        // A frame past 1 MiB passes the server only by its type's bound; name it when it goes.
        if (text.length > LARGE_FRAME_CHARS)
          log.warn('sending a large frame', { type: msg.type, chars: text.length })
        socket.send(text)
        return true
      } catch (error) {
        warnDropped(error, 'outbound')
        return false
      }
    },
  }
}

/** The `type` of a raw frame, read without the schema that refused it. */
function envelopeType(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { type?: unknown }
    return typeof parsed?.type === 'string' ? parsed.type : undefined
  } catch {
    return undefined
  }
}

/** The dotted paths a schema error names, and nothing it quotes. */
function issuePaths(err: unknown): string[] {
  const issues = (err as { issues?: unknown } | null)?.issues
  if (!Array.isArray(issues)) return []
  return issues.map((issue) =>
    Array.isArray((issue as { path?: unknown }).path)
      ? (issue as { path: (string | number)[] }).path.join('.')
      : '',
  )
}
