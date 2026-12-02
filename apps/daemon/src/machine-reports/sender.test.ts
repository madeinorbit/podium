/**
 * Machine reports on the daemon (POD-7725): the numbers, the one sender, the handshake and
 * epochs, refusals, value kinds and the generic value table, over a real daemon database. The
 * server is played by the test: by hand where the test decides what it answers, else by the fake
 * server of `fixtures/report-server.ts`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type DaemonMessage,
  MACHINE_REPORT_BATCH_MAX_BYTES,
  MACHINE_REPORT_BATCH_MAX_ITEMS,
  MACHINE_REPORT_KINDS,
  type MachineReportKindSpec,
  type MachineReportsMessage,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  daemonDatabaseIdentity,
  type MachineReportStore,
  machineReportsOf,
  openMachineReportStore,
  type ReportEvent,
  type ReportStore,
  type ReportValue,
} from '../db'
import {
  type FakeReportServerState,
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from '../fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { MachineReportSender } from './sender'

afterEach(() => {
  releaseTestReportStores()
  vi.useRealTimers()
})

/** A test kind. The daemon checks no shape, so any body schema stands in. */
const testKind = (kind: string, form: 'event' | 'value', maxBytes = 64 * 1024) =>
  ({
    kind,
    form,
    body: MACHINE_REPORT_KINDS.machineCommandStarted.body,
    maxBytes,
  }) as unknown as MachineReportKindSpec

interface Probe {
  n: number
  pad?: string
}
interface Setting {
  key: string
  v: number
}

interface Harness {
  readonly dir: string
  readonly reports: ReportStore
  readonly store: MachineReportStore
  readonly sender: MachineReportSender
  readonly sent: ReceivedFrame[]
  readonly probe: ReportEvent<Probe>
  readonly big: ReportEvent<Probe>
  readonly setting: ReportValue<Setting>
  readonly gapped: ReportValue<Setting>
  linked: boolean
}

/**
 * A daemon over the database in `dir` with four test kinds. `server` answers its frames; without
 * one the test answers by hand.
 */
function harness(opts: { dir?: string; server?: FakeReportServerState } = {}): Harness {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'podium-machine-reports-'))
  const reports = testReportStore(dir)
  const store = openMachineReportStore(reports.db, reports)
  const sent: ReceivedFrame[] = []
  const h = {
    dir,
    reports,
    store,
    sent,
    linked: true,
    probe: store.event(testKind('testProbe', 'event')) as unknown as ReportEvent<Probe>,
    big: store.event(testKind('testBig', 'event', 200 * 1024)) as unknown as ReportEvent<Probe>,
    setting: store.value(testKind('testSetting', 'value'), {
      key: (body) => (body as unknown as Setting).key,
    }) as unknown as ReportValue<Setting>,
    gapped: store.value(testKind('testGapped', 'value'), {
      key: (body) => (body as unknown as Setting).key,
      minGapMs: 1_000,
    }) as unknown as ReportValue<Setting>,
  } as Harness
  const server = opts.server
  const toServer = server
    ? loopbackReportServer(server, sent, () => h.sender)
    : (message: DaemonMessage) => sent.push(message)
  ;(h as { sender: MachineReportSender }).sender = new MachineReportSender({
    store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: toServer,
    linked: () => h.linked,
  })
  return h
}

const batches = (h: Harness) =>
  h.sent.filter((m): m is MachineReportsMessage => m.type === 'machineReports')
const kindsOf = (batch: MachineReportsMessage | undefined) => batch?.items.map((i) => i.kind)
const flush = async (h: Harness): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await h.sender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}
const TEST_KINDS = ['testProbe', 'testBig', 'testSetting', 'testGapped']
const resume = (h: Harness, epoch: number, through: number, kinds?: string[]) =>
  h.sender.onResume({
    type: 'machineReportsResume',
    epoch,
    through,
    kinds: kinds ?? TEST_KINDS,
  })
const save = (
  h: Harness,
  batch: MachineReportsMessage,
  refused: { seq: number; reason: 'unknown-kind' | 'invalid' | 'too-large' | 'not-yours' }[] = [],
) =>
  h.sender.onSaved({
    type: 'machineReportsSaved',
    epoch: batch.epoch,
    through: batch.items.at(-1)!.seq,
    refused,
  })

