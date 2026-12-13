import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationDiscoveryWire } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationDeltaWire } from './active-refresh'
import { daemonDatabaseIdentity, machineReportsOf } from './db'
import {
  type ConversationPageInput,
  ConversationPages,
  type IndexRefreshJobInput,
} from './discovery-jobs'
import { createDiscoveryLoop } from './discovery-loop'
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
import { MachineReportSender } from './machine-reports/sender'
import type { DiscoveryWorkerClient } from './worker-client'

const dirs: string[] = []
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.useRealTimers()
})
const conversation = (id: string, title = id): ConversationDiscoveryWire => ({
  id,
  title,
  agentKind: 'codex',
  providerId: 'codex-jsonl',
})
const empty = (): ConversationDeltaWire => ({ changed: [], removed: [], diagnostics: [] })

function harness(dir = mkdtempSync(join(tmpdir(), 'found-conversations-'))) {
  if (!dirs.includes(dir)) dirs.push(dir)
  const dbReports = testReportStore(dir)
  const reports = machineReportsOf(dbReports)
  const disk = new Map<string, ConversationDiscoveryWire>()
  const deltas: ConversationDeltaWire[] = []
  const pages = new ConversationPages()
  const calls: {
    kind: string
    input: IndexRefreshJobInput & Partial<ConversationPageInput>
    stored: number
  }[] = []
  const worker = {
    runJob: vi.fn(
      async (kind: string, input: IndexRefreshJobInput & Partial<ConversationPageInput>) => {
        calls.push({
          kind,
          input,
          stored: reports.store.pending(20_000).filter((r) => r.type === 'foundConversation')
            .length,
        })
        if (kind === 'indexPage') return pages.next(input as ConversationPageInput)
        if (input.full)
          return pages.first(
            'snapshot',
            { ...empty(), changed: [...disk.values()] },
            input.pageSize ?? 250,
          )
        return deltas.shift() ?? empty()
      },
    ),
  } as unknown as DiscoveryWorkerClient
  const loop = createDiscoveryLoop({
    reports,
    workerClient: worker,
    background: true,
    intervalMs: 15_000,
  })
  stops.push(() => loop.stop())
  const pending = () => reports.store.pending(20_000).filter((r) => r.type === 'foundConversation')
  return { dir, dbReports, reports, disk, deltas, calls, loop, pending, worker }
}
const tick = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms)
}

function link(h: ReturnType<typeof harness>, state = fakeReportServerState()) {
  const sent: ReceivedFrame[] = []
  let connected = true
  const sender: MachineReportSender = new MachineReportSender({
    store: h.reports.store,
    databaseId: daemonDatabaseIdentity(h.dbReports.db).databaseId,
    linked: () => connected,
    send: loopbackReportServer(state, sent, () => sender),
  })
  stops.push(() => sender.close())
  const flush = async () => {
    for (let i = 0; i < 10; i++) {
      await tick()
      await sender.idle()
    }
  }
  return {
    sender,
    sent,
    state,
    flush,
    down: () => {
      connected = false
      sender.linkDown()
    },
    up: () => {
      connected = true
      sender.linkUp()
    },
  }
}

