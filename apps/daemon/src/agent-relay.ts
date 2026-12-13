import { createServer, type Server } from 'node:http'
import {
  AGENT_RELAY_ENDPOINT,
  listenStableLoopbackPort,
  type StablePortConflict,
} from '@podium/harness/driver/host'
import type { SessionId } from '@podium/model'
import { asSessionId } from '@podium/model'
import { AGENT_RELAY_BLOCKING_TIMEOUT_MS, type PlanLimitBody } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'

/** Procs that legitimately BLOCK server-side longer than a normal RPC, so the hub
 *  must hold their request open past the 30s default or the CLI throws before the
 *  server can answer [POD-854]. `messages.send` runs the urgency-gated blocking
 *  send (waits up to the server's 90s interrupt ceiling for a transcript-observed
 *  confirmation). `workspace.fetch` and `workspace.clean` wait on their saved record
 *  for at most 110 s, then answer "not ready" (POD-8073). Keyed `${router}.${proc}`.
 *  (`messages.ask`/`messages.awaitAgent` share the shape for a large `--timeout`;
 *  tracked separately, POD-872.) */
const BLOCKING_RELAY_PROCS = new Set(['messages.send', 'workspace.fetch', 'workspace.clean'])

export interface AgentRelayRequest {
  sessionId: SessionId
  router: string
  proc: string
  input?: unknown
  outsideScope?: boolean
}

export interface AgentRelayResult {
  ok: boolean
  result?: unknown
  error?: string
  planLimit?: PlanLimitBody
  canUpgrade?: boolean
}

export interface AgentRelayHub {
  relay(req: AgentRelayRequest): Promise<AgentRelayResult>
  onResult(msg: AgentRelayResult & { requestId: string }): void
  pendingCount(): number
}

/** Correlates daemon-initiated agent-relay requests with the server's results. Mirrors the
 *  server's daemonRequest pattern, but here the DAEMON initiates. Resolve-once, timeout-safe. */
export function createAgentRelayHub(
  send: (msg: DaemonMessage) => void,
  opts?: { timeoutMs?: number; blockingTimeoutMs?: number },
): AgentRelayHub {
  const timeoutMs = opts?.timeoutMs ?? 30_000
  // A blocking proc (messages.send) is held open longer so the CLI receives the
  // gate's honest disposition instead of a spurious timeout [POD-854]. Still
  // bounded — a lost result resolves to an error, it never hangs.
  const blockingTimeoutMs = opts?.blockingTimeoutMs ?? AGENT_RELAY_BLOCKING_TIMEOUT_MS
  const pending = new Map<string, (r: AgentRelayResult) => void>()
  let seq = 0
  return {
    relay(req) {
      const requestId = `ir${seq++}`
      const budget = BLOCKING_RELAY_PROCS.has(`${req.router}.${req.proc}`)
        ? blockingTimeoutMs
        : timeoutMs
      return new Promise<AgentRelayResult>((resolve) => {
        const timer = setTimeout(() => {
          if (pending.delete(requestId)) resolve({ ok: false, error: 'agent relay timed out' })
        }, budget)
        timer.unref?.()
        pending.set(requestId, (r) => {
          clearTimeout(timer)
          resolve(r)
        })
        send({
          type: 'agentRelayRequest',
          requestId,
          sessionId: req.sessionId,
          router: req.router,
          proc: req.proc,
          ...(req.input !== undefined ? { input: req.input } : {}),
          ...(req.outsideScope ? { outsideScope: true } : {}),
        })
      })
    },
    onResult(msg) {
      const resolve = pending.get(msg.requestId)
      if (!resolve) return // unknown / duplicate / late — ignore
      pending.delete(msg.requestId)
      resolve({
        ok: msg.ok,
        ...(msg.result !== undefined ? { result: msg.result } : {}),
        ...(msg.error !== undefined ? { error: msg.error } : {}),
        ...(msg.planLimit ? { planLimit: msg.planLimit, canUpgrade: msg.canUpgrade } : {}),
      })
    },
    pendingCount: () => pending.size,
  }
}

/**
 * Fixed default port, mirroring the hook ingest. The port is injected into an
 * agent's environment at spawn (Task 3) so its `podium` CLI can POST here;
 * on a daemon restart we must come back on the same port or already-running
 * agents post into the void. A bind conflict is reported as `portConflict` and
 * the relay moves to an ephemeral port rather than failing daemon startup
 * (POD-1229) — nothing is silently routed to another daemon, because the
 * conflict is raised as a machine diagnostic and every session spawned from
 * here on is given the port that was actually bound. Ephemeral port 0 remains
 * available when tests request it explicitly.
 */
export const DEFAULT_AGENT_RELAY_PORT = 45778

/**
 * Hard cap on a relay request body. The port is reachable by every spawned
 * agent, so a misbehaving/compromised one could POST an arbitrarily large body
 * and OOM/block the daemon. Real relay payloads are small JSON; 1 MB is generous.
 */
