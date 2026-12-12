/**
 * The statement tags' text (POD-8545): SQLCommenter's format, placed before a trailing
 * semicolon, escaped; the setting; the call's role and route. The Postgres driver sending them
 * is `pg-driver.test.ts`, "statement tags".
 */
import { describe, expect, it } from 'vitest'
import {
  currentQueryComment,
  currentQueryRoute,
  QUERY_TAGS_ENV,
  queryTagModeFrom,
  runWithQueryRoute,
  runWithQueryRouteNamed,
  setProcessQueryRole,
  sqlCommenterComment,
  withSqlComment,
  workspaceApplicationName,
} from './query-tags'

describe('the SQLCommenter comment', () => {
  it('sorts the pairs by key and quotes each value', () => {
    expect(sqlCommenterComment({ route: 'job.prune', role: 'worker' })).toBe(
      "/*role='worker',route='job.prune'*/",
    )
  })

  it('URL-encodes keys and values and escapes a quote, so no value can end the comment', () => {
    expect(sqlCommenterComment({ route: "it's */ DROP TABLE x; --", role: 'api' })).toBe(
      "/*role='api',route='it\\'s%20*%2F%20DROP%20TABLE%20x%3B%20--'*/",
    )
    expect(sqlCommenterComment({ route: 'http /trpc/' })).toBe("/*route='http%20%2Ftrpc%2F'*/")
  })
})

describe('placing the comment', () => {
  const comment = "/*role='api'*/"

  it('appends it to a statement without a semicolon', () => {
    expect(withSqlComment('SELECT 1', comment)).toBe("SELECT 1 /*role='api'*/")
  })

  it('puts it before a trailing semicolon, dropping trailing whitespace', () => {
    expect(withSqlComment('SELECT 1;', comment)).toBe("SELECT 1 /*role='api'*/;")
    expect(withSqlComment('SELECT 1 ; \n', comment)).toBe("SELECT 1 /*role='api'*/;")
    expect(withSqlComment('SELECT 1\n', comment)).toBe("SELECT 1 /*role='api'*/")
  })

  it('leaves a statement that already carries a comment as it is', () => {
    expect(withSqlComment('SELECT 1 /* mine */', comment)).toBe('SELECT 1 /* mine */')
  })
})

describe('the setting', () => {
  it('is off unless set, 1 tags role and route, text-workspace puts the workspace in the text', () => {
    expect(queryTagModeFrom({})).toBe('off')
    expect(queryTagModeFrom({ [QUERY_TAGS_ENV]: '' })).toBe('off')
    expect(queryTagModeFrom({ [QUERY_TAGS_ENV]: '0' })).toBe('off')
    expect(queryTagModeFrom({ [QUERY_TAGS_ENV]: '1' })).toBe('role-route')
    expect(queryTagModeFrom({ [QUERY_TAGS_ENV]: 'text-workspace' })).toBe('text-workspace')
  })

  it('refuses a value it does not know', () => {
    expect(() => queryTagModeFrom({ [QUERY_TAGS_ENV]: 'yes' })).toThrow(/must be 0, 1 or/)
  })
})

describe("the call's role and route", () => {
  it("names the process's roles outside every entry, and the entry's inside one", () => {
    setProcessQueryRole(['worker', 'api', 'machine'])
    try {
      expect(currentQueryRoute()).toEqual({ role: 'api+machine+worker', route: '-' })
      runWithQueryRoute('api', 'http /trpc/', () => {
        expect(currentQueryComment(undefined)).toBe("/*role='api',route='http%20%2Ftrpc%2F'*/")
        // A procedure names itself and keeps the request's role.
        runWithQueryRouteNamed('trpc.issues.list', () => {
          expect(currentQueryRoute()).toEqual({ role: 'api', route: 'trpc.issues.list' })
          expect(currentQueryComment('ws_a')).toBe(
            "/*role='api',route='trpc.issues.list',workspace='ws_a'*/",
          )
        })
      })
    } finally {
      setProcessQueryRole([])
    }
  })

  it("names a transaction's workspace in application_name, at most 63 bytes", () => {
    expect(workspaceApplicationName('ws_a')).toBe('podium:ws_a')
    expect(workspaceApplicationName('w'.repeat(80))).toHaveLength(63)
  })
})