describe('saved found conversations', () => {
  it('keeps the configured freshness cadence after unchanged passes', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.loop.start()
    await tick()
    expect(h.calls).toHaveLength(1)
    for (let pass = 2; pass <= 4; pass++) {
      await tick(15_000)
      expect(h.calls).toHaveLength(pass)
    }
    expect(h.calls.every((c) => !c.input.full)).toBe(true)
  })

  it('stores three changes and two removals atomically; four later changes keep only the newest waiting value', async () => {
    vi.useFakeTimers()
    const h = harness()
    const transaction = h.dbReports.db.transaction.bind(h.dbReports.db)
    let depth = 0
    let transactions = 0
    vi.spyOn(h.dbReports.db, 'transaction').mockImplementation((fn) => {
      if (depth++ === 0) transactions++
      try {
        return transaction(fn)
      } finally {
        depth--
      }
    })
    h.deltas.push({
      changed: ['a', 'b', 'c'].map((id) => conversation(id)),
      removed: ['d', 'e'],
      diagnostics: [],
    })
    h.loop.start()
    await tick()
    expect(transactions).toBe(1)
    expect(h.pending()).toHaveLength(5)
    expect(h.pending().filter((r) => r.mark === 'removed')).toHaveLength(2)
    h.reports.store.saved(0, h.reports.store.position().issued, [])
    for (let n = 0; n < 4; n++) {
      h.deltas.push({ ...empty(), changed: [conversation('a', `title ${n}`)] })
      await tick(15_000)
    }
    expect(h.pending()).toHaveLength(1)
    expect(JSON.parse(h.pending()[0]!.body)).toMatchObject({ title: 'title 3' })
  })

  it('sends offline changes and removals after reconnect, even across a database reopen; unchanged restart sends no list', async () => {
    vi.useFakeTimers()
    let h = harness()
    h.disk.set('old', conversation('old'))
    const l = link(h)
    h.loop.start()
    l.up()
    await l.flush()
    l.down()
    h.disk.delete('old')
    h.disk.set('new', conversation('new'))
    h.deltas.push({ ...empty(), changed: [conversation('new')], removed: ['old'] })
    await tick(15_000)
    expect(h.pending()).toHaveLength(2)
    l.sender.close()
    h.loop.stop()
    closeTestReportStore(h.dbReports)
    h = harness(h.dir)
    h.disk.set('new', conversation('new'))
    const reconnected = link(h, l.state)
    h.loop.start()
    reconnected.up()
    await reconnected.flush()
    expect(reconnected.sent).toContainEqual(
      expect.objectContaining({ type: 'foundConversation', id: 'new' }),
    )
    expect(reconnected.sent).toContainEqual(
      expect.objectContaining({ type: 'foundConversation', id: 'old', removed: true }),
    )
    const serverRows = new Set<string>()
    for (const frame of [...l.sent, ...reconnected.sent]) {
      if (frame.type !== 'foundConversation' || !('id' in frame)) continue
      if ('removed' in frame) serverRows.delete(frame.id)
      else serverRows.add(frame.id)
    }
    expect([...serverRows]).toEqual(['new'])
    expect(h.calls.every((c) => !c.input.full)).toBe(true)
    expect(h.pending()).toEqual([])
    reconnected.sender.close()
    h.loop.stop()
    closeTestReportStore(h.dbReports)
    const unchanged = harness(h.dir)
    const restarted = link(unchanged, reconnected.state)
    unchanged.loop.start()
    restarted.up()
    await restarted.flush()
    expect(restarted.sent.filter((m) => m.type === 'machineReports')).toEqual([])
    expect(unchanged.calls.every((c) => !c.input.full)).toBe(true)
  })

  it('states 1,001 values in worker pages, one at a time, then the restated mark; same epoch reconnect requests no pages', async () => {
    vi.useFakeTimers()
    const h = harness()
    for (let i = 0; i < 1001; i++) h.disk.set(`c${i}`, conversation(`c${i}`))
    const original = h.reports.setFoundConversationSource.bind(h.reports)
    // Inspect the persisted preceding page before the source is asked for another.
    original(async function* () {
      const p = new ConversationPages()
      let page = p.first('pages', { ...empty(), changed: [...h.disk.values()] }, 250)
      let stored = 0
      while (true) {
        expect(h.pending()).toHaveLength(stored)
        yield page.changed
        stored += page.changed.length
        if (!page.next) break
        // The daemon event loop can run between each worker page.
        await Promise.resolve()
        page = p.next({ ...page.next, pageSize: 250 })
      }
    })
    h.reports.store.resume(1, 0, ['foundConversation'])
    expect(h.pending()).toHaveLength(0)
    await h.reports.store.restatePaged()
    const pending = h.pending()
    expect(pending).toHaveLength(1002)
    expect(pending.at(-1)?.mark).toBe('restated')
    h.reports.store.saved(1, h.reports.store.position().issued, [])
    const l = link(h, {
      ...fakeReportServerState(),
      epoch: 1,
      databaseId: daemonDatabaseIdentity(h.dbReports.db).databaseId,
      through: h.reports.store.position().confirmed,
    })
    l.up()
    await l.flush()
    expect(h.calls).toEqual([])
  })

  it('requests bounded pages from the worker and never reads the full set on the main thread', async () => {
    vi.useFakeTimers()
    const h = harness()
    for (let i = 0; i < 1001; i++) h.disk.set(`c${i}`, conversation(`c${i}`))
    h.reports.store.resume(1, 0, ['foundConversation'])
    await h.reports.store.restatePaged()
    expect(h.calls.map((c) => c.kind)).toEqual([
      'indexRefresh',
      'indexPage',
      'indexPage',
      'indexPage',
      'indexPage',
    ])
    expect(h.calls.map((c) => c.input.pageSize)).toEqual([250, 250, 250, 250, 250])
    expect(h.calls.map((c) => c.stored)).toEqual([0, 250, 500, 750, 1000])
    expect(() => h.reports.kinds.foundConversation.values()).toThrow()
    expect(h.pending().at(-1)?.mark).toBe('restated')
    expect(h.pending()).toHaveLength(1002)
  })

  it('an idle hour stores and sends no reports; 100 appends produce at most one value per refresh', async () => {
    vi.useFakeTimers()
    const h = harness()
    const l = link(h)
    h.loop.start()
    l.up()
    await l.flush()
    const issued = h.reports.store.position().issued
    l.sent.length = 0
    await tick(3_600_000)
    await l.flush()
    expect(h.reports.store.position().issued).toBe(issued)
    expect(l.sent.filter((m) => m.type === 'machineReports')).toEqual([])
    l.down()
    for (let i = 0; i < 100; i++) h.loop.markConversationDirty('/transcripts/a.jsonl')
    h.deltas.push({ ...empty(), changed: [conversation('a')] })
    const before = h.calls.length
    await tick(1_000)
    expect(h.calls.length - before).toBe(1)
    expect(h.pending()).toHaveLength(1)
    const issuedBefore = h.reports.store.position().issued
    const passesBefore = h.calls.length
    for (let append = 0; append < 100; append++) {
      h.loop.markConversationDirty('/transcripts/a.jsonl')
      h.deltas.splice(0, h.deltas.length, {
        ...empty(),
        changed: [conversation('a', `append ${append}`)],
      })
      await tick(600)
    }
    await tick(1_000)
    expect(h.reports.store.position().issued - issuedBefore).toBeLessThanOrEqual(
      h.calls.length - passesBefore,
    )
    expect(h.pending()).toHaveLength(1)
  })

  it('a failed epoch scan reports its diagnostic without a restated mark, then retries safely', async () => {
    vi.useFakeTimers()
    const h = harness()
    vi.spyOn(h.worker, 'runJob').mockRejectedValueOnce(new Error('worker scan failed'))
    h.reports.store.resume(1, 0, ['foundConversation', 'conversationScanDiagnostics'])
    await h.reports.store.restatePaged()
    expect(h.pending()).toEqual([])
    expect(h.reports.kinds.conversationScanDiagnostics.values()).toEqual([
      { diagnostics: [{ severity: 'error', message: 'worker scan failed' }] },
    ])
    h.disk.set('kept', conversation('kept'))
    await h.reports.store.restatePaged()
    expect(h.pending()).toHaveLength(2)
    expect(h.pending().at(-1)?.mark).toBe('restated')
    expect(h.reports.kinds.conversationScanDiagnostics.values()).toEqual([{ diagnostics: [] }])
  })

  it('stores diagnostics only when changed and reports an empty list once clean', async () => {
    vi.useFakeTimers()
    const h = harness()
    const warning = { severity: 'warning' as const, message: 'scan incomplete' }
    h.deltas.push({ ...empty(), diagnostics: [warning] })
    h.loop.start()
    await tick()
    const issued = h.reports.store.position().issued
    h.deltas.push({ ...empty(), diagnostics: [warning] })
    await tick(15_000)
    expect(h.reports.store.position().issued).toBe(issued)
    await tick(15_000)
    expect(h.reports.kinds.conversationScanDiagnostics.values()).toEqual([{ diagnostics: [] }])
    expect(h.reports.store.position().issued).toBe(issued + 1)
    await tick(15_000)
    expect(h.reports.store.position().issued).toBe(issued + 1)
  })

  it('a long title and path remain below the per-value wire limit', () => {
    const value = { ...conversation('long', 't'.repeat(16_384)), path: `/${'p'.repeat(4095)}` }
    const bytes = new TextEncoder().encode(JSON.stringify(value)).length
    console.info('found conversation long-title/path fixture bytes:', bytes)
    expect(bytes).toBeLessThan(64 * 1024)
  })
})
