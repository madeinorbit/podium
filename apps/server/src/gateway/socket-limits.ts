import { createLogger } from '@podium/logger'
import { MACHINE_QUERY_MAX_ANSWER_BYTES } from '@podium/protocol'
import {
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  MACHINE_REPORT_BATCH_MAX_BYTES,
  MACHINE_REPORT_BATCH_MAX_ITEMS,
  MACHINE_REPORT_KINDS,
} from '@podium/protocol/daemon'

const log = createLogger('server:gateway:limits')

export const CLIENT_MESSAGE_BYTES = 1024 * 1024
export const HELLO_TIMEOUT_MS = 10_000

// MachineReportSender counts only the JSON bodies. Budget the actual wrapper
// for every item, including the longest kind, largest sequence and removal mark.
// The zero used for each body stands in for the comma between successive items.
const longestKind = Object.keys(MACHINE_REPORT_KINDS).sort((a, b) => b.length - a.length)[0]
const itemBytes = Buffer.byteLength(
  JSON.stringify({
    seq: Number.MAX_SAFE_INTEGER,
    kind: longestKind,
    body: 0,
    removed: true,
  }),
)
const batchBytes = Buffer.byteLength(
  JSON.stringify({
    type: 'machineReports',
    epoch: Number.MAX_SAFE_INTEGER,
    items: [],
  }),
)
export const REPORT_MESSAGE_BYTES =
  MACHINE_REPORT_BATCH_MAX_BYTES + itemBytes * MACHINE_REPORT_BATCH_MAX_ITEMS + batchBytes - 1

// Only these two messages can outgrow a full report batch. Leave the same
// envelope allowance as the internal query pipe. Bun has one native ceiling
// for the entire listener, so check the specific plane again before dispatch.
const QUERY_MESSAGE_BYTES = MACHINE_QUERY_MAX_ANSWER_BYTES + 64 * 1024
const FILE_MESSAGE_BYTES = 4 * Math.ceil(MACHINE_COMMAND_FILE_CHUNK_BYTES / 3) + 64 * 1024
// A session's runtime event can carry a whole transcript (`transcript-reset`): a real machine
// queued 156 of them past 1 MiB, the largest 3.3 MB, after a restart. Refused at 1 MiB, each
// closed the link and came back first on the next connect, so the link never held.
const RUNTIME_EVENT_MESSAGE_BYTES = 16 * 1024 * 1024
export const DAEMON_MESSAGE_BYTES = Math.max(
  REPORT_MESSAGE_BYTES,
  QUERY_MESSAGE_BYTES,
  FILE_MESSAGE_BYTES,
  RUNTIME_EVENT_MESSAGE_BYTES,
)

/** The daemon messages that may be larger than {@link CLIENT_MESSAGE_BYTES}, and their bound. */
const OVERSIZED_DAEMON_TYPES: ReadonlyMap<string, number> = new Map([
  ['machineReports', REPORT_MESSAGE_BYTES],
  ['machineQueryAnswer', QUERY_MESSAGE_BYTES],
  ['machineCommandFileWrite', FILE_MESSAGE_BYTES],
  ['runtimeEvent', RUNTIME_EVENT_MESSAGE_BYTES],
])

/**
 * The type a large daemon text frame says it is, read from its first bytes without a parse
 * (POD-8714): every sender of these messages writes `type` first (`JSON.stringify` of an object
 * literal that starts with it). A frame that does not start so is refused at its size.
 */
const LEADING_TYPE = /^\s*\{\s*"type"\s*:\s*"([A-Za-z]{1,64})"/

/**
 * Whether a daemon text frame of `bytes`, its parsed `type` known, may be that large. The check
 * after the one parse (daemon-socket.ts), for a frame admitted here by its leading type: JSON
 * takes the last of two `type` keys, so the parsed type is the one that counts.
 */
export function daemonFrameSizeFits(type: string | undefined, bytes: number): boolean {
  if (bytes <= CLIENT_MESSAGE_BYTES) return true
  const bound = type === undefined ? undefined : OVERSIZED_DAEMON_TYPES.get(type)
  return bound !== undefined && bytes <= bound
}

/**
 * Close a socket whose frame is larger than its plane allows, BEFORE anything parses it. Bun hands
 * the frame over inflated, and its own `maxPayloadLength` ({@link DAEMON_MESSAGE_BYTES}) bounds
 * the inflated size, so this is the frame's real size. An ordinary daemon text frame is held to
 * {@link CLIENT_MESSAGE_BYTES}; only the few larger messages pass, by their leading type, and the
 * one parse checks that type again (POD-8714).
 */
export function refuseOversizedMessage(
  socket: { close(code: number, reason: string): void },
  frame: string | Buffer,
  plane: 'client' | 'daemon' | 'machine' | 'desktop',
): boolean {
  const size = typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength
  if (size <= CLIENT_MESSAGE_BYTES) return false
  // A binary daemon frame (terminal output) and the machine plane keep the report allowance.
  if (
    (plane === 'machine' || (plane === 'daemon' && typeof frame !== 'string')) &&
    size <= REPORT_MESSAGE_BYTES
  )
    return false
  if (plane === 'daemon' && typeof frame === 'string') {
    const type = LEADING_TYPE.exec(frame.slice(0, 128))?.[1]
    if (daemonFrameSizeFits(type, size)) return false
  }
  // Never silent: a refused frame ends the link, and a sender that queues it again first
  // (a daemon's outbox) can never hold a link. The type names what needs a bound.
  log.warn('closed a socket for a frame over its size bound', {
    plane,
    bytes: size,
    binary: typeof frame !== 'string',
    type: typeof frame === 'string' ? LEADING_TYPE.exec(frame.slice(0, 128))?.[1] : undefined,
  })
  socket.close(1009, 'message too large')
  return true
}
