/**
 * WHO WRITES WHICH SESSION COLUMN (POD-8153), held to the schema and to the store's statements.
 */

import { readFileSync } from 'node:fs'
import { getTableColumns } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { sessions } from '../../migrations/schema'
import { RECORD_SOURCES, watchedColumns } from '../../sync/record-sources'
import {
  columnsOwnedBy,
  REQUEST_STATEMENT_EXCEPTIONS,
  requestStatementViolations,
  SESSION_COLUMN_OWNER,
  type SessionsColumn,
  sessionUpdateStatements,
} from './session-columns'
import { FOLLOWED_COLUMNS } from './session-row-fields'

const STORE_SOURCE = readFileSync(new URL('../../store/sessions.ts', import.meta.url), 'utf8')

describe('the session column owners', () => {
  it('name every column of the table once, and nothing else', () => {
    const table = Object.keys(getTableColumns(sessions)).filter((key) => key !== 'workspaceId')
    expect(Object.keys(SESSION_COLUMN_OWNER).sort()).toEqual(table.sort())
  })

  it('give every request and both column a field the follower installs', () => {
    // The columns a resident Session caches: the lifecycle columns are one field. The open stop,
    // the waiting start (POD-8115), a saved login switch (POD-8118) and the move a resume adopts
    // (POD-8072) are never in the object.
    const notCached = new Set([
      'stoppingJson',
      'startWaitsOn',
      'startRunJson',
      'pendingConversationMoveJson',
      'adoptMoveId',
    ])
    const cached = [...columnsOwnedBy('request'), ...columnsOwnedBy('both')].filter(
      (column) => !notCached.has(column),
    )
    expect(cached.filter((column) => !FOLLOWED_COLUMNS.includes(column))).toEqual([])
  })

  it('are watched by the session record source for every request and both column', () => {
    const source = RECORD_SOURCES.session?.find((candidate) => candidate.table === sessions)
    expect(source).toBeDefined()
    const watched = new Set(watchedColumns(source!))
    const unwatched = [...columnsOwnedBy('request'), ...columnsOwnedBy('both')]
      .map((column) => sessions[column].name)
      .filter((name) => !watched.has(name))
    expect(unwatched).toEqual([])
  })
})

describe('a request statement never names a machine column', () => {
  it('holds for every UPDATE of sessions in the store', () => {
    expect(sessionUpdateStatements(STORE_SOURCE).length).toBeGreaterThan(0)
    expect(requestStatementViolations(STORE_SOURCE)).toEqual([])
  })

  it('has the two named exceptions only, each a statement of the store', () => {
    expect(Object.keys(REQUEST_STATEMENT_EXCEPTIONS).sort()).toEqual([
      'restoreSessionsOfIssue',
      'stopRunningForTombstone',
    ])
    const names = new Set(sessionUpdateStatements(STORE_SOURCE).map((statement) => statement.name))
    for (const name of Object.keys(REQUEST_STATEMENT_EXCEPTIONS)) expect(names).toContain(name)
    for (const exception of Object.values(REQUEST_STATEMENT_EXCEPTIONS)) {
      for (const column of exception.columns) {
        expect(SESSION_COLUMN_OWNER[column as SessionsColumn]).toBe('machine')
      }
    }
  })

  it('fails on a planted request statement that names agent_state_json', () => {
    const planted = `${STORE_SOURCE}
const renameWithState = prepared((db, t) =>
  db
    .update(t.sessions)
    .set({ name: sql.placeholder('name'), agentStateJson: sql.placeholder('state') })
    .where(eq(t.sessions.id, sql.placeholder('id')))
    .prepare(),
)
`
    expect(requestStatementViolations(planted)).toEqual(['renameWithState: agentStateJson'])
  })

  it('fails on an exception statement that names a machine column outside its list', () => {
    const planted = `const stopRunningForTombstone = prepared((db, t) =>
  db.update(t.sessions).set({ status: 'exited', exitCode: 1, observedModel: null }).prepare(),
)
`
    expect(requestStatementViolations(planted)).toEqual([
      'stopRunningForTombstone: exitCode',
      'stopRunningForTombstone: observedModel',
    ])
  })
})
