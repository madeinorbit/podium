import { CLIENT_WIRE_VERSION, DAEMON_WIRE_VERSION } from '@podium/protocol'
/**
 * THE I/O-COMPLETION SEAM FEEDS ITS COST BUCKET (§6.1).
 *
 * The label-to-bucket routing is pinned in `@podium/runtime`'s task-attribution
 * tests. What those cannot see is whether THIS seam still emits a label that
 * routes: `ws.message.${kind}` is built here, and renaming it — or dropping the
 * `measureTask` wrapper in a refactor of the native handler — would leave the
 * `ws.client` and `ws.daemon` buckets silently empty while every test still
 * passed and coverage quietly fell. So this drives one real inbound frame
 * through the handler the Bun server is actually given, and reads the bucket.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { noUpgradeExpected } from '../test-support/ws-binding'
import {
  ACCEPT_PLAIN_DAEMON_LINKS,
  daemonLinkFactsOf,
  PLAIN_DAEMON_LINK_REFUSAL,
} from './daemon-link-kind'

/** A heartbeat that never fires: this test is about one frame, not liveness. */
const SILENT_TIMERS = { setInterval: () => 0, clearInterval: () => {} }

/**
 * The process's two hosts (POD-8102), with no workspace loaded: an upgrade holds the bound
 * workspace's data composition (whose settings name no trusted network) and its live one,
 * and close() walks the loaded live compositions, of which there are none.
 */
function socketHosts(): Parameters<typeof import('../live/gateway/ws-server').attachWebSockets>[0] {
  const hold = {
    workspace: {
      store: { settings: { getSettings: async () => ({ daemonLink: { trustedNetworks: [] } }) } },
    },
    release: () => {},
  }
  return {
    data: { acquire: async () => hold },
    live: {
      acquire: async () => hold,
      loaded: () => undefined,
      loadedIds: () => [],
      permanent: () => false,
    },
  } as never
}

/**
 * The native handler under a STATED level.
 *
 * `measureTask` reads the level at IMPORT and a test run resolves `off`
 * (POD-3827), so the level is stated and both modules re-imported — the gateway
 * for the seam, `loop-accounting` because `vi.resetModules` gives the fresh graph
 * its own bucket registry and a spy put into the old one is never called.
 */
async function handlerWithBuckets(): Promise<{
  message: (native: unknown, frame: string) => void
  buckets: string[]
}> {
  process.env.PODIUM_LOOP_PROFILE = 'attribution'
  vi.resetModules()
  const accounting = await import('@podium/runtime/loop-accounting')
  const { attachWebSockets } = await import('../live/gateway/ws-server')
  const buckets: string[] = []
  accounting.addLoopAccounting({ attribute: (bucket) => buckets.push(bucket) })
  const handle = attachWebSockets(
    socketHosts(),
    { bindWorkspace: noUpgradeExpected },
    {
      timers: SILENT_TIMERS,
    },
  )
  return {
    message: (native, frame) =>
      (handle.websocket.message as (n: unknown, f: string) => void)(native, frame),
    buckets,
  }
}

/** The shape the native handler reads off a socket: its plane and its emitter. */
const socketOf = (kind: string | undefined, seen: string[]) => ({
  data: {
    kind,
    socket: {
      takePressureFrame: () => false,
      emit: (_event: string, frame: string) => seen.push(frame),
    },
  },
})

