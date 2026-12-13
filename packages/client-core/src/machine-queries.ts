/**
 * ASKING A MACHINE FROM A CLIENT APP (POD-8022; design POD-8009 sections 3 and 4).
 *
 * `askMachine` is a typed wrapper over the one tRPC query, `machineQueries.ask`: one web request,
 * so web, desktop, phone and the command line all ask the same way. It throws a
 * {@link MachineQueryError} with a reason from the closed list, or the client app's own reason
 * `not-connected` when the web request did not reach the server. A feature shows
 * {@link machineQueryReasonText} and a "Try again" button; it may ask again by itself when the
 * machine's saved record turns online.
 */
import type {
  AnyMachineQueryKind,
  MachineQueryReason,
  QueryAnswer,
  QueryRequest,
} from '@podium/protocol'

/** What `machineQueries.ask` answers: the answer, or a refusal with its reason. */
export type MachineQueryResultWire =
  | { readonly ok: true; readonly answer?: unknown }
  | { readonly ok: false; readonly reason: MachineQueryReason; readonly message: string }

/** The slice of the server's tRPC router `askMachine` calls (structural, as in `api.ts`). */
export interface MachineQueryApi {
  readonly machineQueries: {
    readonly ask: {
      query(
        input: { machineId: string; kind: string; request: unknown },
        options?: { signal?: AbortSignal },
      ): Promise<MachineQueryResultWire>
    }
  }
}

/** A client app's reasons: the mechanism's closed list, and its own `not-connected`. */
export type MachineQueryErrorReason = MachineQueryReason | 'not-connected'

export class MachineQueryError extends Error {
  constructor(
    readonly reason: MachineQueryErrorReason,
    message: string,
  ) {
    super(message)
    this.name = 'MachineQueryError'
  }
}

export function isMachineQueryError(error: unknown): error is MachineQueryError {
  return error instanceof MachineQueryError
}

/**
 * Ask `machineId` the question `kind`, once. The answer is checked against the kind's shape here
 * too, so a feature reads a typed value. Throws {@link MachineQueryError}; any other error (the
 * server refused the web request itself, for example a sign-in that ended) is thrown as it is.
 */
export async function askMachine<Q extends AnyMachineQueryKind>(
  api: MachineQueryApi,
  kind: Q,
  machineId: string,
  request: QueryRequest<Q>,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<QueryAnswer<Q>> {
  let result: MachineQueryResultWire
  try {
    result = await api.machineQueries.ask.query(
      { machineId, kind: kind.kind, request },
      options.signal === undefined ? undefined : { signal: options.signal },
    )
  } catch (error) {
    if (options.signal?.aborted) {
      throw new MachineQueryError('cancelled', 'The request was cancelled.')
    }
    if (didNotReachServer(error)) {
      throw new MachineQueryError('not-connected', 'Podium could not reach the server.')
    }
    throw error
  }
  if (!result.ok) throw new MachineQueryError(result.reason, result.message)
  const parsed = kind.answer.safeParse(result.answer)
  if (!parsed.success) throw new MachineQueryError('invalid', 'Podium could not read the answer.')
  return parsed.data as QueryAnswer<Q>
}

/**
 * A tRPC client error that carries no server answer (`data`) is a web request that did not reach
 * the server, or whose answer did not come back: the fetch itself failed.
 */
function didNotReachServer(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const named = error as { name?: unknown; data?: unknown }
  if (named.name === 'TRPCClientError') return named.data === undefined || named.data === null
  return error instanceof TypeError
}

export interface ReasonTextOptions {
  /** The kind's own sentence for an answer over its largest size. */
  readonly tooLarge?: string | undefined
}

/**
 * THE ONE TABLE OF SENTENCES (design section 3): what a person reads for each reason, with the
 * machine's name. `undefined` for a reason that is not shown (`cancelled`). A `failed` answer is
 * the machine's own message, written for a person; a `forbidden` one is the server's sentence
 * when it names why.
 */
export function machineQueryReasonText(
  error: Pick<MachineQueryError, 'reason' | 'message'>,
  machineName: string,
  options: ReasonTextOptions = {},
): string | undefined {
  const name = machineName
  switch (error.reason) {
    case 'machine-offline':
      return `${name} is offline. Start Podium on it and try again.`
    case 'machine-too-old':
    case 'unknown-kind':
      return `${name} runs an older Podium. Update it.`
    case 'unsafe-link':
      return `The connection to ${name} may not carry this. Try again.`
    case 'forbidden':
      return error.message.length > 0 ? error.message : `You may not do this on ${name}.`
    case 'busy':
      return `Too many requests to ${name}. Try again.`
    case 'workspace-rate-limited':
      return 'This workspace is asking its machines too often. Try again shortly.'
    case 'timeout':
      return `${name} did not answer in time.`
    case 'link-lost':
      return `The connection to ${name} dropped. Try again.`
    case 'cancelled':
      return undefined
    case 'invalid':
      return 'Podium could not read the answer.'
    case 'result-too-large':
      return options.tooLarge ?? `The answer from ${name} is too large.`
    case 'failed':
      return error.message.length > 0 ? error.message : `${name} could not answer.`
    case 'not-connected':
      return 'Podium could not reach the server. Try again.'
  }
}
