// LEGACY(remove-after: 2027-02): reads the report files the daemon wrote before POD-7687 and moves them into its database once; removing it drops the reports still waiting on a machine that updates from before POD-7687.
/**
 * THE OLD REPORT FILES, READ ONCE AND MOVED INTO THE DAEMON DATABASE (POD-7687).
 *
 * Before POD-7687 the daemon kept its reports waiting for the server's confirmation in files in
 * its runtime directory: `runtime-event-outbox.json` (a snapshot of pending runtime events and
 * delivery records) with its journal `runtime-event-outbox.log`, and `queue-drain-outbox.json`.
 * The reading code below is the old stores' own (`runtime-event-outbox.ts` and
 * `queue-drain-outbox.ts` before POD-7687), with every write taken out: it never renames,
 * truncates or removes what it reads.
 *
 * On the first start after the update, {@link importLegacyReportFiles}:
 *
 * 1. reads the old files with that code;
 * 2. inserts every waiting event, delivery record and queue-drain report, in the old order,
 *    together with the marker `legacy_reports_imported` in `daemon_meta`, in ONE transaction;
 * 3. then renames each old file aside to `<name>.imported-<time>`. They are not deleted.
 *
 * A crash before the commit leaves nothing in the database and the files where they were, so the
 * next start imports again. A crash after the commit and before the renames leaves the marker:
 * the next start renames the files without importing them a second time. A machine that skipped
 * releases has the same files and imports them the same way.
 *
 * An old file that cannot be read stops the start, as it stopped the old store: the error names
 * the file, nothing is imported, and the file stays where it is. A torn record at the end of the
 * journal is what a crash during an append leaves; as before, reading stops there and keeps
 * everything before it, and now says so in the log.
 *
 * ONE EVENT THIS RELEASE DOES NOT KNOW IS NOT AN UNREADABLE FILE (POD-9574). The old journal also
 * holds events that were confirmed long ago, among them kinds that are gone, like the `title` and
 * `model` metadata (the database drops the same ones: migration `drop-unsendable-metadata-events`).
 * The server would not take such an event either, so it is left out, and the log names the kinds
 * of those that were still waiting. Stopping here would keep the machine offline for good: its
 * database is migrated by then, and the release before cannot come back.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import { RuntimeEventMessage, RuntimeQueueDrainAbandonedMessage } from '@podium/protocol/daemon'
import { fsyncPath } from '@podium/runtime/fsync'
import { type ReportStore, readDaemonMeta, writeDaemonMeta } from './db'
import { type DurableQueueDrainReport, QUEUE_DRAIN_TYPE } from './queue-drain-outbox'
import {
  confirmationSettles,
  type DurableRuntimeEvent,
  deliveryBody,
  mergeOutcome,
  RUNTIME_EVENT_TYPE,
  type TypingRecord,
} from './runtime-event-outbox'

const log = createLogger('daemon:legacy-reports')

/** The `daemon_meta` key written in the import's transaction. */
export const LEGACY_REPORTS_MARKER = 'legacy_reports_imported'

const RUNTIME_SNAPSHOT = 'runtime-event-outbox.json'
const RUNTIME_JOURNAL = 'runtime-event-outbox.log'
const RUNTIME_NEXT_JOURNAL = 'runtime-event-outbox.log.next'
const QUEUE_DRAIN_FILE = 'queue-drain-outbox.json'
const FILE_VERSION = 1

/** Every file the old stores wrote, in the order they are renamed aside. */
export const LEGACY_REPORT_FILES: readonly string[] = [
  RUNTIME_SNAPSHOT,
  `${RUNTIME_SNAPSHOT}.tmp`,
  RUNTIME_JOURNAL,
  RUNTIME_NEXT_JOURNAL,
  QUEUE_DRAIN_FILE,
  `${QUEUE_DRAIN_FILE}.tmp`,
]

/** What the old files held. */
export interface LegacyReports {
  /** Waiting runtime events, in send order. */
  readonly events: DurableRuntimeEvent[]
  /** Delivery records, after the old store's own coverage rule. */
  readonly records: TypingRecord[]
  /** Waiting queue-drain reports, in send order. */
  readonly queueDrain: DurableQueueDrainReport[]
}

