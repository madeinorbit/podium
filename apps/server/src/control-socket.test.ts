/**
 * The control socket, end to end in one process: a real user-only unix socket,
 * the real config write, and the real Connect publisher. What is asserted is
 * what Connect is TOLD — config holding the URL is necessary but not the point.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, resolvePublicUrl, saveConfig } from '@podium/runtime/config'
import type { InstallationIdentity } from '@podium/runtime/installation-identity'
import { applyPublicUrl } from '@podium/runtime/setup'
import { listenUserSocket, type UserSocketServer } from '@podium/runtime/user-socket'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONTROL_BODY_MAX_BYTES, controlSocketHandler, moveRecoveryHandler } from './control-socket'
import type { CheckResult, ConnectClient, LocatorRecord } from './modules/connect/client'
import { ConnectPublisher, TICK_MS } from './modules/connect/publisher'
import { TunnelHealthStore } from './tunnel-health'

const A = 'https://prairie-otter-lamp-nine.trycloudflare.com'
const B = 'https://copper-hill-mango-seven.trycloudflare.com'

const identity: InstallationIdentity = {
  version: 1,
  installationId: `pdm_${'a'.repeat(43)}`,
  privateKey: 'x',
  publicKey: 'y',
  generation: 1,
  createdAt: '2026-09-28T00:00:00.000Z',
}

function send(
  socketPath: string,
  opts: { method?: string; path?: string; body?: string },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path: opts.path ?? '/v1/public-url', method: opts.method ?? 'POST' },
      (res) => {
        let text = ''
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8')
        })
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(opts.body)
  })
}

describe('server control socket', () => {
  const priorStateDir = process.env.PODIUM_STATE_DIR
  let dir: string
  let socket: UserSocketServer
  let published: string[]
  let publisherTimers: { fn: () => void; ms: number }[]
  let publisher: ConnectPublisher
  let socketPath: string
  let health: TunnelHealthStore

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'podium-control-'))
    process.env.PODIUM_STATE_DIR = dir
    published = []
    publisherTimers = []
    const client: ConnectClient = {
      register: async () => ({ ok: true }),
      publish: async (record: LocatorRecord) => {
        published.push(record.endpoints[0]!.url)
        return { ok: true }
      },
      clear: async () => ({ ok: true }),
      check: async (url): Promise<CheckResult> => ({ ok: true, url, resolvedTo: [] }),
      resolve: async () => undefined,
    }
    publisher = new ConnectPublisher({
      client,
      identity: () => identity,
      // The reader server.ts hands the publisher: env, then config.json.
      publicUrl: () => resolvePublicUrl(loadConfig(), {}),
      enabled: () => true,
      log: { info: () => {}, warn: () => {} },
      // Collected, never fired: nothing below waits for the 5-minute tick.
      setTimer: (fn, ms) => {
        const t = { fn, ms }
        publisherTimers.push(t)
        return t
      },
      clearTimer: (h) => {
        const i = publisherTimers.indexOf(h as { fn: () => void; ms: number })
        if (i >= 0) publisherTimers.splice(i, 1)
      },
    })
    health = new TunnelHealthStore()
    // The same composition server.ts does.
    socketPath = join(dir, 'run', 'control.sock')
    socket = await listenUserSocket(
      socketPath,
      controlSocketHandler({
        tunnelHealth: (report) => health.report(report),
        diagnostics: async () => ({
          connect: await publisher.diagnostics(),
          tunnelHealth: health.read(loadConfig().publicUrl),
        }),
        publishConnect: () => publisher.republish(),
        setPublicUrl: (url, opts) => {
          const result = applyPublicUrl(url, opts)
          if (result.ok && result.changed) publisher.publicUrlChanged()
          return result
        },
      }),
      'server control socket',
    )
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    publisher.stop()
    await socket.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(dir, { recursive: true, force: true })
  })

  it('only a recovery boot accepts the move check and it serves no ordinary controls', async () => {
    const path = '/v1/move-recover'
    const body = '{}'
    expect((await send(socketPath, { path, body })).status).toBe(404)
    await socket.close()
    const recover = vi.fn(async () => ({ outcome: 'still-uncertain' }))
    socket = await listenUserSocket(socketPath, moveRecoveryHandler(recover), 'recovery test')
    expect((await send(socketPath, { path, method: 'GET' })).status).toBe(404)
    expect((await send(socketPath, { path: '/v1/host-sign-in', body })).status).toBe(404)
    expect((await send(socketPath, { body: JSON.stringify({ url: A }) })).status).toBe(404)
    expect(recover).not.toHaveBeenCalled()
    expect(await send(socketPath, { path, body })).toEqual({
      status: 200,
      json: { ok: true, outcome: 'still-uncertain' },
    })
    recover.mockResolvedValueOnce({ outcome: 'resolved-committed' })
    expect((await send(socketPath, { path, body })).json.outcome).toBe('resolved-committed')
  })

  it('a rotated URL posted on the socket is published to Connect at once, not on the tick', async () => {
    saveConfig({ mode: 'all-in-one', networkOption: 'cloudflare-tunnel' })
    publisher.start()
    await publisher.settled
    expect(published).toEqual([])
    expect(publisherTimers.map((t) => t.ms)).toEqual([TICK_MS])

    expect(await send(socketPath, { body: JSON.stringify({ url: A }) })).toEqual({
      status: 200,
      json: { ok: true, publicUrl: A, changed: true },
    })
    await publisher.settled
    expect(published).toEqual([A])

    // The tunnel restarts with a new URL.
    const rotated = await send(socketPath, {
      body: JSON.stringify({ url: B, confirmUrlChange: true }),
    })
    expect(rotated).toEqual({ status: 200, json: { ok: true, publicUrl: B, changed: true } })
    await publisher.settled
    expect(loadConfig().publicUrl).toBe(B)
    expect(published).toEqual([A, B])
    expect(publisher.state).toBe('published')
  })

  it('the same URL again writes nothing and publishes nothing', async () => {
    saveConfig({ mode: 'all-in-one', publicUrl: A })
    publisher.start()
    await publisher.settled
    expect(published).toEqual([A])
    const again = await send(socketPath, {
      body: JSON.stringify({ url: A, confirmUrlChange: true }),
    })
    expect(again).toEqual({ status: 200, json: { ok: true, publicUrl: A, changed: false } })
    await publisher.settled
    expect(published).toEqual([A])
  })

  it('409 without confirmation over a different live URL, and nothing changes', async () => {
    saveConfig({ mode: 'all-in-one', publicUrl: A })
    const refused = await send(socketPath, { body: JSON.stringify({ url: B }) })
    expect(refused.status).toBe(409)
    expect(refused.json).toMatchObject({ ok: false, error: expect.stringContaining('already set') })
    expect(loadConfig().publicUrl).toBe(A)
  })

  it('409 when PODIUM_PUBLIC_URL owns the URL', async () => {
    saveConfig({ mode: 'all-in-one', publicUrl: A })
    vi.stubEnv('PODIUM_PUBLIC_URL', 'https://podium.example.com')
    const refused = await send(socketPath, {
      body: JSON.stringify({ url: B, confirmUrlChange: true }),
    })
    expect(refused.status).toBe(409)
    expect(refused.json.error).toContain('PODIUM_PUBLIC_URL')
    expect(loadConfig().publicUrl).toBe(A)
  })

  it('reports transient tunnel health over the local socket and rejects malformed reports', async () => {
    saveConfig({ mode: 'server', networkOption: 'cloudflare-tunnel', publicUrl: A })
    const report = {
      state: 'working',
      url: A,
      lastOkAt: Date.now(),
      failedSince: null,
      lastError: null,
    }
    expect(
      (await send(socketPath, { path: '/v1/tunnel-health', body: JSON.stringify(report) })).status,
    ).toBe(200)
    const diagnostics = await send(socketPath, { method: 'GET', path: '/v1/diagnostics' })
    expect(diagnostics.json.tunnelHealth).toMatchObject(report)
    expect(diagnostics.json.connect).toMatchObject({
      enabled: true,
      installationId: identity.installationId,
      generation: 1,
    })
    expect(
      (await send(socketPath, { path: '/v1/tunnel-health', body: '{"state":"bad"}' })).status,
    ).toBe(400)
    expect(health.read(A)?.state).toBe('working')
  })

  it('doctor republishes even when the same address was already published', async () => {
    saveConfig({ mode: 'server', publicUrl: A })
    publisher.start()
    await publisher.settled
    expect(published).toEqual([A])
    expect((await send(socketPath, { path: '/v1/connect-publish', body: '{}' })).status).toBe(200)
    await publisher.settled
    expect(published).toEqual([A, A])
  })

  it('400 for a body that is not JSON or not a URL; 404 elsewhere; 413 when oversized', async () => {
    saveConfig({ mode: 'server' })
    expect((await send(socketPath, { body: 'nope' })).status).toBe(400)
    expect((await send(socketPath, { body: JSON.stringify({ href: A }) })).status).toBe(400)
    expect((await send(socketPath, { body: JSON.stringify({ url: 'not a url' }) })).status).toBe(
      400,
    )
    expect((await send(socketPath, { method: 'GET' })).status).toBe(404)
    expect((await send(socketPath, { path: '/v1/other', body: '{}' })).status).toBe(404)
    const huge = JSON.stringify({ url: A, pad: 'x'.repeat(CONTROL_BODY_MAX_BYTES) })
    expect((await send(socketPath, { body: huge })).status).toBe(413)
    expect(loadConfig().publicUrl).toBeUndefined()
  })
})

describe('server control socket: the login password (POD-3274)', () => {
  let dir: string
  let socket: UserSocketServer
  let socketPath: string
  let stored: string | undefined
  let hasAdmin: boolean

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'podium-control-pw-'))
    stored = undefined
    hasAdmin = true
    socketPath = join(dir, 'run', 'control.sock')
    socket = await listenUserSocket(
      socketPath,
      controlSocketHandler({
        setPublicUrl: () => ({ ok: false, reason: 'refused', error: 'not under test' }),
        loginPassword: {
          isSet: async () => stored !== undefined,
          set: async (password) => {
            if (!hasAdmin) return { ok: false, error: 'this instance has no admin account' }
            stored = password
            return { ok: true }
          },
        },
      }),
      'server control socket',
    )
  })

  afterEach(async () => {
    await socket.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const path = '/v1/login-password'

  it('reports whether a password is set, and sets it exactly as typed', async () => {
    expect((await send(socketPath, { method: 'GET', path })).json).toEqual({ ok: true, set: false })
    const res = await send(socketPath, { path, body: JSON.stringify({ password: ' two words ' }) })
    expect(res).toEqual({ status: 200, json: { ok: true } })
    // Never trimmed: what the browser login checks is the string as typed (POD-1148).
    expect(stored).toBe(' two words ')
    expect((await send(socketPath, { method: 'GET', path })).json).toEqual({ ok: true, set: true })
  })

  it('refuses an empty password, a non-JSON body, and an instance with no admin', async () => {
    expect(
      (await send(socketPath, { path, body: JSON.stringify({ password: '  ' }) })).status,
    ).toBe(400)
    expect((await send(socketPath, { path, body: 'nope' })).status).toBe(400)
    hasAdmin = false
    const refused = await send(socketPath, { path, body: JSON.stringify({ password: 'pw' }) })
    expect(refused.status).toBe(409)
    expect(stored).toBeUndefined()
  })
})
