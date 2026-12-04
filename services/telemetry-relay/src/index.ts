/**
 * The Podium telemetry relay.
 *
 * A Cloudflare Worker deployed in podium cloud. Its whole job is four steps:
 *
 *   1. Validate the body against the PUBLISHED schema — reject anything else.
 *   2. Drop the source IP. Never logged, never forwarded.
 *   3. Forward to PostHog Cloud with a server-side key.
 *   4. Record the call in Podium's own D1 log (`TELEMETRY_LOG`): when it
 *      arrived, what became of it, and the validated report. Only a body that
 *      passed step 1 is stored; a refused call is logged as its outcome alone.
 *
 * Why a relay exists at all: **vendor abstraction**. No third-party domain
 * appears in anyone's firewall logs, and PostHog can be swapped (or self-hosted,
 * or replaced with ClickHouse) without touching a single client — the thing that
 * turned Homebrew's analytics fight into a one-line release note. The vendor is
 * named explicitly in docs/TELEMETRY.md: an undisclosed processor being
 * DISCOVERED is the scandal pattern; a disclosed one is a footnote.
 *
 * This source lives in the public repo so the rules above are auditable.
 * docs/TELEMETRY.md states honestly that the DEPLOYMENT cannot be verified
 * against this source — you are trusting us either way; we would rather say so
 * than imply a proof we cannot give.
 *
 * Validation is deliberately the same zod schema the client emits against
 * (@podium/telemetry/schema), not a hand-copy: a relay that accepted a field the
 * client cannot send would be a place for one to appear later.
 */
import { normalizeLabs, TelemetryReport, tierOf } from '@podium/telemetry/schema'

/** The slice of Cloudflare's D1 binding the relay uses. */
export interface TelemetryLogDatabase {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } }
}

export interface Env {
  /** PostHog project API key (server-side, set as a Worker secret). */
  POSTHOG_API_KEY: string
  /** PostHog ingest host, e.g. https://eu.i.posthog.com. */
  POSTHOG_HOST: string
  /** Podium's record of every telemetry call (migrations/). Absent: nothing is logged. */
  TELEMETRY_LOG?: TelemetryLogDatabase
}

/** The slice of the Worker execution context the relay uses. */
export interface RelayContext {
  waitUntil(promise: Promise<unknown>): void
}

/** What became of one call; the `outcome` column of `telemetry_calls`. */
export type CallOutcome =
  | 'forwarded'
  | 'upstream_rejected'
  | 'upstream_unreachable'
  | 'too_large'
  | 'invalid_json'
  | 'schema_rejected'

/** Max body we will even read — a report is <1KB; this is anti-abuse, not tuning. */
const MAX_BODY_BYTES = 8 * 1024

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
}

/** The canonical public path; `/` is reserved for the future analysis site. */
const TELEMETRY_PATH = '/v1/u'

/**
 * Turn a validated report into a PostHog event.
 *
 * `distinct_id` is the installId — the random UUID the client minted on opt-in,
 * which is the ONLY identifier in the system and is resettable by the user at
 * any time (`podium telemetry reset-id`). We deliberately do not enrich it, join
 * it to anything, or derive a person profile: `$process_person_profile: false`
 * keeps PostHog from building one.
 */
export function toPostHogEvent(report: TelemetryReport): Record<string, unknown> {
  const tier = tierOf(report)
  const { installId, ...properties } = report
  return {
    event: `podium_${tier}`,
    distinct_id: installId,
    properties: {
      ...properties,
      // No person profiles: this is an install counter, not a user.
      $process_person_profile: false,
      // PostHog geolocates from the forwarding IP unless told not to. We never
      // send the client's IP (see the handler), but be explicit: the relay's own
      // IP must not become a location signal either.
      $geoip_disable: true,
      $ip: null,
    },
  }
}

/**
 * One row of the D1 log. Note what is NOT here: the source IP, any request
 * header, and any body that failed validation. The columns beside `report`
 * repeat its fields so the log can be filtered without parsing JSON;
 * `development` is whether the install had Labs → Podium development on.
 */
