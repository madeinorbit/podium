import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { firstAdminMemberId } from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage, SIGN_IN_ENDED_CLOSE } from '@podium/protocol'
import { afterEach, describe, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import {
  attachWebSockets,
  type NativeServer,
  serveNative,
  type WsAuthOptions,
  type WsHandle,
} from './live/gateway/ws-server'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import { liveDial } from './test-support/live-dial'
import { openTestStore } from './test-support/open-test-store'
import { nameSessionRow } from './test-support/session-name'
import { testWorkspaceId } from './test-support/workspace-binding'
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

/** Start a real Bun server with the client-auth gate, return its /client URL. */
async function start(
  authorizeClient: (request: Request) => boolean,
  credentialId?: string,
  timers?: {
    setInterval(fn: () => void, ms: number): unknown
    clearInterval(handle: unknown): void
  },
  principalForClient?: WsAuthOptions['principalForClient'],
  now?: () => number,
) {
  store = await openTestStore(':memory:')
  registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  handle = attachWebSockets(
    registryHosts(registry, now),
    {
      bindWorkspace: bindToRegistry(registry),
      authorizeClient,
      ...(principalForClient ? { principalForClient } : {}),
      userForClient: () => firstAdminMemberId(),
      roleForClient: () => 'admin',
      ...(credentialId
        ? {
            principalForClient: () => ({
              userId: firstAdminMemberId(),
              userRole: 'admin' as const,
              credentialId,
            }),
          }
        : {}),
    },
    { timers, now },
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
  return `ws://127.0.0.1:${server.port}/client?cap=sync.http.v1`
}

async function startNotReady() {
  store = await openTestStore(':memory:')
  registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  handle = attachWebSockets(registryHosts(registry), {
    bindWorkspace: bindToRegistry(registry),
    readinessForClient: () => ({
      state: 'activation_pending',
      reason: 'restart_required',
      dataPlane: 'blocked',
    }),
    userForClient: () => firstAdminMemberId(),
    roleForClient: () => 'admin',
  })
  server = serveNative({
    port: 0,
    hostname: '127.0.0.1',
    websocket: handle.websocket,
    async fetch(request, nativeServer) {
      const result = await handle?.handleRequest(request, nativeServer)
      return result === null ? new Response('not found', { status: 404 }) : result
    },
  })
  return `ws://127.0.0.1:${server.port}/client?cap=sync.http.v1`
}

function attempt(url: string, headers?: Record<string, string>): Promise<'open' | 'rejected'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(liveDial(url), { headers })
    ws.on('open', () => {
      ws.close()
      resolve('open')
    })
    ws.on('error', () => resolve('rejected'))
    ws.on('unexpected-response', () => resolve('rejected'))
  })
}

/** Read a rejected WebSocket upgrade as the HTTP response it really is.
 *
 * Bun's `ws` compatibility layer does not emit `unexpected-response`, so a test
 * waiting on that Node-only event hangs even though the server already returned
 * the correct 503. The raw node:http upgrade request observes the same network
 * boundary on both runners and retains the status/body evidence this case needs.
 */
function rejectedHandshake(url: string): Promise<{ status: number; body: string }> {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    })
    req.once('response', (incoming) => {
      let body = ''
      incoming.setEncoding('utf8')
      incoming.on('data', (chunk) => {
        body += chunk
      })
      incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, body }))
    })
    req.once('upgrade', (_incoming, socket) => {
      socket.destroy()
      reject(new Error('blocked-readiness WebSocket unexpectedly upgraded'))
    })
    req.once('error', reject)
    req.end()
  })
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for websocket publication')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function connectDeltaClient(url: string) {
  const frames: string[] = []
  const ws = new WebSocket(liveDial(url))
  ws.on('message', (raw) => frames.push(raw.toString()))
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          caps: ['metadataDelta', 'sync.http.v1'],
          wireVersion: CLIENT_WIRE_VERSION,
        }),
      )
      resolve()
    })
    ws.on('error', reject)
  })
  return { frames, ws }
}

