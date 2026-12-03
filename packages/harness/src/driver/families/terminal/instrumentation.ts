/**
 * THE TERMINAL FAMILY'S INSTRUMENTATION MECHANISM (POD-4472): install + ingest.
 *
 * Hook install layouts, payload codecs and transports live in
 * `adapters/<h>/instrumentation.ts`, one authoritative definition per harness
 * (spec §4). This module keeps only the mechanism — the install gate (a
 * required install that fails is a spawn REFUSAL, not a warning), the
 * per-home serialization, the loopback ingest server hooks post to, and the
 * degradation report — and never names a harness: every install receives the
 * session adapter's instrumentation sections as a handed typed subset
 * ({@link TerminalInstrumentationSections}) and calls through them. The
 * payload shape is adapter knowledge; the transport is family machinery.
 *
 * Re-homed from the daemon's `runtime/terminal-instrumentation.ts` (gate +
 * host-side installer) and `hook-ingest.ts` (loopback server), with the
 * harness switch replaced by section dispatch — which is what deletes the
 * `harness-branching` violations those files carried.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { dirname } from 'node:path'
import type { SessionId } from '@podium/model'
import { asSessionId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { listenUserSocket, type UserSocketServer } from '@podium/runtime/user-socket'
import type {
  HarnessInstrumentation,
  InstalledInstrumentation,
  InstrumentationDestination,
  InstrumentationInstallScope,
} from '../../../manifest.js'
import type { DriverCapabilities, SessionSpec } from '../../host.js'
import {
  HOOK_INGEST_ENDPOINT,
  listenStableLoopbackPort,
  type StablePortConflict,
} from './loopback-listen.js'

/** The daemon-side name for an install result. Alias, not a second type. */
export type InstalledTerminalInstrumentation = InstalledInstrumentation

/**
 * THE SECTIONS THE TERMINAL FAMILY OWNS (spec §4.1).
 *
 * A Driver is not handed the whole Adapter: it receives a typed subset, the
 * sections it owns, so the read restriction is a type rather than a rule. The
 * daemon's session composition resolves the manifest by harness kind once and
 * hands this in; the family has no parameter that accepts a manifest and no
 * import that could fetch one, so reaching a section it was not handed fails
 * compilation, not review (the same narrowing POD-4497 applied to engine
 * supervision with `Pick<EngineSupervisor, 'scopeUnitFor'>`).
 */
export interface TerminalInstrumentationSections {
  /**
   * The harness's own install layout, payload codec, transport and install
   * scope. The scope (`session` vs `home`) is adapter-declared: the mechanism
   * looks one strategy up by `scope.kind` and never branches on a
   * harness-shaped flag.
   */
  instrumentation: HarnessInstrumentation
}

/**
 * Receives Claude Code `type: "http"` hook POSTs at /hooks/<podiumSessionId>.
 * The path segment is OUR session id (baked into the per-session settings file
 * at spawn), which is how harness events correlate to Podium sessions without
 * trusting the payload.
 *
 * By default acks 200 {} without steering: hooks run inline in the agent's
 * lifecycle, and Podium must observe, never delay. An optional `respondTo` may
 * return injected context as the body, but it is strictly bounded by a timeout
 * so the agent is never held past it.
 */
export interface HookIngest {
  port: number
  /**
   * Set when the preferred port was taken and ingest bound an ephemeral one
   * instead. Ingest works; it is the STABILITY that was lost, so the caller is
   * expected to report this where a person sees it. See {@link DEFAULT_HOOK_PORT}.
   */
  portConflict?: StablePortConflict
  /** Stable, instance-scoped harness endpoint when configured and bound. */
  socketPath?: string
  /**
   * Set when the configured socket was still served by another process after
   * the wait (POD-7877). Ingest runs on the loopback port alone; sessions post
   * to {@link endpointFor} instead of the socket.
   */
  socketConflict?: { path: string; waitedMs: number }
  endpointFor(sessionId: SessionId): string
  /** One invocation's capability on this same listener. Re-adoption may
   * register its ring-carried id; another session cannot use that capability. */
  register(
    sessionId: SessionId,
    onPayload: (payload: unknown) => void,
    id?: string,
  ): {
    id: string
    endpointUrl: string
    dispose(): void
  }
  close(): Promise<void>
}

