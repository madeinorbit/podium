/**
 * POD-7981, POD-7987 — THE COLLAPSED DELTA AT THE ROUTE, ALWAYS ON. The route reads the scan
 * bound from the cached config once per delta and hands it to the worker job (the producer,
 * which collapses and refuses, is pinned in `sync-worker/producer.engines.test.ts`); no switch
 * and no settings row is read. The scan bound is the delta's only bound (coordinator decision
 * 2a): a gap past the gap cutoff and inside the scan bound is served collapsed, and only a gap
 * past the scan bound is refused, as `gap-too-large`. The answer needs no wire change: a client
 * one version behind is served the same collapsed bytes. The 'sync transfer finished' line
 * says whether the answer was collapsed, the names it scanned, the rows it sent and its time
 * to first byte. The LEGACY replay fallback, chosen once at startup, is pinned last.
 */
import { CLIENT_WIRE_VERSION, SYNC_WIRE_VERSION_HEADER } from '@podium/protocol'
import { loadConfig, PodiumConfig, resolveSyncDeltaCollapseScanBound } from '@podium/runtime/config'
import { DEVICE_GRADE_PRINCIPAL } from '@podium/sync'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BootstrapMetrics, DeltaJob } from '../sync-worker/types'
import { type SyncWorkerClient, SyncWorkerError } from '../sync-worker/worker-client'
import { bindRequestsTo, boundWorkspaceForTests } from '../test-support/workspace-binding'
import { type CatchUp, catchUpAtStartup } from './catch-up'
import { transferLog } from './route-support'
import { registerSyncRoutes, type SyncRouteDeps } from './routes'

afterEach(async () => {
  // A served job completes a tick after its body is read: let it log into this test's spy,
  // never into the next test's.
  await new Promise((resolve) => setTimeout(resolve, 20))
  vi.restoreAllMocks()
})

const HEAD = 20
/** Rows a collapsed answer of this fixture sends, against every change of an uncollapsed one. */
const COLLAPSED_ROWS = 3

function metricsOf(job: DeltaJob, outcome: string): BootstrapMetrics {
  const collapsed = job.collapse !== undefined
  return {
    transferId: job.transferId,
    phases: { capture: { ms: 1, bytes: 0 } },
    rows: outcome !== 'complete' ? 0 : collapsed ? COLLAPSED_ROWS : HEAD - job.from,
    refs: 0,
    records: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    queueWaitMs: 0,
    outcome,
    gap: HEAD - job.from,
    collapsed,
    ...(collapsed && outcome === 'complete' ? { scanned: HEAD - job.from } : {}),
    peakProcessRss: 0,
    heapBefore: 0,
    heapAfterPrefetch: 0,
  }
}

/**
 * A worker whose producer stands at head {@link HEAD} and bounds a job as `producer.ts` does:
 * by the collapse scan bound when the job carries one, else not at all (the replay fallback).
 */
function fixture(catchUp?: CatchUp) {
  const delta = vi.fn<SyncWorkerClient['delta']>((job) => {
    const bound = job.collapse?.scanBound
    if (bound !== undefined && HEAD - job.from > bound) {
      const refused = Promise.reject(new SyncWorkerError('gap-too-large'))
      refused.catch(() => {})
      return {
        meta: refused,
        body: new ReadableStream(),
        completed: Promise.resolve({
          metrics: metricsOf(job, 'gap-too-large'),
          reason: 'gap-too-large' as const,
        }),
      }
    }
    const bytes = new TextEncoder().encode(job.collapse ? 'collapsed bytes\n' : 'every change\n')
    // As the worker does: its job completes once the client has read what it produced.
    let produced!: () => void
    const drained = new Promise<void>((resolve) => {
      produced = resolve
    })
    return {
      meta: Promise.resolve({
        type: 'syncMeta',
        kindTokens: {},
        formatVersion: 1,
        mode: 'delta',
        transferId: job.transferId,
        feedId: 'f',
        epoch: 'e',
        fromSeq: job.from,
        seq: HEAD,
        minAvailableSeq: 1,
        wireVersion: job.wireVersion ?? CLIENT_WIRE_VERSION,
        wireSchemaDigest: '0000000000000000',
      }),
      body: new ReadableStream({
        pull(controller) {
          controller.enqueue(bytes)
          controller.close()
          setTimeout(produced, 0)
        },
      }),
      completed: drained.then(() => ({ metrics: metricsOf(job, 'complete') })),
    }
  })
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
    worker: () => ({ bootstrap: forbidden, delta }),
    workspaceOf: boundWorkspaceForTests,
    ...(catchUp === undefined ? {} : { catchUp }),
  }
  const app = new Hono()
  bindRequestsTo(app)
  registerSyncRoutes(app, deps)
  const request = (from: number, wire?: string) =>
    app.request(`/sync/delta?feedId=f&epoch=e&from=${from}`, {
      headers: {
        'accept-encoding': 'identity',
        ...(wire === undefined ? {} : { [SYNC_WIRE_VERSION_HEADER]: wire }),
      },
    })
  return { delta, accessMoved, request }
}

/** A collapsed catch-up of `scanBound` changes and a gap cutoff of `gapCutoff`, its reads counted. */
const catchUpOf = (scanBound: number, gapCutoff = 17_000) =>
  ({
    scanBound: vi.fn(() => scanBound),
    gapCutoff: vi.fn(() => gapCutoff),
    replay: false,
  }) satisfies CatchUp

/** The one 'sync transfer finished' line, once the transfer has logged it. */
async function finished(log: { mock: { calls: unknown[][] } }): Promise<Record<string, unknown>> {
  const lines = () => log.mock.calls.filter((call) => call[0] === 'sync transfer finished')
  for (let i = 0; i < 50 && lines().length === 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 2))
  const calls = lines()
  expect(calls).toHaveLength(1)
  return calls[0]![1] as Record<string, unknown>
}