const rowKey = (sessionId: SessionId, rowId: string): string => JSON.stringify([sessionId, rowId])
/** The old store's coverage header carried the sha256 of the snapshot's exact bytes. */
const hashOf = (body: string): string => createHash('sha256').update(body).digest('hex')

/** `t`, or `t/kind` for metadata: what the log says about an event that was left out. */
function kindOf(value: unknown): string {
  const event = (value as { event?: { t?: unknown; change?: { kind?: unknown } } } | null)?.event
  const kind = event?.change?.kind
  return `${String(event?.t)}${kind === undefined ? '' : `/${String(kind)}`}`.slice(0, 80)
}

/** An old event as this release knows it, or undefined with its kind noted in `left`. */
function parseEvent(value: unknown, left: Map<string, string>): DurableRuntimeEvent | undefined {
  const parsed = RuntimeEventMessage.safeParse(value)
  const deliveryId = (value as { deliveryId?: unknown } | null)?.deliveryId
  if (!parsed.success) {
    left.set(typeof deliveryId === 'string' ? deliveryId : `unnamed-${left.size}`, kindOf(value))
    return undefined
  }
  return parsed.data.deliveryId
    ? { ...parsed.data, deliveryId: parsed.data.deliveryId }
    : undefined
}

function parseTyping(value: unknown): TypingRecord {
  const entry = value as Partial<TypingRecord> | null
  if (
    !entry ||
    typeof entry.sessionId !== 'string' ||
    typeof entry.rowId !== 'string' ||
    (entry.storedAt !== undefined &&
      (typeof entry.storedAt !== 'string' || !Number.isFinite(Date.parse(entry.storedAt)))) ||
    (entry.startedAt !== undefined &&
      (typeof entry.startedAt !== 'string' || !Number.isFinite(Date.parse(entry.startedAt)))) ||
    (entry.storedAt === undefined && entry.startedAt === undefined && entry.outcome === undefined)
  ) {
    throw new Error('invalid runtime delivery typing record')
  }
  const outcome = entry.outcome === undefined ? undefined : deliveryBody(entry.outcome)
  if (outcome && outcome.rowId !== entry.rowId)
    throw new Error('runtime delivery outcome row mismatch')
  return {
    sessionId: entry.sessionId,
    rowId: entry.rowId,
    ...(entry.storedAt ? { storedAt: entry.storedAt } : {}),
    ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
    ...(outcome ? { outcome } : {}),
  }
}

function parseSnapshot(
  raw: string,
  path: string,
  left: Map<string, string>,
): { events: DurableRuntimeEvent[]; typing: TypingRecord[]; typingEpoch?: string } {
  const parsed = JSON.parse(raw) as {
    version?: unknown
    events?: unknown
    typing?: unknown
    typingEpoch?: unknown
  }
  if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.events)) {
    throw new Error(`invalid runtime event outbox: ${path}`)
  }
  const events = parsed.events.flatMap((value) => {
    if (!(value as { deliveryId?: unknown } | null)?.deliveryId)
      throw new Error(`runtime event has no delivery id: ${path}`)
    return parseEvent(value, left) ?? []
  })
  if (parsed.typing !== undefined && !Array.isArray(parsed.typing)) {
    throw new Error(`invalid runtime delivery journal: ${path}`)
  }
  return {
    events,
    typing: ((parsed.typing as unknown[] | undefined) ?? []).map(parseTyping),
    ...(Array.isArray(parsed.typing) &&
    typeof parsed.typingEpoch === 'string' &&
    parsed.typingEpoch.length > 0
      ? { typingEpoch: parsed.typingEpoch }
      : {}),
  }
}

