/**
 * The one-time move of the old report files into the daemon database (POD-7687).
 *
 * Every fixture here is written by the old daemon's own writer (`fixtures/legacy-outbox/`, the
 * pre-POD-7687 stores frozen as they were), then imported the way start-up imports it. The tests
 * of the old files' own details (a torn journal tail, a lost journal, a snapshot from before the
 * journal, a temporary generation) moved here from the old stores' tests: what the old store
 * recovered from such files is what the import moves into the database. A kill during the import
 * with a real SIGKILL is report-store-kill.integration.bun.test.ts; here the same two crash points
 * are a throw from the import's seams.
 */
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { type ReportStore, readDaemonMeta } from './db'
import * as legacyQueueDrain from './fixtures/legacy-outbox/queue-drain-outbox'
import * as legacyRuntime from './fixtures/legacy-outbox/runtime-event-outbox'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import {
  importLegacyReportFiles,
  LEGACY_REPORTS_MARKER,
  type LegacyImportSeams,
  LegacyReportFileError,
  legacyReportFilesIn,
} from './legacy-report-files'
import { createQueueDrainOutbox, type DurableQueueDrainReport } from './queue-drain-outbox'
import { createRuntimeEventOutbox, type DurableRuntimeEvent } from './runtime-event-outbox'

const roots: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-legacy-report-files-'))
  roots.push(dir)
  return dir
}

const sessionId = 'session-1' as SessionId

function event(deliveryId: string, seq = 1): DurableRuntimeEvent {
  return {
    type: 'runtimeEvent',
    deliveryId,
    sessionId,
    event: {
      t: 'delivery',
      rowId: `row-${seq}`,
      outcome: 'delivered',
      at: '2026-08-20T00:00:00.000Z',
      provenance: 'bootstrap',
      cursor: { segmentId: 'segment-1', components: { seq } },
      observerGeneration: 1,
      turnEpoch: 1,
    },
  }
}

const report = (reportId: string): DurableQueueDrainReport => ({
  type: 'runtimeQueueDrainAbandoned',
  reportId,
  sessionId,
  turnIds: [`turn-of-${reportId}`],
  reason: 'teardown',
})

/** The start after the update: a new connection on `<dir>/daemon.db`, then the import. */
function start(dir: string, seams?: LegacyImportSeams) {
  const store = testReportStore(dir)
  const result = importLegacyReportFiles(store, dir, seams)
  return { store, result }
}

/** A daemon restart after the import: the stores on a new connection. */
function reopen(dir: string) {
  const store = testReportStore(dir)
  return {
    store,
    runtime: createRuntimeEventOutbox(store),
    queueDrain: createQueueDrainOutbox(store),
  }
}

const marker = (store: ReportStore) => readDaemonMeta(store.db, LEGACY_REPORTS_MARKER)

/**
 * What the old daemon itself would have read from `dir`: its store opened on a copy, so its own
 * open (which may rewrite files) never touches the files under test.
 */
function readByOldDaemon(dir: string, rowIds: readonly string[]) {
  const copy = makeDir()
  cpSync(dir, copy, { recursive: true })
  const runtime = legacyRuntime.createRuntimeEventOutbox(copy)
  const queueDrain = legacyQueueDrain.createQueueDrainOutbox(copy)
  const journal = runtime.deliveryJournal(sessionId)
  const read = {
    events: [...runtime.pending()],
    rows: Object.fromEntries(rowIds.map((rowId) => [rowId, journal.read(rowId)])),
    queueDrain: [...queueDrain.pending()],
  }
  runtime.close()
  return read
}