describe('report numbers', () => {
  it('are never used twice: not after the table emptied, and not after a restart (1)', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    expect([h.probe.report({ n: 1 }), h.probe.report({ n: 2 })]).toEqual([1, 2])
    await flush(h)
    save(h, batches(h)[0]!)
    expect(h.store.waiting().count).toBe(0)
    // The table is empty; the next number still follows the last one given out.
    expect(h.probe.report({ n: 3 })).toBe(3)
    h.sender.close()
    closeTestReportStore(h.reports)
    // A restart: a new connection on the same database.
    const again = harness({ dir: h.dir })
    expect(again.store.position()).toMatchObject({ epoch: 1, issued: 3 })
    expect(again.probe.report({ n: 4 })).toBe(4)
  })
})

describe('the sender', () => {
  it('states the history first and sends nothing before the server answers (C)', async () => {
    const h = harness()
    h.probe.report({ n: 1 })
    h.sender.linkUp()
    await flush(h)
    expect(h.sent).toEqual([
      expect.objectContaining({ type: 'machineReportsState', epoch: 0, issued: 1, confirmed: 0 }),
    ])
    expect((h.sent[0] as { waiting: number }).waiting).toBe(1)
    resume(h, 1, 0)
    expect(kindsOf(batches(h)[0])).toEqual(['testProbe'])
  })

  it('sends a single report at once when idle, and has no resend timer (5)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.probe.report({ n: 1 })
    await h.sender.idle()
    // Out within the same turn of the event loop: no timer ran.
    expect(batches(h)).toHaveLength(1)
    // Unanswered, it is not sent again, however long the server takes.
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(batches(h)).toHaveLength(1)
    expect(timers).not.toHaveBeenCalled()
    // It goes again after the next handshake.
    h.sender.linkDown()
    h.sender.linkUp()
    resume(h, 1, 0)
    expect(batches(h)).toHaveLength(2)
    expect(batches(h)[1]!.items.map((i) => i.seq)).toEqual(batches(h)[0]!.items.map((i) => i.seq))
  })

  it('keeps one batch in flight; reports made meanwhile collect into few batches (4, E)', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.probe.report({ n: 0 })
    await flush(h)
    expect(batches(h)).toHaveLength(1)
    // 1,000 reports while the first batch is in flight: nothing more goes out.
    for (let n = 1; n <= 1_000; n++) h.probe.report({ n })
    await flush(h)
    expect(batches(h)).toHaveLength(1)
    // Each answer lets the next batch go, as full as the limits allow.
    for (let i = 0; i < 20 && h.store.waiting().count > 0; i++) {
      save(h, batches(h).at(-1)!)
      await flush(h)
    }
    expect(h.store.waiting().count).toBe(0)
    // The server commits once per batch: 1 + ceil(1000 / 256) = 5 commits for 1,001 reports.
    expect(batches(h)).toHaveLength(1 + Math.ceil(1_000 / MACHINE_REPORT_BATCH_MAX_ITEMS))
    for (const batch of batches(h))
      expect(batch.items.length).toBeLessThanOrEqual(MACHINE_REPORT_BATCH_MAX_ITEMS)
    // In number order, every number once.
    const seqs = batches(h).flatMap((b) => b.items.map((i) => i.seq))
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(1_001)
  })

  it('keeps a batch under 1 MiB (E)', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    const pad = 'x'.repeat(150 * 1024)
    h.sender.linkDown()
    for (let n = 0; n < 12; n++) h.big.report({ n, pad })
    h.sender.linkUp()
    resume(h, 1, 0)
    const first = batches(h)[0]!
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(MACHINE_REPORT_BATCH_MAX_BYTES + 4096)
    expect(first.items).toHaveLength(Math.floor(MACHINE_REPORT_BATCH_MAX_BYTES / (150 * 1024)))
  })

  it('sends nothing without machine.reports.v1 on both sides; the reports wait (18)', async () => {
    const h = harness()
    h.linked = false
    h.sender.linkUp()
    h.probe.report({ n: 1 })
    h.setting.set({ key: 'a', v: 1 })
    await flush(h)
    expect(h.sent).toEqual([])
    expect(h.store.waiting().count).toBe(2)
  })
})