/** The old runtime-event store's open, without its writes. */
function readRuntimeEventFiles(dir: string): {
  events: DurableRuntimeEvent[]
  records: TypingRecord[]
} {
  const path = join(dir, RUNTIME_SNAPSHOT)
  const temporary = `${path}.tmp`
  const journalPath = join(dir, RUNTIME_JOURNAL)
  // `.log.next` is never read: a next journal that never replaced the journal holds only copies.
  let events = new Map<string, DurableRuntimeEvent>()
  const typing = new Map<string, TypingRecord>()
  let typingEpoch: string | undefined
  let snapshotBody: string | undefined
  /** The events left out that no `ack` has followed, by delivery id, each with its kind. */
  const left = new Map<string, string>()
  const retainOutcome = (sessionId: SessionId, outcome: TypingRecord['outcome'] & {}): void => {
    const key = rowKey(sessionId, outcome.rowId)
    const next = mergeOutcome(typing.get(key), sessionId, outcome)
    if (next) typing.set(key, next)
  }
  const track = (event: DurableRuntimeEvent): void => {
    if (event.event.t !== 'delivery') return
    retainOutcome(event.sessionId, deliveryBody(event.event))
  }
  const retire = (deliveryId: string): void => {
    const event = events.get(deliveryId)
    events.delete(deliveryId)
    left.delete(deliveryId)
    if (event?.event.t !== 'delivery') return
    const key = rowKey(event.sessionId, event.event.rowId)
    if (confirmationSettles(typing.get(key), event.event)) typing.delete(key)
  }
  const loadSnapshot = (snapshot: ReturnType<typeof parseSnapshot>): void => {
    typingEpoch = snapshot.typingEpoch
    events = new Map(snapshot.events.map((event) => [event.deliveryId, event]))
    for (const entry of snapshot.typing) typing.set(rowKey(entry.sessionId, entry.rowId), entry)
    for (const event of snapshot.events) track(event)
  }

  if (existsSync(temporary)) {
    // A parseable temporary file is the complete next generation; a torn one is ignored when the
    // previous generation exists, as the old store did.
    let recovered: ReturnType<typeof parseSnapshot> | undefined
    try {
      const body = readFileSync(temporary, 'utf8')
      recovered = parseSnapshot(body, temporary, left)
      snapshotBody = body
    } catch (error) {
      if (!existsSync(path)) throw error
    }
    if (recovered) loadSnapshot(recovered)
    else {
      snapshotBody = readFileSync(path, 'utf8')
      loadSnapshot(parseSnapshot(snapshotBody, path, left))
    }
  } else if (existsSync(path)) {
    snapshotBody = readFileSync(path, 'utf8')
    loadSnapshot(parseSnapshot(snapshotBody, path, left))
  }

  let tornTail = false
  let coverageTrusted = false
  if (existsSync(journalPath)) {
    const lines = readFileSync(journalPath, 'utf8').split('\n')
    try {
      const header = JSON.parse(lines[0]!) as {
        op?: unknown
        epoch?: unknown
        snapshotHash?: unknown
      }
      coverageTrusted =
        snapshotBody !== undefined &&
        typingEpoch !== undefined &&
        header.op === 'coverage' &&
        header.epoch === typingEpoch &&
        header.snapshotHash === hashOf(snapshotBody)
    } catch {
      /* Legacy, empty or damaged journal: absence is not no-write proof. */
    }
    for (const [index, line] of lines.entries()) {
      if (index === lines.length - 1) {
        tornTail = line.length > 0
        if (tornTail)
          log.warn('an old report journal ends in a torn record; it is skipped', {
            path: journalPath,
          })
        break
      }
      if (!line) continue
      let record: {
        op?: unknown
        deliveryId?: unknown
        event?: unknown
        sessionId?: unknown
        rowId?: unknown
      }
      try {
        record = JSON.parse(line) as typeof record
      } catch {
        // A torn record from a crash mid-append. Nothing after it can be trusted either.
        tornTail = true
        log.warn(
          'an old report journal holds a torn record; it and every record after it are skipped, ' +
            'as the old store skipped them',
          { path: journalPath, line: index + 1, skippedLines: lines.length - 1 - index },
        )
        break
      }
      if (record.op === 'coverage') {
        if (index !== 0) coverageTrusted = false
        continue
      }
      if (record.op === 'ack' && typeof record.deliveryId === 'string') {
        retire(record.deliveryId)
        continue
      }
      if (record.op === 'typing') {
        const entry = parseTyping(record)
        const key = rowKey(entry.sessionId, entry.rowId)
        typing.set(key, { ...typing.get(key), ...entry })
        continue
      }
      if (record.op === 'stored') {
        if (coverageTrusted) {
          const entry = parseTyping(record)
          const key = rowKey(entry.sessionId, entry.rowId)
          typing.set(key, { ...typing.get(key), ...entry })
        }
        continue
      }
      if (record.op === 'outcome' && typeof record.sessionId === 'string') {
        retainOutcome(record.sessionId as SessionId, deliveryBody(record.event))
        continue
      }
      if (
        record.op === 'untyped' &&
        typeof record.sessionId === 'string' &&
        typeof record.rowId === 'string'
      ) {
        if (!coverageTrusted) continue
        const key = rowKey(record.sessionId as SessionId, record.rowId)
        const saved = typing.get(key)
        if (saved?.outcome || saved?.storedAt) {
          const { startedAt: _started, ...untyped } = saved
          typing.set(key, untyped)
        } else typing.delete(key)
        continue
      }
      if (record.op === 'add' && record.event) {
        const parsed = parseEvent(record.event, left)
        if (!parsed) continue
        events.set(parsed.deliveryId, parsed)
        track(parsed)
        continue
      }
      coverageTrusted = false
    }
  }

  if (left.size > 0) {
    const kinds: Record<string, number> = {}
    for (const kind of left.values()) kinds[kind] = (kinds[kind] ?? 0) + 1
    log.warn('old reports of kinds this release does not send are left out', { path, kinds })
  }

  // Both files must prove a continuous covered lifetime. Missing/reset files, an interrupted
  // compaction and torn records may have lost a later typing fence. Keep positive write/outcome
  // evidence; discard every negative write witness.
  if (!coverageTrusted || tornTail) {
    for (const [key, saved] of typing) {
      const { storedAt: _stored, ...uncertain } = saved
      if (uncertain.startedAt || uncertain.outcome) typing.set(key, uncertain)
      else typing.delete(key)
    }
  }
  return { events: [...events.values()], records: [...typing.values()] }
}

