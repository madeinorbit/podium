import { readHostedMove } from '@podium/client-core/accounts'
import { isServerReadiness, type ServerReadiness } from '@podium/model'

const READINESS_TIMEOUT_MS = 10_000

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined
}

/**
 * The auto-recheck cadence while the gate is parked on `agent_unavailable` —
 * the normal race when the phone opens while the machine's daemon is still
 * connecting. Quick at first (the daemon usually lands within seconds), then a
 * steady low cadence so a genuinely wedged server sees at most one extra GET
 * /readiness per 30s per parked client. `configuration_invalid` and
 * `unreachable` never poll: those need a human, not a timer.
 */
const READINESS_RECHECK_DELAYS_MS = [2_000, 5_000, 10_000] as const
const READINESS_RECHECK_STEADY_MS = 30_000

/** Delay before recheck number `tick` (0-based) of one parked stretch. */
export function readinessRecheckDelayMs(tick: number): number {
  return READINESS_RECHECK_DELAYS_MS[tick] ?? READINESS_RECHECK_STEADY_MS
}

/**
 * The server ANSWERED, and the answer was not a readiness fact: an unexpected
 * status or an invalid body. Unlike a request that never got an answer (no
 * network), this is evidence about the server, so the gate fails closed on it
 * even when the device holds data (POD-7176).
 */
export class ReadinessAnswerError extends Error {}

/** The address answered that its workspace moved to Podium Cloud (POD-9208). */
export class WorkspaceMovedError extends ReadinessAnswerError {}

/** Only the old address of a moved workspace refuses readiness so; `/version` says it in full. */
async function workspaceMoved(httpOrigin: string): Promise<boolean> {
  try {
    const answer = await fetch(`${httpOrigin}/version`, {
      cache: 'no-store',
      signal: timeoutSignal(READINESS_TIMEOUT_MS),
    })
    return readHostedMove(httpOrigin, answer, await answer.json()) !== undefined
  } catch {
    return false
  }
}

export async function fetchServerReadiness(httpOrigin: string): Promise<ServerReadiness> {
  const response = await fetch(`${httpOrigin}/readiness`, {
    credentials: 'include',
    signal: timeoutSignal(READINESS_TIMEOUT_MS),
  })
  if (response.status === 410 && (await workspaceMoved(httpOrigin))) {
    throw new WorkspaceMovedError('the workspace moved to Podium Cloud')
  }
  // 503 carries the readiness body verbatim (PDM-26) — it is how a blocked data
  // plane reports itself to a status-code-only health check, and reading it as a
  // transport failure would cost the phone the screen that says what to do.
  if (!response.ok && response.status !== 503) {
    throw new ReadinessAnswerError(`readiness failed: ${response.status}`)
  }
  const body: unknown = await response.json().catch(() => {
    throw new ReadinessAnswerError('readiness response was not JSON')
  })
  if (!isServerReadiness(body)) throw new ReadinessAnswerError('readiness response was invalid')
  return body
}
