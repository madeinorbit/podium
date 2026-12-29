import {
  CLIENT_TYPE_HEADER,
  CLIENT_WIRE_VERSION,
  SYNC_RECOVERY_ID_HEADER,
  SYNC_RECOVERY_REASON_HEADER,
} from '@podium/protocol'
import { DEVICE_GRADE_PRINCIPAL } from '@podium/sync'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type SyncWorkerClient, SyncWorkerError } from '../sync-worker/worker-client'
import { withSyncWire } from '../test-support/sync-wire-header'
import { bindRequestsTo, boundWorkspaceForTests } from '../test-support/workspace-binding'
import { observeSyncTransfer, type SyncTransferMetrics, transferLog } from './route-support'
import { registerSyncRoutes, type SyncRouteDeps } from './routes'

afterEach(() => vi.restoreAllMocks())

function fixture() {
  const bytes = new TextEncoder().encode('opaque worker bytes\n')
  const transfer = (): ReturnType<SyncWorkerClient['delta']> => ({
    meta: Promise.resolve({
      type: 'syncMeta',
      kindTokens: {},
      formatVersion: 1,
      mode: 'delta',
      transferId: 't',
      feedId: 'f',
      epoch: 'e',
      fromSeq: 0,
      seq: 8,
      minAvailableSeq: 1,
      wireVersion: CLIENT_WIRE_VERSION,
      wireSchemaDigest: '0000000000000000',
    }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    completed: Promise.resolve({}),
  })
  const delta = vi.fn<SyncWorkerClient['delta']>(transfer)
  const bootstrap = vi.fn<SyncWorkerClient['bootstrap']>(transfer)
  const collections = vi.fn<SyncWorkerClient['collections']>(transfer)
  const forbidden = vi.fn((): never => {
    throw new Error('main-thread data read')
  })
  const accessMoved = vi.fn(async (_principal: unknown, _seq: number) => false)
  const deps: SyncRouteDeps = {
    principal: vi.fn(async () => DEVICE_GRADE_PRINCIPAL),
    authority: { captureHead: forbidden, changesRange: forbidden },
    serving: {
      identity: async () => ({ feedId: 'f', epoch: 'e' }),
      retentionFloor: forbidden,
      accessMovedAfter: accessMoved,
    },
    worker: () => ({ bootstrap, delta, collections }),
    pageRows: 3,
    workspaceOf: boundWorkspaceForTests,
  }
  const app = new Hono()
  bindRequestsTo(app)
  registerSyncRoutes(app, deps)
  // Every request states the client's wire, as a client app's does.
  const stating = {
    request: (path: string, init?: RequestInit) => app.request(path, withSyncWire(init)),
  }
  const request = (query = 'feedId=f&epoch=e&from=0', coding = 'identity') =>
    stating.request(`/sync/delta?${query}`, { headers: { 'accept-encoding': coding } })
  return {
    app: stating,
    deps,
    transfer,
    delta,
    bootstrap,
    collections,
    forbidden,
    accessMoved,
    request,
  }
}

describe('sync transfer diagnostic fields', () => {
  const recoveryId = '6e55ae1e-69b5-45cf-a7dc-7cd45aafda9e'
  it.each([
    ['/sync/bootstrap', 'bootstrap', 'retention'],
    ['/sync/delta?feedId=f&epoch=e&from=0', 'delta', 'resume'],
    ['/sync/collections', 'partial-reload', 'kind-shape'],
    ['/sync/collections', 'partial-reload', 'markers'],
  ])('identifies %s and its recovery cause', async (path, mode, reason) => {
    const f = fixture()
    const log = vi.spyOn(transferLog, 'info')
    const collection = mode === 'partial-reload'
    const response = await f.app.request(path, {
      method: collection ? 'POST' : 'GET',
      headers: {
        'accept-encoding': 'identity',
        'content-type': 'application/json',
        [SYNC_RECOVERY_ID_HEADER]: recoveryId,
        [SYNC_RECOVERY_REASON_HEADER]: reason,
      },
      ...(collection
        ? { body: JSON.stringify({ instances: [{ collection: 'session.live', part: 'main' }] }) }
        : {}),
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'sync transfer finished',
      expect.objectContaining({
        mode,
        recoveryReason: reason,
        clientRecoveryId: recoveryId,
        outcome: 'complete',
      }),
    )
  })

  it.each([
    [undefined, undefined],
    ['person@example.com', 'Bearer private-value'],
    ['not-a-random-id', 'retention-extra'],
  ])('ignores missing or unbounded diagnostic headers (%s)', async (key, reason) => {
    const f = fixture()
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.app.request('/sync/delta?feedId=f&epoch=e&from=0', {
      headers: {
        'accept-encoding': 'identity',
        ...(key === undefined ? {} : { [SYNC_RECOVERY_ID_HEADER]: key }),
        ...(reason === undefined ? {} : { [SYNC_RECOVERY_REASON_HEADER]: reason }),
      },
    })
    await response.text()
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'sync transfer finished',
      expect.objectContaining({
        mode: 'delta',
        clientRecoveryId: null,
        recoveryReason: 'unknown',
      }),
    )
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-value')
    expect(JSON.stringify(log.mock.calls)).not.toContain('person@example.com')
  })

  it('records an identity refusal before worker admission', async () => {
    const f = fixture()
    const log = vi.spyOn(transferLog, 'info')
    expect((await f.request('feedId=other&epoch=e&from=0')).status).toBe(409)
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'sync transfer finished',
      expect.objectContaining({
        mode: 'delta',
        recoveryReason: 'feed-identity',
        outcome: 'bootstrap-required',
      }),
    )
  })

  it.each([
    ['future-cursor', 'cursor-ahead'],
    ['compacted-or-unknown', 'retention'],
  ] as const)('records the worker refusal %s', async (reason, expected) => {
    const f = fixture()
    const log = vi.spyOn(transferLog, 'info')
    f.delta.mockImplementation(() => {
      throw new SyncWorkerError(reason)
    })
    expect((await f.request()).status).toBe(409)
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'sync transfer finished',
      expect.objectContaining({
        mode: 'delta',
        recoveryReason: expected,
        outcome: reason,
      }),
    )
  })

  // POD-7986: the worker thread logs nothing, so the transfer's line is where a dead
  // worker's own error must surface, not only the label.
  it.each([
    ['/sync/bootstrap', 'bootstrap'],
    ['/sync/delta?feedId=f&epoch=e&from=0', 'delta'],
    ['/sync/collections', 'collections'],
  ] as const)('logs the original failure of a crashed worker on %s', async (path, kind) => {
    const f = fixture()
    const log = vi.spyOn(transferLog, 'info')
    const cause = new TypeError('Cannot enqueue a chunk into a TransformStream')
    const error = new SyncWorkerError('worker-crashed', { cause })
    f[kind].mockImplementation(() => ({
      ...f.transfer(),
      completed: Promise.resolve({ reason: 'worker-crashed' as const, error }),
    }))
    const response = await f.app.request(path, {
      method: kind === 'collections' ? 'POST' : 'GET',
      headers: { 'accept-encoding': 'identity', 'content-type': 'application/json' },
      ...(kind === 'collections'
        ? { body: JSON.stringify({ instances: [{ collection: 'session.live', part: 'main' }] }) }
        : {}),
    })
    await response.text()
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'sync transfer finished',
      expect.objectContaining({ outcome: 'worker-crashed', err: error }),
    )
    expect(error.cause).toBe(cause)
  })

  it('writes nothing into a response its client cancelled', async () => {
    let worker!: ReadableStreamDefaultController<Uint8Array>
    let sent = 0
    // A worker body that sends one line, then waits for the worker.
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          worker = controller
        },
        pull: (controller) => {
          if (sent++ === 0) controller.enqueue(new TextEncoder().encode('line\n'))
          else return new Promise<void>(() => {})
        },
      },
      { highWaterMark: 0 },
    )
    const metrics: SyncTransferMetrics = {
      mode: 'delta',
      clientRecoveryId: null,
      recoveryReason: 'unknown',
      transferId: 't',
      principal: 'p',
      coding: 'identity',
      startedAt: performance.now(),
      captureMs: 0,
      bytesIn: 0,
      bytesOut: 0,
      rows: 0,
      records: 0,
      outcome: 'running',
    }
    const reader = observeSyncTransfer(body, metrics, () => {}).getReader()
    await reader.read()
    const waiting = reader.read()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Bun.serve's order when a client goes while the relay waits on the worker: the
    // request's signal aborts, which closes the worker body, and then the response is
    // cancelled. The relay's wait settles only after both.
    worker.close()
    const cancelling = reader.cancel()
    expect(await waiting).toMatchObject({ done: true })
    await cancelling
    expect(metrics.outcome).toBe('cancelled')
    expect(metrics.err).toBeUndefined()
  })
})

