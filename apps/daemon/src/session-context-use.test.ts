import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId, type ContextSummary } from '@podium/model'
import type { DaemonMessage, SessionContextUseReport } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { machineReportsOf } from './db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { MachineReportSender } from './machine-reports/sender'
import { createSessionContextUse } from './session-context-use'

const SESSION = asSessionId('context-use-session')
const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

const at = '2026-12-10T12:00:00.000Z'
const measurement = (percent: number): ContextSummary => ({
  version: 1,
  status: 'available',
  sample: {
    id: 'context-sample',
    at,
    bindingVersion: 1,
    observerGeneration: 1,
    contextRevision: 1,
    turnEpoch: 0,
  },
  occupancy: {
    basis: 'current-context',
    usedTokens: { value: percent * 1000, source: 'test', accuracy: 'reported' },
    percent: { value: percent, source: 'test', accuracy: 'reported' },
  },
  effectiveCapacity: { value: 100_000, source: 'test', accuracy: 'reported', basis: 'native' },
})
const rich = (context: ContextSummary): DaemonMessage => ({
  type: 'runtimeEvent',
  sessionId: SESSION,
  deliveryId: 'context-delivery',
  event: {
    t: 'metadata',
    change: { kind: 'context-observation', context },
    at,
    provenance: 'live',
    cursor: { segmentId: 'test-context', components: { seq: 1 } },
    observerGeneration: 1,
    turnEpoch: 0,
  },
})

function daemon() {
  const dir = mkdtempSync(join(tmpdir(), 'context-use-'))
  dirs.push(dir)
  const reports = testReportStore(dir)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const server = fakeReportServerState()
  const sender: MachineReportSender = new MachineReportSender({
    store,
    databaseId: 'context-use-test-database',
    linked: () => true,
    send: loopbackReportServer(server, sent, () => sender),
  })
  const keeper = createSessionContextUse({
    report: kinds.sessionContextUse,
    releaseGap: (key) => sender.releaseGap(key),
  })
  const settle = async () => {
    for (let n = 0; n < 6; n++) {
      await sender.idle()
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  return {
    keeper,
    sender,
    settle,
    store,
    kinds,
    saved: () =>
      sent.filter((frame) => frame.type === 'sessionContextUse') as SessionContextUseReport[],
  }
}

describe('saved context measurements on the daemon', () => {
  it('captures real rich and percent-only measurements; pending, unsupported and stale store nothing', () => {
    const d = daemon()
    const value = measurement(42.4)
    d.keeper.sent(rich(value))
    expect(d.kinds.sessionContextUse.values()[0]).toMatchObject({
      usedTokens: 42_400,
      capacityTokens: 100_000,
      percent: 42,
      measuredAt: at,
    })
    const before = d.store.position()
    if (value.status !== 'available') throw new Error('test sample')
    d.keeper.sent(
      rich({ ...value, status: 'stale', reason: { code: 'offline', message: 'offline' } }),
    )
    d.keeper.sent(
      rich({
        version: 1,
        status: 'pending',
        revision: value.sample,
        reason: { code: 'compaction', message: 'pending' },
      }),
    )
    d.keeper.sent(
      rich({
        version: 1,
        status: 'unsupported',
        reason: { code: 'unsupported', message: 'unsupported' },
      }),
    )
    expect(d.store.position()).toEqual(before)
    d.keeper.sent({ type: 'agentContext', sessionId: SESSION, percent: 0, at })
    expect(d.kinds.sessionContextUse.values()[0]).toMatchObject({
      usedTokens: null,
      capacityTokens: null,
      percent: 0,
      measuredAt: at,
    })
    const zero = d.store.position()
    d.keeper.sent({
      type: 'agentContext',
      sessionId: SESSION,
      percent: 0,
      at: '2026-12-10T12:00:01.000Z',
    })
    expect(d.store.position()).toEqual(zero)
    d.keeper.drop(SESSION)
    expect(d.kinds.sessionContextUse.values()).toEqual([])
  })

  it('100 measurements in five minutes send at most six report rows and deliver the last one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'], now: Date.parse(at) })
    const d = daemon()
    try {
      d.sender.linkUp()
      await d.settle()
      for (let n = 0; n < 100; n++) {
        d.keeper.sent({
          type: 'agentContext',
          sessionId: SESSION,
          percent: n,
          at: new Date().toISOString(),
        })
        await d.settle()
        await vi.advanceTimersByTimeAsync(3000)
      }
      await d.settle()
      expect(d.saved().length).toBeLessThanOrEqual(6)
      expect(d.saved().at(-1)?.percent).toBe(99)
      expect(d.store.waiting().count).toBe(0)
      d.keeper.retain(new Set())
      expect(d.kinds.sessionContextUse.values()).toEqual([])
    } finally {
      d.sender.close()
    }
  })
})