/**
 * Default is a FIXED, instance-owned port, not ephemeral: hook URLs live in settings files of
 * durable (podium-host, or adopted abduco) sessions that outlive this process. A daemon restart
 * must come back on the same port or surviving agents post into the void.
 *
 * Wanting it is not the same as getting it. When something else already holds
 * the port, this ingest binds an ephemeral one and reports `portConflict`
 * rather than refusing to start (POD-1229) — the stability was already gone the
 * moment another process answered on that address, and taking the whole daemon
 * host down with it only hides the cause behind an offline machine. See
 * `loopback-listen.ts` for why the server port does not get the same treatment.
 */
export const DEFAULT_HOOK_PORT = 45777

/**
 * Hard cap on a hook request body. The hook port is baked into every spawned
 * agent's settings file, so a misbehaving/compromised agent could POST an
 * arbitrarily large body and OOM/block the daemon. Real hook payloads are small
 * JSON, so 2 MB is generous; anything over is rejected with 413 before parsing.
 */
export const HOOK_BODY_MAX_BYTES = 2 * 1024 * 1024

/**
 * A HOOK SOCKET STILL SERVED BY SOMEONE ELSE IS WAITED FOR, THEN LEFT (POD-7877).
 *
 * During an update the outgoing daemon can still be listening when its
 * successor boots: on the 0.3.1 -> 0.4.0 lab run the new daemon found
 * `codex-hooks.sock` live, its whole host runtime failed to start, and the
 * process stayed up without ever reporting ready. The parent's health gate then
 * ran out, the handover failed after the migrations had run, and the update was
 * reported failed on a machine that was running the new version.
 *
 * So the socket gets a short wait, enough for a predecessor that is on its way
 * out. After that ingest starts on the loopback port alone, as it already does
 * when the port is taken: hooks still arrive (sessions are given
 * `endpointFor`), and the conflict is reported instead of taking the daemon
 * down. The live socket is never unlinked: that would steal it from a running
 * process.
 */
export const HOOK_SOCKET_WAIT_MS = 10_000
const HOOK_SOCKET_RETRY_MS = 250

async function listenHookSocket(
  path: string,
  onRequest: RequestListener,
  timing: { waitMs: number; sleep: (ms: number) => Promise<void> },
): Promise<{ server: UserSocketServer } | { conflict: { path: string; waitedMs: number } }> {
  let waitedMs = 0
  for (;;) {
    try {
      return { server: await listenUserSocket(path, onRequest, 'hook ingest socket') }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
      if (waitedMs >= timing.waitMs) return { conflict: { path, waitedMs } }
      const step = Math.min(HOOK_SOCKET_RETRY_MS, timing.waitMs - waitedMs)
      await timing.sleep(step)
      waitedMs += step
    }
  }
}

