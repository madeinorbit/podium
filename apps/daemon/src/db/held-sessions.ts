/**
 * THE SESSIONS THIS DAEMON HOLDS (POD-7684; ADR 15 D2, D4, D5): one `held_sessions` row per
 * session the daemon is responsible for.
 *
 * - HOLD: a start or a server-ordered reattach was accepted. Written when the frame is received,
 *   before anything is launched, so a list answered later covers every start received before.
 * - BOUND: the session bound (a `bind` went out, or would have with the link down). The row is
 *   `running` and keeps the bind's facts for the list.
 * - END: the session's process exited, its start failed or its recovery failed. The row is
 *   removed and the `sessionEnded` report stored for the server in ONE transaction, so a kill of
 *   the daemon at any moment leaves either the row (and the session is judged again at the next
 *   start) or the report (and the server is told once), never both and never neither.
 * - RELEASE: the server stopped the session. The row goes with its processes; the server already
 *   knows, so nothing is reported.
 * - PARK (POD-7681): the daemon's hibernation chose the session. The row is marked `parking` with
 *   the end to report (`parked` or `retired`) before the process is ended; {@link
 *   HeldSessionStore.finishParking} then removes it and stores that end in one transaction. A row
 *   found `parking` after a restart is finished the same way.
 *
 * Only the held-sessions module (`apps/daemon/src/held-sessions/`) calls this store.
 */
import { asSessionId, type Geometry, type ResumeRef } from '@podium/model'
import type {
  HeldSessionBind,
  HeldSessionState,
  MachineReportBody,
  SessionEnd,
} from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { machineReportsOf } from './report-kinds'
import type { ReportStore } from './reports'

/** The kind of the end report, as the report store keys it. */
export const SESSION_ENDED = 'sessionEnded'

/** One held session, as stored. */
export interface HeldSessionRecord {
  readonly sessionId: string
  readonly durableLabel: string
  readonly agentKind: string
  readonly cwd: string
  readonly requestedDriverId?: string
  readonly boundDriverId?: string
  readonly resume?: ResumeRef
  readonly pathHint?: string
  readonly createdAtMs?: number
  readonly geometry?: Geometry
  readonly state: HeldSessionState
  readonly reason?: string
  readonly bind?: HeldSessionBind
  readonly observerGeneration?: number
  /** `login` for a session started to sign a harness in (POD-7681). */
  readonly purpose?: 'login'
  /** A person typed into the session at least once (POD-7681). */
  readonly everTyped: boolean
  /** While `parking`: the end to report once the process is gone (POD-7681). */
  readonly parking?: ParkingEnd
  readonly lastActiveAt: number
}

/** The ends the daemon's hibernation reports (POD-7681). */
export type ParkingEnd = Extract<SessionEnd, { kind: 'parked' | 'retired' }>

/** What a start or a server-ordered reattach tells the record. */
export interface HeldSessionStart {
  readonly sessionId: string
  readonly durableLabel: string
  readonly agentKind: string
  readonly cwd: string
  readonly state: 'starting' | 'recovering'
  readonly requestedDriverId?: string
  readonly resume?: ResumeRef
  readonly pathHint?: string
  readonly createdAtMs?: number
  readonly geometry?: Geometry
  readonly observerGeneration?: number
  /** `login` for a start that signs a harness in; a reattach names none and keeps the stored one. */
  readonly purpose?: 'login'
}

export interface HeldSessionStore {
  read(sessionId: string): HeldSessionRecord | undefined
  /** Every held session, the most recently active first. */
  list(): HeldSessionRecord[]
  /**
   * A start or a server-ordered reattach was accepted. The facts it names replace the stored
   * ones (its observer generation included); one it does not name keeps its stored value. A row
   * already `running` keeps its state.
   */
  hold(start: HeldSessionStart): void
  /** The session bound: `running`, with the bind's facts. False when no row is held. */
  bound(sessionId: string, bind: HeldSessionBind, observerGeneration?: number): boolean
  /** A recovery's progress: its state and why. False when no row is held. */
  setState(sessionId: string, state: HeldSessionState, reason?: string): boolean
  /** The observer generation the daemon uses now. Only ever raised. */
  raiseGeneration(sessionId: string, observerGeneration: number): void
  /** The size last applied to the session's terminal. */
  setGeometry(sessionId: string, geometry: Geometry): void
  /** The session's conversation moved (a resume reference the agent reported). */
  setResume(sessionId: string, resume: ResumeRef): void
  /**
   * The session ended: remove its row and store its `sessionEnded` report, in one transaction.
   * Returns the report as stored, or `undefined` when no row was held (nothing is stored then).
   */
  end(sessionId: string, end: SessionEnd): MachineReportBody<'sessionEnded'> | undefined
  /** The sessions whose end report the server has not confirmed yet. */
  endsWaiting(): string[]
  /** The server stopped the session: remove its row, report nothing. */
  release(sessionId: string): void
  /** A person typed into the session (POD-7681). True when this is the first time. */
  markTyped(sessionId: string): boolean
  /**
   * The daemon's hibernation chose the session (POD-7681): mark it `parking` with the end to
   * report. Only a `running` row is marked; false otherwise.
   */
  markParking(sessionId: string, end: ParkingEnd): boolean
  /**
   * The parked process is gone: remove the `parking` row and store its end report in one
   * transaction. `undefined` when no row is `parking` (nothing is stored then).
   */
  finishParking(sessionId: string): MachineReportBody<'sessionEnded'> | undefined
}

