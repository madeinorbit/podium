import { SessionIdField } from '@podium/model'
import { z } from 'zod'

/** End-to-end receipts: only the daemon's native byte boundary acknowledges input. */
export const CAP_TERMINAL_INPUT_RECEIPTS_V1 = 'terminal.input.receipts.v1'
export const TerminalInputReceipt = z.object({
  stream: z.string().min(1).max(128),
  seq: z.number().int().positive().safe(),
})
export type TerminalInputReceipt = z.infer<typeof TerminalInputReceipt>
/** The server stamps the reply connection; a client cannot choose it. */
export const DaemonTerminalInputReceipt = TerminalInputReceipt.extend({
  clientId: z.string().min(1).max(4096),
})
export type DaemonTerminalInputReceipt = z.infer<typeof DaemonTerminalInputReceipt>
export const TerminalInputResultMessage = z.object({
  type: z.literal('terminalInputResult'),
  sessionId: SessionIdField,
  input: TerminalInputReceipt,
  outcome: z.enum(['accepted', 'retry', 'rejected', 'legacy']),
})
export type TerminalInputResultMessage = z.infer<typeof TerminalInputResultMessage>
export const DaemonTerminalInputResultMessage = TerminalInputResultMessage.extend({
  clientId: z.string().min(1).max(4096),
})
export type TerminalInputSendOutcome = 'sent' | 'retry' | 'rejected' | 'legacy'

/** Per live daemon session. Never evict a watermark and risk retyping old bytes. */
export class TerminalInputReceipts {
  private readonly through = new Map<string, number>()
  constructor(private readonly maxStreams = 1024) {}

  receive(input: TerminalInputReceipt, write: () => boolean): 'accepted' | 'retry' | 'rejected' {
    const through = this.through.get(input.stream)
    if (through !== undefined && input.seq <= through) return 'accepted'
    if (through === undefined && this.through.size >= this.maxStreams) return 'rejected'
    if (!write()) return 'retry'
    this.through.set(input.stream, input.seq)
    return 'accepted'
  }
}
