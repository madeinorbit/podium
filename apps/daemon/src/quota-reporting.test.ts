import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harnessAccount } from '@podium/harness'
import { makeQuotaFetcher, probeAccountQuota } from '@podium/harness/inventory'
import { type AgentQuotaWire, asMachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS, type QuotaHistorySampleWire } from '@podium/protocol'
import {
  equalMachineQuota,
  MACHINE_QUOTA_MIN_GAP_MS,
  MACHINE_REPORT_KINDS,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { refreshInventory } from './control/inventory'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from './fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import type { HarnessManagementContext } from './harness-management'
import { MachineReportSender } from './machine-reports/sender'
import {
  MachineQuotaReporting,
  QUOTA_SAMPLE_BOOT_DELAY_MS,
  quotaHistoryChunks,
} from './quota-reporting'

const dirs: string[] = []
const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const AT = Date.parse('2026-12-10T00:00:00.000Z')
const agent = (usedPercent = 20, reset = '2026-12-11T00:00:00.000Z'): AgentQuotaWire => ({
  agent: 'codex',
  status: 'ok',
  account: { email: 'person@example.com' },
  windows: [{ key: 'weekly', label: 'Weekly', usedPercent, resetsAt: reset, windowMinutes: 10080 }],
  fetchedAt: new Date().toISOString(),
})

function harness(dir?: string, server = fakeReportServerState()) {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'quota-report-'))
    dirs.push(dir)
  }
  const reports = testReportStore(dir)
  const { store, kinds } = machineReportsOf(reports)
  const sent: ReceivedFrame[] = []
  const h = {
    linked: true,
    working: false,
    loggedIn: true,
    used: 20,
    reset: '2026-12-11T00:00:00.000Z',
  }
  const fetch = vi.fn(async () => [agent(h.used, h.reset)])
  const context = {
    machineId: asMachineId('machine'),
    quotaFetcher: { getAgentQuota: fetch },
    homeQuota: async () => [],
  } as unknown as HarnessManagementContext
  const scanHistory = vi.fn(
    async (): Promise<QuotaHistorySampleWire[]> => [
      {
        agent: 'codex',
        machineId: 'machine',
        windowKey: 'weekly',
        label: 'Weekly',
        usedPercent: 12,
        resetsAtMs: AT + 86400000,
        windowMinutes: 10080,
        atMs: AT,
      },
    ],
  )
  const reporter = new MachineQuotaReporting({
    db: reports.db,
    reading: kinds.machineQuota,
    history: kinds.machineQuotaHistory,
    context,
    hasLogin: () => h.loggedIn,
    working: () => h.working,
    scanHistory,
  })
  context.quotaReporting = reporter
  const sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    linked: () => h.linked,
    send: loopbackReportServer(server, sent, () => sender),
  })
  closers.push(() => {
    reporter.close()
    sender.close()
  })
  return {
    h,
    dir,
    reports,
    store,
    kinds,
    sent,
    sender,
    reporter,
    context,
    fetch,
    scanHistory,
    server,
  }
}
const quota = (sent: ReceivedFrame[]) => sent.filter((frame) => frame.type === 'machineQuota')
const flush = async () => {
  await vi.advanceTimersByTimeAsync(0)
}

