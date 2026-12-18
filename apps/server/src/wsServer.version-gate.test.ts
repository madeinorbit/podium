import { firstAdminMemberId } from '@podium/model'
import { CLIENT_WIRE_VERSION, DAEMON_WIRE_VERSION, MIN_CLIENT_WIRE_VERSION } from '@podium/protocol'
import { afterEach, describe, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import {
  attachWebSockets,
  type NativeServer,
  serveNative,
  type WsHandle,
} from './live/gateway/ws-server'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import { liveDial } from './test-support/live-dial'
import { openTestStore } from './test-support/open-test-store'
import { bindToRegistry, registryHosts } from './test-support/ws-binding'

let server: Pick<NativeServer<never>, 'port' | 'stop'> | undefined
let handle: WsHandle | undefined
let store: SessionStore | undefined
let registry: SessionRegistry | undefined

afterEach(async () => {
  await handle?.close()
  void server?.stop(true)
  await registry?.dispose()
  await store?.close()
  server = handle = store = registry = undefined
})

/** Start a real native Bun server with an open client surface. */
async function start(deps: { outdatedClientLingerMs?: number } = {}): Promise<string> {
  store = await openTestStore(':memory:')
  registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  handle = attachWebSockets(
    registryHosts(registry),
    {
      bindWorkspace: bindToRegistry(registry),
      userForClient: () => firstAdminMemberId(),
      roleForClient: () => 'admin',
    },
    deps,
  )
  server = serveNative({
    port: 0,
    hostname: '127.0.0.1',
    websocket: handle.websocket,
    async fetch(request, nativeServer) {
      const result = await handle?.handleRequest(request, nativeServer)
      return result === null ? new Response('not found', { status: 404 }) : result
    },
  })
  return `ws://127.0.0.1:${server.port}`
}

/** Resolve 'open' or 'rejected' for a connection attempt. */
function attempt(url: string): Promise<'open' | 'rejected'> {
  return new Promise((resolve) => {
    const target = new URL(url)
    if (target.pathname === '/client') target.searchParams.append('cap', 'sync.http.v1')
    const ws = new WebSocket(liveDial(target))
    ws.on('open', () => {
      ws.close()
      resolve('open')
    })
    ws.on('error', () => resolve('rejected'))
    ws.on('unexpected-response', () => resolve('rejected'))
  })
}

describe('WS version gate (?v with ?pv alias)', () => {
  test('tells a too-old client on an open socket, then closes it (POD-7841)', async () => {
    // A browser cannot read a 426, so an outdated tab would dial forever. Its
    // only frame is the handshake rejection, which an old build cannot parse:
    // it counts a refused frame, re-checks /version and reloads.
    const base = await start({ outdatedClientLingerMs: 50 })
    const ws = new WebSocket(
      liveDial(`${base}/client?v=${MIN_CLIENT_WIRE_VERSION - 1}&cap=sync.http.v1`),
    )
    const frames: unknown[] = []
    ws.on('message', (data) => frames.push(JSON.parse(String(data))))
    const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }))
      ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
    })
    expect(frames).toEqual([
      {
        type: 'peerHelloRejected',
        reason: 'unsupported-version',
        message: 'peer wire version too old',
        support: { wire: CLIENT_WIRE_VERSION, min: MIN_CLIENT_WIRE_VERSION },
      },
    ])
    expect(closed).toEqual({ code: 1008, reason: 'client wire version too old' })
  })

  test('keeps a too-old client socket open after its frame instead of closing in the upgrade tick (POD-7877)', async () => {
    // Behind the lab's tunnel every 0.3.1 tab saw the handshake succeed and
    // then a 1006 close with no frame: the origin had closed in the same tick
    // as the upgrade, and the frame that makes the tab reload never arrived.
    const base = await start({ outdatedClientLingerMs: 60_000 })
    const ws = new WebSocket(
      liveDial(`${base}/client?v=${MIN_CLIENT_WIRE_VERSION - 1}&cap=sync.http.v1`),
    )
    const firstFrame = await new Promise<unknown>((resolve, reject) => {
      ws.once('message', (data) => resolve(JSON.parse(String(data))))
      ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
    })
    expect(firstFrame).toMatchObject({ type: 'peerHelloRejected', reason: 'unsupported-version' })
    // What a 0.3.1 hub sends next is ignored, and the server does not hang up.
    ws.send(JSON.stringify({ type: 'hello', clientId: 'old-tab', wireVersion: 4 }))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ws.readyState).toBe(WebSocket.OPEN)
    // The tab reloading closes it from its side.
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)))
    ws.close(1001)
    expect(await closed).toBe(1001)
  })

  test('rejects a too-new wire version (above CLIENT_WIRE_VERSION) with 426', async () => {
    const base = await start()
    expect(await attempt(`${base}/client?v=${CLIENT_WIRE_VERSION + 1}`)).toBe('rejected')
  })

  test('accepts the current wire version (peer may upgrade to it)', async () => {
    const base = await start()
    expect(await attempt(`${base}/client?v=${CLIENT_WIRE_VERSION}`)).toBe('open')
  })

  test('accepts a peer that sends no version param (older client)', async () => {
    const base = await start()
    expect(await attempt(`${base}/client`)).toBe('open')
  })

  test('accepts the deprecated pv alias for a supported version', async () => {
    const base = await start()
    expect(await attempt(`${base}/client?pv=${CLIENT_WIRE_VERSION}`)).toBe('open')
  })
})

test.each([
  '/client',
  '/daemon',
  '/machine',
])('accepts an overlapping newer range on %s', async (path) => {
  const base = await start()
  const max = path === '/client' ? CLIENT_WIRE_VERSION : DAEMON_WIRE_VERSION
  expect(await attempt(`${base}${path}?v=${max + 1}&vmin=1`)).toBe('open')
  expect(await attempt(`${base}${path}?v=${max + 2}&vmin=${max + 1}`)).toBe('rejected')
})
