/**
 * POD-7979 — THE DELTA GAP CUTOFF AT THE ROUTE. The route resolves the switch per request and
 * hands the threshold to the worker job (the producer, which refuses, is pinned in
 * `sync-worker/producer.engines.test.ts`); it answers the refusal in the vocabulary of the wire
 * version the request states, and logs the gap on every delta while the switch is on.
 */
import {
  CLIENT_WIRE_VERSION,
  SYNC_WIRE_VERSION_HEADER,
  SyncBootstrapRequired,
} from '@podium/protocol'
import { DEVICE_GRADE_PRINCIPAL } from '@podium/sync'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { BootstrapMetrics, DeltaJob } from '../sync-worker/types'
import { type SyncWorkerClient, SyncWorkerError } from '../sync-worker/worker-client'
import { bindRequestsTo, boundWorkspaceForTests } from '../test-support/workspace-binding'
import type { GapCutoff } from './gap-cutoff'
import { transferLog } from './route-support'
import { registerSyncRoutes, type SyncRouteDeps } from './routes'

afterEach(() => vi.restoreAllMocks())

/**
 * The refusal vocabulary of wire version 6, frozen here as that client's parser holds it: a
 * version-6 client refuses any other reason as corrupt content.
 */
const WIRE_6_REFUSAL = z.object({
  kind: z.literal('bootstrap-required'),
  reason: z.enum([
    'feed-identity-mismatch',
    'compacted-or-unknown',
    'corrupt-payload',
    'rescope',
    'future-cursor',
    'invalid-target',
  ]),
})

const HEAD = 20

function metricsOf(job: DeltaJob, outcome: string, gap?: number): BootstrapMetrics {
  return {
    transferId: job.transferId,
    phases: { capture: { ms: 1, bytes: 0 } },
    rows: 0,
    refs: 0,
    records: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    queueWaitMs: 0,
    outcome,
    ...(gap === undefined ? {} : { gap }),
    peakProcessRss: 0,
    heapBefore: 0,
    heapAfterPrefetch: 0,
  }
}

/**
 * A worker whose producer stands at head {@link HEAD}: with a cutoff in the job it measures the
 * gap and refuses past it, as `producer.ts` does.
 */
function fixture(gate?: GapCutoff) {
  const bytes = new TextEncoder().encode('opaque worker bytes\n')
  const delta = vi.fn<SyncWorkerClient['delta']>((job) => {
    const gap = job.gapCutoff === undefined ? undefined : HEAD - job.from
    if (gap !== undefined && gap > job.gapCutoff!) {
      const refused = Promise.reject(new SyncWorkerError('gap-too-large'))
      refused.catch(() => {})
      return {
        meta: refused,
        body: new ReadableStream(),
        completed: Promise.resolve({
          metrics: metricsOf(job, 'gap-too-large', gap),
          reason: 'gap-too-large' as const,
        }),
      }
    }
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
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
      completed: Promise.resolve({ metrics: metricsOf(job, 'complete', gap) }),
    }
  })
  const bootstrap = vi.fn<SyncWorkerClient['bootstrap']>(delta as never)
  const collections = vi.fn<SyncWorkerClient['collections']>(delta as never)
  const accessMoved = vi.fn(async (_principal: unknown, _seq: number) => false)
  const forbidden = vi.fn((): never => {
    throw new Error('main-thread data read')
  })
  const deps: SyncRouteDeps = {
    principal: vi.fn(async () => DEVICE_GRADE_PRINCIPAL),
    authority: { captureHead: forbidden, changesRange: forbidden },
    serving: {
      identity: async () => ({ feedId: 'f', epoch: 'e' }),
      retentionFloor: forbidden,
      accessMovedAfter: accessMoved,
    },
    worker: () => ({ bootstrap, delta, collections }),
    workspaceOf: boundWorkspaceForTests,
    ...(gate === undefined ? {} : { gapCutoff: gate }),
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
  return { app, delta, bootstrap, collections, accessMoved, request }
}

/** A cutoff of `threshold` changes whose switch reads `on`. */
const gateOf = (threshold: number, on: boolean | 'unreadable' = true) => {
  const enabled = vi.fn(async () => {
    if (on === 'unreadable') throw new Error('settings unreadable')
    return on
  })
  return { threshold: () => threshold, enabled } satisfies GapCutoff
}

/** The fields of the one 'sync transfer finished' line a request logged. */
function finished(log: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const calls = log.mock.calls.filter((call) => call[0] === 'sync transfer finished')
  expect(calls).toHaveLength(1)
  return calls[0]![1] as Record<string, unknown>
}

const v7 = String(CLIENT_WIRE_VERSION)