describe('machine quota reports', () => {
  it('two provider reads of one fixture differ only in fetch time, which equality ignores', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const home = mkdtempSync(join(tmpdir(), 'quota-provider-'))
    dirs.push(home)
    mkdirSync(join(home, '.codex'))
    writeFileSync(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'fixture-token' } }),
    )
    const fetch = vi.fn(async () =>
      Response.json({
        email: 'person@example.com',
        plan_type: 'plus',
        rate_limit: {
          primary_window: {
            used_percent: 20,
            limit_window_seconds: 604800,
            reset_at: (AT + 86400000) / 1000,
          },
        },
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const account = harnessAccount('codex', home, {})
    const reader = makeQuotaFetcher({
      fetchers: [{ key: 'codex', fetch: (opts) => probeAccountQuota('codex', account, opts) }],
    })
    const first = { agents: await reader.getAgentQuota(true), sampledAt: new Date().toISOString() }
    vi.setSystemTime(AT + 1000)
    const second = { agents: await reader.getAgentQuota(true), sampledAt: new Date().toISOString() }
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(first.agents).toMatchObject([
      { status: 'ok', windows: [{ key: 'weekly', usedPercent: 20 }] },
    ])
    expect(first).not.toEqual(second)
    expect(equalMachineQuota(first, second)).toBe(true)
  })

  it('unchanged samples store one value; percentage and rollover changes coalesce until the five-minute gap', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const f = harness()
    f.sender.linkUp()
    await flush()
    expect(await f.reporter.sample()).toBe(true)
    await flush()
    const issued = f.store.position().issued
    vi.setSystemTime(AT + 1000)
    expect(await f.reporter.sample()).toBe(false)
    expect(f.store.position().issued).toBe(issued)
    f.h.used = 30
    expect(await f.reporter.sample()).toBe(true)
    f.h.reset = '2026-12-18T00:00:00.000Z'
    expect(await f.reporter.sample()).toBe(true)
    await flush()
    expect(quota(f.sent)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(MACHINE_QUOTA_MIN_GAP_MS - 1000)
    expect(quota(f.sent)).toHaveLength(2)
    expect(quota(f.sent)[1]).toMatchObject({
      agents: [{ windows: [{ usedPercent: 30, resetsAt: f.h.reset }] }],
    })
  })

  it('keeps only the newest offline reading and sends it when the link returns', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const f = harness()
    f.h.linked = false
    await f.reporter.sample()
    f.h.used = 35
    await f.reporter.sample()
    expect(f.store.waiting().count).toBe(1)
    expect(quota(f.sent)).toHaveLength(0)
    f.h.linked = true
    f.sender.linkUp()
    await flush()
    expect(quota(f.sent)).toHaveLength(1)
    expect(quota(f.sent)[0]).toMatchObject({ agents: [{ windows: [{ usedPercent: 35 }] }] })
    expect(f.store.waiting().count).toBe(0)
  })

  it('reopening the database neither scans history twice nor sends an unchanged value again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const first = harness()
    first.sender.linkUp()
    await flush()
    await first.reporter.reportHistory()
    await first.reporter.sample()
    await flush()
    expect(first.scanHistory).toHaveBeenCalledTimes(1)
    first.reporter.close()
    first.sender.close()
    closeTestReportStore(first.reports)
    const next = harness(first.dir, first.server)
    next.sender.linkUp()
    await flush()
    await next.reporter.reportHistory()
    expect(await next.reporter.sample()).toBe(false)
    await flush()
    expect(next.scanHistory).not.toHaveBeenCalled()
    expect(quota(next.sent)).toHaveLength(0)
  })

  it('history reports fit their byte limit, preserve observation order, and mark completion atomically', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const f = harness()
    const sample = (await f.scanHistory())[0]!
    const samples = Array.from({ length: 1000 }, (_, i) => ({
      ...sample,
      label: '😀'.repeat(50),
      atMs: AT + 1000 - i,
    }))
    const chunks = quotaHistoryChunks(samples)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.flat().map((s) => s.atMs)).toEqual(
      samples.map((s) => s.atMs).sort((a, b) => a - b),
    )
    for (const chunk of chunks)
      expect(Buffer.byteLength(JSON.stringify({ samples: chunk }))).toBeLessThanOrEqual(
        MACHINE_REPORT_KINDS.machineQuotaHistory.maxBytes,
      )
    f.scanHistory.mockResolvedValue(samples)
    const write = f.kinds.machineQuotaHistory.report.bind(f.kinds.machineQuotaHistory)
    const report = vi
      .spyOn(f.kinds.machineQuotaHistory, 'report')
      .mockImplementationOnce((body) => write(body))
      .mockImplementationOnce(() => {
        throw new Error('disk full')
      })
    await expect(f.reporter.reportHistory()).rejects.toThrow('disk full')
    expect(f.store.waiting().count).toBe(0)
    report.mockRestore()
    await f.reporter.reportHistory()
    expect(f.store.waiting().count).toBe(chunks.length)
    await f.reporter.reportHistory()
    expect(f.store.waiting().count).toBe(chunks.length)
  })

  it('samples 30 seconds after start, every five minutes while working; at most 13 reports per hour', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const f = harness()
    f.h.working = true
    f.sender.linkUp()
    await flush()
    f.reporter.start()
    await vi.advanceTimersByTimeAsync(QUOTA_SAMPLE_BOOT_DELAY_MS - 1)
    expect(f.fetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.fetch).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 12; i++) {
      f.h.used += 1
      await vi.advanceTimersByTimeAsync(MACHINE_QUOTA_MIN_GAP_MS)
    }
    expect(quota(f.sent).length).toBeLessThanOrEqual(13)
    expect(f.fetch).toHaveBeenCalledTimes(13)
  })

  it('an idle unchanged machine sends nothing more; a machine without a login never samples', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const f = harness()
    f.sender.linkUp()
    await flush()
    await f.reporter.sample()
    await flush()
    f.sent.length = 0
    f.reporter.start()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(f.fetch).toHaveBeenCalledTimes(4)
    expect(quota(f.sent)).toHaveLength(0)
    f.h.loggedIn = false
    f.fetch.mockClear()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it('machine.refresh with quota samples at once and leaves inventory alone', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(AT)
    const f = harness()
    expect(MACHINE_QUERY_KINDS.machineRefresh.request.parse({ what: ['quota'] })).toEqual({
      what: ['quota'],
    })
    await expect(
      refreshInventory(f.context, { what: ['quota'] }, new AbortController().signal),
    ).resolves.toEqual({ changed: true })
    expect(f.fetch).toHaveBeenCalledTimes(1)
    expect(f.store.waiting().count).toBe(1)
  })
})
