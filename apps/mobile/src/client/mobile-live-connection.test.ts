import { cookieCredentials } from '@podium/client-core/accounts'
import {
  observeLiveConnection,
  WORKSPACE_CONNECTION_LIMIT_COPY,
  workspaceCloseOf,
} from '@podium/client-core/live-connection'
import { SocketHub, type WebSocketLike } from '@podium/client-core/socket-transport'
import { CLIENT_WIRE_VERSION, wireSchemaDigest } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { mobileVersionObservers } from './mobile-live-connection'

it.each([
  [4429, 'connection-limit', 30_000],
  [4503, 'redial-now', 500],
] as const)('phone maps workspace close %s through its shared live connection', (code, reason, retryMs) => {
  vi.useFakeTimers()
  const sockets: WebSocketLike[] = []
  const hub = new SocketHub({
    url: 'wss://podium.test/client',
    makeSocket: () => {
      const socket: WebSocketLike = {
        send: () => {},
        close: () => {},
        onopen: null,
        onmessage: null,
        onclose: null,
      }
      sockets.push(socket)
      return socket
    },
  })
  try {
    hub.connect()
    sockets[0]!.onopen?.({})
    const cause = { cause: 'close-event' as const, code, reason: '', wasClean: true }
    sockets[0]!.onclose?.(cause)
    expect(workspaceCloseOf(cause)).toBe(reason)
    expect(hub.connectionHealth().reason).toBe(reason)
    if (reason === 'connection-limit') {
      expect(WORKSPACE_CONNECTION_LIMIT_COPY).toBe(
        'This workspace has too many open connections. Close a window and try again.',
      )
      vi.advanceTimersByTime(retryMs - 1)
      expect(sockets).toHaveLength(1)
      vi.advanceTimersByTime(1)
    } else vi.advanceTimersByTime(retryMs)
    expect(sockets).toHaveLength(2)
  } finally {
    hub.dispose()
    vi.useRealTimers()
  }
})

