/**
 * A MACHINE LINK TO A SUSPENDED WORKSPACE (POD-8491; ws-server.ts, gateway/suspended-machine-
 * proof.ts), on a real Bun server: the upgrade is admitted with nothing held, the machine is
 * challenged, and once proven it is closed with the workspace's state (4451, or 4410). The socket
 * reads the hello and its proof and nothing more, holds a separate pending reservation,
 * and acquires no composition. The proof itself (signature, one row, no write) is
 * `gateway/suspended-machine-proof.test.ts`'s; the whole path in every role is
 * `workspace-suspension.core-process.bun.test.ts`'s.
 */
import { asMachineId, asWorkspaceId } from '@podium/model'
import {
  DAEMON_WIRE_VERSION,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import { afterEach, describe, expect, test } from 'vitest'
import { WebSocket } from 'ws'
import type { MachineAuthenticator } from './gateway/machine-directory'
import { MAX_PENDING_DAEMONS_PER_WORKSPACE } from './gateway/pending-daemon-admissions'
import {
  attachWebSockets,
  type NativeServer,
  type SocketHosts,
  serveNative,
  type WsHandle,
} from './live/gateway/ws-server'
import { liveDial } from './test-support/live-dial'
import { HostRefusal } from './workspace-host'

const WORKSPACE = asWorkspaceId('ws_suspended_link')
const MACHINE = asMachineId('suspended-link-machine')

let server: Pick<NativeServer<never>, 'port' | 'stop'> | undefined
let handle: WsHandle | undefined

afterEach(async () => {
  await handle?.close()
  void server?.stop(true)
  server = handle = undefined
})

/** Hosts that load nothing, counting every ask. */
function emptyHosts(asked: string[]): SocketHosts {
  const refuse = async (id: Parameters<SocketHosts['data']['acquire']>[0]) => {
    asked.push(id)
    throw new HostRefusal('workspace_suspended', id)
  }
  return {
    data: { acquire: refuse },
    live: {
      acquire: refuse,
      loaded: () => undefined,
      loadedIds: () => [],
      permanent: () => false,
    },
  }
}

/** An authenticator that proves `MACHINE` alone; it never checks a signature (that is the store's). */
const proves: MachineAuthenticator = {
  installationId: 'installation-a',
  async authenticateDaemon(frame) {
    return frame.type === 'hello' && frame.machineId === MACHINE
      ? { ok: true, machineId: frame.machineId, name: 'box' }
      : { ok: false, reason: 'unknown machine — re-pair' }
  },
}

function start(
  close: { code: number; reason: string },
  options: { limits?: { clientSockets: number; daemonLinks: number }; asked?: string[] } = {},
) {
  handle = attachWebSockets(
    emptyHosts(options.asked ?? []),
    {
      bindWorkspace: async () => ({ workspaceId: WORKSPACE, suspended: close }),
      authorizeClient: () => true,
    },
    {
      suspendedMachines: () => proves,
      ...(options.limits ? { limits: options.limits } : {}),
    },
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

const hello = (credential: unknown) => ({
  type: 'peerHello',
  v: DAEMON_WIRE_VERSION,
  peerRole: 'machine',
  caps: [],
  credential,
  claims: { machineId: MACHINE, hostname: 'box' },
})

/** A socket, the frames it got, and how it ended. */
function dial(url: string) {
  const ws = new WebSocket(liveDial(url))
  const frames: Record<string, unknown>[] = []
  const waiting: (() => void)[] = []
  ws.on('message', (raw) => {
    frames.push(JSON.parse(raw.toString()) as Record<string, unknown>)
    for (const wake of waiting.splice(0)) wake()
  })
  const opened = new Promise<boolean>((resolve) => {
    ws.once('open', () => resolve(true))
    ws.once('error', () => resolve(false))
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  )
  const frame = async () => {
    if (frames.length === 0) await new Promise<void>((resolve) => waiting.push(resolve))
    return frames.shift() as Record<string, unknown>
  }
  return { ws, opened, closed, frame, send: (message: unknown) => ws.send(JSON.stringify(message)) }
}

/** The challenge, then the proof that answers it (its signature is not checked here). */
async function prove(link: ReturnType<typeof dial>, machineHint: string = MACHINE) {
  expect(await link.opened).toBe(true)
  link.send(hello({ kind: 'machineKey', machineHint }))
  const challenge = await link.frame()
  expect(challenge.type).toBe('machineChallenge')
  link.send(
    hello({
      kind: 'machineKey',
      machineHint,
      proof: {
        nonce: challenge.nonce,
        installationId: challenge.installationId,
        connectionId: challenge.connectionId,
        signature: 'not-checked-here',
      },
    }),
  )
}

describe('a machine link to a suspended workspace (POD-8491)', () => {
  test('a proven machine is closed with 4451, a deleted workspace’s with 4410; nothing is held', async () => {
    for (const close of [WORKSPACE_SUSPENDED_CLOSE, WORKSPACE_DELETED_CLOSE]) {
      const asked: string[] = []
      const base = start(close, { asked })
      for (const path of ['/daemon', '/machine']) {
        const link = dial(`${base}${path}`)
        await prove(link)
        expect(await link.closed, path).toEqual({ code: close.code, reason: close.reason })
      }
      expect(asked).toEqual([])
      await handle?.close()
      void server?.stop(true)
    }
  })

  test('a machine it cannot prove is refused as an unknown machine, never told the state', async () => {
    const base = start(WORKSPACE_SUSPENDED_CLOSE)
    const link = dial(`${base}/daemon`)
    await prove(link, 'another-machine')
    expect(await link.frame()).toMatchObject({ type: 'peerHelloRejected', reason: 'auth-failed' })
    expect(await link.closed).toEqual({ code: 1008, reason: 'handshake refused' })
  })

  test('reads the hello and its proof, and nothing more', async () => {
    const base = start(WORKSPACE_SUSPENDED_CLOSE)
    const link = dial(`${base}/daemon`)
    expect(await link.opened).toBe(true)
    // An ignored handshake is terminal, even for a suspended workspace.
    link.send({ type: 'ping' })
    expect(await link.closed).toEqual({ code: 1008, reason: 'handshake refused' })
  })

  test('its proving links use pending capacity and leave authenticated machine slots free', async () => {
    const base = start(WORKSPACE_SUSPENDED_CLOSE, { limits: { clientSockets: 2, daemonLinks: 1 } })
    const links = []
    for (let i = 0; i < MAX_PENDING_DAEMONS_PER_WORKSPACE; i++) {
      const link = dial(`${base}/daemon`)
      expect(await link.opened).toBe(true)
      links.push(link)
    }
    const overflow = dial(`${base}/machine`)
    expect(await overflow.opened).toBe(false)
    expect(handle?.limitCloses().workspace_machine_limit).toBe(0)
    links[0]!.ws.close()
    await links[0]!.closed
    const proven = dial(`${base}/machine`)
    await prove(proven)
    expect(await proven.closed).toEqual({
      code: WORKSPACE_SUSPENDED_CLOSE.code,
      reason: WORKSPACE_SUSPENDED_CLOSE.reason,
    })
    for (const link of links.slice(1)) link.ws.close()
    await Promise.all(links.slice(1).map((link) => link.closed))
  })
})