export async function startHookIngest(opts: {
  onPayload: (sessionId: SessionId, payload: unknown) => void
  /** Optional durable write that must finish before HTTP 200 acknowledges the hook. */
  beforeAck?: (sessionId: SessionId, payload: unknown) => Promise<void>
  /** Preferred port; pass 0 for ephemeral (tests). Defaults to DEFAULT_HOOK_PORT. */
  port?: number
  /** Stable, instance-scoped Unix socket used by harness hooks. */
  socketPath?: string
  /**
   * How long a socket another process still serves is waited for before ingest
   * starts without it. Default {@link HOOK_SOCKET_WAIT_MS}.
   */
  socketWaitMs?: number
  /** Test seam for the wait between socket attempts. */
  sleep?: (ms: number) => Promise<void>
  /** Driver-owned hidden context, evaluated before optional legacy responders.
   * Removing respondTo must not remove startup/compaction context delivery. */
  boundaryContext?: (
    sessionId: SessionId,
    payload: unknown,
    signal: AbortSignal,
  ) => Promise<string | null>
  /**
   * Optional bounded response. When provided, the resolved JSON string is sent
   * as the hook response body (Claude Code reads it as e.g. additionalContext);
   * `null`/timeout/throw all fall back to `'{}'`. `onPayload` still fires for
   * every request. Absent → only the driver boundary is evaluated.
   */
  respondTo?: (
    sessionId: SessionId,
    payload: unknown,
    signal: AbortSignal,
  ) => Promise<string | null>
  /** Max time for driver context and legacy responders together before falling back to `'{}'`. Default 3000. */
  respondTimeoutMs?: number
}): Promise<HookIngest> {
  const callbacks = new Map<string, { sessionId: SessionId; onPayload(payload: unknown): void }>()
  const onRequest: RequestListener = (req, res) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(404)
      res.end()
      return
    }
    const match = /^\/hooks\/([\w.-]+)$/.exec(url.pathname)
    if (!match || req.method !== 'POST') {
      res.writeHead(404)
      res.end()
      return
    }
    // DECODE EDGE: the session id comes off the HTTP path (`/agent/<sessionId>`),
    // so this is where an untyped request segment re-enters the branded id space.
    const sessionId = asSessionId(match[1] as string)
    const callbackId = url.searchParams.get('invocation')
    const callback = callbackId ? callbacks.get(callbackId) : undefined
    if (callbackId !== null && (!callback || callback.sessionId !== sessionId)) {
      res.writeHead(403)
      res.end()
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let aborted = false
    req.on('data', (c: Buffer) => {
      if (aborted) return
      total += c.length
      if (total > HOOK_BODY_MAX_BYTES) {
        // Over the cap: reject without parsing and stop buffering. Drop what we
        // have so a late chunk can't re-trigger onPayload, and tear down the
        // request so a hostile sender can't keep streaming into the daemon.
        aborted = true
        chunks.length = 0
        res.writeHead(413)
        res.end()
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (aborted) return
      let payload: unknown
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      void (async () => {
        // Recheck after body collection: a disposed/replaced invocation can
        // never borrow the current session's identity during an in-flight POST.
        if (callbackId && callbacks.get(callbackId) !== callback) {
          res.writeHead(403)
          res.end()
          return
        }
        if (callback) {
          // Invocation telemetry is opaque. It neither establishes a native
          // receipt nor runs a terminal hook responder/state decoder.
          try {
            callback.onPayload(payload)
          } catch {
            /* Observe only. */
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        try {
          await opts.beforeAck?.(sessionId, payload)
        } catch {
          // A 2xx would let the hook process forget evidence that is not durable.
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }

        // State tracking fires only after the durability boundary, then remains
        // fire-and-forget so translation cannot hold the hook process open.
        try {
          opts.onPayload(sessionId, payload)
        } catch {
          // observer must never throw into the response path
        }
        const respondTo = opts.respondTo
        if (!respondTo && !opts.boundaryContext) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        // Optional bounded response: await respondTo, but never delay the agent past the timeout.
        const timeoutMs = opts.respondTimeoutMs ?? 3000
        const responseLifetime = new AbortController()
        let settled = false
        const finish = (bodyText: string): void => {
          if (settled) return
          settled = true
          try {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(bodyText)
          } catch {
            // The client (agent) may have disconnected during the respondTo await
            // window; a late write onto a destroyed socket throws. Nothing to send,
            // so swallow it — the settled guard still prevents any double-send.
          }
        }
        const timer = setTimeout(() => {
          responseLifetime.abort()
          finish('{}')
        }, timeoutMs)
        timer.unref?.()
        // A client disconnect mid-await cancels the pending response so the
        // timer/promise callback becomes a no-op instead of writing to a closed
        // socket (which would otherwise throw uncaught out of the timer callback).
        res.on('close', () => {
          if (!settled) responseLifetime.abort()
          settled = true
          clearTimeout(timer)
        })
        Promise.resolve()
          .then(async () => {
            const signal = responseLifetime.signal
            let context: string | null = null
            try {
              context = (await opts.boundaryContext?.(sessionId, payload, signal)) ?? null
            } catch {
              // Driver fetch failures remain fail-open for later responders.
            }
            if (signal.aborted) return null
            return context ?? respondTo?.(sessionId, payload, signal) ?? null
          })
          .then((body) => {
            clearTimeout(timer)
            finish(typeof body === 'string' && body.length > 0 ? body : '{}')
          })
          .catch(() => {
            clearTimeout(timer)
            finish('{}')
          })
      })()
    })
  }

  const server = createServer(onRequest)
  const { port, conflict } = await listenStableLoopbackPort(
    server,
    opts.port ?? DEFAULT_HOOK_PORT,
    HOOK_INGEST_ENDPOINT.name,
  )

  // Only this OS user can reach the socket, so only this user can impersonate
  // a hook payload (packages/runtime/src/user-socket.ts).
  let socketServer: UserSocketServer | undefined
  let socketConflict: HookIngest['socketConflict']
  if (opts.socketPath) {
    try {
      const bound = await listenHookSocket(opts.socketPath, onRequest, {
        waitMs: opts.socketWaitMs ?? HOOK_SOCKET_WAIT_MS,
        sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      })
      if ('conflict' in bound) socketConflict = bound.conflict
      else socketServer = bound.server
    } catch (err) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw err
    }
  }

  return {
    port,
    ...(conflict ? { portConflict: conflict } : {}),
    ...(socketServer ? { socketPath: socketServer.path } : {}),
    ...(socketConflict ? { socketConflict } : {}),
    endpointFor: (sessionId) => `http://127.0.0.1:${port}/hooks/${sessionId}`,
    register(sessionId, onPayload, id = randomUUID()) {
      const previous = callbacks.get(id)
      if (previous && previous.sessionId !== sessionId)
        throw new Error('invocation callback belongs to another session')
      const callback = { sessionId, onPayload }
      callbacks.set(id, callback)
      return {
        id,
        endpointUrl: `http://127.0.0.1:${port}/hooks/${sessionId}?invocation=${encodeURIComponent(id)}`,
        dispose() {
          if (callbacks.get(id) === callback) callbacks.delete(id)
        },
      }
    },
    close: async () => {
      callbacks.clear()
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        socketServer?.close(),
      ])
    },
  }
}

