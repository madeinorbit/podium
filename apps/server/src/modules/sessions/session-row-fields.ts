/**
 * A SESSION ROW'S COLUMNS AS THE FIELDS OF A RESIDENT SESSION (POD-8153).
 *
 * The machine process's resident `Session` caches the `request` and `both` columns of its row
 * (`session-columns.ts`). Two things put the row's values there: a session write whose
 * conditioned column failed (`SessionRepository`, it installs the row's value), and the
 * `SessionFollower`, which installs what another process wrote. Both convert the row the way a
 * restore does (`storedSessionInit` → `durableStateFromInit`), so a followed field reads exactly
 * as the same row restored after a restart would.
 */

import type { UserId } from '@podium/model'
import type { SessionRow } from '../../store'
import { type SessionColumnValues, sessionColumnValues } from '../../store/sessions'
import type { Session, SessionDurableState } from './session'
import { columnsOwnedBy, type SessionsColumn } from './session-columns'
import { durableStateFromInit, storedSessionInit } from './session-record'

/** The durable state a row restores as, or undefined for a row no session can be built from. */
export function rowDurableState(row: SessionRow, owner: UserId): SessionDurableState | undefined {
  const init = storedSessionInit(row, row.ownerUserId ?? owner)
  return init === undefined ? undefined : durableStateFromInit(init)
}

/** The lifecycle sub-field each lifecycle column is. */
const LIFECYCLE_COLUMN = {
  desired: 'desired',
  desiredForce: 'force',
  revision: 'revision',
  observedRevision: 'observedRevision',
  lifecycleFailure: 'failure',
  desiredByUser: 'byUser',
  desiredByAgent: 'byAgent',
} as const

/** The durable field each followed column is held in (the lifecycle columns: its sub-field). */
const FIELD_OF_COLUMN: Partial<Record<SessionsColumn, keyof SessionDurableState>> = {
  name: 'name',
  nameSource: 'nameSource',
  archived: 'archived',
  workState: 'workState',
  concertmaster: 'concertmaster',
  historyState: 'historyState',
  historyProblem: 'historyProblem',
  issueId: 'issueId',
  machineId: 'machineId',
  cwd: 'cwd',
  handoffTargetMachineId: 'handoffTargetMachineId',
  credentialId: 'credentialId',
  refIssueId: 'refIssueId',
  refLetter: 'refLetter',
  refDraft: 'refDraft',
  requestedModel: 'requestedModel',
  requestedEffort: 'requestedEffort',
}

/**
 * The machine columns another writer of the machine's own process changes: a model change's
 * end handler writes the requested pair (POD-8065, `model-commands.ts`) through the ledger, not
 * through the session object, and the lifecycle controller's acknowledgement writes the
 * observed revision and its refusal in one statement (POD-8158, `acknowledgeDesiredState`). The
 * resident copy follows them like request columns.
 */
const FOLLOWED_MACHINE_COLUMNS: readonly SessionsColumn[] = [
  'requestedModel',
  'requestedEffort',
  'observedRevision',
  'lifecycleFailure',
  // The history backfill's result (POD-9060), written by the machine role's history service
  // through the store, never through the session object.
  'historyState',
  'historyProblem',
]

/**
 * The columns a resident session follows: every `request` and `both` column it holds a field
 * for (`stopping_json` is never in the object), the requested pair a model change's end
 * handler writes, and the lifecycle acknowledgement's pair.
 */
export const FOLLOWED_COLUMNS: readonly SessionsColumn[] = [
  ...columnsOwnedBy('request'),
  ...columnsOwnedBy('both'),
  ...FOLLOWED_MACHINE_COLUMNS,
].filter((column) => column in FIELD_OF_COLUMN || column in LIFECYCLE_COLUMN)

/**
 * `state` with `columns` taken from `from`: each column's field, a lifecycle column its
 * sub-field only (the lifecycle object holds columns of both owners). A new object; `state`
 * is not changed.
 */
export function withColumnsOf(
  state: SessionDurableState,
  from: SessionDurableState,
  columns: Iterable<SessionsColumn>,
): SessionDurableState {
  const next = { ...state } as Record<string, unknown>
  let lifecycle: SessionDurableState['lifecycle'] | undefined
  for (const column of columns) {
    const field = FIELD_OF_COLUMN[column]
    if (field !== undefined) {
      next[field] = from[field]
      continue
    }
    const sub = (LIFECYCLE_COLUMN as Partial<Record<SessionsColumn, string>>)[column]
    if (sub === undefined) continue
    lifecycle = {
      ...(lifecycle ?? state.lifecycle),
      [sub]: (from.lifecycle as unknown as Record<string, unknown>)[sub],
    } as SessionDurableState['lifecycle']
  }
  if (lifecycle !== undefined) next.lifecycle = lifecycle
  return next as unknown as SessionDurableState
}

/**
 * `state` with the values the store writes by itself when a status changes (POD-9451): a stop's
 * final values, a start's prompt mark. The write's caller does not know them, so the saved row does.
 */
export function withStatusValues(state: SessionDurableState, row: SessionRow): SessionDurableState {
  return {
    ...state,
    finalActivityAt: row.finalActivityAt ?? row.createdAt,
    finalTurnFinishedAt: row.finalTurnFinishedAt ?? undefined,
    finalState: row.finalState ?? undefined,
    startsWithPrompt: row.startsWithPrompt === true,
  }
}

/** Whether `a` and `b` hold the same value of each of `columns`. */
export function sameColumns(
  a: SessionDurableState,
  b: SessionDurableState,
  columns: Iterable<SessionsColumn>,
): boolean {
  for (const column of columns) {
    const field = FIELD_OF_COLUMN[column]
    if (field !== undefined) {
      if (!Object.is(a[field], b[field])) return false
      continue
    }
    const sub = (LIFECYCLE_COLUMN as Partial<Record<SessionsColumn, string>>)[column]
    if (sub === undefined) continue
    const ours = (a.lifecycle as unknown as Record<string, unknown>)[sub]
    const theirs = (b.lifecycle as unknown as Record<string, unknown>)[sub]
    if (JSON.stringify(ours) !== JSON.stringify(theirs)) return false
  }
  return true
}

/**
 * The column values a session's row has when it holds `state` (the live state when omitted):
 * what a column write compares (`SessionRepository.writeColumns`).
 */
export function columnValuesOf(session: Session, state?: SessionDurableState): SessionColumnValues {
  return sessionColumnValues(state === undefined ? session.toRow() : session.toRow(state))
}