const v7 = String(CLIENT_WIRE_VERSION)

describe('the collapsed delta, always', () => {
  it('with nothing wired, every delta is collapsed and bounded by the configured scan bound', async () => {
    const f = fixture()
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('collapsed bytes\n')
    const scanBound = resolveSyncDeltaCollapseScanBound(loadConfig())
    expect(f.delta.mock.calls[0]?.[0]).toMatchObject({ collapse: { scanBound } })
    expect(await finished(log)).toMatchObject({ collapsed: true, scanBound })
  })

  it('reads the scan bound once per request and hands it to the job; the gap cutoff is not read', async () => {
    const catchUp = catchUpOf(20_000)
    const f = fixture(catchUp)
    await (await f.request(5, v7)).text()
    await (await f.request(6, v7)).text()
    expect(catchUp.scanBound).toHaveBeenCalledTimes(2)
    expect(catchUp.gapCutoff).not.toHaveBeenCalled()
    expect(f.delta.mock.calls.map(([job]) => job.collapse)).toEqual([
      { scanBound: 20_000 },
      { scanBound: 20_000 },
    ])
  })

  it('gap == scan bound: served collapsed; the line carries collapsed, scanned, rows and first byte', async () => {
    const f = fixture(catchUpOf(HEAD))
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('collapsed bytes\n')
    const line = await finished(log)
    expect(line).toMatchObject({
      mode: 'delta',
      outcome: 'complete',
      collapsed: true,
      scanBound: HEAD,
      scanned: HEAD,
      rows: COLLAPSED_ROWS,
      gap: HEAD,
    })
    expect(typeof line.firstByteMs).toBe('number')
  })

  it('gap == scan bound + 1: refused as gap-too-large', async () => {
    const f = fixture(catchUpOf(HEAD - 1))
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ kind: 'bootstrap-required', reason: 'gap-too-large' })
    expect(await finished(log)).toMatchObject({
      outcome: 'gap-too-large',
      recoveryReason: 'gap-cutoff',
      collapsed: true,
      scanBound: HEAD - 1,
    })
  })

  it('a gap past the gap cutoff and inside the scan bound is served collapsed (decision 2a)', async () => {
    const catchUp = catchUpOf(HEAD, 5)
    const f = fixture(catchUp)
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('collapsed bytes\n')
    // The job is bounded by the scan bound alone; the gap cutoff bounds a socket resume only.
    expect(f.delta.mock.calls[0]?.[0]).not.toHaveProperty('gapCutoff')
    expect(catchUp.gapCutoff).not.toHaveBeenCalled()
    expect(await finished(log)).not.toHaveProperty('gapCutoff')
  })

  it('a client one version behind (no version header) is served the same collapsed answer', async () => {
    const f = fixture(catchUpOf(HEAD))
    const response = await f.request(0)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('collapsed bytes\n')
    expect(f.delta.mock.calls[0]?.[0]).toMatchObject({
      wireVersion: 6,
      collapse: { scanBound: HEAD },
    })
    // Refused, it is told in its own vocabulary, as for the cutoff.
    const refused = fixture(catchUpOf(HEAD - 1))
    expect(await (await refused.request(0)).json()).toEqual({
      kind: 'bootstrap-required',
      reason: 'compacted-or-unknown',
    })
  })

  it("past the scan bound, a move of the viewer's access in the gap answers rescope", async () => {
    const f = fixture(catchUpOf(HEAD - 1))
    f.accessMoved.mockImplementation(async () => true)
    expect(await (await f.request(0, v7)).json()).toEqual({
      kind: 'bootstrap-required',
      reason: 'rescope',
    })
  })
})

// LEGACY(remove-after: 2027-04): the uncollapsed replay fallback; removing it drops the uncollapsed replay path and the `sync.deltaCatchUp` setting.
describe('the replay fallback, config.json `sync.deltaCatchUp: "replay"`', () => {
  it('is chosen at startup only by that setting; the retired switches choose nothing', () => {
    const at = (json: string) => catchUpAtStartup(PodiumConfig.parse(JSON.parse(json)))
    expect(at('{"sync":{"deltaCatchUp":"replay"}}').replay).toBe(true)
    expect(at('{}').replay).toBe(false)
    expect(at('{"sync":{"deltaCatchUp":"collapsed"}}').replay).toBe(false)
    // An unknown value is ignored and the rest of the file kept, as for the thresholds.
    const unknown = PodiumConfig.parse({ sync: { deltaCatchUp: 'rewind', deltaGapCutoff: 9 } })
    expect(unknown.sync).toEqual({ deltaGapCutoff: 9 })
    expect(catchUpAtStartup(unknown).replay).toBe(false)
    // The live server's config.json still names both retired switches, on.
    const retired = '{"features":{"sync-delta-gap-cutoff":true,"sync-delta-collapse":true}}'
    expect(at(retired).replay).toBe(false)
  })

  it('serves the uncollapsed delta, unbounded, and the line says so', async () => {
    const catchUp = { ...catchUpOf(1, 1), replay: true }
    const f = fixture(catchUp)
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('every change\n')
    expect(f.delta.mock.calls[0]?.[0]).not.toHaveProperty('collapse')
    expect(catchUp.scanBound).not.toHaveBeenCalled()
    const line = await finished(log)
    expect(line).toMatchObject({ mode: 'delta', outcome: 'complete', collapsed: false, rows: HEAD })
    expect(line).not.toHaveProperty('scanBound')
    expect(line).not.toHaveProperty('scanned')
  })
})
