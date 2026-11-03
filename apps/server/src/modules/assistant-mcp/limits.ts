/**
 * ABUSE LIMITS for the assistant MCP (POD-6314, design §4 "abuse").
 *
 * Two rate limits and a request-size bound:
 *  - per client IP, checked BEFORE the token is verified, so a stream of bad
 *    tokens costs the caller its budget and us no signature checks;
 *  - per connection, checked once the connection is known, so one assistant
 *    cannot drown the member's instance whatever IPs its vendor calls from;
 *  - a body bound, read before any parsing or MCP instance exists.
 *
 * The counters are ephemeral in-process traffic accounting, not data: they hold
 * no rows, a restart resets them, and each process limits what it serves.
 */

export interface RateLimit {
  /** Requests allowed per window. */
  readonly limit: number
  readonly windowMs: number
}

export interface AssistantMcpLimits {
  readonly perIp: RateLimit
  readonly perConnection: RateLimit
  /** Largest accepted POST body, in bytes. */
  readonly maxBodyBytes: number
}

/**
 * Defaults. An assistant makes a handful of calls per user turn (list, create,
 * read status, reply); 120 a minute per connection leaves room for a busy
 * conversation and still stops a loop. The per-IP budget is wider because
 * vendors call from shared egress addresses. Tool arguments are short text, so
 * 1 MiB is generous (the SDK's own default is 4 MiB).
 */
export const DEFAULT_ASSISTANT_MCP_LIMITS: AssistantMcpLimits = {
  perIp: { limit: 600, windowMs: 60_000 },
  perConnection: { limit: 120, windowMs: 60_000 },
  maxBodyBytes: 1024 * 1024,
}

/** How many distinct keys a limiter tracks before it sweeps expired windows. */
const SWEEP_AT = 10_000

/**
 * A fixed-window counter per key. `take` answers whether one more request fits
 * and, when not, how many seconds until the window resets (for Retry-After).
 */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>()

  constructor(
    private readonly limit: RateLimit,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const now = this.now()
    let window = this.windows.get(key)
    if (!window || now - window.start >= this.limit.windowMs) {
      if (this.windows.size >= SWEEP_AT) this.sweep(now)
      window = { start: now, count: 0 }
      this.windows.set(key, window)
    }
    if (window.count >= this.limit.limit) {
      return {
        ok: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((window.start + this.limit.windowMs - now) / 1000),
        ),
      }
    }
    window.count += 1
    return { ok: true }
  }

  private sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.limit.windowMs) this.windows.delete(key)
    }
  }
}

export class BodyTooLarge extends Error {
  constructor(readonly limit: number) {
    super(`request body exceeds ${limit} bytes`)
    this.name = 'BodyTooLarge'
  }
}

/**
 * Read a request body as text, refusing past `maxBytes` without buffering more
 * than that: a declared Content-Length over the bound is refused before
 * reading, and a chunked body is cut off as soon as it crosses it.
 */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLarge(maxBytes)
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new BodyTooLarge(maxBytes)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}