describe('refusals', () => {
  it('deletes a refused report, counts it, and does not stop the ones after it (7)', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.sender.linkDown()
    h.probe.report({ n: 1 })
    h.probe.report({ n: 2 })
    h.probe.report({ n: 3 })
    h.sender.linkUp()
    resume(h, 1, 0)
    const batch = batches(h)[0]!
    save(h, batch, [{ seq: batch.items[1]!.seq, reason: 'invalid' }])
    expect(h.store.waiting().count).toBe(0)
    h.probe.report({ n: 4 })
    await flush(h)
    expect(kindsOf(batches(h)[1])).toEqual(['testProbe'])
    expect(h.sender.stats().kinds['testProbe']).toMatchObject({
      sent: 4,
      saved: 2,
      refused: { invalid: 1 },
    })
  })

  it('drops a body over its kind limit on the daemon and counts it as too-large (7)', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.sender.linkDown()
    h.probe.report({ n: 1, pad: 'x'.repeat(70 * 1024) })
    h.probe.report({ n: 2 })
    h.sender.linkUp()
    resume(h, 1, 0)
    expect(batches(h)[0]!.items.map((i) => (i.body as Probe).n)).toEqual([2])
    expect(h.sender.stats().kinds['testProbe']?.refused).toEqual({ 'too-large': 1 })
  })

  it('drops an event of a kind the server does not know; reports a value of one again once it does (7, I)', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.sender.linkDown()
    h.probe.report({ n: 1 })
    h.setting.set({ key: 'a', v: 1 })
    h.sender.linkUp()
    resume(h, 1, 0, ['testBig'])
    const batch = batches(h)[0]!
    save(
      h,
      batch,
      batch.items.map((item) => ({ seq: item.seq, reason: 'unknown-kind' as const })),
    )
    expect(h.store.waiting().count).toBe(0)
    expect(h.sender.stats().kinds['testProbe']?.refused).toEqual({ 'unknown-kind': 1 })
    // A server that now knows the kinds: the value comes again, the event does not.
    h.sender.linkDown()
    h.sender.linkUp()
    resume(h, 1, batch.items.at(-1)!.seq)
    await flush(h)
    expect(batches(h)[1]!.items).toEqual([
      expect.objectContaining({ kind: 'testSetting', body: { key: 'a', v: 1 } }),
    ])
  })
})

describe('epochs', () => {
  it('in a new epoch keeps what waits and reports every current value again (9, 10, 11)', async () => {
    // The server knows the test kinds: a value kind is reported again only to a server that does.
    const server = fakeReportServerState(TEST_KINDS)
    const h = harness({ server })
    h.sender.linkUp()
    await flush(h)
    h.setting.set({ key: 'a', v: 1 })
    h.setting.set({ key: 'b', v: 2 })
    await flush(h)
    expect(h.store.waiting().count).toBe(0)
    // The link drops; an event and one changed value wait.
    h.sender.linkDown()
    h.linked = false
    h.probe.report({ n: 9 })
    h.setting.set({ key: 'a', v: 3 })
    // The server's history started over (a new disk, a restored backup on either side).
    const restarted = fakeReportServerState(TEST_KINDS)
    const again = harness({ dir: h.dir, server: restarted })
    h.sender.close()
    again.sender.linkUp()
    // The re-reported values may travel in a later batch than what waited: until nothing waits.
    for (let i = 0; i < 20; i++) {
      await flush(again)
      if (again.store.waiting().count === 0 && batches(again).length > 0) break
    }
    const frames = batches(again)
    // What waited goes first, from its own numbers; then each current value again.
    const items = frames.flatMap((b) => b.items)
    expect(items.map((i) => [i.kind, i.body])).toEqual([
      ['testProbe', { n: 9 }],
      ['testSetting', { key: 'a', v: 3 }],
      ['testSetting', { key: 'b', v: 2 }],
    ])
    expect(again.store.position().epoch).toBe(restarted.epoch)
    expect(again.store.waiting().count).toBe(0)
  })

  it('in the same epoch deletes what the server saved while the link was down', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.probe.report({ n: 1 })
    h.probe.report({ n: 2 })
    await flush(h)
    // The answer was lost with the link; the server saved through 1.
    h.sender.linkDown()
    h.sender.linkUp()
    resume(h, 1, 1)
    expect(
      batches(h)
        .at(-1)!
        .items.map((i) => (i.body as Probe).n),
    ).toEqual([2])
  })

  it('ignores an answer of another epoch for the batch in flight', async () => {
    const h = harness()
    h.sender.linkUp()
    resume(h, 2, 0)
    h.probe.report({ n: 1 })
    await flush(h)
    h.sender.onSaved({ type: 'machineReportsSaved', epoch: 1, through: 1, refused: [] })
    expect(h.store.waiting().count).toBe(1)
  })
})