describe('worker delta route', () => {
  it.each([
    ['feedId=wrong&epoch=e&from=0', 409],
    ['feedId=f&epoch=wrong&from=0', 409],
    ['feedId=f&epoch=e&from=3&to=2', 400],
    ['feedId=f&epoch=e', 400],
    ['feedId=f&epoch=e&from=-1', 400],
    ['feedId=f&epoch=e&from=0&from=1', 400],
  ])('refuses %s before worker admission', async (query, status) => {
    const f = fixture()
    expect((await f.request(query)).status).toBe(status)
    expect(f.delta).not.toHaveBeenCalled()
    expect(f.forbidden).not.toHaveBeenCalled()
  })
  it.each([
    'identity',
    'gzip',
    'zstd',
  ])('relays opaque %s bytes and forwards range and principal', async (coding) => {
    const f = fixture()
    const response = await f.request('feedId=f&epoch=e&from=2&to=6', coding)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-encoding')).toBe(coding === 'identity' ? null : coding)
    expect(response.headers.get('podium-transfer-id')).toBeTruthy()
    expect(await response.text()).toBe('opaque worker bytes\n')
    expect(f.delta).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'delta',
        from: 2,
        to: 6,
        encoding: coding,
        principal: DEVICE_GRADE_PRINCIPAL,
        pageRows: 3,
      }),
      expect.any(AbortSignal),
    )
    expect(f.forbidden).not.toHaveBeenCalled()
  })
  it.each([
    'future-cursor',
    'compacted-or-unknown',
    'corrupt-payload',
    'rescope',
  ] as const)('preserves worker refusal %s', async (reason) => {
    const f = fixture()
    f.delta.mockImplementation(() => {
      throw new SyncWorkerError(reason)
    })
    const response = await f.request()
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ kind: 'bootstrap-required', reason })
  })
  // POD-7552: the rows that would show the access move are pruned; the access-move log is not.
  it("answers a compacted cursor as a rescope when the viewer's access moved after it", async () => {
    const f = fixture()
    f.delta.mockImplementation(() => {
      throw new SyncWorkerError('compacted-or-unknown')
    })
    f.accessMoved.mockImplementation(async (_principal, seq) => seq < 5)
    const moved = await f.request('feedId=f&epoch=e&from=4')
    expect(await moved.json()).toEqual({ kind: 'bootstrap-required', reason: 'rescope' })
    expect(f.accessMoved).toHaveBeenLastCalledWith(DEVICE_GRADE_PRINCIPAL, 4)
    const unmoved = await f.request('feedId=f&epoch=e&from=5')
    expect(await unmoved.json()).toEqual({
      kind: 'bootstrap-required',
      reason: 'compacted-or-unknown',
    })
  })
  it('asks the access-move log only for a compacted cursor', async () => {
    const f = fixture()
    f.delta.mockImplementation(() => {
      throw new SyncWorkerError('future-cursor')
    })
    f.accessMoved.mockImplementation(async () => true)
    expect(await (await f.request()).json()).toEqual({
      kind: 'bootstrap-required',
      reason: 'future-cursor',
    })
    expect((await f.request('feedId=f&epoch=e&from=2&to=6')).status).toBe(409)
    expect(f.accessMoved).not.toHaveBeenCalled()
  })
  it('refuses unavailable worker, principal and encoding', async () => {
    const f = fixture()
    f.deps.worker = () => undefined
    expect((await f.request()).status).toBe(503)
    expect((await f.request(undefined, 'identity;q=0,*;q=0')).status).toBe(406)
    f.deps.principal = async () => undefined
    expect((await f.request()).status).toBe(403)
  })
})

