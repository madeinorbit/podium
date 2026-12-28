/**
 * THE ENDPOINT'S ABUSE LIMITS (POD-9276), counted in the database (`counted_limits`), so they
 * hold across every process that serves the endpoint. The request body's bound is the server's
 * (`limitRequestBody`, 1 MiB), and requests at once per workspace are the edge's.
 *
 *  - PER CONNECTION, for every request with a token the issuer signed, counted before the
 *    workspace is loaded: one assistant in a loop cannot take the workspace's time.
 *  - PER ADDRESS, only for tokens the issuer did NOT sign. An assistant's users share its
 *    servers' addresses, so a limit on good or expired tokens there would let one person stop
 *    everybody else's assistant from signing in again.
 */

import type { CountedLimits } from '@podium/identity'

export interface RateLimit {
  /** Requests allowed in one window. */
  readonly max: number
  readonly windowMs: number
}

export interface AssistantMcpLimits {
  readonly perConnection: RateLimit
  readonly madeUpTokens: RateLimit
}

/**
 * An assistant makes a handful of calls for each thing its person says; 120 a minute leaves room
 * for a busy conversation and stops a loop.
 */
export const DEFAULT_ASSISTANT_MCP_LIMITS: AssistantMcpLimits = {
  perConnection: { max: 120, windowMs: 60_000 },
  madeUpTokens: { max: 60, windowMs: 60_000 },
}

export type Budget =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfterSeconds: number }

/** Count one request against `key`; one statement. */
export async function takeBudget(
  counted: Pick<CountedLimits, 'count'>,
  scope: 'assistant.connection' | 'assistant.token',
  key: readonly string[],
  limit: RateLimit,
  nowMs: number,
): Promise<Budget> {
  const [state] = await counted.count(
    [{ scope, key: JSON.stringify(key), max: limit.max, windowMs: limit.windowMs, lockMs: 0 }],
    nowMs,
  )
  if (!state) throw new Error('assistant request budget returned no row')
  if (state.count <= limit.max) return { ok: true }
  const endsAt = Number(state.due ?? nowMs + limit.windowMs)
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((endsAt - nowMs) / 1000)) }
}