describe('mobile version remedy over the shared observer', () => {
  it.each([
    ['newer wire', { wireVersion: CLIENT_WIRE_VERSION + 1 }],
    ['older wire', { wireVersion: CLIENT_WIRE_VERSION - 1 }],
    [
      'same wire, different schema',
      { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: 'different' },
    ],
  ])('clears a %s warning after the same profile reconnects to matching peers', async (_, mismatch) => {
    let server: unknown = mismatch
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: { ...cookieCredentials, delivery: 'native' },
      fetchVersion: async () => server,
      report,
    })
    try {
      observer.onReconnect!()
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
      expect(report.mock.calls[0]![0]).toContain(
        mismatch.wireVersion < CLIENT_WIRE_VERSION ? 'Update your server' : 'different builds',
      )
      server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() }
      observer.onReconnect!()
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(null, 'app'))
    } finally {
      observer.dispose()
    }
  })

  it('ignores a mismatched answer from a dial superseded by a matching reconnect', async () => {
    const finish: ((value: unknown) => void)[] = []
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: { ...cookieCredentials, delivery: 'native' },
      fetchVersion: () => new Promise((resolve) => finish.push(resolve)),
      report,
    })
    try {
      observer.onReconnect!()
      observer.onReconnect!()
      finish[1]!({ wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() })
      await new Promise((resolve) => setTimeout(resolve, 0))
      finish[0]!({ wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: 'previous-server' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(report).not.toHaveBeenCalled()
    } finally {
      observer.dispose()
    }
  })

  it('reports unreadable rows immediately and probes only the first refused frame', async () => {
    const fetchVersion = vi.fn(async () => ({
      wireVersion: CLIENT_WIRE_VERSION,
      wireSchemaDigest: wireSchemaDigest(),
    }))
    const report = vi.fn(),
      observer = mobileVersionObservers({ credentials: cookieCredentials, fetchVersion, report })
    observer.onWireSkew!({ quarantined: 1, refusedFrames: 0, since: 1 })
    expect(fetchVersion).not.toHaveBeenCalled()
    expect(report.mock.calls[0]![0]).toContain('1 item')
    observer.onWireSkew!({ quarantined: 1, refusedFrames: 1, since: 1 })
    observer.onWireSkew!({ quarantined: 1, refusedFrames: 2, since: 1 })
    await Promise.resolve()
    expect(fetchVersion).toHaveBeenCalledOnce()
    expect(report.mock.calls[1]![0]).toContain('empty or stuck')
    observer.onWireSkew!({ quarantined: 2, refusedFrames: 0, since: 1 })
    expect(report).toHaveBeenCalledTimes(3)
    observer.dispose()
  })
  it('names the server when the installed phone is ahead of it', async () => {
    const report = vi.fn(),
      observer = mobileVersionObservers({
        credentials: { ...cookieCredentials, delivery: 'native' },
        fetchVersion: async () => ({ wireVersion: CLIENT_WIRE_VERSION - 1 }),
        report,
      })
    observer.onReconnect!()
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
    expect(report.mock.calls[0]![0]).toContain('Update your server to continue.')
    expect(report.mock.calls[0]![1]).toBe('server')
    observer.dispose()
  })
  it('keeps refusal severity and the older-server remedy across further unreadable frames', async () => {
    const report = vi.fn(),
      observer = mobileVersionObservers({
        credentials: { ...cookieCredentials, delivery: 'native' },
        fetchVersion: async () => ({ wireVersion: CLIENT_WIRE_VERSION - 1 }),
        report,
      })
    observer.onWireSkew!({ quarantined: 0, refusedFrames: 1, since: 1 })
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2))
    const remedy = report.mock.calls[1]![0]
    expect(remedy).toContain('empty or stuck')
    expect(remedy).toContain('Update your server to continue.')
    expect(remedy).not.toContain('Update Podium on this device')
    observer.onWireSkew!({ quarantined: 0, refusedFrames: 2, since: 1 })
    expect(report.mock.calls[2]![0]).toBe(remedy)
    observer.onWireSkew!({ quarantined: 1, refusedFrames: 0, since: 1 })
    expect(report).toHaveBeenCalledTimes(3)
    observer.dispose()
  })
  it.each([
    'browser',
    'native',
  ] as const)('offers the %s remedy after the server moves to a newer wire', async (delivery) => {
    const report = vi.fn(),
      observer = mobileVersionObservers({
        credentials: { ...cookieCredentials, delivery },
        fetchVersion: async () => ({ wireVersion: CLIENT_WIRE_VERSION + 1 }),
        report,
      })
    observer.onReconnect!()
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
    expect(report.mock.calls[0]![0]).toContain(
      delivery === 'browser' ? 'Reload' : 'Update Podium on this device',
    )
    expect(report.mock.calls[0]![1]).toBe('app')
    observer.dispose()
  })
  it('reports a repeated refused-redial verdict once, and again after the server matched', async () => {
    let server: unknown = { wireVersion: CLIENT_WIRE_VERSION + 1 }
    const report = vi.fn(),
      observer = mobileVersionObservers({
        credentials: { ...cookieCredentials, delivery: 'native' },
        fetchVersion: async () => server,
        report,
      })
    const step = async (): Promise<void> => {
      observer.onReconnect!()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await step()
    await step()
    await step()
    expect(report).toHaveBeenCalledOnce()
    server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() }
    await step()
    server = { wireVersion: CLIENT_WIRE_VERSION + 1 }
    await step()
    expect(report.mock.calls[1]![0]).toBeNull()
    expect(report).toHaveBeenCalledTimes(3)
    observer.dispose()
  })

  it('keeps a genuine mismatch when an older matching answer arrives last', async () => {
    const finish: ((value: unknown) => void)[] = []
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: cookieCredentials,
      fetchVersion: () => new Promise((resolve) => finish.push(resolve)),
      report,
    })
    try {
      observer.onReconnect!()
      observer.onReconnect!()
      finish[1]!({ wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: 'different' })
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
      finish[0]!({ wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(report).toHaveBeenCalledOnce()
      expect(report.mock.calls[0]![0]).toContain('different builds')
    } finally {
      observer.dispose()
    }
  })

  it.each([
    {},
    { wireVersion: CLIENT_WIRE_VERSION },
    { wireSchemaDigest: wireSchemaDigest() },
    { wireVersion: 'invalid' },
    null,
  ])('does not use incomplete evidence %j to clear a known schema mismatch', async (unknown) => {
    let server: unknown = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: 'different' }
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: cookieCredentials,
      fetchVersion: async () => server,
      report,
    })
    try {
      observer.onReconnect!()
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
      server = unknown
      observer.onReconnect!()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(report).toHaveBeenCalledOnce()
    } finally {
      observer.dispose()
    }
  })

  it.each([
    { quarantined: 1, refusedFrames: 0, since: 1 },
    { quarantined: 0, refusedFrames: 1, since: 1 },
  ])('keeps dropped data evidence %j after matching version checks', async (skew) => {
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: { ...cookieCredentials, delivery: 'native' },
      fetchVersion: async () => ({
        wireVersion: CLIENT_WIRE_VERSION,
        wireSchemaDigest: wireSchemaDigest(),
      }),
      report,
    })
    try {
      observer.onWireSkew!(skew)
      const failure = report.mock.calls[0]![0]
      observer.onReconnect!()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(report).toHaveBeenCalledOnce()
      expect(report.mock.calls[0]![0]).toBe(failure)
    } finally {
      observer.dispose()
    }
  })

  it('retires the older-server remedy after recovery while retaining refused-frame evidence', async () => {
    let server = { wireVersion: CLIENT_WIRE_VERSION - 1, wireSchemaDigest: 'old-schema' }
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: { ...cookieCredentials, delivery: 'native' },
      fetchVersion: async () => server,
      report,
    })
    try {
      observer.onWireSkew!({ quarantined: 0, refusedFrames: 1, since: 1 })
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2))
      expect(report.mock.calls[1]![0]).toContain('Update your server')
      server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() }
      observer.onReconnect!()
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(3))
      expect(report.mock.calls[2]![0]).toContain('empty or stuck')
      expect(report.mock.calls[2]![0]).not.toContain('Update your server')
    } finally {
      observer.dispose()
    }
  })

  it('clears only this observer owner on disposal and ignores its pending check', async () => {
    const finish: ((value: unknown) => void)[] = []
    const report = vi.fn()
    const observer = mobileVersionObservers({
      credentials: cookieCredentials,
      fetchVersion: () => new Promise((resolve) => finish.push(resolve)),
      report,
    })
    observer.onReconnect!()
    finish[0]!({ wireVersion: CLIENT_WIRE_VERSION + 1 })
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
    observer.onReconnect!()
    observer.dispose()
    expect(report).toHaveBeenLastCalledWith(null, 'app')
    finish[1]!({ wireVersion: CLIENT_WIRE_VERSION + 1 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(report).toHaveBeenCalledTimes(2)
  })

  it('clears a refused-redial schema report on a later matching SocketHub reconnect', async () => {
    const sockets: WebSocketLike[] = []
    const hub = new SocketHub({
      url: 'ws://podium.test/ws',
      makeSocket: () => {
        const socket: WebSocketLike = {
          send: () => {},
          close: () => socket.onclose?.({}),
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        }
        sockets.push(socket)
        return socket
      },
    })
    let server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: 'different' }
    const report = vi.fn()
    const fetchVersion = vi.fn(async () => server)
    const observer = mobileVersionObservers({
      credentials: { ...cookieCredentials, delivery: 'native' },
      fetchVersion,
      report,
    })
    const stop = observeLiveConnection(hub, {
      onWireSkew: observer.onWireSkew,
      onReconnect: observer.onReconnect,
      onReconnectRefused: observer.onReconnect,
    })
    try {
      hub.connect()
      sockets[0]!.onopen?.({})
      sockets[0]!.onmessage?.({
        data: JSON.stringify({ type: 'welcome', kindTokens: {}, clientId: 'test-client' }),
      })
      expect(fetchVersion).not.toHaveBeenCalled()
      sockets[0]!.onclose?.({ code: 1006 })
      hub.connectNow()
      sockets[1]!.onclose?.({ code: 1006 })
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce())
      expect(report.mock.calls[0]![0]).toContain('different builds')
      expect(hub.wireSkew()).toBeNull()
      server = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() }
      hub.connectNow()
      sockets[2]!.onopen?.({})
      sockets[2]!.onmessage?.({
        data: JSON.stringify({ type: 'welcome', kindTokens: {}, clientId: 'test-client' }),
      })
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(null, 'app'))
      expect(hub.wireSkew()).toBeNull()
      expect(fetchVersion).toHaveBeenCalledTimes(2)
    } finally {
      stop()
      observer.dispose()
      hub.dispose()
    }
  })
  it('ignores an unavailable version and an in-flight answer from the previous owner', async () => {
    const report = vi.fn(),
      offline = mobileVersionObservers({
        credentials: cookieCredentials,
        fetchVersion: async () => {
          throw new Error('offline')
        },
        report,
      })
    offline.onReconnect!()
    let finish!: (value: unknown) => void
    const pending = mobileVersionObservers({
      credentials: cookieCredentials,
      fetchVersion: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
      report,
    })
    pending.onReconnect!()
    pending.dispose()
    finish({ wireVersion: CLIENT_WIRE_VERSION + 1 })
    await Promise.resolve()
    await Promise.resolve()
    expect(report).not.toHaveBeenCalled()
    offline.dispose()
  })
})
