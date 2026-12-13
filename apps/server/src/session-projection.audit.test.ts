import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = join(__dirname)

/**
 * Production source only: test files and `test-support/`, the helpers only
 * tests import (a fixture that wires a whole list to assert on it is not a
 * production caller of the pass this audit guards).
 */
const TEST_ONLY_DIRS = new Set(['node_modules', 'test-support'])

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return TEST_ONLY_DIRS.has(name) ? [] : walk(path)
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : []
  })

/**
 * A call that BUILDS the reader-scoped projection for the whole fleet.
 *
 * `sessionView.list` and the `listSessions` facade over it. The narrow reads —
 * `listSessionsForIssue`, `sessionsById`, `sessionById` — are deliberately NOT
 * matched: they project a bounded set and are the supported way to get a wired
 * session.
 */
// `view.listInPages` is the same full projection read a page at a time (the
// boot baseline since POD-6160).
// `sessionRecords.list` is the same pass from rows, as an api process builds it (POD-8162).
const FULL_LIST_CALL =
  /(?<![A-Za-z])(?:listSessions|view\.list|view\.listInPages|listSessionsForBootBaseline|sessionRecords\.list)\s*\(/

function callsFullProjection(source: string): boolean {
  // A private helper with the same name is a local method, not the session
  // projection port. Its body is still scanned for calls to the real port.
  const localMethod = /\bprivate\s+(?:async\s+)?listSessions\s*\(/
  const calls = localMethod.test(source)
    ? source
        .replace(localMethod, 'private localSessionList(')
        .replace(/\bthis\.listSessions\s*\(/g, 'this.localSessionList(')
    : source
  return FULL_LIST_CALL.test(calls)
}

/**
 * WHO MAY BUILD IT, and why each one genuinely needs a reader-scoped wire
 * projection rather than {@link SessionFacts}.
 *
 * Adding a line here is adding a ~733 ms pass over the live corpus to some code
 * path. Say which path, and say what wire-only field forces it.
 *
 * `modules/sessions/view.ts` is deliberately NOT here. It DEFINES the pass
 * (`SessionView.list`) rather than calling it, so it matches neither the
 * offender scan nor the staleness check below — and listing it would grant the
 * definition site standing permission to grow a caller.
 */
const ALLOWED: Record<string, string> = {
  'modules/sessions/lifecycle.ts': 'the service facade that forwards to it, labelled by its caller',
  'modules/sessions/queries.ts': 'the sessions.list RPC — a client reading its own session list',
}

function offenders(source = SRC): string[] {
  const found: string[] = []
  for (const file of walk(source)) {
    const relative = file.slice(source.length + 1)
    if (relative in ALLOWED) continue
    // Comments discuss the projection constantly; only code counts.
    const text = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    if (callsFullProjection(text)) found.push(relative)
  }
  return found
}

describe('full session projection call sites [POD-3857]', () => {
  it('the scanner detects a planted full-list call', () => {
    expect(FULL_LIST_CALL.test('const all = await deps.listSessions(undefined, ' + "'rpc')")).toBe(
      true,
    )
    expect(FULL_LIST_CALL.test('await bag.view.list(undefined, ' + "'bootstrap')")).toBe(true)
  })

  it('does not mistake a narrow read for the full list', () => {
    expect(FULL_LIST_CALL.test('await deps.listSessionsForIssue(path, id)')).toBe(false)
    expect(FULL_LIST_CALL.test('await deps.sessionsById(ids)')).toBe(false)
    expect(FULL_LIST_CALL.test('await deps.sessionById(id)')).toBe(false)
    expect(FULL_LIST_CALL.test('await this.deps.readSessionFacts()')).toBe(false)
    const local =
      'private async listSessions() { await this.deps.listRunning() } this.listSessions()'
    expect(callsFullProjection(local)).toBe(false)
    expect(callsFullProjection(local.replace('listRunning()', 'listSessions()'))).toBe(true)
  })

  it('production builds the full projection only at the named surfaces', () => {
    expect(offenders()).toEqual([])
  })

  it('every allowlisted surface still makes the call it is allowlisted for', () => {
    for (const relative of Object.keys(ALLOWED)) {
      const text = readFileSync(join(SRC, relative), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
      // An entry that has stopped calling it is stale permission — the next
      // caller to appear in that file would inherit it silently.
      expect(FULL_LIST_CALL.test(text), `${relative} no longer builds the full list`).toBe(true)
    }
  })
})
