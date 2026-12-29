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
  reportValueKey,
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

  it('reports a value the server refused as invalid again after the next handshake (POD-9448)', async () => {
    // A fleet update moves the server last: the old one knows the kind, not the new body.
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.setting.set({ key: 'a', v: 1 } as never)
    await flush(h)
    const first = batches(h)[0]!
    save(h, first, [{ seq: first.items[0]!.seq, reason: 'invalid' }])
    expect(h.store.waiting().count).toBe(0)
    h.sender.linkDown()
    h.sender.linkUp()
    resume(h, 1, first.items[0]!.seq)
    await flush(h)
    const again = batches(h)[1]!
    expect(again.items.map((item) => item.body)).toEqual(first.items.map((item) => item.body))
    save(h, again)
    h.sender.linkDown()
    h.sender.linkUp()
    resume(h, 1, again.items[0]!.seq)
    await flush(h)
    expect(batches(h)).toHaveLength(2)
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

  it('releaseGap sends only that key in the next batch and preserves one batch in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    const h = harness()
    h.sender.linkUp()
    resume(h, 1, 0)
    h.gapped.set({ key: 'a', v: 1 })
    h.gapped.set({ key: 'b', v: 1 })
    await flush(h)
    save(h, batches(h)[0]!)
    await vi.advanceTimersByTimeAsync(10)
    h.gapped.set({ key: 'a', v: 2 })
    h.gapped.set({ key: 'b', v: 2 })
    await flush(h)
    expect(batches(h)).toHaveLength(1)
    // An unrelated report is already in flight when the final value is released.
    h.probe.report({ n: 1 })
    await flush(h)
    h.sender.releaseGap(h.gapped.valueKey({ key: 'a', v: 2 }))
    await flush(h)
    expect(batches(h)).toHaveLength(2)
    save(h, batches(h)[1]!)
    expect(batches(h)[2]!.items.map((item) => item.body)).toEqual([{ key: 'a', v: 2 }])
    save(h, batches(h)[2]!)
    expect(h.store.pending(10).map((row) => JSON.parse(row.body))).toEqual([{ key: 'b', v: 2 }])
    await vi.advanceTimersByTimeAsync(990)
    expect(batches(h)[3]!.items.map((item) => item.body)).toEqual([{ key: 'b', v: 2 }])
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
      state: { state: phase, since: '2026-12-01T00:00:00.000Z' },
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
        (item.body as { state?: { state: string } }).state?.state,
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

// ---- removals, the restated mark and paged sources (POD-8012) ---------------------------------

interface Item {
  key: string
  v: number
}
interface Gone {
  key: string
}
type ItemKind = ReportValue<Item, Gone>

/** A value kind with removal. The daemon checks no shape, so any schema stands in. */
const removalKind = (kind: string) =>
  ({
    ...testKind(kind, 'value'),
    removal: MACHINE_REPORT_KINDS.machineCommandStarted.body,
  }) as unknown as MachineReportKindSpec

const ITEM_KINDS = [...TEST_KINDS, 'testItem']

/** Declare the removal kind `testItem` on a harness's store, in the generic table. */
const itemsOf = (h: Harness): ItemKind =>
  h.store.value(removalKind('testItem'), {
    key: (body) => (body as unknown as Item).key,
  }) as unknown as ItemKind

/**
 * What a server that applies `testItem` by number ends with, from the frames its fake saved:
 * a value is stamped with the epoch of its batch, a removal deletes its key, and the restated
 * mark drops every key not written in its epoch. `model` carries the server's rows across
 * daemons.
 */
function foldItems(
  frames: readonly ReceivedFrame[],
  model = new Map<string, Item & { epoch: number }>(),
) {
  let epoch = 0
  for (const frame of frames) {
    const f = frame as unknown as Record<string, unknown>
    if (f['type'] === 'machineReports') epoch = Number(f['epoch'])
    if (f['type'] !== 'testItem' || typeof f['seq'] !== 'number') continue
    if (f['restated']) {
      for (const [key, row] of model) if (row.epoch !== epoch) model.delete(key)
    } else if (f['removed']) {
      model.delete(String(f['key']))
    } else {
      model.set(String(f['key']), { key: String(f['key']), v: Number(f['v']), epoch })
    }
  }
  return model
}
const plain = (model: ReadonlyMap<string, Item & { epoch: number }>) =>
  [...model.values()].map(({ key, v }) => ({ key, v })).sort((a, b) => a.key.localeCompare(b.key))
const savedItems = (h: Harness) =>
  h.sent.filter(
    (f) => (f as { type: string; seq?: number }).type === 'testItem' && 'seq' in f,
  ) as unknown as Array<Record<string, unknown>>
const settle = async (h: Harness): Promise<void> => {
  for (let i = 0; i < 40; i++) {
    await flush(h)
    if (h.store.waiting().count === 0) return
  }
}

describe('removals (POD-8012)', () => {
  it('set then remove while nothing is sent leaves one waiting report, the removal; once confirmed nothing of the key is left; an unknown key stores nothing (1)', async () => {
    const server = fakeReportServerState(ITEM_KINDS)
    const h = harness({ server })
    const items = itemsOf(h)
    h.linked = false
    items.set({ key: 'a', v: 1 })
    expect(items.remove('a', { key: 'a' })).toBe(true)
    const waiting = h.store.pending(10)
    expect(waiting.map((r) => [r.type, r.mark, JSON.parse(r.body)])).toEqual([
      ['testItem', 'removed', { key: 'a' }],
    ])
    expect(items.values()).toEqual([])
    // Nothing to remove: no value and no waiting report, or the removal already waits.
    expect(items.remove('zzz', { key: 'zzz' })).toBe(false)
    expect(items.remove('a', { key: 'a' })).toBe(false)
    expect(h.store.pending(10)).toHaveLength(1)
    h.linked = true
    h.sender.linkUp()
    await settle(h)
    expect(savedItems(h).filter((f) => f['removed'])).toEqual([
      { type: 'testItem', seq: waiting[0]!.seq, key: 'a', removed: true },
    ])
    expect(h.store.waiting().count).toBe(0)
    expect(h.reports.waitsUnder(reportValueKey('testItem', 'a'))).toBe(false)
    expect(items.values()).toEqual([])
  })

  it('set, remove, set ends with the value on the server; remove, set, remove ends without it (link down throughout, one reconnect) (2)', async () => {
    const server = fakeReportServerState(ITEM_KINDS)
    const h = harness({ server })
    const items = itemsOf(h)
    h.sender.linkUp()
    items.set({ key: 'y', v: 0 })
    await settle(h)
    expect(plain(foldItems(h.sent))).toEqual([{ key: 'y', v: 0 }])
    h.sender.linkDown()
    h.linked = false
    items.set({ key: 'x', v: 1 })
    items.remove('x', { key: 'x' })
    items.set({ key: 'x', v: 2 })
    items.remove('y', { key: 'y' })
    items.set({ key: 'y', v: 3 })
    items.remove('y', { key: 'y' })
    // The newest report of each key is all that waits.
    expect(h.store.pending(10).map((r) => [JSON.parse(r.body), r.mark])).toEqual([
      [{ key: 'x', v: 2 }, undefined],
      [{ key: 'y' }, 'removed'],
    ])
    h.linked = true
    h.sender.linkUp()
    await settle(h)
    expect(plain(foldItems(h.sent))).toEqual([{ key: 'x', v: 2 }])
    expect(items.values()).toEqual([{ key: 'x', v: 2 }])
  })

  it('waiting removals survive the machine going offline and a daemon restart, and arrive once (3)', async () => {
    const server = fakeReportServerState(ITEM_KINDS)
    const h = harness({ server })
    const items = itemsOf(h)
    h.sender.linkUp()
    items.set({ key: 'a', v: 1 })
    items.set({ key: 'b', v: 1 })
    await settle(h)
    h.sender.linkDown()
    h.linked = false
    items.remove('a', { key: 'a' })
    h.sender.close()
    closeTestReportStore(h.reports)
    // The restart: the same database, the same server.
    const again = harness({ dir: h.dir, server })
    const itemsAgain = itemsOf(again)
    expect(again.store.pending(10).map((r) => r.mark)).toEqual(['removed'])
    again.sender.linkUp()
    await settle(again)
    const removals = [...savedItems(h), ...savedItems(again)].filter((f) => f['removed'])
    expect(removals).toEqual([expect.objectContaining({ key: 'a', removed: true })])
    expect(plain(foldItems(again.sent, foldItems(h.sent)))).toEqual([{ key: 'b', v: 1 }])
    expect(itemsAgain.values()).toEqual([{ key: 'b', v: 1 }])
  })

  it('retain removes every other key with a removal', () => {
    const h = harness()
    const items = itemsOf(h)
    items.set({ key: 'a', v: 1 })
    items.set({ key: 'b', v: 1 })
    items.set({ key: 'c', v: 1 })
    expect(items.retain(new Set(['b']), (key) => ({ key }))).toBe(2)
    expect(h.store.pending(10).map((r) => [JSON.parse(r.body), r.mark])).toEqual([
      [{ key: 'b', v: 1 }, undefined],
      [{ key: 'a' }, 'removed'],
      [{ key: 'c' }, 'removed'],
    ])
  })
})

describe('the restated mark (POD-8012)', () => {
  /**
   * The server holds a, b and c from the first daemon history; then the history starts over for
   * `cause` while the daemon holds a (changed) and d. The server must end with a and d.
   */
  const causes = [
    'first handshake',
    'new daemon database',
    'daemon restored from a backup',
    'server restored from a backup',
  ] as const
  for (const cause of causes) {
    it(`after a new epoch (${cause}): every current value again, then the mark; the server ends with exactly the daemon's set (5)`, async () => {
      const server = fakeReportServerState(ITEM_KINDS)
      let model = new Map<string, Item & { epoch: number }>()
      let dir: string | undefined
      if (cause !== 'first handshake') {
        const first = harness({ server })
        const items = itemsOf(first)
        first.sender.linkUp()
        items.set({ key: 'a', v: 1 })
        items.set({ key: 'b', v: 1 })
        items.set({ key: 'c', v: 1 })
        await settle(first)
        model = foldItems(first.sent)
        expect(plain(model)).toHaveLength(3)
        first.sender.close()
        if (cause !== 'new daemon database') {
          dir = first.dir
          // The daemon's database comes to hold only a of the three (a backup from before b and
          // c, or b and c removed since and the server's record of it lost with its restore).
          items.retain(new Set(['a']), (key) => ({ key }))
        }
        closeTestReportStore(first.reports)
      } else {
        // The server holds rows of a history it no longer knows of (a database restored over).
        model.set('b', { key: 'b', v: 1, epoch: 0 })
      }
      if (cause === 'daemon restored from a backup') {
        // The daemon gave out fewer numbers than the server saved through: its disk went back.
        server.through = 1_000_000
      }
      if (cause === 'server restored from a backup') {
        // The server's "saved through" went back below what it confirmed to the daemon.
        server.through = 0
      }
      const h = harness({ ...(dir ? { dir } : {}), server })
      const items = itemsOf(h)
      // No removal of b or c reaches the server: only the re-report and its mark can drop them.
      for (const row of h.store.pending(100)) if (row.mark === 'removed') h.store.drop(row.seq)
      items.set({ key: 'a', v: 9 })
      items.set({ key: 'd', v: 1 })
      const epochBefore = server.epoch
      h.sender.linkUp()
      await settle(h)
      expect(server.epoch).toBeGreaterThan(epochBefore)
      const reported = savedItems(h)
      // The mark comes after every value of the re-report.
      expect(reported.at(-1)).toMatchObject({ type: 'testItem', restated: true })
      expect(reported.filter((f) => f['restated'])).toHaveLength(1)
      expect(plain(foldItems(h.sent, model))).toEqual([
        { key: 'a', v: 9 },
        { key: 'd', v: 1 },
      ])
      expect(plain(foldItems(h.sent, model))).toEqual(
        items.values().sort((x, y) => x.key.localeCompare(y.key)),
      )
    })
  }

  it('stays behind a value it was before when that value is replaced, and one of an earlier epoch is dropped', () => {
    const h = harness()
    const items = itemsOf(h)
    items.set({ key: 'a', v: 1 })
    h.store.resume(1, 0, ITEM_KINDS)
    const order = () => h.store.pending(10).map((r) => r.mark ?? JSON.parse(r.body).v)
    expect(order()).toEqual([1, 'restated'])
    items.set({ key: 'a', v: 2 })
    expect(order()).toEqual([2, 'restated'])
    // A new epoch: the waiting value is not stored twice, and one mark waits, after it.
    h.store.resume(2, 0, ITEM_KINDS)
    expect(order()).toEqual([2, 'restated'])
  })

  it('is not stored for a value kind without removal', () => {
    const h = harness()
    h.setting.set({ key: 'a', v: 1 })
    h.store.resume(1, 0, TEST_KINDS)
    h.store.resume(2, 0, TEST_KINDS)
    expect(h.store.pending(10).map((r) => r.mark)).toEqual([undefined])
  })
})

describe('a paged source (POD-8012)', () => {
  const TOTAL = 10_000
  const PAGE = 500
  const PAGED_KINDS = [...TEST_KINDS, 'testPaged']
  const keyOf = (i: number) => `k${String(i).padStart(5, '0')}`

  /** A store of its own the kind reads in pages, as the discovery worker's database. */
  function pagedSource(opts: { stallAt?: number; onPage?: (page: number) => void } = {}) {
    const values = new Map<string, Item>()
    for (let i = 0; i < TOTAL; i++) values.set(keyOf(i), { key: keyOf(i), v: 1 })
    const requested: number[] = []
    return {
      values,
      requested,
      source: {
        async *pages(): AsyncIterable<readonly Item[]> {
          const all = [...values.values()]
          for (let page = 0; page * PAGE < all.length; page++) {
            requested.push(page)
            opts.onPage?.(page)
            // Another thread answers: the daemon's loop runs meanwhile.
            await new Promise<void>((resolve) => setImmediate(resolve))
            if (page === opts.stallAt) await new Promise<never>(() => {})
            yield all.slice(page * PAGE, (page + 1) * PAGE)
          }
        },
      },
    }
  }
  const pagedOf = (h: Harness, source: ReturnType<typeof pagedSource>['source']) =>
    h.store.value(removalKind('testPaged'), {
      key: (body) => (body as unknown as Item).key,
      source: source as never,
    }) as unknown as ItemKind
  const waitingOfKind = (h: Harness) =>
    h.store.pending(TOTAL * 2).filter((r) => r.type === 'testPaged')

  it('reports 10 000 values in pages of 500, one page at a time, keeps a set made meanwhile, and ends with the mark (6)', async () => {
    const h = harness()
    const storedAtRequest: number[] = []
    let paged: ItemKind | undefined
    const src = pagedSource({
      onPage: (page) => {
        // Each page is asked for only once the one before it is stored.
        storedAtRequest.push(waitingOfKind(h).length)
        if (page === 5) {
          paged?.set({ key: keyOf(9_000), v: 999 })
          paged?.set({ key: 'new', v: 1 })
        }
      },
    })
    const kind = pagedOf(h, src.source)
    paged = kind
    expect(() => kind.values()).toThrow(/paged source/)
    h.sender.linkUp()
    resume(h, 1, 0, PAGED_KINDS)
    // The answer is handled without reading the set: nothing of it is stored yet.
    expect(waitingOfKind(h)).toHaveLength(0)
    await h.store.restatePaged()
    expect(src.requested).toEqual(Array.from({ length: TOTAL / PAGE }, (_, i) => i))
    // From page 6 on, the two values set during page 5 are stored too; the page holding the
    // newer k09000 (page 18) skips it.
    expect(storedAtRequest).toEqual(
      Array.from({ length: TOTAL / PAGE }, (_, i) => i * PAGE + (i > 18 ? 1 : i > 5 ? 2 : 0)),
    )
    const rows = waitingOfKind(h)
    expect(rows.at(-1)?.mark).toBe('restated')
    const bodies = rows.filter((r) => !r.mark).map((r) => JSON.parse(r.body) as Item)
    expect(bodies).toHaveLength(TOTAL + 1)
    expect(bodies.find((b) => b.key === keyOf(9_000))).toEqual({ key: keyOf(9_000), v: 999 })
    expect(bodies.find((b) => b.key === 'new')).toEqual({ key: 'new', v: 1 })
    // Nothing is owed any more: a reconnect in the same epoch reports nothing again.
    h.sender.linkDown()
    h.sender.linkUp()
    resume(h, 1, 0, PAGED_KINDS)
    await h.store.restatePaged()
    expect(waitingOfKind(h)).toHaveLength(rows.length)
  })

  it('runs the re-report again from the first page after a daemon stopped after page 3, and ends with the mark (6)', async () => {
    const h = harness()
    const stalled = pagedSource({ stallAt: 3 })
    pagedOf(h, stalled.source)
    h.sender.linkUp()
    resume(h, 1, 0, PAGED_KINDS)
    void h.store.restatePaged()
    for (let i = 0; i < 50 && waitingOfKind(h).length < 3 * PAGE; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(waitingOfKind(h)).toHaveLength(3 * PAGE)
    expect(stalled.requested).toEqual([0, 1, 2, 3])
    // The daemon stops in the middle of page 4.
    h.sender.close()
    closeTestReportStore(h.reports)
    const again = harness({ dir: h.dir })
    const whole = pagedSource()
    pagedOf(again, whole.source)
    again.sender.linkUp()
    // The same epoch: only the debt makes it run again.
    resume(again, 1, 0, PAGED_KINDS)
    await again.store.restatePaged()
    expect(whole.requested[0]).toBe(0)
    expect(whole.requested).toHaveLength(TOTAL / PAGE)
    const rows = waitingOfKind(again)
    expect(rows.at(-1)?.mark).toBe('restated')
    expect(new Set(rows.filter((r) => !r.mark).map((r) => r.valueKey)).size).toBe(TOTAL)
  })
})
