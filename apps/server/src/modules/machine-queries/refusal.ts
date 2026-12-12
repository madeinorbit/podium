/**
 * THE REFUSAL OF A MACHINE QUERY (POD-8022). One error for every reason of the closed list
 * (`MACHINE_QUERY_REASONS`): branded (POD-7617), so its sentence reaches the caller of any
 * procedure it travels through instead of being replaced by a fault's generic line.
 */
import type { MachineQueryReason } from '@podium/protocol'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'

/** The tRPC code each reason answers with when the refusal travels through a procedure. */
const REFUSAL_CODES: Record<MachineQueryReason, RefusalCode> = {
  'machine-offline': 'PRECONDITION_FAILED',
  'machine-too-old': 'PRECONDITION_FAILED',
  'unsafe-link': 'PRECONDITION_FAILED',
  forbidden: 'FORBIDDEN',
  busy: 'TOO_MANY_REQUESTS',
  // POD-8459: answered 429, like `busy`; the reason names it.
  'workspace-rate-limited': 'TOO_MANY_REQUESTS',
  timeout: 'TIMEOUT',
  'link-lost': 'SERVICE_UNAVAILABLE',
  cancelled: 'CLIENT_CLOSED_REQUEST',
  'unknown-kind': 'PRECONDITION_FAILED',
  invalid: 'UNPROCESSABLE_CONTENT',
  'result-too-large': 'PAYLOAD_TOO_LARGE',
  failed: 'BAD_REQUEST',
}

/**
 * The server's sentence for each reason, for a refusal that brings none. A client app shows its
 * own sentence with the machine's name (`machineQueryReasonText` in `@podium/client-core`); this
 * one is for server callers and logs.
 */
const REFUSAL_SENTENCES: Record<MachineQueryReason, string> = {
  'machine-offline': 'The machine is offline. Start Podium on it and try again.',
  'machine-too-old': 'The machine runs an older Podium. Update it.',
  'unsafe-link': 'The connection to the machine may not carry a secret.',
  forbidden: 'You may not do this on that machine.',
  busy: 'Too many requests to the machine. Try again.',
  'workspace-rate-limited': 'This workspace is asking its machines too often. Try again shortly.',
  timeout: 'The machine did not answer in time.',
  'link-lost': 'The connection to the machine dropped. Try again.',
  cancelled: 'The request was cancelled.',
  'unknown-kind': 'The machine runs an older Podium. Update it.',
  invalid: 'Podium could not read the answer.',
  'result-too-large': 'The answer from the machine is too large.',
  failed: 'The machine could not answer.',
}

export class MachineQueryRefused extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return REFUSAL_CODES[this.reason]
  }

  constructor(
    readonly reason: MachineQueryReason,
    message?: string,
  ) {
    super(message ?? REFUSAL_SENTENCES[reason])
    this.name = 'MachineQueryRefused'
  }
}

export function isMachineQueryRefused(error: unknown): error is MachineQueryRefused {
  return error instanceof MachineQueryRefused
}