describe('native message attribution', () => {
  let prior: string | undefined
  beforeEach(() => {
    prior = process.env.PODIUM_LOOP_PROFILE
  })
  afterEach(() => {
    if (prior === undefined) delete process.env.PODIUM_LOOP_PROFILE
    else process.env.PODIUM_LOOP_PROFILE = prior
    vi.resetModules()
  })

  it('bills a client frame to ws.client and still delivers it', async () => {
    const { message, buckets } = await handlerWithBuckets()
    const delivered: string[] = []
    message(socketOf('client', delivered), '{"type":"hello"}')
    expect(buckets).toEqual(['ws.client'])
    expect(delivered).toEqual(['{"type":"hello"}'])
  })

  it('bills a daemon frame and a machine frame to the one ws.daemon bucket', async () => {
    const { message, buckets } = await handlerWithBuckets()
    const delivered: string[] = []
    message(socketOf('daemon', delivered), 'daemon-frame')
    message(socketOf('machine', delivered), 'machine-frame')
    // One bucket for both planes on purpose: they are the same traffic shape to
    // the loop, and splitting them would answer a question nobody asked while
    // making the records of two deployments incomparable.
    expect(buckets).toEqual(['ws.daemon', 'ws.daemon'])
    expect(delivered).toEqual(['daemon-frame', 'machine-frame'])
  })

  it('bills a frame whose plane it cannot read to NO bucket', async () => {
    const { message, buckets } = await handlerWithBuckets()
    const delivered: string[] = []
    message(socketOf(undefined, delivered), 'mystery')
    // `ws.message.unknown` is recorded under its own name but billed nowhere: a
    // default bucket here would report the FALLBACK as measured plane traffic.
    expect(buckets).toEqual([])
    expect(delivered).toEqual(['mystery'])
  })
})

describe('HTTP sync capability cutover', () => {
  it('refuses cap-less client attaches with 426 and accepts the upgraded client', async () => {
    const { attachWebSockets } = await import('../live/gateway/ws-server')
    // The upgrade is bound to the registry's workspace before anything else.
    const handle = attachWebSockets(
      socketHosts(),
      { bindWorkspace: async () => ({ workspaceId: SELF_HOSTED_WORKSPACE_ID }) },
      {
        timers: SILENT_TIMERS,
      },
    )
    const upgrade = vi.fn((_request: Request, _options: { data: { outdated?: unknown } }) => true)
    const server = { upgrade, port: 0, stop() {} }
    try {
      for (const query of ['', `?v=${CLIENT_WIRE_VERSION}&cap=other`]) {
        const response = await handle.handleRequest(
          new Request(`http://localhost/client${query}`),
          server,
        )
        expect(response?.status).toBe(426)
      }
      expect(upgrade).not.toHaveBeenCalled()
      // A build below the floor is upgraded only to be told so (POD-7841),
      // with or without the capability: it never becomes a client.
      for (const query of ['?v=2', '?v=3', '?v=3&cap=sync.http.v1']) {
        expect(
          await handle.handleRequest(new Request(`http://localhost/client${query}`), server),
        ).toBeUndefined()
        expect(upgrade.mock.lastCall?.[1].data.outdated).toMatchObject({
          type: 'peerHelloRejected',
          reason: 'unsupported-version',
        })
      }
      upgrade.mockClear()
      expect(
        await handle.handleRequest(
          new Request(`http://localhost/client?v=${CLIENT_WIRE_VERSION}&cap=sync.http.v1`),
          server,
        ),
      ).toBeUndefined()
      expect(upgrade).toHaveBeenCalledTimes(1)
      for (const path of [
        `/daemon?v=${DAEMON_WIRE_VERSION}`,
        `/machine?v=${DAEMON_WIRE_VERSION}`,
      ]) {
        expect(
          await handle.handleRequest(new Request(`http://localhost${path}`), server),
        ).toBeUndefined()
      }
      expect(upgrade).toHaveBeenCalledTimes(3)
    } finally {
      await handle.close()
    }
  })
})

it('keeps self-hosted URL admission open to both wire-3 and wire-4 daemons', async () => {
  const { attachWebSockets } = await import('../live/gateway/ws-server')
  const bindWorkspace = vi.fn(async () => ({ workspaceId: SELF_HOSTED_WORKSPACE_ID }))
  const handle = attachWebSockets(
    socketHosts(),
    { bindWorkspace },
    { timers: SILENT_TIMERS, mode: 'self-hosted' },
  )
  const upgrade = vi.fn(() => true)
  try {
    for (const path of [
      '/daemon?v=3',
      '/machine?v=3',
      '/daemon?v=4&vmin=3',
      '/machine?v=4&vmin=3',
    ]) {
      expect(
        await handle.handleRequest(new Request(`https://podium.example${path}`), {
          upgrade,
          port: 0,
          stop() {},
        }),
      ).toBeUndefined()
    }
    expect(upgrade).toHaveBeenCalledTimes(4)
  } finally {
    await handle.close()
  }
})