describe('value kinds', () => {
  it('keep only the newest value per key while offline; an unchanged value stores nothing (13)', () => {
    const h = harness()
    expect(h.setting.set({ key: 'a', v: 1 })).toBeDefined()
    expect(h.setting.set({ key: 'a', v: 1 })).toBeUndefined()
    h.setting.set({ key: 'a', v: 2 })
    h.setting.set({ key: 'b', v: 1 })
    expect(h.store.pending(10).map((r) => [r.type, JSON.parse(r.body)])).toEqual([
      ['testSetting', { key: 'a', v: 2 }],
      ['testSetting', { key: 'b', v: 1 }],
    ])
  })

  it('with a smallest gap send at most one report of a key in the gap, and the last value always (13)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    const server = fakeReportServerState()
    const h = harness({ server })
    h.sender.linkUp()
    await flush(h)
    h.gapped.set({ key: 'a', v: 1 })
    await flush(h)
    h.gapped.set({ key: 'a', v: 2 })
    await flush(h)
    h.gapped.set({ key: 'a', v: 3 })
    await flush(h)
    const sentValues = () =>
      batches(h)
        .flatMap((b) => b.items)
        .map((i) => (i.body as Setting).v)
    expect(sentValues()).toEqual([1])
    await vi.advanceTimersByTimeAsync(1_000)
    await flush(h)
    expect(sentValues()).toEqual([1, 3])
    expect(h.store.waiting().count).toBe(0)
  })

  it('in the generic table: a kind with a name, a shape and a key reports, replaces and reports again (14)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-machine-reports-generic-'))
    const reports = testReportStore(dir)
    const store = openMachineReportStore(reports.db, reports)
    const kind = store.value(testKind('testOnlyAKey', 'value'), {
      key: (body) => (body as unknown as Setting).key,
    }) as unknown as ReportValue<Setting>
    kind.set({ key: 'x', v: 1 })
    kind.set({ key: 'x', v: 2 })
    kind.set({ key: 'y', v: 1 })
    store.resume(1, 0, ['testOnlyAKey'])
    store.saved(1, reports.issued(), [])
    expect(store.waiting().count).toBe(0)
    // A new epoch: both current values are reported again from the table.
    const { reReported } = store.resume(2, 0, ['testOnlyAKey'])
    expect(reReported).toBe(2)
    expect(store.pending(10).map((r) => JSON.parse(r.body))).toEqual([
      { key: 'x', v: 2 },
      { key: 'y', v: 1 },
    ])
  })
})

describe('the daemon kinds', () => {
  it('every kind in the shared list has a daemon declaration with its shape and limit (16)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-machine-reports-kinds-'))
    const reports = testReportStore(dir)
    const declared = machineReportsOf(reports).store.declared()
    expect([...declared.keys()].sort()).toEqual(Object.keys(MACHINE_REPORT_KINDS).sort())
    for (const [name, spec] of Object.entries(MACHINE_REPORT_KINDS)) {
      expect(declared.get(name)?.spec).toBe(spec)
      expect(declared.get(name)?.form).toBe(spec.form)
    }
  })

  it("keeps a session's agent state before its end, offline and in one batch (15)", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-machine-reports-order-'))
    const reports = testReportStore(dir)
    const { store, kinds } = machineReportsOf(reports)
    const sent: DaemonMessage[] = []
    const sender = new MachineReportSender({
      store,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: (message) => sent.push(message),
      linked: () => true,
    })
    const state = (phase: 'working' | 'idle') => ({
      sessionId: 's1',
      state: { phase, since: '2026-12-01T00:00:00.000Z', nativeSubagentCount: 0 },
    })
    // Offline: a state, a newer state of the same session (it replaces the first), its end.
    kinds.sessionAgentState.set(state('working') as never)
    kinds.sessionAgentState.set(state('idle') as never)
    kinds.sessionEnded.report({ sessionId: 's1', end: { kind: 'exited', code: 0 } } as never)
    sender.linkUp()
    sender.onResume({
      type: 'machineReportsResume',
      epoch: 1,
      through: 0,
      kinds: Object.keys(MACHINE_REPORT_KINDS),
    })
    for (let i = 0; i < 4; i++) {
      await sender.idle()
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    const batch = sent.find((m): m is MachineReportsMessage => m.type === 'machineReports')
    expect(
      batch?.items.map((item) => [
        item.kind,
        (item.body as { state?: { phase: string } }).state?.phase,
      ]),
    ).toEqual([
      ['sessionAgentState', 'idle'],
      ['sessionEnded', undefined],
    ])
    sender.close()
  })

  it('the counters and the waiting count are readable (17)', async () => {
    const h = harness()
    h.probe.report({ n: 1 })
    const stats = h.sender.stats()
    expect(stats.waiting).toBe(1)
    expect(stats.oldestWaitingMs).toEqual(expect.any(Number))
    h.sender.linkUp()
    resume(h, 1, 0)
    save(h, batches(h)[0]!)
    expect(h.sender.stats()).toMatchObject({
      waiting: 0,
      oldestWaitingMs: undefined,
      kinds: { testProbe: { sent: 1, saved: 1, refused: {} } },
    })
  })
})