export function callRow(
  outcome: CallOutcome,
  status: number,
  report: TelemetryReport | undefined,
  receivedAt: Date,
): unknown[] {
  return [
    receivedAt.toISOString(),
    outcome,
    status,
    report ? tierOf(report) : null,
    report?.installId ?? null,
    report?.version ?? null,
    report?.os ?? null,
    report?.arch ?? null,
    report?.labs ? JSON.stringify(report.labs) : null,
    report?.labs ? (report.labs.includes('podium-development') ? 1 : 0) : null,
    report ? JSON.stringify(report) : null,
  ]
}

const INSERT_CALL = `INSERT INTO telemetry_calls
  (received_at, outcome, status, tier, install_id, version, os, arch, labs, development, report)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

/** Write the row after the response, so logging never delays or fails a call. */
function logCall(
  env: Env,
  ctx: RelayContext | undefined,
  outcome: CallOutcome,
  status: number,
  report?: TelemetryReport,
): void {
  const db = env.TELEMETRY_LOG
  if (!db) return
  const write = (async () => {
    try {
      await db
        .prepare(INSERT_CALL)
        .bind(...callRow(outcome, status, report, new Date()))
        .run()
    } catch {
      // The log is ours, not the client's: a failed write never changes the answer.
    }
  })()
  if (ctx) ctx.waitUntil(write)
}

/**
 * Drop Labs flag ids this build of the schema does not know, before validation.
 * A newer release can ship a flag this relay has not been redeployed with yet;
 * refusing its whole report for that would lose the day's data. The ids that
 * remain are still checked against the closed enum.
 */
function dropUnknownLabs(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
  const labs = (body as { labs?: unknown }).labs
  if (!Array.isArray(labs)) return body
  return {
    ...body,
    labs: normalizeLabs(labs.filter((id): id is string => typeof id === 'string')),
  }
}

/**
 * The handler. Note what is NOT here: any read of cf-connecting-ip /
 * x-forwarded-for / request.cf, and any record of the request beyond the
 * validated report and its outcome (see {@link callRow}). The
 * source IP arrives at the edge and dies there — the one thing a self-hosted
 * user cannot verify for themselves, and therefore the one we keep simplest.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: RelayContext,
): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== TELEMETRY_PATH) {
    return new Response('not found', { status: 404, headers: CORS })
  }

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (request.method !== 'POST') {
    return new Response('method not allowed', { status: 405, headers: CORS })
  }

  const length = Number(request.headers.get('content-length') ?? '0')
  if (length > MAX_BODY_BYTES) {
    logCall(env, ctx, 'too_large', 413)
    return new Response('payload too large', { status: 413, headers: CORS })
  }

  let body: unknown
  try {
    const text = await request.text()
    if (text.length > MAX_BODY_BYTES) {
      logCall(env, ctx, 'too_large', 413)
      return new Response('payload too large', { status: 413, headers: CORS })
    }
    body = JSON.parse(text)
  } catch {
    logCall(env, ctx, 'invalid_json', 400)
    return new Response('invalid json', { status: 400, headers: CORS })
  }

  // The gate: anything the published schema does not admit is refused. A 400 is
  // final on the client side (it does not retry), so a malformed sender stops
  // rather than beaconing.
  const parsed = TelemetryReport.safeParse(dropUnknownLabs(body))
  if (!parsed.success) {
    logCall(env, ctx, 'schema_rejected', 400)
    return new Response('does not match the published telemetry schema', {
      status: 400,
      headers: CORS,
    })
  }

  try {
    const res = await fetch(`${env.POSTHOG_HOST}/i/v0/e/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: env.POSTHOG_API_KEY, ...toPostHogEvent(parsed.data) }),
    })
    // Upstream trouble is OUR problem, not the client's: 502 lets it retry later
    // (bounded, one attempt per flush). A 200 here would silently drop the report.
    if (!res.ok) {
      logCall(env, ctx, 'upstream_rejected', 502, parsed.data)
      return new Response('upstream rejected', { status: 502, headers: CORS })
    }
  } catch {
    logCall(env, ctx, 'upstream_unreachable', 502, parsed.data)
    return new Response('upstream unreachable', { status: 502, headers: CORS })
  }

  logCall(env, ctx, 'forwarded', 204, parsed.data)
  return new Response(null, { status: 204, headers: CORS })
}

export default {
  fetch: handleRequest,
}