/** A machine before the update: waiting events, delivery records and queue-drain reports. */
function writeOldReports(dir: string): void {
  const runtime = legacyRuntime.createRuntimeEventOutbox(dir)
  const journal = runtime.deliveryJournal(sessionId)
  journal.store('held')
  journal.start('typed')
  journal.start('recorded')
  journal.record({
    t: 'delivery',
    rowId: 'recorded',
    outcome: 'delivered',
    transcriptItem: { id: 'entry' },
  })
  for (const [index, id] of ['e-3', 'e-0', 'e-4', 'e-1', 'e-2'].entries())
    runtime.enqueue(event(id, index))
  expect(runtime.acknowledge('e-4')).toBe(true)
  runtime.close()
  const queueDrain = legacyQueueDrain.createQueueDrainOutbox(dir)
  for (const id of ['r-c', 'r-a', 'r-b']) queueDrain.enqueue(report(id))
  expect(queueDrain.acknowledge('r-a')).toBe(true)
}

const ROWS = ['held', 'typed', 'recorded', 'row-0', 'row-1', 'row-2', 'row-3', 'row-4', 'absent']

describe('the first start after the update', () => {
  it('moves every waiting report and delivery record into the database, in order, with a marker, and renames the files aside', () => {
    const dir = makeDir()
    writeOldReports(dir)
    const oldFiles = legacyReportFilesIn(dir)
    expect(oldFiles.map((path) => path.slice(dir.length + 1)).sort()).toEqual([
      'queue-drain-outbox.json',
      'runtime-event-outbox.json',
      'runtime-event-outbox.log',
    ])
    const bytes = new Map(oldFiles.map((path) => [path, readFileSync(path)]))
    const expected = readByOldDaemon(dir, ROWS)
    // The fixture is what it claims to be.
    expect(expected.events.map((entry) => entry.deliveryId)).toEqual(['e-3', 'e-0', 'e-1', 'e-2'])
    expect(expected.queueDrain.map((entry) => entry.reportId)).toEqual(['r-c', 'r-b'])

    const { store, result } = start(dir)
    expect(result).toMatchObject({ imported: true, events: 4, queueDrain: 2 })
    expect(JSON.parse(marker(store)!)).toMatchObject({ events: 4, queueDrain: 2 })

    const after = reopen(dir)
    expect(after.runtime.pending()).toEqual(expected.events)
    expect(after.runtime.pendingCount).toBe(4)
    expect(after.queueDrain.pending()).toEqual(expected.queueDrain)
    const journal = after.runtime.deliveryJournal(sessionId)
    for (const rowId of ROWS) expect(journal.read(rowId)).toEqual(expected.rows[rowId])
    expect(journal.read('held')).toEqual({ typingStarted: false })
    expect(journal.read('recorded')?.outcome).toMatchObject({
      outcome: 'delivered',
      transcriptItem: { id: 'entry' },
    })

    // Renamed aside with a suffix that says so, byte for byte; nothing deleted.
    expect(legacyReportFilesIn(dir)).toEqual([])
    expect(result.renamed).toHaveLength(oldFiles.length)
    for (const [path, content] of bytes) {
      const aside = result.renamed.find((renamed) => renamed.startsWith(`${path}.imported-`))
      expect(aside).toBeDefined()
      expect(readFileSync(aside!)).toEqual(content)
    }

    // The imported reports go on in the shared send order, and their confirmations retire them.
    after.runtime.enqueue(event('after-update', 9))
    expect(after.runtime.acknowledge('e-0')).toBe(true)
    expect(after.queueDrain.acknowledge('r-c')).toBe(true)
    expect(
      reopen(dir)
        .runtime.pending()
        .map((entry) => entry.deliveryId),
    ).toEqual(['e-3', 'e-1', 'e-2', 'after-update'])
  })

  it('does not import a second time', () => {
    const dir = makeDir()
    writeOldReports(dir)
    start(dir)
    const after = reopen(dir)
    expect(after.runtime.acknowledge('e-3')).toBe(true)
    const pending = after.runtime.pending()

    const second = start(dir)
    expect(second.result).toEqual({
      imported: false,
      events: 0,
      records: 0,
      queueDrain: 0,
      renamed: [],
    })
    expect(reopen(dir).runtime.pending()).toEqual(pending)
    expect(
      reopen(dir)
        .queueDrain.pending()
        .map((entry) => entry.reportId),
    ).toEqual(['r-c', 'r-b'])
  })

  it('marks a machine without old files as imported, and imports nothing', () => {
    const dir = makeDir()
    const { store, result } = start(dir)
    expect(result.imported).toBe(false)
    expect(marker(store)).toBeDefined()
    expect(reopen(dir).runtime.pending()).toEqual([])
  })
})