// ---------------------------------------------------------------------------
// Install gate + host-side installer.
// ---------------------------------------------------------------------------

/** Both driver create/resume and wire-originated terminal creation use this gate. */
export async function prepareTerminalInstrumentation(
  capabilities: Pick<DriverCapabilities, 'instrumentation'>,
  spec: Pick<SessionSpec, 'instrumentation'>,
  install: () => Promise<InstalledTerminalInstrumentation>,
): Promise<InstalledTerminalInstrumentation> {
  if (capabilities.instrumentation === 'none') return { args: [] }
  if (!spec.instrumentation?.endpointUrl.trim()) {
    throw new Error('driver requires a per-session instrumentation endpoint')
  }
  return install()
}

// The global installers use atomic replacement with a fixed temporary path.
// Serialize sessions sharing a home; a failed install must not poison retries.
const installations = new Map<string, Promise<unknown>>()
async function serialized<T>(key: string, install: () => Promise<T>): Promise<T> {
  const previous = installations.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(install)
  installations.set(key, next)
  try {
    return await next
  } finally {
    if (installations.get(key) === next) installations.delete(key)
  }
}

/** The terminal driver's host-side installer. No daemon-boot prerequisite. */
export async function installTerminalInstrumentation(input: {
  sessionId: SessionId
  /**
   * Harness display name for diagnostics and the per-home lock key. A VALUE
   * handed in, never a key to look anything up by — the family cannot resolve
   * it into a manifest even by mistake.
   */
  harness: string
  /**
   * The session channel (callback URL/socket) plus the session-pinned harness
   * context: the folders and the verified version the install uses. A Pick, so
   * the family cannot reach session fields it was not handed either.
   */
  spec: Pick<SessionSpec, 'instrumentation' | 'harnessContext'> &
    Partial<Pick<SessionSpec, 'workdir' | 'toolPolicy'>>
  /** Absent preserves the original terminal-only call contract. */
  driverId?: string
  /** The adapter sections this family owns — its only adapter knowledge. */
  sections: TerminalInstrumentationSections
  settingsDir: string
  /** Host telemetry plumbing for the harness version probe (best-effort). */
  reportVersionProbe?: (harness: string, output: string) => void
  /** Hook trust for a launch in a Podium home (`InstrumentationDestination`). */
  launchHookTrust?: InstrumentationDestination['launchHookTrust']
}): Promise<InstalledTerminalInstrumentation> {
  const { spec, sections } = input
  const channel = spec.instrumentation
  if (!channel) throw new Error('missing terminal instrumentation channel')
  const instrumentation = sections.instrumentation
  if (!instrumentation) {
    throw new Error(`no instrumentation installer for ${input.harness}`)
  }
  if (!instrumentationSupportsDriver(instrumentation, input.driverId ?? 'generic-pty'))
    return { args: [] }
  const destination: InstrumentationDestination = {
    ...(input.spec.workdir ? { workdir: input.spec.workdir } : {}),
    sessionId: input.sessionId,
    endpointUrl: channel.endpointUrl,
    ...(channel.socketPath ? { socketPath: channel.socketPath } : {}),
    ...(channel.seedTheme !== undefined ? { seedTheme: channel.seedTheme } : {}),
    settingsDir: input.settingsDir,
    harnessContext: spec.harnessContext,
    extensionsAllowed: spec.toolPolicy !== 'none',
    ...(input.reportVersionProbe ? { reportVersionProbe: input.reportVersionProbe } : {}),
    ...(input.launchHookTrust ? { launchHookTrust: input.launchHookTrust } : {}),
  }
  // The install scope is adapter-declared: one strategy per `scope.kind`,
  // looked up — never an `if` on a harness-shaped flag. The `home` strategy
  // serializes by the home the adapter computed; the `session` strategy
  // installs directly and touches no shared home.
  const strategies: Record<
    InstrumentationInstallScope['kind'],
    (destination: InstrumentationDestination) => Promise<InstalledInstrumentation>
  > = {
    session: (destination) => instrumentation.install(destination),
    home: (destination) => {
      // The table lookup guarantees this arm runs only for a home scope, so
      // the narrowing below cannot fail — it only recovers the `homeOf` the
      // union type cannot carry through the `Record` index.
      const homeScope = instrumentation.scope as Extract<
        InstrumentationInstallScope,
        { kind: 'home' }
      >
      const home = homeScope.homeOf(destination)
      return serialized(`${input.harness}:${home}`, () => instrumentation.install(destination))
    },
  }
  let wiring: InstalledInstrumentation
  try {
    wiring = await strategies[instrumentation.scope.kind](destination)
  } catch (error) {
    // A throwing install degrades like a refused one: the session starts
    // poll-only with the reason reported, it is not refused. (Refusal is the
    // prepare gate above, for a required install with no channel at all.)
    const reason = error instanceof Error ? error.message : String(error)
    return { args: [], degradedReason: reason, degradedKind: 'error' }
  }
  if (wiring.file) {
    try {
      await mkdir(dirname(wiring.file.path), { recursive: true })
      await writeFile(wiring.file.path, wiring.file.contents)
    } catch (error) {
      try {
        await wiring.cleanup?.()
      } catch {
        /* Preserve the install degradation. */
      }
      await rm(wiring.file.path, { force: true }).catch(() => {})
      // A missing per-session settings file must not become a fatal CLI argument.
      return {
        args: [],
        ...(wiring.env ? { env: wiring.env } : {}),
        ...(wiring.hookFile ? { hookFile: wiring.hookFile } : {}),
        degradedReason: error instanceof Error ? error.message : String(error),
        degradedKind: 'error',
      }
    }
  }
  let cleaned = false
  return {
    args: wiring.args,
    ...(wiring.env ? { env: wiring.env } : {}),
    ...(wiring.hookFile ? { hookFile: wiring.hookFile } : {}),
    ...(wiring.file ? { file: wiring.file } : {}),
    ...(wiring.file || wiring.cleanup
      ? {
          cleanup: async () => {
            if (cleaned) return
            cleaned = true
            try {
              await wiring.cleanup?.()
            } finally {
              if (wiring.file) await rm(wiring.file.path, { force: true })
            }
          },
        }
      : {}),
    ...(wiring.degradedReason
      ? {
          degradedReason: wiring.degradedReason,
          ...(wiring.degradedKind ? { degradedKind: wiring.degradedKind } : {}),
        }
      : {}),
  }
}

