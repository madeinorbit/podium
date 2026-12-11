import type { MachineId, SessionId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import {
  admitContextReadResult,
  type ContextObservation,
  type ContextReadResult,
  contextReadFailure,
  SessionContextReadInput as Input,
  type SessionContextReadInput,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { SavedReadings } from '../live-readings'
import { MachineQueryRefused, type MachineQueryService } from '../machine-queries'
import { defineQueryKind } from '../machine-queries/kinds'

/** The time limit of a read that names none, the summary's own (POD-7657). */
const TRANSCRIPT_CONTEXT_TIMEOUT_MS = 5_000

// Asked by server code only: `sessions.contextRead` checks the reader before it asks.
defineQueryKind({ kind: K.sessionContextRead })

export interface SessionContextReadsDeps {
  readonly store: Pick<SessionStore, 'sessions'>
  readonly queries: Pick<MachineQueryService, 'ask'>
}

/**
 * A LIVE SESSION'S CONTEXT, READ FROM ITS DRIVER (POD-8163): the `session.context-read` machine
 * query, asked of the machine the session's row names, over this process's link or through
 * its link holder. No resident session and no copy of one: the row says whether the session
 * runs, and the daemon checks the bound driver, its binding and the sample asked for. The
 * query's own time limit is the caller's `read.timeoutMs`; nothing waits past it.
 */
export class SessionContextReads {
  constructor(private readonly deps: SessionContextReadsDeps) {}

  async read(input: SessionContextReadInput, signal?: AbortSignal): Promise<ContextReadResult> {
    const fail = (
      status: Parameters<typeof contextReadFailure>[1],
      code: string,
      message: string,
    ) => contextReadFailure(input.read, status, code, message)
    if (signal?.aborted) return fail('cancelled', 'cancelled', 'Context read cancelled')
    const parsed = Input.safeParse(input)
    if (!parsed.success)
      return fail('refused', 'request-bounds', 'Context read exceeds its request bounds')
    input = parsed.data
    const read = input.read
    const session = await this.deps.store.sessions.getSession(input.sessionId)
    if (session?.status !== 'live')
      return fail('unavailable', 'not-running', 'No live context session is bound')
    let answer: { sessionId: string; result: ContextReadResult }
    try {
      answer = await this.deps.queries.ask(K.sessionContextRead, session.machineId, input, {
        signal,
        timeoutMs: read.timeoutMs,
      })
    } catch (error) {
      if (!(error instanceof MachineQueryRefused)) throw error
      return refusedRead(input, error)
    }
    if (answer.sessionId !== input.sessionId)
      return fail('refused', 'wrong-session', 'Context answer names another session')
    // The session moved or stopped while its driver answered: the answer is not this session's.
    const after = await this.deps.store.sessions.getSession(input.sessionId)
    if (after?.status !== 'live' || after.machineId !== session.machineId)
      return fail('superseded', 'binding-changed', 'The context binding changed')
    return admitContextReadResult(read, answer.result)
  }
}

/** What a refused context query answers: today's failure for each way a read did not happen. */
function refusedRead(input: SessionContextReadInput, error: MachineQueryRefused) {
  const fail = (status: Parameters<typeof contextReadFailure>[1], code: string, message: string) =>
    contextReadFailure(input.read, status, code, message)
  switch (error.reason) {
    case 'machine-offline':
    case 'link-lost':
      return fail('unavailable', 'disconnected', 'The session daemon is disconnected')
    case 'machine-too-old':
    case 'unknown-kind':
      return fail(
        'unsupported',
        'unsupported-peer',
        'The session daemon does not support context reads',
      )
    case 'timeout':
      return fail('unavailable', 'timed-out', 'Context read timed out')
    case 'cancelled':
      return fail('cancelled', 'cancelled', 'Context read cancelled')
    case 'busy':
      return fail('refused', 'request-bounds', 'Too many context reads are active')
    default:
      return fail('unavailable', 'read-failed', 'Context read did not complete')
  }
}

/**
 * The last context measurement in a stopped session's transcript (POD-7657): the
 * `transcript.context` machine query. Undefined when the machine cannot say: offline, too
 * old, timed out, or no measurement in the file.
 */
export async function transcriptContext(
  queries: Pick<MachineQueryService, 'ask'>,
  sessionId: SessionId,
  machineId: MachineId,
): Promise<ContextObservation | undefined> {
  try {
    const { result } = await queries.ask(
      K.transcriptContext,
      machineId,
      { sessionId },
      { timeoutMs: TRANSCRIPT_CONTEXT_TIMEOUT_MS },
    )
    return result.intent === 'summary' && result.result.status === 'observation'
      ? result.result.observation
      : undefined
  } catch (error) {
    if (error instanceof MachineQueryRefused) return undefined
    throw error
  }
}

/** Coarse context use is always the machine's last saved measurement. Unlike native
 * measure/breakdown above, this request reader asks no machine. */
export const readSessionContextUse = (
  readings: Pick<SavedReadings, 'readSavedReading'>,
  sessionId: SessionId,
) => readings.readSavedReading('session.contextUse', sessionId)