describe('a crash during the import', () => {
  it('before the commit leaves nothing imported and the files in place; the next start imports cleanly', () => {
    const dir = makeDir()
    writeOldReports(dir)
    const oldFiles = legacyReportFilesIn(dir)
    const expected = readByOldDaemon(dir, ROWS)
    expect(() =>
      start(dir, {
        beforeCommit: () => {
          throw new Error('killed before the commit')
        },
      }),
    ).toThrow(/killed before the commit/)

    const crashed = reopen(dir)
    expect(marker(crashed.store)).toBeUndefined()
    expect(crashed.runtime.pending()).toEqual([])
    expect(crashed.queueDrain.pending()).toEqual([])
    expect(crashed.runtime.deliveryJournal(sessionId).read('typed')).toBeUndefined()
    expect(legacyReportFilesIn(dir)).toEqual(oldFiles)

    const { result } = start(dir)
    expect(result.imported).toBe(true)
    const after = reopen(dir)
    expect(after.runtime.pending()).toEqual(expected.events)
    expect(after.queueDrain.pending()).toEqual(expected.queueDrain)
    expect(after.runtime.deliveryJournal(sessionId).read('typed')).toEqual({ typingStarted: true })
  })

  it('after the commit renames the files on the next start without importing them again', () => {
    const dir = makeDir()
    writeOldReports(dir)
    const oldFiles = legacyReportFilesIn(dir)
    const expected = readByOldDaemon(dir, ROWS)
    expect(() =>
      start(dir, {
        beforeRename: () => {
          throw new Error('killed before the renames')
        },
      }),
    ).toThrow(/killed before the renames/)
    expect(legacyReportFilesIn(dir)).toEqual(oldFiles)
    // A confirmation that arrives between the two starts must not be undone by a second import.
    expect(reopen(dir).runtime.acknowledge('e-3')).toBe(true)

    const { result } = start(dir)
    expect(result.imported).toBe(false)
    expect(result.renamed).toHaveLength(oldFiles.length)
    expect(legacyReportFilesIn(dir)).toEqual([])
    expect(reopen(dir).runtime.pending()).toEqual(expected.events.slice(1))
  })
})

describe('events of kinds this release does not know (POD-9574)', () => {
  /** As 0.4.0 wrote them for every new session: the title and the model it saw. */
  const metadata = (deliveryId: string, change: Record<string, unknown>) => ({
    type: 'runtimeEvent',
    deliveryId,
    sessionId,
    event: {
      t: 'metadata',
      change,
      at: '2026-12-31T07:00:00.000Z',
      provenance: 'live',
      cursor: { segmentId: 'segment-1', components: { seq: 9 } },
      observerGeneration: 1,
      turnEpoch: 1,
    },
  })
  const gone = [
    metadata('m-title', { kind: 'title', title: 'A task' }),
    metadata('m-model', { kind: 'model', model: 'a-model' }),
  ]
  const journal = (dir: string) => join(dir, 'runtime-event-outbox.log')

  it.each([
    ['still waiting', false],
    ['confirmed long ago', true],
  ])('leaves the ones in the journal out, %s, and imports the rest in order', (_name, acked) => {
    const dir = makeDir()
    writeOldReports(dir)
    const expected = readByOldDaemon(dir, ROWS)
    for (const event of gone) {
      appendFileSync(journal(dir), `${JSON.stringify({ op: 'add', event })}\n`)
      if (acked)
        appendFileSync(
          journal(dir),
          `${JSON.stringify({ op: 'ack', deliveryId: event.deliveryId })}\n`,
        )
    }
    const { store, result } = start(dir)
    expect(result.imported).toBe(true)
    expect(marker(store)).toBeDefined()
    expect(legacyReportFilesIn(dir)).toEqual([])
    const after = reopen(dir)
    expect(after.runtime.pending()).toEqual(expected.events)
    expect(after.queueDrain.pending()).toEqual(expected.queueDrain)
    const deliveries = after.runtime.deliveryJournal(sessionId)
    expect(Object.fromEntries(ROWS.map((rowId) => [rowId, deliveries.read(rowId)]))).toEqual(
      expected.rows,
    )
  })

  it('leaves the ones in the snapshot out', () => {
    const dir = makeDir()
    writeFileSync(
      join(dir, 'runtime-event-outbox.json'),
      JSON.stringify({ version: 1, events: [event('e-1'), ...gone, event('e-2', 2)] }),
    )
    expect(start(dir).result).toMatchObject({ imported: true, events: 2 })
    expect(
      reopen(dir)
        .runtime.pending()
        .map((waiting) => waiting.deliveryId),
    ).toEqual(['e-1', 'e-2'])
  })
})