it('tells wire-3 and wire-4 hosted daemons to update before binding or upgrading', async () => {
  const { attachWebSockets } = await import('../live/gateway/ws-server')
  const bindWorkspace = vi.fn(async () => ({ workspaceId: SELF_HOSTED_WORKSPACE_ID }))
  const handle = attachWebSockets(
    socketHosts(),
    { bindWorkspace },
    {
      timers: SILENT_TIMERS,
      mode: 'hosted',
      daemonInstallerUrl: 'https://podium.example/updates/daemon/install.sh',
    },
  )
  const upgrade = vi.fn(() => true)
  try {
    for (const path of ['/daemon?v=3', '/machine?v=3&vmin=1', '/daemon?v=4&vmin=3']) {
      const response = await handle.handleRequest(new Request(`https://podium.example${path}`), {
        upgrade,
        port: 0,
        stop() {},
      })
      expect(response?.status).toBe(426)
      expect(await response?.text()).toContain('Upgrade Required')
      expect(response?.headers.get('link')).toContain(
        'https://podium.example/updates/daemon/install.sh',
      )
    }
    expect(bindWorkspace).not.toHaveBeenCalled()
    expect(upgrade).not.toHaveBeenCalled()
  } finally {
    await handle.close()
  }
})

describe('a daemon on a plain link from another computer', () => {
  async function upgradeFrom(peer: string, accept: boolean | undefined, path = '/daemon') {
    const { attachWebSockets } = await import('../live/gateway/ws-server')
    const handle = attachWebSockets(
      socketHosts(),
      { bindWorkspace: async () => ({ workspaceId: SELF_HOSTED_WORKSPACE_ID }) },
      {
        timers: SILENT_TIMERS,
        daemonLink: (request) => daemonLinkFactsOf(request, peer, 0),
        ...(accept === undefined ? {} : { acceptPlainDaemonLinks: accept }),
      },
    )
    const upgrade = vi.fn((_request: Request, _options: { data: unknown }) => true)
    try {
      const response = await handle.handleRequest(new Request(`http://podium.example${path}`), {
        upgrade,
        port: 0,
        stop() {},
      } as never)
      return { response, upgrade }
    } finally {
      await handle.close()
    }
  }

  it('is accepted until the removal date, and its link travels with the socket', async () => {
    expect(ACCEPT_PLAIN_DAEMON_LINKS).toBe(true)
    const { response, upgrade } = await upgradeFrom('192.168.7.20', undefined)
    expect(response).toBeUndefined()
    expect(upgrade.mock.calls[0]?.[1].data).toMatchObject({
      kind: 'daemon',
      link: { clientAddress: '192.168.7.20', hasProxyHeaders: false },
    })
  })

  it.each([
    '/daemon',
    '/machine',
  ])('with the switch flipped, %s is refused at connect with the message', async (path) => {
    const { response, upgrade } = await upgradeFrom('192.168.7.20', false, path)
    expect(response?.status).toBe(403)
    expect(await response?.text()).toBe(PLAIN_DAEMON_LINK_REFUSAL)
    expect(PLAIN_DAEMON_LINK_REFUSAL).toContain('wss')
    expect(PLAIN_DAEMON_LINK_REFUSAL).toContain('Trusted networks')
    expect(upgrade).not.toHaveBeenCalled()
  })

  it('with the switch flipped, a daemon on this computer still connects', async () => {
    const { response, upgrade } = await upgradeFrom('127.0.0.1', false)
    expect(response).toBeUndefined()
    expect(upgrade).toHaveBeenCalledTimes(1)
  })
})
