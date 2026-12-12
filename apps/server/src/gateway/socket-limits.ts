import { MACHINE_QUERY_MAX_ANSWER_BYTES } from '@podium/protocol'
import { MACHINE_REPORT_BATCH_MAX_BYTES, MACHINE_REPORT_BATCH_MAX_ITEMS } from '@podium/protocol/daemon'

export const CLIENT_MESSAGE_BYTES = 1024 * 1024
export const HELLO_TIMEOUT_MS = 10_000

// MachineReportSender counts only JSON bodies. The longest declared ASCII
// kind, seq, optional removal mark, punctuation and outer envelope fit in
// 128 bytes per item plus 128 bytes for the batch itself.
export const REPORT_MESSAGE_BYTES = MACHINE_REPORT_BATCH_MAX_BYTES + 128 * MACHINE_REPORT_BATCH_MAX_ITEMS + 128
// Other traffic on the same link includes a 4 MiB query answer and a 1 MiB
// command-file chunk in base64. Allow the same envelope as the query pipe.
export const DAEMON_MESSAGE_BYTES = MACHINE_QUERY_MAX_ANSWER_BYTES + 64 * 1024

export function refuseOversizedMessage(
  socket: { close(code: number, reason: string): void },
  frame: string | Buffer,
  limit: number,
): boolean {
  if ((typeof frame === 'string' ? Buffer.byteLength(frame) : frame.byteLength) <= limit) return false
  socket.close(1009, 'message too large')
  return true
}