describe('an old file that cannot be read', () => {
  it.each([
    ['queue-drain-outbox.json', '{not-json'],
    ['runtime-event-outbox.json', '{"version":1,"events":[{"type":"runtimeEvent"}]}'],
  ])('stops the start naming %s, imports nothing, and leaves it in place', (name, content) => {
    const dir = makeDir()
    writeOldReports(dir)
    writeFileSync(join(dir, name), content)
    const oldFiles = legacyReportFilesIn(dir)

    let failure: unknown
    try {
      start(dir)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(LegacyReportFileError)
    expect((failure as Error).message).toContain(join(dir, name))
    const after = reopen(dir)
    expect(marker(after.store)).toBeUndefined()
    expect(after.runtime.pending()).toEqual([])
    expect(after.queueDrain.pending()).toEqual([])
    expect(legacyReportFilesIn(dir)).toEqual(oldFiles)
    expect(readFileSync(join(dir, name), 'utf8')).toBe(content)
    // Every start refuses the same way until the file is repaired or moved by hand.
    expect(() => start(dir)).toThrow(LegacyReportFileError)
  })
})

describe('the old files as the old store read them', () => {
  it('keeps every event before a torn trailing journal record', () => {
    const dir = makeDir()
    const old = legacyRuntime.createRuntimeEventOutbox(dir)
    old.enqueue(event('delivery-1'))
    old.enqueue(event('delivery-2', 2))
    old.close()
    // A crash mid-append leaves a partial final line.
    appendFileSync(join(dir, 'runtime-event-outbox.log'), '{"op":"add","event":{"typ')

    start(dir)
    expect(
      reopen(dir)
        .runtime.pending()
        .map((entry) => entry.deliveryId),
    ).toEqual(['delivery-1', 'delivery-2'])
  })

  it('reads a snapshot written before the journal existed', () => {
    const dir = makeDir()
    // The pre-POD-4261 shape: snapshot only, no journal beside it.
    writeFileSync(
      join(dir, 'runtime-event-outbox.json'),
      `${JSON.stringify({ version: 1, events: [event('legacy-1')] }, null, 2)}\n`,
    )
    start(dir)
    const after = reopen(dir)
    expect(after.runtime.pending().map((entry) => entry.deliveryId)).toEqual(['legacy-1'])
    expect(after.runtime.acknowledge('legacy-1')).toBe(true)
    expect(reopen(dir).runtime.pending()).toEqual([])
  })

  it('keeps a backlog past the old compaction threshold, and an acknowledgement burst', async () => {
    const dir = makeDir()
    const old = legacyRuntime.createRuntimeEventOutbox(dir)
    for (let i = 0; i < 700; i += 1) old.enqueue(event(`delivery-${i}`, i))
    old.deliveryJournal(sessionId).store('witness')
    for (let i = 0; i < 600; i += 1) old.acknowledge(`delivery-${i}`)
    await old.settled()
    old.close()

    start(dir)
    const after = reopen(dir)
    expect(after.runtime.pending().map((entry) => entry.deliveryId)).toEqual(
      Array.from({ length: 100 }, (_, i) => `delivery-${600 + i}`),
    )
    // A covered stored-only record is a proven no-write, after the import as before it.
    expect(after.runtime.deliveryJournal(sessionId).read('witness')).toEqual({
      typingStarted: false,
    })
  })

  it('ignores a next journal that an interrupted compaction never installed, and renames it aside', () => {
    const dir = makeDir()
    const old = legacyRuntime.createRuntimeEventOutbox(dir)
    old.enqueue(event('delivery-1'))
    old.close()
    const next = join(dir, 'runtime-event-outbox.log.next')
    writeFileSync(
      next,
      '{"op":"coverage","epoch":"interrupted"}\n{"op":"ack","deliveryId":"delivery-1"}\n',
    )
    start(dir)
    expect(
      reopen(dir)
        .runtime.pending()
        .map((entry) => entry.deliveryId),
    ).toEqual(['delivery-1'])
    expect(existsSync(next)).toBe(false)
    expect(
      readdirSync(dir).some((name) => name.startsWith('runtime-event-outbox.log.next.imported-')),
    ).toBe(true)
  })

  it.each([
    'missing-log',
    'missing-snapshot',
    'reset-snapshot',
    'torn-snapshot',
    'torn-typing-tail',
  ] as const)('discards a stored-only proof after %s but keeps known write evidence', (damage) => {
    const dir = makeDir()
    const old = legacyRuntime.createRuntimeEventOutbox(dir)
    old.deliveryJournal(sessionId).store('held')
    old.deliveryJournal(sessionId).start('started')
    // Force a snapshot carrying both entries, leaving a valid anchored log.
    for (let index = 0; index < 510; index++) old.enqueue(event(`queued-${index}`, index))
    old.close()
    const snapshot = join(dir, 'runtime-event-outbox.json')
    if (damage === 'missing-log') rmSync(join(dir, 'runtime-event-outbox.log'))
    else if (damage === 'missing-snapshot') rmSync(snapshot)
    else if (damage === 'torn-typing-tail')
      appendFileSync(join(dir, 'runtime-event-outbox.log'), '{"op":"typing"')
    else {
      const saved = JSON.parse(readFileSync(snapshot, 'utf8'))
      if (damage === 'reset-snapshot')
        saved.typing = [{ sessionId, rowId: 'held', storedAt: '2026-10-04T00:00:00.000Z' }]
      else delete saved.typing
      writeFileSync(snapshot, JSON.stringify(saved))
    }
    const expected = readByOldDaemon(dir, ['held', 'started'])

    start(dir)
    const journal = reopen(dir).runtime.deliveryJournal(sessionId)
    expect(journal.read('held')).toBeUndefined()
    expect(journal.read('held')).toEqual(expected.rows.held)
    expect(journal.read('started')).toEqual(expected.rows.started)
    if (damage === 'missing-log' || damage === 'torn-typing-tail')
      expect(journal.read('started')).toEqual({ typingStarted: true })
    // A record made after the import is proof again.
    journal.store('new-after-update')
    expect(reopen(dir).runtime.deliveryJournal(sessionId).read('new-after-update')).toEqual({
      typingStarted: false,
    })
  })

  it('takes a complete next queue-drain generation left in the temporary file', () => {
    const dir = makeDir()
    const old = legacyQueueDrain.createQueueDrainOutbox(dir)
    old.enqueue(report('retired-report'))
    old.acknowledge('retired-report')
    writeFileSync(
      join(dir, 'queue-drain-outbox.json.tmp'),
      `${JSON.stringify({ version: 1, reports: [report('report-1')] }, null, 2)}\n`,
    )
    start(dir)
    expect(reopen(dir).queueDrain.pending()).toEqual([report('report-1')])
    expect(legacyReportFilesIn(dir)).toEqual([])
  })

  it('keeps the canonical queue-drain generation when the temporary file is incomplete', () => {
    const dir = makeDir()
    legacyQueueDrain.createQueueDrainOutbox(dir).enqueue(report('report-1'))
    writeFileSync(join(dir, 'queue-drain-outbox.json.tmp'), '{not-json')
    start(dir)
    expect(reopen(dir).queueDrain.pending()).toEqual([report('report-1')])
  })
})