interface Row {
  session_id: string
  durable_label: string
  agent_kind: string
  cwd: string
  requested_driver_id: string | null
  bound_driver_id: string | null
  resume: string | null
  path_hint: string | null
  created_at_ms: number | null
  geometry: string | null
  state: string
  reason: string | null
  bind: string | null
  observer_generation: number | null
  purpose: string | null
  ever_typed: number
  parking: string | null
  last_active_at: number
}

const parse = <T>(text: string | null): T | undefined => {
  if (text === null) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    // An unreadable fact reads as absent: a recovery then works from the other stores.
    return undefined
  }
}

const toRecord = (row: Row): HeldSessionRecord => {
  const resume = parse<ResumeRef>(row.resume)
  const geometry = parse<Geometry>(row.geometry)
  const bind = parse<HeldSessionBind>(row.bind)
  const parking = row.state === 'parking' ? parse<ParkingEnd>(row.parking) : undefined
  return {
    sessionId: row.session_id,
    durableLabel: row.durable_label,
    agentKind: row.agent_kind,
    cwd: row.cwd,
    ...(row.requested_driver_id !== null ? { requestedDriverId: row.requested_driver_id } : {}),
    ...(row.bound_driver_id !== null ? { boundDriverId: row.bound_driver_id } : {}),
    ...(resume ? { resume } : {}),
    ...(row.path_hint !== null ? { pathHint: row.path_hint } : {}),
    ...(row.created_at_ms !== null ? { createdAtMs: row.created_at_ms } : {}),
    ...(geometry ? { geometry } : {}),
    state: row.state as HeldSessionState,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(bind ? { bind } : {}),
    ...(row.observer_generation !== null ? { observerGeneration: row.observer_generation } : {}),
    ...(row.purpose === 'login' ? { purpose: 'login' as const } : {}),
    everTyped: row.ever_typed !== 0,
    ...(parking ? { parking } : {}),
    lastActiveAt: row.last_active_at,
  }
}

const COLUMNS =
  'session_id, durable_label, agent_kind, cwd, requested_driver_id, bound_driver_id, resume, ' +
  'path_hint, created_at_ms, geometry, state, reason, bind, observer_generation, purpose, ' +
  'ever_typed, parking, last_active_at'