describe('/client WS auth gate', () => {
  test('refuses an upgrade with the answer the resolver gave: signed in and not a member', async () => {
    const url = await start(
      () => true,
      undefined,
      undefined,
      () => ({
        refused: { status: 404, body: { error: 'workspace_not_found' } },
      }),
    )
    const response = await rejectedHandshake(url)
    expect(response.status).toBe(404)
    expect(JSON.parse(response.body)).toEqual({ error: 'workspace_not_found' })
  })

  test('accepts the client when the gate authorizes it', async () => {
    const url = await start(() => true)
    expect(await attempt(url)).toBe('open')
  })

  test('rejects the client upgrade when the gate denies it', async () => {
    const url = await start(() => false)
    expect(await attempt(url)).toBe('rejected')
  })

  test('returns an explicit 503 from a blocked-readiness client endpoint', async () => {
    const url = await startNotReady()
    const response = await rejectedHandshake(url)
    expect(response.status).toBe(503)
    expect(JSON.parse(response.body)).toEqual({
      error: 'server_not_ready',
      readiness: {
        state: 'activation_pending',
        reason: 'restart_required',
        dataPlane: 'blocked',
      },
    })
  })

  test('the gate sees the upgrade request cookie header', async () => {
    const url = await start((req) => req.headers.get('cookie') === 'podium_session=good')
    expect(await attempt(url, { cookie: 'podium_session=good' })).toBe('open')
    expect(await attempt(url, { cookie: 'podium_session=bad' })).toBe('rejected')
  })

  test('the gate sees a native Authorization bearer on the upgrade request', async () => {
    const url = await start(
      (req) => req.headers.get('authorization') === 'Bearer native-mobile-token',
    )
    expect(await attempt(url, { authorization: 'Bearer native-mobile-token' })).toBe('open')
    expect(await attempt(url, { authorization: 'Bearer wrong' })).toBe('rejected')
  })

  test('remote revocation closes sockets carrying that one credential, saying why (POD-6910)', async () => {
    const url = await start(() => true, 'mobile-session-hash')
    const socket = new WebSocket(liveDial(url))
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.once('close', (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      ),
    )
    handle?.revokeClientCredential('mobile-session-hash')
    // The client reads the code to tell a sign-out from a network drop.
    expect(await closed).toEqual(SIGN_IN_ENDED_CLOSE.signedOut)
    expect(socket.readyState).toBe(WebSocket.CLOSED)
  })

  test('a removed member’s socket closes with access_ended through its connection (POD-6910)', async () => {
    const url = await start(() => true, 'member-session-hash')
    const socket = new WebSocket(liveDial(url))
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.once('close', (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      ),
    )
    // What the member routes' removal hook does for each of the member's connections.
    const conns = [...(registry?.clientGateway.registry.values() ?? [])]
    expect(conns).toHaveLength(1)
    conns[0]?.endSignIn?.(SIGN_IN_ENDED_CLOSE.accessEnded)
    expect(await closed).toEqual(SIGN_IN_ENDED_CLOSE.accessEnded)
  })

  test.each([
    'revoked',
    'error',
  ] as const)('the heartbeat drops a provider socket when its session is %s', async (failure) => {
    const ticks: (() => void)[] = []
    let valid = true
    let checks = 0
    const url = await start(
      () => true,
      undefined,
      {
        setInterval(fn) {
          ticks.push(fn)
          return fn
        },
        clearInterval() {},
      },
      () => ({
        userId: firstAdminMemberId(),
        userRole: 'admin',
        maintain: async () => {
          checks++
          if (!valid && failure === 'error') throw new Error('provider unavailable')
          return valid
        },
      }),
    )
    const socket = new WebSocket(liveDial(url))
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
    )
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    ticks[0]?.()
    await until(() => checks === 1, 1_000)
    expect(socket.readyState).toBe(WebSocket.OPEN)
    await new Promise((resolve) => setTimeout(resolve, 20))
    valid = false
    ticks[0]?.()
    await until(() => socket.readyState === WebSocket.CLOSED, 1_000)
    // A revoked sign-in refreshes access and then rechecks the role, so the
    // revocation tick asks the provider twice; a failed provider check throws once.
    expect(checks).toBe(failure === 'revoked' ? 3 : 2)
    // POD-8449: an ended sign-in closes in words the app shows; a failed check only drops it.
    expect(await closed).toEqual(
      failure === 'revoked' ? SIGN_IN_ENDED_CLOSE.signedOut : { code: 1006, reason: '' },
    )
  })

  test('a stalled provider expires without blocking another socket maintenance pass', async () => {
    const ticks: (() => void)[] = []
    let now = 0
    let checks = 0
    const url = await start(
      () => true,
      undefined,
      {
        setInterval(fn) {
          ticks.push(fn)
          return fn
        },
        clearInterval() {},
      },
      () => ({
        userId: firstAdminMemberId(),
        userRole: 'admin',
        maintain: () => {
          checks++
          return new Promise<boolean>(() => {})
        },
      }),
      () => now,
    )
    const socket = new WebSocket(liveDial(url))
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    ticks[0]?.()
    await until(() => checks === 1, 1_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    now = 30_001
    ticks[0]?.()
    await until(() => socket.readyState === WebSocket.CLOSED, 1_000)
    expect(checks).toBe(1)
  })

  // POD-7288: a role change rescopes the live socket, and the heartbeat then holds the
  // socket to the role it holds now. Checked against the admitted role, every role change
  // closed the rescoped socket at the next heartbeat.
  test('a socket rescoped to a new role stays open across a heartbeat', async () => {
    const ticks: (() => void)[] = []
    let membershipRole: 'admin' | 'member' = 'admin'
    const checkedWith: string[] = []
    const url = await start(
      () => true,
      undefined,
      {
        setInterval(fn) {
          ticks.push(fn)
          return fn
        },
        clearInterval() {},
      },
      () => ({
        userId: firstAdminMemberId(),
        userRole: 'admin',
        maintain: async (current) => {
          checkedWith.push(current.role)
          return current.role === membershipRole
        },
      }),
    )
    const socket = new WebSocket(liveDial(url))
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    })
    if (!registry) throw new Error('missing test registry')
    const gateway = registry.clientGateway
    await until(() => [...gateway.registry.values()].length === 1, 1_000)
    const conn = [...gateway.registry.values()][0]
    if (!conn) throw new Error('the socket did not register')

    // The membership becomes `member`, and the change rescopes the socket.
    membershipRole = 'member'
    gateway.applyAccessChange({
      memberId: conn.principal.user,
      generation: (conn.authzGeneration ?? 0) + 1,
      reason: 'role',
      effect: 'rescoped',
      role: 'member',
    })
    expect(conn.principal.role).toBe('member')

    ticks[0]?.()
    await until(() => checkedWith.length === 1, 1_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(checkedWith).toEqual(['member'])
    expect(socket.readyState).toBe(WebSocket.OPEN)
    socket.close()
  })

  test('no gate configured keeps the client surface open (back-compat)', async () => {
    const url = await start(undefined as never)
    expect(await attempt(url)).toBe('open')
  })

  test('a loopback-bound backend accepts any Origin (proxy owns origin policy)', async () => {
    // The test server binds 127.0.0.1, so its Host is loopback — the same shape as a backend
    // behind tailscale/nginx/caddy. A foreign Origin must NOT be rejected here, or every
    // reverse-proxied client would break; SameSite=Lax on the cookie is the real CSWSH guard.
    // (Same-origin enforcement only applies when bound to a real network host — unit-tested in
    // wsServer.origin.test.ts.)
    const url = await start(() => true)
    expect(await attempt(url, { origin: 'https://evil.example' })).toBe('open')
    expect(await attempt(url)).toBe('open')
  })
  test('serves no saved data: a write reaches /feed only (POD-7769)', async () => {
    const url = await start(() => true)
    if (!registry || !store) throw new Error('missing test registry')
    await store.machines.upsertMachine({
      id: store.hostMachine!.id,
      name: 'Host',
      hostname: 'test',
      tokenHash: 'token',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: true, agentExecution: true },
    })
    await store.machines.setServiceAssignment(store.hostMachine!.id, {
      server: true,
      agentExecution: true,
    })
    await registry.gateway.attachDaemon(store.hostMachine!.id, () => {})
    const sessionId = (
      await registry.live.sessions.createSession({
        agentKind: 'shell',
        cwd: '/feed-only',
      })
    ).sessionId
    registry.live.sessions.flushBroadcasts()

    const client = await connectDeltaClient(url)
    await until(() => client.frames.some((raw) => JSON.parse(raw).type === 'welcome'))
    await nameSessionRow(registry, {
      sessionId,
      name: 'feed-only-renamed',
    })
    registry.live.sessions.flushBroadcasts()
    // Long enough for a publication the request socket must not carry to have arrived.
    await new Promise((resolve) => setTimeout(resolve, 200))

    const frames = client.frames.map((raw) => JSON.parse(raw) as ServerMessage)
    const welcome = frames.find((message) => message.type === 'welcome')
    expect(welcome).toBeDefined()
    expect(welcome).not.toHaveProperty('kindTokens')
    expect(frames.filter((message) => message.type.startsWith('feed'))).toEqual([])
    expect(frames.map((message) => message.type)).not.toContain('sessionsChanged')
    expect(frames.map((message) => message.type)).not.toContain('metadataDelta')
    client.ws.close()
  })
})

