import { isServerReadiness, type ServerReadiness } from '@podium/model'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { publicServerInfo, registerReadinessRoute } from './readiness-route'
import { serverCapabilities } from './server-mode'

const selfHosted = {
  hosted: false,
  serverUpdates: true,
  serverTransfer: true,
  setupRoutes: true,
  hostSignIn: true,
  hostMachine: true,
}

describe('public readiness route', () => {
  it('only publishes client flags, including on hosted and machine-less installations', async () => {
    for (const [source, expected] of [
      [
        serverCapabilities({ mode: 'hosted' }),
        {
          hosted: true,
          serverUpdates: false,
          serverTransfer: false,
          setupRoutes: false,
          hostSignIn: false,
          hostMachine: false,
        },
      ],
      [
        serverCapabilities({ hostMachine: false }),
        { ...selfHosted, hostMachine: false, hostSignIn: false },
      ],
    ] as const) {
      const app = new Hono()
      registerReadinessRoute(
        app,
        () => ({ state: 'ready', dataPlane: 'available', reason: null }),
        undefined,
        source,
      )
      const result = (await (await app.request('/readiness')).json()) as ServerReadiness
      expect(result.server).toEqual({ capabilities: expected })
      expect(isServerReadiness(result)).toBe(true)
      expect(isServerReadiness({ ...result, server: { capabilities: { hosted: true } } })).toBe(
        false,
      )
    }
  })

  it('returns only the server lifecycle projection', async () => {
    const app = new Hono()
    registerReadinessRoute(app, () => ({
      state: 'activation_pending',
      reason: 'restart_required',
      dataPlane: 'blocked',
    }))
    const response = await app.request('/readiness')
    // 503 while the data plane is blocked, so a status-code-only health check
    // sees what the body has always said (PDM-26).
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      server: { capabilities: selfHosted },
      state: 'activation_pending',
      reason: 'restart_required',
      dataPlane: 'blocked',
    })
  })

  it('answers 200 with the same shape once the data plane is available', async () => {
    const app = new Hono()
    registerReadinessRoute(app, () => ({
      state: 'degraded',
      reason: 'agent_unavailable',
      dataPlane: 'available',
    }))
    const response = await app.request('/readiness')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      server: { capabilities: selfHosted },
      state: 'degraded',
      reason: 'agent_unavailable',
      dataPlane: 'available',
    })
  })

  it('serves a script-free host handoff instead of a remote setup form', async () => {
    const app = new Hono()
    registerReadinessRoute(app, () => ({
      state: 'unconfigured',
      reason: 'setup_required',
      dataPlane: 'blocked',
    }))
    const response = await app.request('/setup/mobile')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(html).toContain('Finish setup on the server')
    expect(html).toContain('<code>podium setup</code>')
    expect(html).not.toContain('<script')
  })

  it('gives activation-pending its restart-specific recovery copy', async () => {
    const app = new Hono()
    registerReadinessRoute(app, () => ({
      state: 'activation_pending',
      reason: 'restart_required',
      dataPlane: 'blocked',
    }))
    expect(await (await app.request('/setup/mobile')).text()).toContain(
      'Setup is saved; Podium needs to restart',
    )
  })
})

describe('the address assistants connect to (POD-9279)', () => {
  const assistantAddress = 'https://api.example/assistant/mcp'
  it('is public on a hosted server that has one, in a shape clients accept', () => {
    const server = publicServerInfo(serverCapabilities({ mode: 'hosted', assistantAddress }))
    expect(server.capabilities).toMatchObject({ hosted: true, assistantAddress })
    const ready = { state: 'ready', dataPlane: 'available', reason: null }
    expect(isServerReadiness({ ...ready, server })).toBe(true)
    const wrong = { capabilities: { ...server.capabilities, assistantAddress: 1 } }
    expect(isServerReadiness({ ...ready, server: wrong })).toBe(false)
  })
  it('is absent without one, and on every self-hosted server', () => {
    for (const capabilities of [
      serverCapabilities({ mode: 'hosted' }),
      serverCapabilities({ assistantAddress }),
    ])
      expect(publicServerInfo(capabilities).capabilities).not.toHaveProperty('assistantAddress')
  })
})