describe('bootstrap since (POD-7552)', () => {
  const bootstrapAt = (f: ReturnType<typeof fixture>, query: string) =>
    f.app.request(`/sync/bootstrap${query}`, { headers: { 'accept-encoding': 'identity' } })

  it("says the viewer's access moved after the cursor the device held", async () => {
    const f = fixture()
    f.accessMoved.mockImplementation(async (_principal, seq) => seq < 7)
    const moved = await bootstrapAt(f, '?sinceFeedId=f&sinceEpoch=e&since=6')
    expect(moved.status).toBe(200)
    expect(moved.headers.get('podium-sync-access-moved')).toBe('1')
    expect(f.accessMoved).toHaveBeenLastCalledWith(DEVICE_GRADE_PRINCIPAL, 6)
    // Read before the transfer starts, so a failure cannot strand a running one (review F4).
    expect(f.accessMoved.mock.invocationCallOrder[0]).toBeLessThan(
      f.bootstrap.mock.invocationCallOrder[0] ?? 0,
    )
    const unmoved = await bootstrapAt(f, '?sinceFeedId=f&sinceEpoch=e&since=7')
    expect(unmoved.status).toBe(200)
    expect(unmoved.headers.get('podium-sync-access-moved')).toBeNull()
  })

  it('asks nothing for a cold device, another feed or a malformed cursor', async () => {
    const f = fixture()
    f.accessMoved.mockImplementation(async () => true)
    for (const query of [
      '',
      '?sinceFeedId=other&sinceEpoch=e&since=6',
      '?sinceFeedId=f&sinceEpoch=other&since=6',
      '?sinceFeedId=f&sinceEpoch=e&since=-1',
      '?sinceFeedId=f&sinceEpoch=e',
    ]) {
      const response = await bootstrapAt(f, query)
      expect(response.status).toBe(200)
      expect(response.headers.get('podium-sync-access-moved')).toBeNull()
    }
    expect(f.accessMoved).not.toHaveBeenCalled()
    expect(f.bootstrap).toHaveBeenCalledTimes(5)
  })
})

