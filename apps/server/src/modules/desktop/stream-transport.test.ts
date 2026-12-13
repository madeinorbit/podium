import { asMachineId, asSessionId } from '@podium/model'
import type { DesktopAction } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewaySocket } from '../../gateway/ws-send'
import { attachWebSockets } from '../../live/gateway/ws-server'
import { testWorkspaceId } from '../../test-support/workspace-binding'
import { registryHosts } from '../../test-support/ws-binding'
import { DesktopService } from './service'
import { type DesktopStreamSocket, DesktopStreamTransport } from './stream-transport'

const SESSION = asSessionId('stream-session')
const MACHINE = asMachineId('stream-machine')
const ownerRequest = () =>
  new Request('https://podium.test/desktop-stream/session/stream-session/api/websockets')
const transports: DesktopStreamTransport[] = []
afterEach(() => {
  for (const transport of transports.splice(0)) transport.dispose()
  vi.useRealTimers()
})

function fixture(responseStatus = 200) {
  let allowed = true
  let signedIn = true
  let marked = true
  let running = true
  let cookies = true
  let machine = MACHINE
  const actions: DesktopAction[] = []
  const service = new DesktopService({
    enabled: () => true,
    isConcertmaster: async () => marked,
    live: async (id) => (running ? { sessionId: id, machineId: machine } : undefined),
    picture: async () => undefined,
    act: async (_machineId, { action }) => {
      actions.push(action)
      return {
        status: 'answered',
        answer: {
          ok: true,
          desktop: { state: 'live' },
          ...(action.kind === 'stream-http'
            ? {
                stream: {
                  status: responseStatus,
                  contentType: 'text/javascript',
                  body: Buffer.from('/* video */').toString('base64'),
                },
              }
            : {}),
        },
      }
    },
  })
  const transport = new DesktopStreamTransport({
    service,
    access: async () =>
      cookies
        ? {
            mayDrive: async () => allowed,
            maintain: async () => signedIn,
            credentialId: 'device-1',
          }
        : undefined,
  })
  transports.push(transport)
  return {
    service,
    transport,
    actions,
    loseBrowserCookie: () => {
      cookies = false
    },
    move: () => {
      machine = asMachineId('another-machine')
    },
    deny: () => {
      allowed = false
    },
    signOut: () => {
      signedIn = false
    },
    unmark: () => {
      marked = false
    },
    stop: () => {
      running = false
    },
  }
}

function socket() {
  const listeners = new Map<string, ((value?: string | Buffer) => void)[]>()
  const sent: (string | Buffer)[] = []
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    ping() {},
    send(value: string) {
      sent.push(value)
      return value.length
    },
    sendBinary(value: Uint8Array) {
      sent.push(Buffer.from(value))
      return value.byteLength
    },
    terminate: vi.fn(),
    on(name: string, callback: (value?: string | Buffer) => void) {
      const current = listeners.get(name) ?? []
      current.push(callback)
      listeners.set(name, current)
      return this
    },
  } as unknown as GatewaySocket
  return {
    ws,
    sent,
    emit: (name: string, value?: string | Buffer) => {
      for (const callback of listeners.get(name) ?? []) callback(value)
    },
  }
}

async function view(f: ReturnType<typeof fixture>) {
  const path = `/desktop-stream/session/${SESSION}/`
  const result = await f.transport.http(new Request(`https://podium.test${path}`), path)
  expect(result.status).toBe(307)
  return new URL(result.headers.get('location') ?? '', 'https://podium.test')
}

async function open(f: ReturnType<typeof fixture>) {
  const browser = socket()
  const url = await view(f)
  url.pathname += 'api/websockets'
  const upgrade = (await f.transport.upgrade(
    new Request(url, { headers: { origin: 'null' } }),
    url.pathname,
  )) as DesktopStreamSocket
  upgrade.open(browser.ws)
  await vi.waitFor(() =>
    expect(f.actions.some((action) => action.kind === 'stream-connect')).toBe(true),
  )
  const action = f.actions.find((action) => action.kind === 'stream-connect')
  if (!action || action.kind !== 'stream-connect')
    throw new Error('No machine attachment requested')
  const attach = new Request('https://podium.test/desktop-stream/attach', {
    headers: { authorization: `Bearer ${action.ticket}` },
  })
  return { browser, upgrade, attach }
}

