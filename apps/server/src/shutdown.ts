/**
 * Deterministic, fast server shutdown (POD-611).
 *
 * The old close path awaited ws.close() and then ran ALL persistence
 * (flushActivity, registry.dispose, store.close, …) inside the node:http
 * `server.close(cb)` CALLBACK. That callback waits for lingering keep-alive /
 * WebSocket-upgrade sockets to drain — they essentially never do — so the boot
 * kernel's close race timed out on nearly every stop and `proc.exit(0)` fired
 * WITHOUT persistence ever running (silent activity-timestamp loss), after
 * eating the full close timeout (4s+ per restart).
 *
 * New ordering, each stage isolated so socket behavior can never cost us state:
 *  1. Stop intake: hard-terminate WS clients (ws.close() terminates first —
 *     clients and the daemon reconnect with backoff, a hard close is expected).
 *     Awaited only up to a short grace so a pathological hang can't block 2.
 *     Every new request is answered 503 from here on (`/ready` and `/version`
 *     included, which the front reads as "stopping").
 *  1b. Finish the requests in flight (POD-8483): a write, an upload or a sign-in
 *     already running completes and its answer reaches the caller, within the
 *     api's stop grace (`PODIUM_API_STOP_GRACE_MS`; 0 in a self-hosted server).
 *  2. Persist: run every persistence step, in order, each in try/catch — one
 *     failure logs and continues, and no step depends on any socket draining.
 *  3. Force-close the network: server.close() stops accepting (the listen port
 *     is released even while upgraded sockets linger), then closeAllConnections()
 *     destroys keep-alive HTTP sockets. The close callback is also raced against
 *     a short grace: under Bun, upgraded WebSocket sockets can remain counted
 *     forever despite terminate()/closeAllConnections(), so awaiting the callback
 *     alone hangs tests and same-port restarts that `await server.close()`.
 */
import type { Server } from 'node:http'
import { createLogger, describeError } from '@podium/logger'

const log = createLogger('server:shutdown')

/** Named persistence step; the name is only used in failure logs. */
export type PersistStep = readonly [name: string, run: () => void | Promise<unknown>]

type StoppableServer = {
  /** Bun.serve shutdown. Passing true closes active HTTP connections immediately. */
  stop(closeActiveConnections?: boolean): void | Promise<void>
}

export interface CloseServerDeps {
  /** Withdraw process readiness synchronously, before any shutdown work or await. */
  onStopping?: () => void
  /**
   * attachWebSockets handle close — synchronously terminates all WS clients,
   * then resolves once both WebSocketServers have closed.
   */
  closeWebSockets: () => Promise<void>
  /** Native Bun server in production; the node:http shape remains for focused tests. */
  server: StoppableServer | (Pick<Server, 'close'> & { closeAllConnections?: () => void })
  /**
   * After intake stopped and before anything closes, wait for the requests in flight to finish
   * (POD-8483). The caller bounds it (the api's stop grace).
   */
  finishRequests?: () => Promise<void>
  /** Persistence steps, run in order after intake stops. */
  persist: readonly PersistStep[]
  /** Begin database draining before persistence, close only after it settles. */
  drainStore?: (persist: () => Promise<void>) => Promise<void>
  /** Max wait for the WS close to settle before persisting anyway. Default 250ms. */
  wsCloseGraceMs?: number
  /**
   * Max wait for `server.close()`'s callback after force-close. Default 250ms.
   * The listen port is released by `close()` itself; this only bounds awaiters
   * when the runtime never drains upgraded sockets (Bun + WebSocket).
   */
  httpCloseGraceMs?: number
  /**
   * Takes the error as well as the message: the default sink hands the logger an
   * `err`, so a failed step keeps its cause chain and its stacks (POD-3805). A
   * message-only sink remains assignable.
   */
  logError?: (msg: string, error?: unknown) => void
}

/**
 * The default sink: the message AND the error. `describeError` puts the cause
 * chain in the line itself for sinks that only carry text, and `err` carries the
 * stacks — both halves of what `String(error)` threw away (POD-3802 §2).
 */
function structuredLogError(message: string, error?: unknown): void {
  if (error === undefined) {
    log.error(message)
    return
  }
  log.error(message, { err: error })
}