describe('the workspace binding of an upgrade (POD-7309)', () => {
  /** A server whose upgrades are bound by `bind`; answers its base URL. */
  async function startBound(
    bind: WsAuthOptions['bindWorkspace'],
    principalForClient?: WsAuthOptions['principalForClient'],
  ) {
    store = await openTestStore(':memory:')
    registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    handle = attachWebSockets(registryHosts(registry), {
      bindWorkspace: bind,
      ...(principalForClient ? { principalForClient } : {}),
      userForClient: () => firstAdminMemberId(),
      roleForClient: () => 'admin',
    })
    server = serveNative({
      port: 0,
      hostname: '127.0.0.1',
      websocket: handle.websocket,
      async fetch(request, nativeServer) {
        const result = await handle?.handleRequest(request, nativeServer)
        return result === null ? new Response('not found', { status: 404 }) : result
      },
    })
    return `127.0.0.1:${server.port}`
  }
  const PATHS = ['/client?cap=sync.http.v1', '/daemon', '/machine']

  test("refuses a socket bound to a workspace other than its registry's", async () => {
    const host = await startBound(async () => ({ workspaceId: testWorkspaceId('ws_elsewhere') }))
    for (const path of PATHS) {
      const response = await fetch(`http://${host}${path}`)
      expect(response.status, path).toBe(404)
      expect(await response.json(), path).toEqual({ error: 'workspace_not_found' })
      expect(await attempt(`ws://${host}${path}`), path).toBe('rejected')
    }
  })

  test("answers the edge's refusal before reading any credential", async () => {
    let credentialRead = false
    const host = await startBound(
      async () => ({ refused: { status: 400, body: { error: 'workspace_required' } } }),
      () => {
        credentialRead = true
        return undefined
      },
    )
    for (const path of PATHS) {
      const response = await fetch(`http://${host}${path}`, {
        headers: { cookie: 'session=whatever' },
      })
      expect(response.status, path).toBe(400)
      expect(await response.json(), path).toEqual({ error: 'workspace_required' })
    }
    expect(credentialRead).toBe(false)
  })

  test("opens a socket bound to its registry's own workspace", async () => {
    const host = await startBound(async () => ({
      workspaceId: registry?.sessionStore.workspaceId ?? testWorkspaceId('unopened'),
    }))
    expect(await attempt(`ws://${host}/client?cap=sync.http.v1`)).toBe('open')
  })
})