function parseQueueDrain(raw: string, path: string): DurableQueueDrainReport[] {
  const parsed = JSON.parse(raw) as { version?: unknown; reports?: unknown }
  if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.reports)) {
    throw new Error(`invalid queue-drain outbox: ${path}`)
  }
  return parsed.reports.map((value) => {
    const report = RuntimeQueueDrainAbandonedMessage.parse(value)
    if (!report.reportId) {
      throw new Error(`queue-drain outbox report has no reportId: ${path}`)
    }
    return { ...report, reportId: report.reportId }
  })
}

/** The old queue-drain store's open, without its writes. */
function readQueueDrainFile(dir: string): DurableQueueDrainReport[] {
  const path = join(dir, QUEUE_DRAIN_FILE)
  const temporary = `${path}.tmp`
  if (existsSync(temporary)) {
    try {
      // Every write started from the canonical generation, so a parseable temporary file is its
      // complete successor, even when the older file exists.
      return parseQueueDrain(readFileSync(temporary, 'utf8'), temporary)
    } catch (error) {
      // A crash during the temporary write left an incomplete successor; the previous canonical
      // generation is the safe one.
      if (!existsSync(path)) throw error
    }
    return parseQueueDrain(readFileSync(path, 'utf8'), path)
  }
  if (existsSync(path)) return parseQueueDrain(readFileSync(path, 'utf8'), path)
  return []
}

/** An old report file that cannot be read. The file is left where it is. */
export class LegacyReportFileError extends Error {
  constructor(
    readonly files: readonly string[],
    cause: unknown,
  ) {
    super(
      `an old report file cannot be read, so its reports cannot be moved into the daemon ` +
        `database; it is left in place: ${files.join(', ')}: ` +
        (cause instanceof Error ? cause.message : String(cause)),
      { cause },
    )
    this.name = 'LegacyReportFileError'
  }
}

const naming = <T>(dir: string, names: readonly string[], read: () => T): T => {
  try {
    return read()
  } catch (error) {
    throw new LegacyReportFileError(
      names.map((name) => join(dir, name)).filter((path) => existsSync(path)),
      error,
    )
  }
}