describe('sandbox desktop media transport', () => {
  it('serves an authenticated empty-body reconnect probe without a Response body error', async () => {
    const f = fixture(204)
    const url = await view(f)
    const response = await f.transport.http(new Request(url), url.pathname + 'api/websockets')
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
  })
  it('leaves normal iframe asset requests on HTTP, outside the upgrade path', async () => {
    const f = fixture()
    const workspaceId = testWorkspaceId('desktop-stream-workspace')
    const handle = attachWebSockets(
      registryHosts({ sessionStore: { workspaceId } }),
      { bindWorkspace: async () => ({ workspaceId }) },
      { desktopStreamsOf: () => f.transport },
    )
    try {
      expect(
        await handle.handleRequest(
          new Request(`https://podium.test/desktop-stream/session/${SESSION}/selkies-core.js`),
          {
            port: 0,
            upgrade: () => false,
            stop() {},
          },
        ),
      ).toBeNull()
    } finally {
      await handle.close()
    }
  })
  it('accepts an opaque socket only with a valid scoped grant in its bound workspace', async () => {
    const f = fixture()
    const workspaceId = testWorkspaceId('desktop-stream-origin')
    const handle = attachWebSockets(
      registryHosts({ sessionStore: { workspaceId } }),
      { bindWorkspace: async () => ({ workspaceId }) },
      { desktopStreamsOf: () => f.transport },
    )
    const server = { port: 0, upgrade: vi.fn(() => true), stop() {} }
    const request = (path: string, origin: string) =>
      new Request(`https://podium.test${path}`, {
        headers: { origin, upgrade: 'websocket', host: 'podium.test' },
      })
    try {
      const url = await view(f)
      const path = url.pathname + 'api/websockets'
      expect(
        (
          await handle.handleRequest(
            request(`/desktop-stream/session/${SESSION}/api/websockets`, 'null'),
            server,
          )
        )?.status,
      ).toBe(403)
      expect(
        (await handle.handleRequest(request(path, 'https://other.test'), server))?.status,
      ).toBe(403)
      expect(
        (
          await handle.handleRequest(
            request(path.replace(/view\/[^/]+/, 'view/' + 'a'.repeat(43)), 'null'),
            server,
          )
        )?.status,
      ).toBe(401)
      expect(await handle.handleRequest(request(path, 'null'), server)).toBeUndefined()
      expect(server.upgrade).toHaveBeenCalledOnce()
    } finally {
      await handle.close()
    }
  })

  it('serves allowed assets only after the session-person gate, with no shared cache', async () => {
    const f = fixture()
    const url = await view(f)
    const asset = await f.transport.http(new Request(url), url.pathname + 'selkies-core.js')
    expect(await asset.text()).toBe('/* video */')
    expect(asset.headers.get('cache-control')).toContain('no-store')
    expect((await f.transport.http(new Request(url), url.pathname + 'api/tokens')).status).toBe(404)
    expect((await f.transport.http(new Request(url), url.pathname + '../secrets.js')).status).toBe(
      404,
    )
    f.deny()
    expect(
      (await f.transport.http(new Request(url), url.pathname + 'selkies-core.js')).status,
    ).toBe(401)
    expect(f.actions).toHaveLength(1)
  })

  it('requires live membership and ownership when issuing a stream', async () => {
    const f = fixture()
    f.deny()
    expect(
      (await f.transport.http(ownerRequest(), `/desktop-stream/session/${SESSION}/`)).status,
    ).toBe(404)
    expect(f.actions).toHaveLength(0)
  })

  it('keeps the decoder opaque and uses only its scoped grant after bootstrap', async () => {
    const f = fixture()
    const url = await view(f)
    f.loseBrowserCookie()
    const response = await f.transport.http(
      new Request(url, { headers: { origin: 'null' } }),
      url.pathname,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts;')
    expect(response.headers.get('content-security-policy')).not.toContain('allow-same-origin')
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(
      (await f.transport.http(ownerRequest(), `/desktop-stream/session/${SESSION}/`)).status,
    ).toBe(401)
    expect(
      (await f.transport.http(new Request(url), url.pathname.replace(SESSION, 'other-session')))
        .status,
    ).toBe(401)
  })

  it('expires an unused decoder grant instead of creating a durable viewing credential', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const url = await view(f)
    await vi.advanceTimersByTimeAsync(60_001)
    expect((await f.transport.http(new Request(url), url.pathname)).status).toBe(401)
  })

  it('keeps internal transport operations inaccessible to agents and person commands', async () => {
    const f = fixture()
    const action = { kind: 'stream-http' as const, path: '/' }
    await expect(f.service.agent(SESSION, action)).rejects.toThrow()
    await expect(f.service.person(SESSION, action, async () => true)).rejects.toThrow()
    expect(f.actions).toHaveLength(0)
  })

  it('pairs one machine ticket once and carries binary video outside the topic socket', async () => {
    const f = fixture()
    const { browser, attach } = await open(f)
    browser.emit('message', 'hello')
    const machine = socket()
    const upgrade = (await f.transport.upgrade(
      attach,
      '/desktop-stream/attach',
    )) as DesktopStreamSocket
    upgrade.open(machine.ws)
    expect(machine.sent).toEqual(['hello'])
    machine.emit('message', Buffer.from([1, 2, 3]))
    expect(browser.sent).toEqual([Buffer.from([1, 2, 3])])
    expect(((await f.transport.upgrade(attach, '/desktop-stream/attach')) as Response).status).toBe(
      401,
    )
    browser.emit('close')
    expect(machine.ws.terminate).toHaveBeenCalled()
  })

  it.each([
    'signOut',
    'unmark',
    'stop',
    'deny',
    'move',
  ] as const)('ends authority when %s changes', async (change) => {
    const f = fixture()
    const { upgrade, attach } = await open(f)
    f[change]()
    expect(await upgrade.maintain()).toBe(false)
    expect(((await f.transport.upgrade(attach, '/desktop-stream/attach')) as Response).status).toBe(
      401,
    )
  })

  it('closes both peers under pressure and bounds pre-attachment input', async () => {
    const f = fixture()
    const { browser, attach } = await open(f)
    const machine = socket()
    const upgrade = (await f.transport.upgrade(
      attach,
      '/desktop-stream/attach',
    )) as DesktopStreamSocket
    upgrade.open(machine.ws)
    browser.ws.bufferedAmount = 3 * 1024 * 1024
    machine.emit('message', Buffer.alloc(100))
    expect(browser.ws.terminate).toHaveBeenCalled()
    expect(machine.ws.terminate).toHaveBeenCalled()
    const second = await open(f)
    second.browser.emit('message', Buffer.alloc(65 * 1024))
    expect(second.browser.ws.terminate).toHaveBeenCalled()
  })
})
