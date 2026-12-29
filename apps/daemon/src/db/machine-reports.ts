/**
 * MACHINE REPORTS IN THE DAEMON DATABASE (POD-7725; ADR 15 D4, D6).
 *
 * Every machine report is a row of the shared `reports` table (POD-7687) whose `type` is its kind
 * and whose `seq` is its number on this machine. `seq` is AUTOINCREMENT: SQLite records the
 * highest number it gave out in `sqlite_sequence`, in the inserting transaction, so a number is
 * never used twice, also after the table was empty or the daemon restarted. That highest number
 * is the `issued` of the handshake.
 *
 * This store keeps, beside the rows:
 * - the report EPOCH this daemon holds and the highest "saved through" the server ever told it
 *   (`confirmed`), in `daemon_meta`;
 * - the kinds the server refused as unknown while a value of them waited, so their current values
 *   are reported again once the server knows the kind;
 * - the current values of a simple value kind (`report_values`), when the kind keeps none of its
 *   own.
 *
 * A kind is declared once per database: an EVENT kind gives a function that stores one report,
 * inside the caller's transaction when there is one; a VALUE kind gives a function that sets the
 * current value of its key. Only the newest value of a key waits; a replaced one goes to the end.
 *
 * VALUE KINDS, FURTHER (POD-8012):
 * - REMOVAL. A kind whose spec declares `removal` tells the server when a key no longer exists:
 *   `remove(key, removalBody)` forgets the value and stores a numbered report marked `removed`,
 *   which takes the place of a report of the key that still waits. Once the server confirmed it,
 *   nothing about the key is left on the daemon.
 * - RESTATED. When every current value of a kind WITH REMOVAL was reported again (a new epoch, or
 *   a kind the server newly knows), one more report of the kind is stored, marked `restated`,
 *   with no body. A kind without removal never drops a key on the server, so it gets no mark and
 *   its reports stay as they were.
 *   At most one waits per kind, and it stays behind every value report of the kind that was
 *   before it: a report that replaces one before the mark moves the mark to the end.
 * - AT ONCE (POD-8054). A generic kind that names fields in `atOnce` stores a value whose named
 *   field changed marked `at-once`; the sender sends it past the kind's smallest gap. The mark
 *   lives only in the daemon: the sender sends the value as any other.
 * - A PAGED SOURCE. A kind whose values live in another store (`source.pages()`) is reported
 *   again after the handshake, off the transaction of the answer and without one synchronous read
 *   of the whole set: one page at a time, each stored in one transaction, then the mark. The
 *   re-report is owed in `daemon_meta` until the transaction that stores the mark, so a daemon
 *   that stops in the middle runs it again from the first page after its next handshake.
 */
import { createLogger } from '@podium/logger'
import { SAVED_READING_SOURCE_REPORTS } from '@podium/model'
import type {
  MachineReportKindSpec,
  MachineReportSpecBody,
  MachineReportSpecRemoval,
} from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { readDaemonMeta, writeDaemonMeta } from './meta'
import type { NumberedReport, ReportStore } from './reports'

const log = createLogger('daemon:machine-reports')

const EPOCH_KEY = 'machine_reports_epoch'
const CONFIRMED_KEY = 'machine_reports_confirmed'
const UNACCEPTED_KEY = 'machine_reports_unaccepted_kinds'
/** The paged kinds whose re-report is owed: begun and not yet ended by its mark. */
const OWED_KEY = 'machine_reports_restate_owed'

/** What an event kind declares beyond its shared spec. */
export interface ReportEventOptions<Body> {
  /** Runs in the transaction that deletes the saved report (the server saved or refused it). */
  readonly onSaved?: (body: Body) => void
}

