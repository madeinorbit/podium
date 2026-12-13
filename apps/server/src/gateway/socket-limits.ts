import { MACHINE_QUERY_MAX_ANSWER_BYTES } from '@podium/protocol'
import {
  MACHINE_COMMAND_FILE_CHUNK_BYTES,
  MACHINE_REPORT_BATCH_MAX_BYTES,
  MACHINE_REPORT_BATCH_MAX_ITEMS,
  MACHINE_REPORT_KINDS,
} from '@podium/protocol/daemon'
import { frameEnvelopeType } from './ws-send'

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
export const DAEMON_MESSAGE_BYTES = Math.max(
  REPORT_MESSAGE_BYTES,
  QUERY_MESSAGE_BYTES,
  FILE_MESSAGE_BYTES,
)

export function refuseOversizedMessage(
  socket: { close(code: number, reason: string): void },
  frame: string | Buffer,
  plane: 'client' | 'daemon' | 'machine' | 'desktop',
): boolean {
  const size = typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength
  // Bun hands us the inflated message. Ordinary daemon text (including
  // transcriptDelta) gets exactly 1 MiB, without the report wrapper allowance.
  if (size <= CLIENT_MESSAGE_BYTES) return false
  if (plane === 'machine' || (plane === 'daemon' && typeof frame !== 'string')) {
    if (size <= REPORT_MESSAGE_BYTES) return false
  }
  if (plane === 'daemon' && typeof frame === 'string' && size <= DAEMON_MESSAGE_BYTES) {
    // The three larger senders put type first. Reject other envelopes before
    // JSON.parse. Verify the parsed type too, including duplicate JSON keys.
    const type =
      /^\s*\{\s*"type"\s*:\s*"(machineReports|machineQueryAnswer|machineCommandFileWrite)"/.exec(
        frame,
      )?.[1]
    if (type && frameEnvelopeType(frame) === type) {
      if (type === 'machineReports' && size <= REPORT_MESSAGE_BYTES) return false
      if (type === 'machineQueryAnswer' && size <= QUERY_MESSAGE_BYTES) return false
      if (type === 'machineCommandFileWrite' && size <= FILE_MESSAGE_BYTES) return false
    }
  }
  socket.close(1009, 'message too large')
  return true
}
