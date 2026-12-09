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
 */
import type { MachineReportKindSpec, MachineReportSpecBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { readDaemonMeta, writeDaemonMeta } from './meta'
import type { NumberedReport, ReportStore } from './reports'

const EPOCH_KEY = 'machine_reports_epoch'
const CONFIRMED_KEY = 'machine_reports_confirmed'
const UNACCEPTED_KEY = 'machine_reports_unaccepted_kinds'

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
  /** Equal values store nothing. Default: equal JSON text. Used with the generic table. */
  readonly equals?: (a: Body, b: Body) => boolean
  /**
   * Generic table only: the value to set, from the stored one and the one given, before the two
   * are compared (POD-8002: a model without an effort keeps the stored effort). Default: the one
   * given.
   */
  readonly merge?: (stored: Body, next: Body) => Body
  /**
   * Where the kind keeps its current values, as bodies to report again in a new epoch. Omitted:
   * the generic `report_values` table, which `set` writes. `reported` runs in the transaction
   * that stores one of them again (POD-8033: the agent state keeps what it last reported).
   */
  readonly source?: { list(): Iterable<Body>; reported?(body: Body): void }
}

/** An event kind: store one report. */
export interface ReportEvent<Body> {
  readonly kind: string
  /** Store one report, in the caller's transaction when there is one. Returns its number. */
  report(body: Body): number
}

/** A value kind: set the current value of a key. */
export interface ReportValue<Body> {
  readonly kind: string
  /**
   * Set the current value. With the generic table, an unchanged value stores nothing and returns
   * `undefined`; a kind with a table of its own decides about change itself and always stores.
   * Joins the caller's transaction. Returns the report's number.
   */
  set(body: Body): number | undefined
  /**
   * Generic table only: forget the current value of every key not in `keys`, so a key that comes
   * back is reported again by its next `set`, even with the value it had. A report that already
   * waits is still sent. Returns how many values were forgotten.
   */
  retain(keys: ReadonlySet<string>): number
  /** Every current value, as bodies (POD-7679: a keeper seeds itself from them at start). */
  values(): Body[]
  /**
   * Generic table only: forget the current value of `key`, so a new epoch does not report it
   * again (POD-7679: a session that is gone). A report of it that already waits is still sent.
   * Returns whether a value was forgotten.
   */
  remove(key: string): boolean
  /** The `reports.value_key` a body of this kind waits under. */
  valueKey(body: Body): string
}

/** One declared kind, as the sender sees it. */
export interface DeclaredReportKind {
  readonly spec: MachineReportKindSpec
  readonly form: 'event' | 'value'
  readonly minGapMs: number
  readonly onSaved?: (body: unknown) => void
  /** Value kinds: every current value, as bodies. */
  readonly current?: () => Iterable<unknown>
  /** Value kinds with a source of their own: runs when a current value is stored again. */
  readonly reReported?: (body: unknown) => void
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
  ): ReportValue<MachineReportSpecBody<Spec>>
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

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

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
      const generic = options.source === undefined
      const equals = (options.equals ?? sameJson) as (a: unknown, b: unknown) => boolean
      const merge = options.merge as ((stored: unknown, next: unknown) => unknown) | undefined
      const current = generic
        ? () =>
            (listValues.all(spec.kind) as { body: string }[]).map(
              (row) => JSON.parse(row.body) as unknown,
            )
        : () => options.source?.list() ?? []
      declare({
        spec,
        form: 'value',
        minGapMs: options.minGapMs ?? 0,
        current,
        ...(options.source?.reported
          ? { reReported: options.source.reported as (body: unknown) => void }
          : {}),
        valueKey,
      })
      return {
        kind: spec.kind,
        valueKey: (body) => valueKey(body),
        values: () => [...current()] as never[],
        remove: (key) => {
          if (!generic) return false
          return reports.transaction(() => deleteValue.run(spec.kind, key).changes > 0)
        },
        retain: (keys) => {
          if (!generic) return 0
          return reports.transaction(() => {
            let forgotten = 0
            for (const { key } of listValueKeys.all(spec.kind) as { key: string }[]) {
              if (keys.has(key)) continue
              deleteValue.run(spec.kind, key)
              forgotten += 1
            }
            return forgotten
          })
        },
        set: (given) =>
          reports.transaction(() => {
            let body: unknown = given
            if (generic) {
              const key = options.key(given)
              const row = selectValue.get(spec.kind, key) as { body: string } | undefined
              const stored = row ? (JSON.parse(row.body) as unknown) : undefined
              if (row && merge) body = merge(stored, given)
              if (row && equals(stored, body)) return undefined
              upsertValue.run(spec.kind, key, JSON.stringify(body), now())
            }
            return reports.insertNumbered({
              type: spec.kind,
              valueKey: valueKey(body),
              body: JSON.stringify(body),
            })
          }),
      }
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
      return reports.transaction(() => {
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
        for (const kind of kinds.values()) {
          if (kind.form !== 'value' || !known.has(kind.spec.kind)) continue
          if (newEpoch || nowKnown.includes(kind.spec.kind)) reReported += reReport(kind)
        }
        if (nowKnown.length > 0) {
          for (const name of nowKnown) refused.delete(name)
          writeUnaccepted(refused)
        }
        return { newEpoch, removed, reReported }
      })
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