/** What a value kind declares beyond its shared spec. */
export interface ReportValueOptions<Body> {
  /** The key whose newest value waits. */
  readonly key: (body: Body) => string
  /** The smallest gap between two sends of one key; the last value always goes. */
  readonly minGapMs?: number
  /**
   * Generic table only (POD-8054): the fields whose change goes at once. When a field named here
   * differs from the stored value (or nothing is stored), the report is stored MARKED `at-once`,
   * and the sender sends it in the next batch whatever the smallest gap. A value that replaces a
   * marked one that still waits keeps the mark, so a change is never held back by a later value
   * that only moved a time.
   */
  readonly atOnce?: readonly string[]
  /** Equal values store nothing. Default: equal JSON text. Used with the generic table. */
  readonly equals?: (a: Body, b: Body) => boolean
  /**
   * Generic table only: the value to set, from the stored one and the one given, before the two
   * are compared (POD-8002: a model without an effort keeps the stored effort). Default: the one
   * given.
   */
  readonly merge?: (stored: Body, next: Body) => Body
  /**
   * Generic table only: the body to send when a current value is reported again (a new epoch, a
   * kind the server newly takes), from the stored one. Default: the stored one.
   */
  readonly reReport?: (stored: Body) => Body
  /**
   * Where the kind keeps its current values, as bodies to report again in a new epoch. Omitted:
   * the generic `report_values` table, which `set` writes. `list()` is read synchronously in the
   * transaction of the handshake's answer; `pages()` (a store another thread owns, a large set)
   * is read after it, one page at a time, while the daemon goes on. `reported` runs in the
   * transaction that stores one of them again (POD-8033: the agent state keeps what it last
   * reported).
   */
  readonly source?: ReportValueSource<Body>
}

/** Where a value kind with a table of its own keeps its current values. */
export type ReportValueSource<Body> = (
  | { list(): Iterable<Body>; pages?: never }
  | { pages(): AsyncIterable<readonly Body[]>; list?: never }
) & {
  /** Runs in the transaction that stores one of its values again. */
  reported?(body: Body): void
}

/** A removal kind's argument: the value given, or nothing for a kind without removal. */
type RemovalArgument<Removal, Given> = [Removal] extends [never] ? [] : [Given]

/** An event kind: store one report. */
export interface ReportEvent<Body> {
  readonly kind: string
  /** Store one report, in the caller's transaction when there is one. Returns its number. */
  report(body: Body): number
}

/**
 * What `set` takes: the body, except the `observedAt` the store stamps on a kind that is the
 * source of a saved reading (POD-8050).
 */
export type ReportValueInput<Body> = Body extends { readonly observedAt: string }
  ? Omit<Body, 'observedAt'>
  : Body

/** A value kind: set the current value of a key. */
export interface ReportValue<Body, Removal = never> {
  readonly kind: string
  /**
   * Set the current value. With the generic table, an unchanged value stores nothing and returns
   * `undefined`; a kind with a table of its own decides about change itself and always stores.
   * Joins the caller's transaction. Returns the report's number.
   *
   * `options.atOnce` marks this value `at-once` whatever changed (a session's last value before it
   * goes, POD-8054); see {@link ReportValueOptions.atOnce} for the mark a kind's fields give.
   *
   * A kind that is the SOURCE OF A SAVED READING (`SAVED_READING_SOURCE_REPORTS`, POD-8050) gets
   * `observedAt` stamped here, on a changed value only: the later of now and one millisecond after
   * the `observedAt` of the value last stored for the key, read from `report_values`. So it rises
   * strictly per key across a daemon restart and a clock step back, and the server, which saves a
   * value of one machine only when it is newer, saves every change. The comparison with the stored
   * value leaves `observedAt` out.
   *
   * `options.again` stores and reports the value also when it equals the stored one (POD-9448: the
   * server put its copy of a state aside for a start that replaced nothing).
   */
  set(
    body: ReportValueInput<Body>,
    options?: { readonly atOnce?: boolean; readonly again?: boolean },
  ): number | undefined
  /**
   * Generic table only: remove every key not in `keys`, as {@link remove} does; a kind with
   * removal names each removed key with `removalOf`. Returns how many values were removed.
   */
  retain(
    keys: ReadonlySet<string>,
    ...removalOf: RemovalArgument<Removal, (key: string) => Removal>
  ): number
  /**
   * Every current value, as bodies (POD-7679: a keeper seeds itself from them at start). Not
   * for a paged source, whose values are not read in one piece.
   */
  values(): Body[]
  /**
   * The key no longer exists. A kind WITHOUT removal: generic table only, forget its current
   * value, so a new epoch does not report it again (POD-7679: a session that is gone); a report of
   * it that already waits is still sent, and the server is not told. A kind WITH removal (POD-8012):
   * also store a report marked `removed` with `removal` as its body, in place of a report of the
   * key that still waits. Nothing is stored for a key with neither a value nor a waiting report
   * (generic table), or whose removal already waits. A kind with a table of its own holds no
   * value here and decides itself, so its removal is stored unless one already waits. Joins the
   * caller's transaction. Returns whether anything was forgotten or stored.
   */
  remove(key: string, ...removal: RemovalArgument<Removal, Removal>): boolean
  /** The `reports.value_key` a body of this kind waits under. */
  valueKey(body: Body): string
}