export async function closeServerFast(deps: CloseServerDeps): Promise<void> {
  deps.onStopping?.()
  const logError = deps.logError ?? structuredLogError
  const grace = deps.wsCloseGraceMs ?? 250
  const httpGrace = deps.httpCloseGraceMs ?? 250

  // 1. Stop intake FIRST so no new writes race the store close below. The
  //    terminate() calls inside ws.close() run synchronously on invocation;
  //    the returned promise (detach handlers settled) is awaited only up to
  //    `grace` — persistence must run regardless of socket behavior.
  let wsClosed: Promise<void> = Promise.resolve()
  try {
    wsClosed = Promise.resolve(deps.closeWebSockets())
  } catch (err) {
    logError(`[podium:server] websocket close threw during shutdown: ${describeError(err)}`, err)
  }
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    wsClosed.catch((err) => {
      logError(`[podium:server] websocket close failed during shutdown: ${describeError(err)}`, err)
    }),
    new Promise<void>((r) => {
      graceTimer = setTimeout(r, grace)
    }),
  ])
  if (graceTimer !== undefined) clearTimeout(graceTimer)

  // 1b. The requests in flight finish while the store still takes their writes.
  if (deps.finishRequests) {
    try {
      await deps.finishRequests()
    } catch (err) {
      logError(`[podium:server] waiting for requests in flight failed: ${describeError(err)}`, err)
    }
  }

  // 2. Persist state — before waiting on ANY http socket, each step isolated
  //    so one failure can't skip the rest.
  const persist = async (): Promise<void> => {
    await runPersistenceSteps(deps.persist, logError)
  }
  try {
    if (deps.drainStore) await deps.drainStore(persist)
    else await persist()
  } catch (error) {
    logError(`[podium:server] store drain failed during shutdown: ${describeError(error)}`, error)
  }

  // 3. Force-close the network. close() alone would wait (potentially forever)
  //    for keep-alive / upgraded sockets to drain; closeAllConnections() clears
  //    ordinary keep-alives. Bound the callback wait so a runtime that never
  //    drains upgraded WS sockets cannot hang awaiters — the listen port is
  //    already released by close(), so same-port restart still works.
  if ('stop' in deps.server) {
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve(deps.server.stop(true)),
        new Promise<void>((resolve) => {
          stopTimer = setTimeout(resolve, httpGrace)
        }),
      ])
    } catch (err) {
      logError(`[podium:server] http stop failed during shutdown: ${describeError(err)}`, err)
    } finally {
      if (stopTimer !== undefined) clearTimeout(stopTimer)
    }
    return
  }

  const nodeServer = deps.server as Pick<Server, 'close'> & { closeAllConnections?: () => void }
  await new Promise<void>((resolve) => {
    let settled = false
    let httpTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (settled) return
      settled = true
      if (httpTimer !== undefined) clearTimeout(httpTimer)
      resolve()
    }
    try {
      nodeServer.close(() => finish())
      nodeServer.closeAllConnections?.()
    } catch (err) {
      logError(`[podium:server] http close threw during shutdown: ${describeError(err)}`, err)
      finish()
      return
    }
    httpTimer = setTimeout(finish, httpGrace)
  })
}

/**
 * Shared by normal shutdown and failed listen: cleanup failures never skip close. Answers
 * whether every step succeeded.
 */
export async function runPersistenceSteps(
  steps: readonly PersistStep[],
  logError: (message: string, error?: unknown) => void = structuredLogError,
): Promise<boolean> {
  let clean = true
  for (const [name, run] of steps) {
    try {
      await run()
    } catch (error) {
      clean = false
      logError(`[podium:server] shutdown step '${name}' failed: ${describeError(error)}`, error)
    }
  }
  return clean
}

/**
 * The HTTP requests a process is answering now (POD-8483): what a stopping api waits for before
 * it closes. A request counts from the moment it is admitted until its handler returns its
 * response; a streamed body is not waited for, and a socket upgrade counts only for its handshake.
 */
export class RequestsInFlight {
  private count = 0
  private idle: (() => void) | undefined

  /** How many are being answered now. */
  get size(): number {
    return this.count
  }

  /** Answer one request, counted while `answer` runs. */
  async track<T>(answer: () => Promise<T>): Promise<T> {
    this.count += 1
    try {
      return await answer()
    } finally {
      this.count -= 1
      if (this.count === 0) this.idle?.()
    }
  }

  /**
   * Resolves once none is in flight, or after `graceMs`: the bounded wait of a stop. Answers how
   * many were still in flight then.
   */
  async finished(graceMs: number): Promise<number> {
    if (this.count === 0 || graceMs <= 0) return this.count
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve) => {
        this.idle = resolve
        timer = setTimeout(resolve, graceMs)
      })
    } finally {
      this.idle = undefined
      if (timer !== undefined) clearTimeout(timer)
    }
    return this.count
  }
}