/** Read every old report file in `dir`. Throws, naming the files, when one cannot be read. */
export function readLegacyReportFiles(dir: string): LegacyReports {
  const runtime = naming(dir, [RUNTIME_SNAPSHOT, `${RUNTIME_SNAPSHOT}.tmp`, RUNTIME_JOURNAL], () =>
    readRuntimeEventFiles(dir),
  )
  const queueDrain = naming(dir, [QUEUE_DRAIN_FILE, `${QUEUE_DRAIN_FILE}.tmp`], () =>
    readQueueDrainFile(dir),
  )
  return { ...runtime, queueDrain }
}

/** The old report files present in `dir`. */
export function legacyReportFilesIn(dir: string): string[] {
  return LEGACY_REPORT_FILES.map((name) => join(dir, name)).filter((path) => existsSync(path))
}

/** Seams for the crash tests; nothing in the daemon passes them. */
export interface LegacyImportSeams {
  /** Called inside the import's transaction after every row is inserted, before the commit. */
  readonly beforeCommit?: () => void
  /** Called after the commit, before the first old file is renamed aside. */
  readonly beforeRename?: () => void
  /** The time in the renamed files' suffix. */
  readonly now?: () => Date
}

export interface LegacyImportResult {
  /** True when this call moved the old files' contents into the database. */
  readonly imported: boolean
  readonly events: number
  readonly records: number
  readonly queueDrain: number
  /** The old files renamed aside by this call. */
  readonly renamed: readonly string[]
}

/**
 * Move the old report files' contents into the database once; see the header. Run at start-up
 * before any store is used. Throws, leaving the files in place, when an old file cannot be read.
 */
export function importLegacyReportFiles(
  store: ReportStore,
  dir: string,
  seams: LegacyImportSeams = {},
): LegacyImportResult {
  const files = legacyReportFilesIn(dir)
  const alreadyImported = readDaemonMeta(store.db, LEGACY_REPORTS_MARKER) !== undefined
  let counts = { events: 0, records: 0, queueDrain: 0 }
  if (!alreadyImported) {
    const legacy = files.length > 0 ? readLegacyReportFiles(dir) : undefined
    counts = {
      events: legacy?.events.length ?? 0,
      records: legacy?.records.length ?? 0,
      queueDrain: legacy?.queueDrain.length ?? 0,
    }
    store.transaction(() => {
      for (const event of legacy?.events ?? []) {
        store.insert({
          deliveryId: event.deliveryId,
          type: RUNTIME_EVENT_TYPE,
          body: JSON.stringify(event),
        })
      }
      for (const report of legacy?.queueDrain ?? []) {
        store.insert({
          deliveryId: report.reportId,
          type: QUEUE_DRAIN_TYPE,
          body: JSON.stringify(report),
        })
      }
      for (const record of legacy?.records ?? []) {
        store.writeDeliveryRecord({
          sessionId: record.sessionId,
          rowId: record.rowId,
          ...(record.storedAt ? { storedAt: record.storedAt } : {}),
          ...(record.startedAt ? { startedAt: record.startedAt } : {}),
          ...(record.outcome ? { outcome: JSON.stringify(record.outcome) } : {}),
        })
      }
      writeDaemonMeta(
        store.db,
        LEGACY_REPORTS_MARKER,
        JSON.stringify({ at: new Date().toISOString(), ...counts }),
      )
      seams.beforeCommit?.()
    })
    if (files.length > 0) {
      log.info('moved the reports waiting in the old files into the daemon database', {
        dir,
        ...counts,
      })
    }
  } else if (files.length > 0) {
    // The import committed and a crash came before the renames.
    log.warn('old report files are still in place after their import; renaming them aside', {
      files,
    })
  }
  seams.beforeRename?.()
  const stamp = (seams.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-')
  const renamed: string[] = []
  for (const path of files) {
    const aside = `${path}.imported-${stamp}`
    renameSync(path, aside)
    renamed.push(aside)
  }
  if (renamed.length > 0) fsyncPath(dir)
  return { imported: !alreadyImported && files.length > 0, ...counts, renamed }
}