/** One declared kind, as the sender sees it. */
export interface DeclaredReportKind {
  readonly spec: MachineReportKindSpec
  readonly form: 'event' | 'value'
  readonly minGapMs: number
  /** Value kinds: the fields whose change marks a value `at-once` (POD-8054). */
  readonly atOnce?: readonly string[]
  readonly onSaved?: (body: unknown) => void
  /** Value kinds read in one piece: every current value, as bodies. */
  readonly current?: () => Iterable<unknown>
  /** Value kinds with a source of their own: runs when a current value is stored again. */
  readonly reReported?: (body: unknown) => void
  /** Value kinds with a paged source: every current value, one page at a time. */
  readonly pages?: () => AsyncIterable<readonly unknown[]>
  readonly valueKey?: (body: unknown) => string
}

/** This daemon's report history, as the handshake states it. */
export interface MachineReportPosition {
  /** The epoch the server gave this history; 0 before the first. */
  readonly epoch: number
  /** The highest "saved through" the server told this daemon in this epoch. */
  readonly confirmed: number
  /** The highest number ever given out. */
  readonly issued: number
}

export interface MachineReportStore {
  readonly reports: ReportStore
  event<Spec extends MachineReportKindSpec>(
    spec: Spec,
    options?: ReportEventOptions<MachineReportSpecBody<Spec>>,
  ): ReportEvent<MachineReportSpecBody<Spec>>
  value<Spec extends MachineReportKindSpec>(
    spec: Spec,
    options: ReportValueOptions<MachineReportSpecBody<Spec>>,
  ): ReportValue<MachineReportSpecBody<Spec>, MachineReportSpecRemoval<Spec>>
  /** Every declared kind, by name. */
  declared(): ReadonlyMap<string, DeclaredReportKind>
  position(): MachineReportPosition
  /** The waiting reports of every declared kind, in number order, at most `limit`. */
  pending(limit: number): NumberedReport[]
  /** How many reports of the declared kinds wait, and when the oldest was stored. */
  waiting(): { count: number; oldestAt: number | undefined }
  /**
   * The server's answer to the handshake, in one transaction. Another epoch than the one held:
   * take it, keep every waiting report, and report every current value again. The same epoch:
   * delete what the server saved through `through`. Either way, report again the current values
   * of a kind the server had refused as unknown and now knows.
   */
  resume(
    epoch: number,
    through: number,
    serverKinds: readonly string[],
  ): { newEpoch: boolean; removed: NumberedReport[]; reReported: number }
  /**
   * Run the owed re-reports of the paged kinds the server knows (POD-8012), each unless it already
   * runs. Call after {@link resume}. Resolves when every run in progress ended; a run that fails
   * stays owed and runs again after the next handshake.
   */
  restatePaged(): Promise<void>
  /** Stop the paged re-reports in progress at their next page (the daemon stops). */
  stopRestating(): void
  /**
   * The server saved a batch: delete every waiting report through `through` (saved or refused),
   * running each event kind's `onSaved`, and raise `confirmed`, in one transaction. `unknown`
   * names value kinds the server refused as unknown; their values are reported again once the
   * server knows them. Returns the deleted reports; `undefined` for another epoch.
   */
  saved(epoch: number, through: number, unknown: readonly string[]): NumberedReport[] | undefined
  /** Delete one waiting report the daemon itself refuses to send (over its size). */
  drop(seq: number): NumberedReport | undefined
  /** Give a waiting report a new number at the end; see {@link ReportStore.renumber}. */
  renumber(seq: number): number | undefined
}

