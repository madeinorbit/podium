import {
  MACHINE_REPORT_BATCH_MAX_BYTES,
  MACHINE_REPORT_BATCH_MAX_ITEMS,
  MACHINE_REPORT_KINDS,
  MachineReportsMessage,
} from '@podium/protocol/daemon'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { limitRequestBody, MAX_REQUEST_BODY_BYTES } from './edge-limits'
import { NativeGatewaySocket, type NativeServerWebSocket } from './gateway/native-socket'
import { CLIENT_MESSAGE_BYTES, REPORT_MESSAGE_BYTES } from './gateway/socket-limits'
import { attachWebSockets } from './live/gateway/ws-server'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { noUpgradeExpected } from './test-support/ws-binding'

const MIB = 1024 * 1024

describe('HTTP request limits', () => {
  const handler = vi.fn()
  const app = new Hono()
  app.use('*', limitRequestBody)
  app.post('*', async (c) => {
    handler()
    return c.json({ bytes: (await c.req.raw.arrayBuffer()).byteLength })
  })
  afterEach(() => {
    handler.mockClear()
  })

  it('refuses oversized ordinary JSON before the handler, with or without a length', async () => {
    for (const path of [
      '/trpc/issues.create',
      '/trpc/sessions.uploadImage,issues.create',
      '/auth/login',
      '/other',
    ]) {
      const body = 'é'.repeat(MIB)
      for (const known of [true, false]) {
        const headers = new Headers({ 'content-type': 'application/json' })
        if (known) headers.set('content-length', String(2 * MIB))
        const response = await app.request(path, { method: 'POST', headers, body })
        expect(response.status).toBe(413)
        expect(await response.json()).toEqual({ error: 'request_too_large', maxBytes: MIB })
      }
    }
    expect(handler).not.toHaveBeenCalled()
  })

  it('reserves the extra create allowance for actual draft uploads', async () => {
    const path = '/trpc/sessions.create'
    const json = { prompt: 'a'.repeat(2 * MIB) }
    const draftArtifacts = [{ dataBase64: 'a'.repeat(2 * MIB) }]
    for (const batch of [true, false]) {
      const post = (input: unknown) =>
        app.request(path + (batch ? '?batch=1' : ''), {
          method: 'POST',
          body: JSON.stringify(batch ? { 0: input } : input),
        })
      expect((await post(json)).status).toBe(413)
      expect((await post({ ...json, draftArtifacts })).status).toBe(413)
      expect((await post({ draftArtifacts })).status).toBe(200)
    }
  })

  it('counts chunks and preserves the exact request for raw-body consumers', async () => {
    for (const bytes of [MIB, MIB + 1]) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(100))
          controller.enqueue(new Uint8Array(bytes - 100))
          controller.close()
        },
      })
      const response = await app.request('/json', {
        method: 'POST',
        body,
        duplex: 'half',
      } as RequestInit)
      expect(response.status).toBe(bytes === MIB ? 200 : 413)
      if (response.ok) expect(await response.json()).toEqual({ bytes })
    }
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('accepts a full upload and applies the sync and bootstrap limits', async () => {
    const body = JSON.stringify({ dataBase64: 'a'.repeat(10 * MIB) })
    const response = await app.request('/trpc/sessions.uploadImage?batch=1', {
      method: 'POST',
      body,
    })
    expect(await response.json()).toEqual({ bytes: body.length })
    for (const path of ['/sync/collections', '/sync/bootstrap', '/bootstrap']) {
      expect((await app.request(path, { method: 'POST', body: 'a'.repeat(8 * MIB) })).status).toBe(
        200,
      )
      expect((await app.request(path, { method: 'POST', body })).status).toBe(413)
    }
    expect(
      (
        await app.request('/trpc/files.write', {
          method: 'POST',
          body: 'a'.repeat(MAX_REQUEST_BODY_BYTES + 1),
        })
      ).status,
    ).toBe(413)
  })
})

