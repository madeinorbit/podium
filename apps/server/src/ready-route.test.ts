import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createProcessReadiness, registerReadyRoute } from './ready-route'
import { closeServerFast } from './shutdown'
import { WakeUpHub, type WakeUpTransport } from './store/workspace-wake-up'

describe('process /ready', () => {
  it('reports store, ledger and wake-up prerequisites before accepting traffic', async () => {
    const state = { store: false, ledger: false, wakeUp: false }
    const ready = createProcessReadiness({
      storeOpen: () => state.store,
      ledgerPassed: () => state.ledger,
      wakeUpReady: () => state.wakeUp,
    })
    const app = new Hono()
    registerReadyRoute(app, ready.status)
    // Both setup and workspace gates follow process readiness.
    app.use('*', async (c) => c.text('blocked', 503))
    for (const [field, reason] of [
      ['store', 'store'],
      ['ledger', 'ledger'],
      ['wakeUp', 'wake-up'],
    ] as const) {
      const response = await app.request('/ready')
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ ready: false, reason })
      state[field] = true
    }
    const response = await app.request('/ready')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ready: true })
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('withdraws readiness at the first moment of closeServerFast', async () => {
    const ready = createProcessReadiness({
      storeOpen: () => true,
      ledgerPassed: () => true,
      wakeUpReady: () => true,
    })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const closing = closeServerFast({
      onStopping: ready.stop,
      closeWebSockets: async () => {
        expect(ready.status()).toEqual({ ready: false, reason: 'stopping' })
      },
      server: { stop() {} },
      persist: [['held', () => blocked]],
    })
    expect(ready.status()).toEqual({ ready: false, reason: 'stopping' })
    release()
    await closing
  })
})

describe('wake-up readiness', () => {
  for (const pollIntervalMs of [0, 1000]) {
    it(`follows listener connection and polling fallback (${pollIntervalMs} ms)`, async () => {
      let connected!: () => void
      let disconnected!: () => void
      const transport: WakeUpTransport = {
        kind: 'postgres',
        listen(_receive, onReady, onDisconnected) {
          connected = onReady
          disconnected = onDisconnected!
        },
        async send() {},
        async close() {},
      }
      const hub = new WakeUpHub({
        transport,
        pollIntervalMs,
        read: async () => ({ heads: new Map(), nudges: [] }),
      })
      try {
        expect(hub.ready()).toBe(false)
        hub.start()
        expect(hub.ready()).toBe(pollIntervalMs > 0)
        connected()
        expect(hub.ready()).toBe(true)
        disconnected()
        expect(hub.ready()).toBe(pollIntervalMs > 0)
      } finally {
        await hub.close()
      }
      expect(hub.ready()).toBe(false)
    })
  }
})
