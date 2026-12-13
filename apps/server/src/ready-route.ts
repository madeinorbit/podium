import type { Hono } from 'hono'

export type ProcessReadiness =
  | { ready: true }
  | { ready: false; reason: 'store' | 'ledger' | 'wake-up' | 'machine-child' | 'stopping' }

/** Process admission, independent of setup state and release-feed availability. */
export function createProcessReadiness(deps: {
  storeOpen(): boolean
  ledgerPassed(): boolean
  wakeUpReady(): boolean
  /**
   * A self-hosted server's machine child said `ready` once (POD-8168): until then no live socket
   * can be served. A later crash of it does not make the process unready: sign-in and the web
   * app go on being served while it restarts.
   */
  machineChildStarted?(): boolean
}): { status(): ProcessReadiness; stop(): void } {
  let stopping = false
  return {
    status() {
      if (stopping) return { ready: false, reason: 'stopping' }
      if (!deps.storeOpen()) return { ready: false, reason: 'store' }
      if (!deps.ledgerPassed()) return { ready: false, reason: 'ledger' }
      if (!deps.wakeUpReady()) return { ready: false, reason: 'wake-up' }
      if (deps.machineChildStarted?.() === false) return { ready: false, reason: 'machine-child' }
      return { ready: true }
    },
    stop() {
      stopping = true
    },
  }
}

export function processReadinessResponse(status: ProcessReadiness): Response {
  return Response.json(status, {
    status: status.ready ? 200 : 503,
    headers: { 'cache-control': 'no-store' },
  })
}

export function registerReadyRoute(app: Hono, status: () => ProcessReadiness): void {
  app.get('/ready', () => processReadinessResponse(status()))
}