export function openHeldSessionStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): HeldSessionStore {
  const ended = machineReportsOf(reports).kinds.sessionEnded
  const { sql, relaxedTransaction } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const select = statement(`SELECT ${COLUMNS} FROM held_sessions WHERE session_id = ?`)
  const selectAll = statement(
    `SELECT ${COLUMNS} FROM held_sessions ORDER BY last_active_at DESC, session_id`,
  )
  // A start names every fact it has; COALESCE keeps a stored one it does not name. A session
  // that already runs keeps `running`: a repeated start does not make it look unbound.
  const upsert = statement(
    'INSERT INTO held_sessions (session_id, durable_label, agent_kind, cwd, ' +
      'requested_driver_id, resume, path_hint, created_at_ms, geometry, state, ' +
      'observer_generation, purpose, ever_typed, last_active_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) ' +
      'ON CONFLICT (session_id) DO UPDATE SET durable_label = excluded.durable_label, ' +
      'agent_kind = excluded.agent_kind, cwd = excluded.cwd, ' +
      'requested_driver_id = COALESCE(excluded.requested_driver_id, requested_driver_id), ' +
      'resume = COALESCE(excluded.resume, resume), ' +
      'path_hint = COALESCE(excluded.path_hint, path_hint), ' +
      'created_at_ms = COALESCE(excluded.created_at_ms, created_at_ms), ' +
      'geometry = COALESCE(excluded.geometry, geometry), ' +
      "state = CASE WHEN state = 'running' THEN state ELSE excluded.state END, " +
      'reason = NULL, parking = NULL, ' +
      'purpose = COALESCE(excluded.purpose, purpose), ' +
      // A start or a reattach the server ordered runs its observer under the generation the
      // server fenced: that one, exactly, is what the observers and the bind use.
      'observer_generation = COALESCE(excluded.observer_generation, observer_generation), ' +
      'last_active_at = excluded.last_active_at, updated_at = excluded.updated_at',
  )
  const markBound = statement(
    "UPDATE held_sessions SET state = 'running', reason = NULL, bind = ?, " +
      'bound_driver_id = ?, requested_driver_id = COALESCE(requested_driver_id, ?), ' +
      'observer_generation = MAX(COALESCE(observer_generation, 0), ?), ' +
      'last_active_at = ?, updated_at = ? WHERE session_id = ?',
  )
  const updateState = statement(
    'UPDATE held_sessions SET state = ?, reason = ?, updated_at = ? WHERE session_id = ?',
  )
  const updateGeneration = statement(
    'UPDATE held_sessions SET observer_generation = ?, updated_at = ? ' +
      'WHERE session_id = ? AND COALESCE(observer_generation, 0) < ?',
  )
  const updateGeometry = statement(
    'UPDATE held_sessions SET geometry = ?, updated_at = ? WHERE session_id = ? ' +
      'AND (geometry IS NULL OR geometry <> ?)',
  )
  const updateResume = statement(
    'UPDATE held_sessions SET resume = ?, updated_at = ? WHERE session_id = ? ' +
      'AND (resume IS NULL OR resume <> ?)',
  )
  const remove = statement('DELETE FROM held_sessions WHERE session_id = ?')
  const updateTyped = statement(
    'UPDATE held_sessions SET ever_typed = 1, updated_at = ? WHERE session_id = ? AND ever_typed = 0',
  )
  const updateParking = statement(
    "UPDATE held_sessions SET state = 'parking', reason = ?, parking = ?, updated_at = ? " +
      "WHERE session_id = ? AND state = 'running'",
  )
  const json = (value: unknown): string | null =>
    value === undefined ? null : JSON.stringify(value)
  /** Remove the row and store its end report; inside the caller's transaction. */
  const endRow = (row: Row, end: SessionEnd): MachineReportBody<'sessionEnded'> => {
    remove.run(row.session_id)
    const body: MachineReportBody<'sessionEnded'> = {
      sessionId: asSessionId(row.session_id),
      ...(row.observer_generation !== null && row.observer_generation > 0
        ? { observerGeneration: row.observer_generation }
        : {}),
      end,
    }
    ended.report(body)
    return body
  }

  return {
    endsWaiting() {
      return reports
        .listOf([SESSION_ENDED])
        .map((report) => (JSON.parse(report.body) as { sessionId: string }).sessionId)
    },
    read(sessionId) {
      const row = select.get(sessionId) as Row | undefined
      return row ? toRecord(row) : undefined
    },
    list() {
      return (selectAll.all() as Row[]).map(toRecord)
    },
    hold(start) {
      const at = now()
      reports.transaction(() =>
        upsert.run(
          start.sessionId,
          start.durableLabel,
          start.agentKind,
          start.cwd,
          start.requestedDriverId ?? null,
          json(start.resume),
          start.pathHint ?? null,
          start.createdAtMs ?? null,
          json(start.geometry),
          start.state,
          start.observerGeneration ?? null,
          start.purpose ?? null,
          at,
          at,
        ),
      )
    },
    bound(sessionId, bind, observerGeneration) {
      const at = now()
      return reports.transaction(
        () =>
          markBound.run(
            JSON.stringify(bind),
            bind.driverId ?? null,
            bind.requestedDriverId ?? null,
            observerGeneration ?? 0,
            at,
            at,
            sessionId,
          ).changes > 0,
      )
    },
    setState(sessionId, state, reason) {
      return reports.transaction(
        () => updateState.run(state, reason ?? null, now(), sessionId).changes > 0,
      )
    },
    raiseGeneration(sessionId, observerGeneration) {
      reports.transaction(() =>
        updateGeneration.run(observerGeneration, now(), sessionId, observerGeneration),
      )
    },
    setGeometry(sessionId, geometry) {
      // A size costs a repeat at worst when it is lost: the next bind or resize states it again.
      const text = JSON.stringify({ cols: geometry.cols, rows: geometry.rows })
      relaxedTransaction(() => updateGeometry.run(text, now(), sessionId, text))
    },
    setResume(sessionId, resume) {
      const text = JSON.stringify({ kind: resume.kind, value: resume.value })
      reports.transaction(() => updateResume.run(text, now(), sessionId, text))
    },
    end(sessionId, end) {
      return reports.transaction(() => {
        const row = select.get(sessionId) as Row | undefined
        return row ? endRow(row, end) : undefined
      })
    },
    release(sessionId) {
      reports.transaction(() => remove.run(sessionId))
    },
    markTyped(sessionId) {
      return reports.transaction(() => updateTyped.run(now(), sessionId).changes > 0)
    },
    markParking(sessionId, end) {
      const reason = `${end.kind === 'parked' ? 'parking' : 'retiring'}: ${end.because}`
      return reports.transaction(
        () => updateParking.run(reason, JSON.stringify(end), now(), sessionId).changes > 0,
      )
    },
    finishParking(sessionId) {
      return reports.transaction(() => {
        const row = select.get(sessionId) as Row | undefined
        if (row?.state !== 'parking') return undefined
        const end = toRecord(row).parking
        // An unreadable end still ends the session: it is reported as parked by the backstop.
        return endRow(row, end ?? { kind: 'parked', because: 'backstop' })
      })
    },
  }
}
