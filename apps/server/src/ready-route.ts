import type { Hono } from 'hono'

export type ProcessReadiness =
  | { ready: true }
  | { ready: false; reason: 'store' | 'ledger' | 'wake-up' | 'stopping' }

/** Process admission, independent of setup state and release-feed availability. */
export function createProcessReadiness(deps: {
  storeOpen(): boolean
  ledgerPassed(): boolean
  wakeUpReady(): boolean
}): { status(): ProcessReadiness; stop(): void } {
  let stopping = false
  return {
    status() {
      if (stopping) return { ready: false, reason: 'stopping' }
      if (!deps.storeOpen()) return { ready: false, reason: 'store' }
      if (!deps.ledgerPassed()) return { ready: false, reason: 'ledger' }
      if (!deps.wakeUpReady()) return { ready: false, reason: 'wake-up' }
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
