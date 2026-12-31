import type {
  BridgeConnectionState,
  TerminalDomBatch,
  TerminalDomEvent,
} from './terminal-dom-bridge'
import { encodeFrameBytes } from './terminal-dom-bridge'

/** Bound both encoding/JSON work on app JS and decoding/parsing in WebKit. */
export const TERMINAL_OUTPUT_BATCH_BYTES = 16 * 1024
export const TERMINAL_OUTPUT_BATCH_EVENTS = 32

type PendingEvent =
  | Exclude<TerminalDomEvent, { type: 'frame' }>
  | { type: 'frame'; bytes: Uint8Array }

// Across attach cycles: an old WebKit acknowledgement cannot release a new queue.
let nextBatchId = 0

/**
 * Enqueueing never encodes. One bounded batch runs per macrotask, then waits for
 * WebKit's parse acknowledgement. Input/viewport/control use their existing
 * direct connection and never wait for this FIFO. The socket has no producer
 * pause API; retain raw bytes while the renderer catches up, without expanding
 * the entire backlog into base64 or unbounded injected scripts.
 */
export function createTerminalOutputQueue(
  send: (batch: TerminalDomBatch) => void,
  canSend: () => boolean = () => true,
) {
  let pending: Array<PendingEvent | undefined> = []
  let head = 0
  let offset = 0
  let queuedBytes = 0
  let inFlight: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const schedule = (): void => {
    if (disposed || timer !== undefined || inFlight !== undefined || head === pending.length) return
    // A microtask would keep starving native input/navigation during a replay.
    timer = setTimeout(drain, 0)
  }
  const drain = (): void => {
    timer = undefined
    // Expo can publish a ref before it registers the page's output method.
    // Leave the raw queue intact until the page signals it can receive it.
    if (!canSend()) return
    const events: TerminalDomEvent[] = []
    let remaining = TERMINAL_OUTPUT_BATCH_BYTES
    while (head < pending.length && events.length < TERMINAL_OUTPUT_BATCH_EVENTS) {
      const event = pending[head]
      if (!event) break
      if (event.type === 'frame') {
        if (remaining === 0) break
        const end = Math.min(event.bytes.length, offset + remaining)
        const bytes = event.bytes.subarray(offset, end)
        events.push({ type: 'frame', data: encodeFrameBytes(bytes) })
        remaining -= bytes.length
        queuedBytes -= bytes.length
        offset = end
        if (end < event.bytes.length) break
        offset = 0
      } else {
        events.push(event)
      }
      pending[head++] = undefined
    }
    // Release consumed buffers; avoid shift()'s quadratic replay behavior.
    if (head === pending.length) {
      pending = []
      head = 0
    } else if (head >= 256 && head >= pending.length / 2) {
      pending = pending.slice(head)
      head = 0
    }
    inFlight = ++nextBatchId
    send({ id: inFlight, events })
  }
  const enqueue = (event: PendingEvent): void => {
    if (disposed) return
    pending.push(event)
    if (event.type === 'frame') queuedBytes += event.bytes.length
    schedule()
  }

  return {
    frame: (bytes: Uint8Array) => enqueue({ type: 'frame', bytes }),
    state: (state: BridgeConnectionState) => enqueue({ type: 'state', state }),
    reset: () => enqueue({ type: 'reset' }),
    attached: () => enqueue({ type: 'attached' }),
    consumed: (batchId: number) => {
      if (disposed || batchId !== inFlight) return
      inFlight = undefined
      schedule()
    },
    resume: schedule,
    pendingBytes: () => queuedBytes,
    dispose: () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      pending = []
      head = 0
      offset = 0
      queuedBytes = 0
      inFlight = undefined
    },
  }
}