describe('switch off', () => {
  it.each([
    ['no cutoff wired', undefined],
    ['the switch off', gateOf(1, false)],
  ])('%s: every gap is served, the job carries no cutoff, and the log line is unchanged', async (_name, gate) => {
    const f = fixture(gate)
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('opaque worker bytes\n')
    expect(f.delta.mock.calls[0]?.[0]).not.toHaveProperty('gapCutoff')
    const line = finished(log)
    expect(line).not.toHaveProperty('gap')
    expect(line).not.toHaveProperty('gapCutoff')
    expect(line).toMatchObject({ mode: 'delta', outcome: 'complete' })
  })

  it('a switch that cannot be read serves the delta, as before the switch existed', async () => {
    const f = fixture(gateOf(1, 'unreadable'))
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(f.delta.mock.calls[0]?.[0]).not.toHaveProperty('gapCutoff')
  })
})

describe('switch on', () => {
  it('resolves the switch once per request and hands the threshold to the job', async () => {
    const gate = gateOf(17_000)
    const f = fixture(gate)
    await (await f.request(5, v7)).text()
    await (await f.request(6, v7)).text()
    expect(gate.enabled).toHaveBeenCalledTimes(2)
    expect(f.delta.mock.calls.map(([job]) => job.gapCutoff)).toEqual([17_000, 17_000])
  })

  it('gap <= threshold: served as today, and the line carries the gap and the cutoff', async () => {
    const f = fixture(gateOf(HEAD))
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('opaque worker bytes\n')
    expect(finished(log)).toMatchObject({
      mode: 'delta',
      outcome: 'complete',
      gap: HEAD,
      gapCutoff: HEAD,
    })
  })

  it('a client on the new wire version is told gap-too-large; the line names the cutoff', async () => {
    const f = fixture(gateOf(HEAD - 1))
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0, v7)
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body).toEqual({ kind: 'bootstrap-required', reason: 'gap-too-large' })
    expect(SyncBootstrapRequired.safeParse(body).success).toBe(true)
    expect(finished(log)).toMatchObject({
      mode: 'delta',
      outcome: 'gap-too-large',
      recoveryReason: 'gap-cutoff',
      gap: HEAD,
      gapCutoff: HEAD - 1,
    })
  })

  it('a client one version behind (no version header) is told compacted-or-unknown, in its own vocabulary', async () => {
    const f = fixture(gateOf(HEAD - 1))
    const log = vi.spyOn(transferLog, 'info')
    const response = await f.request(0)
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body).toEqual({ kind: 'bootstrap-required', reason: 'compacted-or-unknown' })
    expect(WIRE_6_REFUSAL.safeParse(body).success).toBe(true)
    // The new reason would be corrupt content to that client: the downgrade is load-bearing.
    expect(
      WIRE_6_REFUSAL.safeParse({ kind: 'bootstrap-required', reason: 'gap-too-large' }).success,
    ).toBe(false)
    // The server's own line still tells the cutoff from retention.
    expect(finished(log)).toMatchObject({ outcome: 'gap-too-large', recoveryReason: 'gap-cutoff' })
    expect(f.delta.mock.calls[0]?.[0].wireVersion).toBe(6)
  })

  it("answers as a rescope when the viewer's access moved in the gap it would not read", async () => {
    const f = fixture(gateOf(HEAD - 1))
    f.accessMoved.mockImplementation(async () => true)
    for (const wire of [v7, undefined]) {
      const response = await f.request(0, wire)
      expect(await response.json()).toEqual({ kind: 'bootstrap-required', reason: 'rescope' })
    }
    expect(f.accessMoved).toHaveBeenLastCalledWith(DEVICE_GRADE_PRINCIPAL, 0)
  })
})

describe('the wire version a sync request states', () => {
  it.each([
    ['none', undefined, 6],
    ['6', '6', 6],
    ['7', '7', 7],
  ])('%s: the jobs of every route carry %s', async (_name, wire, expected) => {
    const f = fixture()
    const headers = {
      'accept-encoding': 'identity',
      'content-type': 'application/json',
      ...(wire === undefined ? {} : { [SYNC_WIRE_VERSION_HEADER]: wire }),
    }
    await (await f.request(0, wire)).text()
    await (await f.app.request('/sync/bootstrap', { headers })).text()
    await (
      await f.app.request('/sync/collections', {
        method: 'POST',
        headers,
        body: JSON.stringify({ instances: [{ collection: 'session.live', part: 'main' }] }),
      })
    ).text()
    expect(f.delta.mock.calls[0]?.[0].wireVersion).toBe(expected)
    expect(f.bootstrap.mock.calls[0]?.[0].wireVersion).toBe(expected)
    expect(f.collections.mock.calls[0]?.[0].wireVersion).toBe(expected)
  })

  it.each(['5', '8', 'seven', '07', ''])('refuses %j with 426 before admission', async (wire) => {
    const f = fixture()
    expect((await f.request(0, wire)).status).toBe(426)
    expect(f.delta).not.toHaveBeenCalled()
  })
})
