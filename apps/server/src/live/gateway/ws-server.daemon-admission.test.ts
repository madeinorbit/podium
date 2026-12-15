import { createHash } from 'node:crypto'
import { asMachineId, firstAdminMemberId } from '@podium/model'
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeServerWebSocket } from '../../gateway/native-socket'
import { SessionRegistry } from '../relay'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { bindToRegistry, registryHosts } from '../../test-support/ws-binding'
import { attachWebSockets, type WsHandle } from './ws-server'

const MACHINE = asMachineId('admission-machine')
const TOKEN = 'admission-token'
const hello = (credential: unknown) =>
  JSON.stringify({
    type: 'peerHello',
    v: DAEMON_WIRE_VERSION,
    peerRole: 'machine',
    caps: [],
    credential,
    claims: { machineId: MACHINE, hostname: 'box' },
  })

type SocketData = WsHandle['websocket']['data']
let store: SessionStore | undefined
let registry: SessionRegistry | undefined
let handle: WsHandle | undefined

afterEach(async () => {
  await handle?.close()
  await registry?.dispose()
  await store?.close()
  handle = registry = store = undefined
})

async function start() {
  store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: MACHINE,
    name: 'box',
    hostname: 'box',
    tokenHash: createHash('sha256').update(TOKEN).digest('hex'),
    ownerUserId: firstAdminMemberId(),
  })
  registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const hosts = registryHosts(registry)
  const liveAcquire = vi.spyOn(hosts.live, 'acquire')
  const refusal = vi.fn()
  handle = attachWebSockets(hosts, { bindWorkspace: bindToRegistry(registry) }, {
    timers: { setInterval: () => 0, clearInterval: () => {} },
    limits: { clientSockets: 2, daemonLinks: 2 },
    admission: { record: refusal },
  })
  const ws = handle
  const daemons = hosts.live.loaded(store.workspaceId)!.sockets.daemons
  const sockets: NativeServerWebSocket<SocketData>[] = []
  async function dial(path: string) {
    const sent: Record<string, unknown>[] = []
    let data: SocketData | undefined
    const result = await ws.handleRequest(new Request(`https://podium.example${path}`), {
      port: 0,
      stop() {},
      upgrade(_request, options) {
        data = options.data
        return true
      },
    })
    expect(result).toBeUndefined()
    if (!data) throw new Error('socket was not upgraded')
    const native: NativeServerWebSocket<SocketData> = {
      data,
      readyState: 1,
      getBufferedAmount: () => 0,
      sendText(raw) { sent.push(JSON.parse(raw)); return raw.length },
      sendBinary: () => 1,
      ping: () => 1,
      close: vi.fn((code, reason) => ws.websocket.close(native, code, reason)),
      terminate: vi.fn(() => ws.websocket.close(native, 1006, 'terminated')),
    }
    sockets.push(native)
    ws.websocket.open(native)
    return { native, sent, send: (raw: string) => ws.websocket.message(native, raw) }
  }
  return { dial, daemons, liveAcquire, refusal }
}

describe('daemon socket admission', () => {
  it.each(['/daemon', '/machine'])(
    '%s refuses unknown credentials without consuming authenticated machine links',
    async (path) => {
      const { dial, daemons, liveAcquire, refusal } = await start()
      const attackers = []
      for (let i = 0; i < 2; i++) {
        const link = await dial(path)
        link.send(hello({ kind: 'unknown' }))
        attackers.push(link)
        await vi.waitFor(() =>
          expect(link.native.data.closed || link.native.data.admission === undefined).toBe(true),
        )
      }
      const valid = await dial(path)
      valid.send(hello({ kind: 'machineToken', machineHint: MACHINE, token: TOKEN }))
      await vi.waitFor(() =>
        expect(valid.native.data.closed || valid.sent.some((f) => f.type === 'peerHelloOk')).toBe(true),
      )
      expect(valid.native.close).not.toHaveBeenCalled()
      expect(valid.sent).toContainEqual(expect.objectContaining({ type: 'peerHelloOk' }))
      for (const link of attackers)
        expect(link.native.close).toHaveBeenCalledWith(1008, 'handshake refused')
      expect(refusal).toHaveBeenCalledTimes(2)
      expect(liveAcquire).toHaveBeenCalledTimes(1)
      expect(daemons.size).toBe(1)
      valid.native.close()
    },
  )
})