describe('the socket limits of one workspace (POD-8093)', () => {
  let hosts: ReturnType<typeof registryHosts>

  async function startLimited(limits: { clientSockets: number; daemonLinks: number }) {
    store = await openTestStore(':memory:')
    registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    hosts = registryHosts(registry)
    handle = attachWebSockets(
      hosts,
      {
        bindWorkspace: bindToRegistry(registry),
        authorizeClient: () => true,
        userForClient: () => firstAdminMemberId(),
        roleForClient: () => 'admin',
      },
      { limits },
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

  /** A socket and how it ended: its close code and reason, and whether it ever opened. */
  function dial(url: string, firstFrame?: unknown) {
    const ws = new WebSocket(liveDial(url))
    const frames: string[] = []
    ws.on('message', (raw) => frames.push(raw.toString()))
    const opened = new Promise<boolean>((resolve) => {
      ws.once('open', () => {
        if (firstFrame !== undefined) ws.send(JSON.stringify(firstFrame))
        resolve(true)
      })
      ws.once('error', () => resolve(false))
    })
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
    )
    return { ws, opened, closed, frames }
  }

  const clientsOf = () => {
    const id = registry?.sessionStore.workspaceId
    const sockets = id === undefined ? undefined : hosts.live.loaded(id)?.sockets
    if (!sockets) throw new Error('the workspace is not live')
    return sockets
  }

  test('a client socket past the limit is accepted and closed 4429; a freed place is taken again', async () => {
    const base = await startLimited({ clientSockets: 2, daemonLinks: 1 })
    const url = `${base}/client?cap=sync.http.v1`
    const first = dial(url)
    const second = dial(url)
    expect(await first.opened).toBe(true)
    expect(await second.opened).toBe(true)
    const deadline = Date.now() + 5_000
    while (clientsOf().clients.size < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(clientsOf().clients.size).toBe(2)
    const third = dial(url)
    expect(await third.opened).toBe(true)
    expect(await third.closed).toEqual({ code: 4429, reason: 'workspace_connection_limit' })
    expect(clientsOf().clients.size).toBe(2)
    expect(handle?.limitCloses()).toEqual({
      workspace_connection_limit: 1,
      workspace_machine_limit: 0,
      workspace_rate_limited: 0,
    })
    // One of the two leaves: the next socket is served.
    first.ws.close()
    await first.closed
    while (clientsOf().clients.size > 1 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    const fourth = dial(url)
    expect(await fourth.opened).toBe(true)
    while (clientsOf().clients.size < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(clientsOf().clients.size).toBe(2)
    second.ws.close()
    fourth.ws.close()
    await Promise.all([second.closed, fourth.closed])
  })

  test('a daemon link past the limit is closed 4430 after its first frame, never wired', async () => {
    const base = await startLimited({ clientSockets: 2, daemonLinks: 1 })
    // The workspace's one daemon link, already open.
    const standIn = { terminate() {}, close() {} } as never
    clientsOf().daemons.add(standIn)
    try {
      await store!.machines.upsertMachine({
        id: 'limited-machine',
        name: 'box',
        hostname: 'box',
        tokenHash: createHash('sha256').update('limited-token').digest('hex'),
        ownerUserId: firstAdminMemberId(),
      })
      const daemon = dial(`${base}/daemon`, {
        type: 'peerHello',
        credential: {
          kind: 'machineToken',
          machineHint: 'limited-machine',
          token: 'limited-token',
        },
      })
      expect(await daemon.opened).toBe(true)
      expect(await daemon.closed).toEqual({ code: 4430, reason: 'workspace_machine_limit' })
      expect(daemon.frames).toEqual([])
      expect(clientsOf().daemons.size).toBe(1)
      expect(handle?.limitCloses().workspace_machine_limit).toBe(1)
    } finally {
      clientsOf().daemons.delete(standIn)
    }
  })

  test('no limits: a process serves as many sockets as it is asked for', async () => {
    store = await openTestStore(':memory:')
    registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    hosts = registryHosts(registry)
    handle = attachWebSockets(hosts, {
      bindWorkspace: bindToRegistry(registry),
      authorizeClient: () => true,
      userForClient: () => firstAdminMemberId(),
      roleForClient: () => 'admin',
    })
    server = serveNative({
      port: 0,
      hostname: '127.0.0.1',
      websocket: handle.websocket,
      async fetch(request, nativeServer) {
        const result = await handle?.handleRequest(request, nativeServer)
        return result === null ? new Response('not found', { status: 404 }) : result
      },
    })
    const url = `ws://127.0.0.1:${server.port}/client?cap=sync.http.v1`
    const sockets = Array.from({ length: 5 }, () => dial(url))
    expect(await Promise.all(sockets.map((socket) => socket.opened))).toEqual(Array(5).fill(true))
    const deadline = Date.now() + 5_000
    while (clientsOf().clients.size < 5 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(clientsOf().clients.size).toBe(5)
    for (const socket of sockets) socket.ws.close()
    await Promise.all(sockets.map((socket) => socket.closed))
  })
})