const RELAY_BODY_MAX_BYTES = 1 * 1024 * 1024

/**
 * Loopback HTTP server an agent's `podium` CLI posts to. Unlike the hook
 * ingest (which acks 200 immediately — Podium only observes hook lifecycle),
 * this AWAITS `relay` before responding: the CLI blocks on the round-trip to the
 * server so the agent sees the actual result.
 *
 * `POST /session/<sessionId>` with JSON `{ router?, proc, input?, outsideScope? }`
 * → `200 { ok, result?|error? }`. The legacy `/issue/<sessionId>` and
 * `/agent/<sessionId>` paths are still accepted (read-side tolerance for
 * sessions spawned before each rename — the daemon never emits them; the caller
 * is a session, not necessarily an agent). Any other method/path → 404; bad JSON or a missing
 * `proc` → 400; over-cap body → 413. `router` defaults to `'issues'`.
 *
 * TRUST MODEL: this endpoint is loopback-only (127.0.0.1) and UNAUTHENTICATED —
 * `sessionId` is taken from the URL path, so any local process can POST as any
 * session. The server still confines every relayed op to that session's
 * worker/subtree capability plus the RELAY_ALLOWED allowlist, but that subtree
 * scoping is a guardrail against accidental cross-scope edits by a well-behaved
 * agent, NOT a sandbox against a co-located adversary who can already forge any
 * sessionId. Hardening here is about not crashing/OOMing on hostile input.
 */
export async function startAgentRelayServer(opts: {
  relay: (req: AgentRelayRequest) => Promise<AgentRelayResult>
  openUrl?: (sessionId: SessionId, url: string) => { ok: true } | { ok: false; error: string }
  /** Preferred port; pass 0 for ephemeral (tests). Defaults to DEFAULT_AGENT_RELAY_PORT. */
  port?: number
}): Promise<{
  port: number
  /** Set when the preferred port was taken; see {@link DEFAULT_AGENT_RELAY_PORT}. */
  portConflict?: StablePortConflict
  endpointFor(sessionId: SessionId): string
  close(): Promise<void>
}> {
  const server: Server = createServer((req, res) => {
    // Accept the current `/session/<sid>` path and every legacy prefix it has
    // carried (`/issue/`, then `/agent/`): an in-flight session keeps POSTing to
    // whichever path was baked into its env at spawn time, so dropping an arm
    // here strands every live session at the next daemon redeploy. Only
    // `/session/` is ever emitted (endpointFor).
    const match = /^\/(?:issue|agent|session)\/([\w.-]+)(?:\/(open))?$/.exec(req.url ?? '')
    if (!match || req.method !== 'POST') {
      res.writeHead(404)
      res.end()
      return
    }
    // DECODE EDGE: the session id comes off the HTTP path (`/agent/<sessionId>`),
    // so this is where an untyped request segment re-enters the branded id space.
    const sessionId = asSessionId(match[1] as string)
    const chunks: Buffer[] = []
    let total = 0
    let aborted = false
    req.on('data', (c: Buffer) => {
      if (aborted) return
      total += c.length
      if (total > RELAY_BODY_MAX_BYTES) {
        // Over the cap: drop what we've buffered (parity with hook-ingest) and tear
        // down the request so a hostile sender can't keep streaming into the daemon.
        aborted = true
        chunks.length = 0
        res.writeHead(413)
        res.end()
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      if (aborted) return
      const raw = Buffer.concat(chunks).toString('utf8')
      if (match[2] === 'open') {
        const outcome = opts.openUrl?.(sessionId, raw) ?? {
          ok: false as const,
          error: 'browser-open forwarding is unavailable',
        }
        res.writeHead(outcome.ok ? 202 : 400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(outcome))
        return
      }
      let body: unknown
      try {
        body = JSON.parse(raw)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'invalid JSON body' }))
        return
      }
      // Any non-object body is rejected cleanly. Note `JSON.parse('null')` returns
      // `null` (and arrays/numbers/strings/booleans parse fine too) — dereferencing
      // those below would throw a TypeError inside this `end` listener → an
      // uncaughtException that exits the daemon (local crash-loop DoS). Guard first.
      const b = body as { router?: string; proc?: string; input?: unknown; outsideScope?: boolean }
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof b.proc !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'missing proc' }))
        return
      }
      void opts
        .relay({
          sessionId,
          router: b.router ?? 'issues',
          proc: b.proc,
          input: b.input,
          outsideScope: b.outsideScope,
        })
        .then((r) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(r))
        })
        .catch((err) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          )
        })
    })
  })

  const { port, conflict } = await listenStableLoopbackPort(
    server,
    opts.port ?? DEFAULT_AGENT_RELAY_PORT,
    AGENT_RELAY_ENDPOINT.name,
  )
  return {
    port,
    ...(conflict ? { portConflict: conflict } : {}),
    endpointFor: (sessionId) => `http://127.0.0.1:${port}/session/${sessionId}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}