describe('worker collection admission', () => {
  it('answers the published instances in a batch containing retired rules', async () => {
    const f = fixture()
    const current = { collection: 'session.live', part: 'main' }
    const response = await f.app.request('/sync/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_TYPE_HEADER]: 'phone' },
      body: JSON.stringify({
        instances: [
          { collection: 'session.retired', part: 'main' },
          { collection: 'userReadPosition.all', part: 'main' },
          { collection: 'issueEvent.all', part: 'main' },
          {
            collection: 'session.ofIssue',
            via: 'issueProjection.retired',
            args: { issueId: 'A' },
            part: 'main',
          },
          current,
        ],
      }),
    })
    expect(response.status).toBe(200)
    expect(f.collections).toHaveBeenCalledWith(
      expect.objectContaining({
        clientType: 'phone',
        instances: [current],
      }),
      expect.any(AbortSignal),
    )
  })
})

describe('a malformed entry fails alone (POD-9397)', () => {
  const description = { collection: 'issueDescription.ofIssue', part: 'main', keys: ['A', 'B'] }
  // What a browser sends for `{ id: undefined }`: JSON drops the argument.
  const withoutId = { collection: 'issueProjection.one', part: 'main', args: {} }

  const logged = () => vi.spyOn(transferLog, 'warn').mockImplementation(() => {})

  it('answers the rest of the batch and logs the entry', async () => {
    const f = fixture()
    const warn = logged()
    const response = await f.app.request('/sync/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_TYPE_HEADER]: 'browser' },
      body: JSON.stringify({ instances: [description, withoutId] }),
    })
    expect(response.status).toBe(200)
    expect(f.collections).toHaveBeenCalledWith(
      expect.objectContaining({ instances: [description] }),
      expect.any(AbortSignal),
    )
    expect(warn).toHaveBeenCalledWith(
      'sync request names malformed instances',
      expect.objectContaining({
        path: '/sync/collections',
        clientType: 'browser',
        malformed: 1,
        instances: 2,
        errors: ['issueProjection.one takes id, got none'],
      }),
    )
  })

  it('answers a request of malformed entries alone with nothing', async () => {
    const f = fixture()
    logged()
    const response = await f.app.request('/sync/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instances: [withoutId] }),
    })
    expect(response.status).toBe(200)
    expect(f.collections).toHaveBeenCalledWith(
      expect.objectContaining({ instances: [] }),
      expect.any(AbortSignal),
    )
  })

  it('a first download runs without the malformed entry of its view', async () => {
    const f = fixture()
    logged()
    const live = { collection: 'session.live', part: 'main' }
    const view = encodeURIComponent(JSON.stringify([withoutId, live]))
    const response = await f.app.request(`/sync/bootstrap?view=${view}`)
    expect(response.status).toBe(200)
    expect(f.bootstrap).toHaveBeenCalledWith(
      expect.objectContaining({ view: [live] }),
      expect.any(AbortSignal),
    )
  })

  it('logs a body that is no collection request', async () => {
    const f = fixture()
    const warn = logged()
    const response = await f.app.request('/sync/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instances: [{ part: 'main' }] }),
    })
    expect(response.status).toBe(400)
    expect(warn).toHaveBeenCalledWith('sync request is not a collection request', expect.anything())
  })
})