describe('socket limits', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function gateway() {
    return attachWebSockets(
      { live: { loadedIds: () => [] } } as never,
      {
        bindWorkspace: noUpgradeExpected,
      },
      { timers: { setInterval: () => 0, clearInterval: () => {} } },
    ).websocket
  }

  it('closes oversized binary and multibyte client messages before dispatch', () => {
    const ws = gateway()
    for (const frame of [Buffer.alloc(MIB + 1), 'é'.repeat(MIB / 2 + 1)]) {
      const close = vi.fn()
      const emit = vi.fn()
      const native = {
        close,
        data: {
          kind: 'client',
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          socket: { emit, takePressureFrame: () => false },
        },
      }
      ws.message(native as never, frame)
      expect(close).toHaveBeenCalledWith(1009, 'message too large')
      expect(emit).not.toHaveBeenCalled()
    }
  })

  it('limits inflated transcript text before parsing, excluding report overhead', () => {
    const ws = gateway()
    const close = vi.fn()
    const emit = vi.fn()
    const native = {
      close,
      data: {
        kind: 'daemon',
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        socket: { emit, takePressureFrame: () => false },
      },
    }
    const delta = JSON.stringify({ type: 'transcriptDelta', sessionId: 's', items: [] })
    const full = delta.padEnd(MIB)
    ws.message(native as never, full)
    expect(emit).toHaveBeenCalledWith('message', full)
    const parse = vi.spyOn(JSON, 'parse')
    try {
      ws.message(native as never, full + ' ')
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
    // Led by a report batch's type and within its bound, it is passed on unparsed: the one parse
    // finds `transcriptDelta`, the second key's, and closes the link there (POD-8714,
    // wsServer.daemon.test.ts).
    const twoTypes = '{"type":"machineReports",' + full.slice(1)
    ws.message(native as never, twoTypes)
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(1009, 'message too large')
    expect(emit).toHaveBeenLastCalledWith('message', twoTypes)
  })

  it('admits a full sender batch including its item and envelope overhead', () => {
    const kind = Object.keys(MACHINE_REPORT_KINDS).sort((a, b) => b.length - a.length)[0]!
    const body = 'a'.repeat(MACHINE_REPORT_BATCH_MAX_BYTES / MACHINE_REPORT_BATCH_MAX_ITEMS - 2)
    const items = Array.from({ length: MACHINE_REPORT_BATCH_MAX_ITEMS }, (_, i) => ({
      seq: Number.MAX_SAFE_INTEGER - MACHINE_REPORT_BATCH_MAX_ITEMS + i,
      kind,
      body,
      removed: true,
    }))
    const message = JSON.stringify(
      MachineReportsMessage.parse({
        type: 'machineReports',
        epoch: Number.MAX_SAFE_INTEGER,
        items,
      }),
    )
    expect(Buffer.byteLength(message)).toBeGreaterThan(CLIENT_MESSAGE_BYTES)
    expect(Buffer.byteLength(message)).toBe(REPORT_MESSAGE_BYTES)
    const ws = gateway()
    expect(ws.maxPayloadLength).toBeGreaterThanOrEqual(REPORT_MESSAGE_BYTES)
    const emit = vi.fn()
    const close = vi.fn()
    const native = {
      close,
      data: {
        kind: 'daemon',
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        socket: { emit, takePressureFrame: () => false },
      },
    }
    ws.message(native as never, message)
    expect(emit).toHaveBeenCalledWith('message', message)
    // An actual model catalog can use the entire 1 MiB body allowance alone.
    const catalog = { byAgent: { codex: [{ value: 'model', label: '' }] }, probedAt: 1 }
    catalog.byAgent.codex[0]!.label = 'a'.repeat(
      MACHINE_REPORT_BATCH_MAX_BYTES - Buffer.byteLength(JSON.stringify(catalog)),
    )
    const modelBody = MACHINE_REPORT_KINDS.machineModels.body.parse(catalog)
    const full = JSON.stringify({
      type: 'machineReports',
      epoch: 1,
      items: [{ seq: 1, kind: 'machineModels', body: modelBody }],
    })
    ws.message(native as never, full)
    expect(emit).toHaveBeenCalledWith('message', full)
    const answer = JSON.stringify({ type: 'machineQueryAnswer', answer: 'a'.repeat(4 * MIB) })
    ws.message(native as never, answer)
    expect(emit).toHaveBeenCalledWith('message', answer)
    expect(close).not.toHaveBeenCalled()
    ws.message(native as never, message + ' ')
    expect(close).toHaveBeenCalledWith(1009, 'message too large')
  })

  it('holds ordinary daemon text to 1 MiB, and reads a large frame by its leading type without a parse (POD-8714)', () => {
    const ws = gateway()
    const emit = vi.fn()
    const close = vi.fn()
    const native = () => ({
      close,
      data: {
        kind: 'daemon',
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        socket: { emit, takePressureFrame: () => false },
      },
    })
    const pad = (head: string, bytes: number) =>
      `${head}"pad":"${'x'.repeat(bytes - head.length - 9)}"}`
    const parse = vi.spyOn(JSON, 'parse')
    try {
      // An ordinary message just past 1 MiB, the size its sender stays within.
      const delta = pad('{"type":"transcriptDelta",', MIB + 1)
      expect(Buffer.byteLength(delta)).toBe(MIB + 1)
      ws.message(native() as never, delta)
      expect(close).toHaveBeenLastCalledWith(1009, 'message too large')
      // A large type that does not lead: refused too.
      close.mockClear()
      ws.message(native() as never, pad('{"id":"q","type":"machineQueryAnswer",', 2 * MIB))
      expect(close).toHaveBeenLastCalledWith(1009, 'message too large')
      // Led by its type, within its bound: passed on.
      close.mockClear()
      const answer = pad('{"type":"machineQueryAnswer",', 3 * MIB)
      ws.message(native() as never, answer)
      expect(close).not.toHaveBeenCalled()
      expect(emit).toHaveBeenLastCalledWith('message', answer)
      // A runtime event carries a whole transcript on reset: a real machine queued them at
      // 3.3 MB, and each one refused closed its link for good (it is sent first on reconnect).
      const reset = pad('{"type":"runtimeEvent",', 3.3 * MIB)
      ws.message(native() as never, reset)
      expect(close).not.toHaveBeenCalled()
      expect(emit).toHaveBeenLastCalledWith('message', reset)
      // And a report batch led by its type may not be a query answer's size.
      ws.message(native() as never, pad('{"type":"machineReports",', 2 * MIB))
      expect(close).toHaveBeenLastCalledWith(1009, 'message too large')
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })

  it.each([
    'client',
    'daemon',
  ])('ends a silent %s upgrade at 10 seconds, even if it answered transport pings', (kind) => {
    vi.useFakeTimers()
    const close = vi.fn()
    const workspace = {
      registry: { clientGateway: { attachClient: () => 'id', detachClient: vi.fn() } },
      sockets: { clients: new Set(), forget: vi.fn() },
    }
    const native = {
      data: {
        kind,
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        userId: 'user',
        userRole: 'member',
        ...(kind === 'client' ? { liveHold: { workspace, release: vi.fn() } } : {}),
      },
      close,
    }
    const ws = gateway()
    ws.open(native as never)
    vi.advanceTimersByTime(9999)
    ws.pong(native as never)
    expect(close).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(close).toHaveBeenCalledWith(1008, 'hello timeout')
    ws.close(native as never)
  })

  it('disarms the deadline on a completed hello or disconnect', () => {
    vi.useFakeTimers()
    const close = vi.fn()
    for (const greeted of [true, false]) {
      const socket = new NativeGatewaySocket({ close } as unknown as NativeServerWebSocket<unknown>)
      socket.expectHello()
      if (greeted) socket.helloComplete()
      else socket.emit('close')
    }
    vi.advanceTimersByTime(10000)
    expect(close).not.toHaveBeenCalled()
  })
})