/** Driver opt-in is generic declaration data. Old sections remain terminal-only. */
export function instrumentationSupportsDriver(
  instrumentation: HarnessInstrumentation,
  driverId: string,
): boolean {
  return instrumentation.driverIds?.includes(driverId) ?? driverId === 'generic-pty'
}

const warnings = new WeakMap<object, Set<string>>()

/** The owner is machine-scoped, never session-scoped. Server dedupe uses code. */
export function reportInstrumentationDegradation(
  owner: object,
  harness: string,
  installation: InstalledTerminalInstrumentation,
  send: (message: DaemonMessage) => void,
): void {
  const reason = installation.degradedReason
  if (!reason) return
  const kind = installation.degradedKind ?? 'error'
  const code = `${harness}-hooks-${kind}`
  let seen = warnings.get(owner)
  if (!seen) {
    seen = new Set()
    warnings.set(owner, seen)
  }
  if (seen.has(code)) return
  seen.add(code)
  // The description stays harness-free and kind-free on purpose: the remedy
  // for an installed-but-untrusted home (the harness's own hook-review flow)
  // is adapter knowledge and travels in `degradedReason`, which the body
  // quotes below — the family must not name a harness's review flow
  // (spec §4.1). POD-4076's installed-but-dead arm is still poll-only; only
  // the words moved.
  const description = `${harness} hook installation failed; sessions can still start.`
  send({
    type: 'machineDiagnostic',
    code,
    title: `${harness} hooks unavailable`,
    description,
    body: `${harness} instrumentation unavailable: ${reason}. The session will start; hook observations may be missing.`,
  })
}