describe('an instance that names the rows the device holds (POD-7609)', () => {
  const archive = {
    collection: 'issueProjection.treeArchive',
    args: { root: 'A' },
    part: 'main',
    rowsHeld: { collection: 'issueProjection.tree', seq: 6 },
  }
  const ask = (f: ReturnType<typeof fixture>, instances: unknown[]) =>
    f.app.request('/sync/collections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instances }),
    })

  it('passes the held rows to the worker while the viewer kept its access', async () => {
    const f = fixture()
    expect((await ask(f, [archive])).status).toBe(200)
    expect(f.accessMoved).toHaveBeenCalledWith(DEVICE_GRADE_PRINCIPAL, 6)
    expect(f.collections).toHaveBeenCalledWith(
      expect.objectContaining({ instances: [archive] }),
      expect.any(AbortSignal),
    )
  })

  it("sends every member when the viewer's access moved after the held rows", async () => {
    const f = fixture()
    f.accessMoved.mockImplementation(async () => true)
    expect((await ask(f, [archive])).status).toBe(200)
    const { rowsHeld: _held, ...whole } = archive
    expect(f.collections).toHaveBeenCalledWith(
      expect.objectContaining({ instances: [whole] }),
      expect.any(AbortSignal),
    )
  })

  it('asks nothing about access when no instance names held rows', async () => {
    const f = fixture()
    expect((await ask(f, [{ collection: 'session.live', part: 'main' }])).status).toBe(200)
    expect(f.accessMoved).not.toHaveBeenCalled()
  })

  it('leaves out held rows of a collection with another rule', async () => {
    const f = fixture()
    const response = await ask(f, [
      { ...archive, rowsHeld: { collection: 'issueProjection.sidebar', seq: 6 } },
    ])
    expect(response.status).toBe(200)
    expect(f.collections).toHaveBeenCalledWith(
      expect.objectContaining({ instances: [] }),
      expect.any(AbortSignal),
    )
  })

  it('refuses held rows in a first download', async () => {
    const f = fixture()
    const view = encodeURIComponent(JSON.stringify([archive]))
    const response = await f.app.request(`/sync/bootstrap?view=${view}`)
    expect(response.status).toBe(400)
    expect(f.bootstrap).not.toHaveBeenCalled()
  })
})