/** The `reports.value_key` of one key of a value kind. */
export const reportValueKey = (kind: string, key: string): string => `${kind}:${key}`

/** The `reports.value_key` of a kind's restated mark: at most one waits per kind. */
const restatedKey = (kind: string): string => `${kind}#restated`

/** A paged re-report in progress. */
interface PagedRun {
  /** The value keys of the kind set or removed while it runs: a page read earlier is older. */
  readonly touched: Set<string>
  done: Promise<void>
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** A body without its `observedAt`, for comparing two values of a stamped kind. */
const withoutObservedAt = (body: unknown): unknown => {
  if (typeof body !== 'object' || body === null || !('observedAt' in body)) return body
  const { observedAt: _observedAt, ...rest } = body as Record<string, unknown>
  return rest
}

/**
 * The `observedAt` of a new value of a stamped kind (POD-8050): now, but at least one millisecond
 * after the one stored for the key, so it never goes back or repeats.
 */
export function nextObservedAt(stored: unknown, nowMs: number): string {
  const last =
    typeof stored === 'object' && stored !== null && 'observedAt' in stored
      ? Date.parse(String((stored as { observedAt: unknown }).observedAt))
      : Number.NaN
  return new Date(Number.isFinite(last) ? Math.max(nowMs, last + 1) : nowMs).toISOString()
}

/** The store on an open database, writing through `reports`. One per database. */
export function openMachineReportStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): MachineReportStore {
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const selectValue = statement('SELECT body FROM report_values WHERE kind = ? AND key = ?')
  const upsertValue = statement(
    'INSERT INTO report_values (kind, key, body, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (kind, key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
  )
  const listValues = statement('SELECT body FROM report_values WHERE kind = ? ORDER BY key')
  const listValueKeys = statement('SELECT key FROM report_values WHERE kind = ?')
  const deleteValue = statement('DELETE FROM report_values WHERE kind = ? AND key = ?')
  const kinds = new Map<string, DeclaredReportKind>()
  let kindNames: string[] = []

  const declare = (kind: DeclaredReportKind): void => {
    if (kinds.has(kind.spec.kind))
      throw new Error(`the report kind '${kind.spec.kind}' is declared twice`)
    kinds.set(kind.spec.kind, kind)
    kindNames = [...kinds.keys()]
  }

  const readNumber = (key: string): number => {
    const value = Number(readDaemonMeta(db, key) ?? '0')
    return Number.isFinite(value) ? value : 0
  }
  const unaccepted = (): Set<string> => {
    const text = readDaemonMeta(db, UNACCEPTED_KEY)
    if (!text) return new Set()
    try {
      return new Set(JSON.parse(text) as string[])
    } catch {
      return new Set()
    }
  }
  const writeUnaccepted = (names: ReadonlySet<string>): void =>
    writeDaemonMeta(db, UNACCEPTED_KEY, JSON.stringify([...names].sort()), now())

  const owed = (): Set<string> => {
    const text = readDaemonMeta(db, OWED_KEY)
    if (!text) return new Set()
    try {
      return new Set(JSON.parse(text) as string[])
    } catch {
      return new Set()
    }
  }
  const writeOwed = (names: ReadonlySet<string>): void =>
    writeDaemonMeta(db, OWED_KEY, JSON.stringify([...names].sort()), now())

  /** Store the restated mark of a kind with removal at the end. Inside a transaction. */
  const storeMark = (kind: DeclaredReportKind): void => {
    if (kind.spec.removal === undefined) return
    reports.insertNumbered({
      type: kind.spec.kind,
      valueKey: restatedKey(kind.spec.kind),
      body: '',
      mark: 'restated',
    })
  }

  /**
   * A report of `kind` replaced the one numbered `replaced`: when that was before the kind's
   * waiting mark, the mark moves to the end, so it never goes before a value it stands behind.
   */
  const keepMarkLast = (kind: string, replaced: number | undefined): void => {
    if (replaced === undefined) return
    const mark = reports.waitingUnder(restatedKey(kind))
    if (mark && mark.seq > replaced) reports.renumber(mark.seq)
  }

  /** The kinds the server named in its last answer; a paged re-report runs only for these. */
  let known = new Set<string>()
  /** The paged re-reports in progress, by kind. A run that is no longer here stops. */
  const runs = new Map<string, PagedRun>()
  let stopped = false

  /** One paged re-report: every page in its own transaction, then the mark, which ends the debt. */
  const restate = async (kind: DeclaredReportKind, run: PagedRun): Promise<void> => {
    const name = kind.spec.kind
    const current = (): boolean => !stopped && runs.get(name) === run
    const valueKey = kind.valueKey
    if (!kind.pages || !valueKey) return
    let pages = 0
    let stored = 0
    try {
      for await (const page of kind.pages()) {
        if (!current()) return
        stored += reports.transaction(() => {
          let n = 0
          for (const body of page) {
            const key = valueKey(body)
            // A value set or removed since the run began is newer than the page; one that waits
            // is newer or the same.
            if (run.touched.has(key) || reports.waitsUnder(key)) continue
            reports.insertNumbered({ type: name, valueKey: key, body: JSON.stringify(body) })
            kind.reReported?.(body)
            n += 1
          }
          return n
        })
        pages += 1
      }
      if (!current()) return
      reports.transaction(() => {
        storeMark(kind)
        const due = owed()
        due.delete(name)
        writeOwed(due)
      })
      log.info('a paged kind was reported again', { kind: name, pages, stored })
    } catch (err) {
      log.error('a paged re-report failed; it runs again after the next handshake', {
        kind: name,
        pages,
        err,
      })
    } finally {
      if (runs.get(name) === run) runs.delete(name)
    }
  }

  /** Store each current value of `kind` that does not already wait. Inside a transaction. */
  const reReport = (kind: DeclaredReportKind): number => {
    if (!kind.current || !kind.valueKey) return 0
    let stored = 0
    for (const body of kind.current()) {
      const valueKey = kind.valueKey(body)
      if (reports.waitsUnder(valueKey)) continue
      reports.insertNumbered({ type: kind.spec.kind, valueKey, body: JSON.stringify(body) })
      kind.reReported?.(body)
      stored += 1
    }
    return stored
  }

  const runOnSaved = (removed: readonly NumberedReport[]): void => {
    for (const report of removed) {
      if (report.mark !== undefined) continue
      const onSaved = kinds.get(report.type)?.onSaved
      if (!onSaved) continue
      let body: unknown
      try {
        body = JSON.parse(report.body)
      } catch {
        continue
      }
      onSaved(body)
    }
  }

  const store: MachineReportStore = {
    reports,
    event(spec, options = {}) {
      declare({
        spec,
        form: 'event',
        minGapMs: 0,
        ...(options.onSaved ? { onSaved: options.onSaved as (body: unknown) => void } : {}),
      })
      return {
        kind: spec.kind,
        report: (body) => reports.insertNumbered({ type: spec.kind, body: JSON.stringify(body) }),
      }
    },
    value(spec, options) {
      const valueKey = (body: unknown): string =>
        reportValueKey(spec.kind, options.key(body as never))
      const source = options.source as ReportValueSource<unknown> | undefined
      const generic = source === undefined
      const removes = spec.removal !== undefined
      // POD-8050: a saved reading's source is stamped with a strictly increasing observedAt.
      const stamped = SAVED_READING_SOURCE_REPORTS.has(spec.kind)
      if (stamped && !generic)
        throw new Error(
          `the report kind '${spec.kind}' is the source of a saved reading: it keeps its values in the generic table, which stamps observedAt`,
        )
      const compare = (options.equals ?? sameJson) as (a: unknown, b: unknown) => boolean
      const equals = stamped
        ? (a: unknown, b: unknown) => compare(withoutObservedAt(a), withoutObservedAt(b))
        : compare
      const merge = options.merge as ((stored: unknown, next: unknown) => unknown) | undefined
      const bodyAgain = (options.reReport ?? ((stored) => stored)) as (stored: unknown) => unknown
      const atOnce = options.atOnce
      if (atOnce !== undefined && !generic)
        throw new Error(
          `the report kind '${spec.kind}' marks values at once: it keeps its values in the generic table, which knows the stored value`,
        )
      /** A field named in `atOnce` differs between the stored value and the one to set. */
      const marks = (stored: unknown, body: unknown): boolean => {
        if (atOnce === undefined) return false
        if (stored === undefined) return true
        const a = stored as Record<string, unknown>
        const b = body as Record<string, unknown>
        return atOnce.some((field) => !sameJson(a[field] ?? null, b[field] ?? null))
      }
      const pages = source?.pages
        ? () => (source.pages as () => AsyncIterable<unknown[]>)()
        : undefined
      const current = generic
        ? () =>
            (listValues.all(spec.kind) as { body: string }[]).map((row) =>
              bodyAgain(JSON.parse(row.body)),
            )
        : source?.list
          ? () => (source.list as () => Iterable<unknown>)()
          : undefined
      declare({
        spec,
        form: 'value',
        minGapMs: options.minGapMs ?? 0,
        ...(atOnce !== undefined ? { atOnce } : {}),
        ...(current ? { current } : {}),
        ...(pages ? { pages } : {}),
        ...(options.source?.reported
          ? { reReported: options.source.reported as (body: unknown) => void }
          : {}),
        valueKey,
      })
      /** A report of `key` was stored: keep the mark last, and tell a paged run in progress. */
      const afterStore = (key: string, replaced: number | undefined): void => {
        keepMarkLast(spec.kind, replaced)
        runs.get(spec.kind)?.touched.add(key)
      }
      const remove = (key: string, removal: unknown): boolean => {
        if (!removes) {
          if (!generic) return false
          return reports.transaction(() => deleteValue.run(spec.kind, key).changes > 0)
        }
        return reports.transaction(() => {
          const reportKey = reportValueKey(spec.kind, key)
          const waiting = reports.waitingUnder(reportKey)
          if (waiting?.mark === 'removed') {
            if (generic) deleteValue.run(spec.kind, key)
            return false
          }
          const held = generic ? deleteValue.run(spec.kind, key).changes > 0 : true
          if (!held && !waiting) return false
          reports.insertNumbered({
            type: spec.kind,
            valueKey: reportKey,
            body: JSON.stringify(removal),
            mark: 'removed',
          })
          afterStore(reportKey, waiting?.seq)
          return true
        })
      }
      const handle: ReportValue<unknown, unknown> = {
        kind: spec.kind,
        valueKey: (body) => valueKey(body),
        values: () => {
          if (!current) {
            throw new Error(`the report kind '${spec.kind}' has a paged source: read its pages`)
          }
          return [...current()] as never[]
        },
        remove: (key, ...removal) => remove(key, removal[0]),
        retain: (keys, ...removalOf) => {
          if (!generic) return 0
          const nameOf = removalOf[0] as ((key: string) => unknown) | undefined
          return reports.transaction(() => {
            let forgotten = 0
            for (const { key } of listValueKeys.all(spec.kind) as { key: string }[]) {
              if (keys.has(key)) continue
              if (removes) remove(key, nameOf?.(key))
              else deleteValue.run(spec.kind, key)
              forgotten += 1
            }
            return forgotten
          })
        },
        set: (given, setOptions) =>
          reports.transaction(() => {
            let body: unknown = given
            let urgent = setOptions?.atOnce === true
            if (generic) {
              const key = options.key(given as never)
              const row = selectValue.get(spec.kind, key) as { body: string } | undefined
              const stored = row ? (JSON.parse(row.body) as unknown) : undefined
              if (row && merge) body = merge(stored, given)
              if (row && setOptions?.again !== true && equals(stored, body)) return undefined
              if (marks(stored, body)) urgent = true
              if (stamped) body = { ...(body as object), observedAt: nextObservedAt(stored, now()) }
              upsertValue.run(spec.kind, key, JSON.stringify(body), now())
            }
            const reportKey = valueKey(body)
            const waiting = reports.waitingUnder(reportKey)
            // A marked value that still waits passes its mark on: its change has not gone yet.
            if (waiting?.mark === 'at-once') urgent = true
            const seq = reports.insertNumbered({
              type: spec.kind,
              valueKey: reportKey,
              body: JSON.stringify(body),
              ...(urgent ? { mark: 'at-once' as const } : {}),
            })
            afterStore(reportKey, waiting?.seq)
            return seq
          }),
      }
      return handle as never
    },
    declared: () => kinds,
    position: () => ({
      epoch: readNumber(EPOCH_KEY),
      confirmed: readNumber(CONFIRMED_KEY),
      issued: reports.issued(),
    }),
    pending: (limit) => reports.numbered(kindNames, 0, limit),
    waiting: () => reports.waiting(kindNames),
    resume(epoch, through, serverKinds) {
      const restart: string[] = []
      const outcome = reports.transaction(() => {
        const held = readNumber(EPOCH_KEY)
        let removed: NumberedReport[] = []
        let reReported = 0
        const newEpoch = epoch !== held
        if (newEpoch) {
          writeDaemonMeta(db, EPOCH_KEY, String(epoch), now())
        } else {
          removed = reports.removeNumberedThrough(kindNames, through)
          runOnSaved(removed)
        }
        writeDaemonMeta(db, CONFIRMED_KEY, String(through), now())
        const known = new Set(serverKinds)
        const refused = unaccepted()
        const nowKnown = [...refused].filter((name) => known.has(name))
        const due = owed()
        for (const kind of kinds.values()) {
          const name = kind.spec.kind
          if (kind.form !== 'value' || !known.has(name)) continue
          if (!newEpoch && !nowKnown.includes(name)) continue
          // A mark of an earlier re-report would go before the values of this one.
          reports.removeWaitingUnder(restatedKey(name))
          if (kind.pages) {
            due.add(name)
            restart.push(name)
            continue
          }
          reReported += reReport(kind)
          storeMark(kind)
        }
        if (restart.length > 0) writeOwed(due)
        if (nowKnown.length > 0) {
          for (const name of nowKnown) refused.delete(name)
          writeUnaccepted(refused)
        }
        return { newEpoch, removed, reReported }
      })
      known = new Set(serverKinds)
      // A run of an earlier epoch stops at its next page; restatePaged starts it over.
      for (const name of restart) runs.delete(name)
      return outcome
    },
    restatePaged() {
      if (stopped) return Promise.resolve()
      for (const name of owed()) {
        const kind = kinds.get(name)
        if (!kind?.pages || !known.has(name) || runs.has(name)) continue
        const run: PagedRun = { touched: new Set(), done: Promise.resolve() }
        runs.set(name, run)
        run.done = restate(kind, run)
      }
      return Promise.all([...runs.values()].map((run) => run.done)).then(() => undefined)
    },
    stopRestating() {
      stopped = true
      runs.clear()
    },
    saved(epoch, through, unknown) {
      return reports.transaction(() => {
        if (epoch !== readNumber(EPOCH_KEY)) return undefined
        const removed = reports.removeNumberedThrough(kindNames, through)
        runOnSaved(removed)
        if (through > readNumber(CONFIRMED_KEY))
          writeDaemonMeta(db, CONFIRMED_KEY, String(through), now())
        const values = unknown.filter((name) => kinds.get(name)?.form === 'value')
        if (values.length > 0) {
          const refused = unaccepted()
          for (const name of values) refused.add(name)
          writeUnaccepted(refused)
        }
        return removed
      })
    },
    drop: (seq) => reports.removeNumbered(seq),
    renumber: (seq) => reports.renumber(seq),
  }
  return store
}
