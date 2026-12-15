/**
 * NO NOTIFY INSIDE A WRITE TRANSACTION [POD-7292, POD-6954 design 4.2].
 *
 * A commit that contains `NOTIFY` takes Postgres's global notification lock, so the wake-up
 * sends its notifications after the commit, as their own statement, on a client that runs
 * nothing else. This guard holds the source to that: `LISTEN`, `NOTIFY` and `pg_notify`
 * appear in production SQL of one file only, the Postgres wake-up transport, and that
 * file opens no transaction. The runtime half (the store publishes from a post-commit
 * effect, never before the commit) is `workspace-wake-up.test.ts`.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT } from '../test-support/definition-census'

const TRANSPORT = 'apps/server/src/store/workspace-wake-up-pg.ts'
/**
 * The one other notify, and not the workspace wake-up: a separate identity database announces
 * a change INSIDE its own transaction on purpose (POD-7947; that file says why). It never runs
 * against a workspace database.
 */
const IDENTITY_NOTICES = 'packages/identity/src/change-notices.ts'
/** SQL strings, rather than prose describing a listener or a process guard. */
const STATEMENT = /\bpg_notify\s*\(|^\s*(?:NOTIFY|LISTEN)\b/
const COMMENT = /^\s*(?:\/\/|\*|\/\*)/

function sourceFiles(): string[] {
  const roots = ['apps', 'packages']
  const files: string[] = []
  for (const root of roots) {
    for (const app of readdirSync(join(REPO_ROOT, root))) {
      const src = join(root, app, 'src')
      let entries: string[]
      try {
        entries = readdirSync(join(REPO_ROOT, src), { recursive: true }) as string[]
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.includes('node_modules')) continue
        if (entry.startsWith('test-support/')) continue
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue
        files.push(join(src, entry))
      }
    }
  }
  return files
}

function sqlStatementLines(code: string): string[] {
  const source = ts.createSourceFile('notify.ts', code, ts.ScriptTarget.Latest, true)
  const lines = code.split('\n')
  const matches: string[] = []
  function visit(node: ts.Node): void {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      STATEMENT.test(node.text)
    ) {
      matches.push(lines[source.getLineAndCharacterOfPosition(node.getStart(source)).line]!)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return matches
}

function statementLines(file: string): string[] {
  return sqlStatementLines(readFileSync(join(REPO_ROOT, file), 'utf8'))
}

describe('the workspace wake-up notify', () => {
  it('distinguishes executable SQL strings from comments and listener descriptions', () => {
    expect(
      sqlStatementLines(`
      // client.unsafe('NOTIFY channel')
      const guard = { why: "This process's Postgres LISTEN connection" }
      client.unsafe('LISTEN channel')
      client.unsafe('NOTIFY channel')
      client.unsafe('SELECT pg_notify($1, $2)')
    `),
    ).toEqual([
      expect.stringContaining("client.unsafe('LISTEN channel')"),
      expect.stringContaining("client.unsafe('NOTIFY channel')"),
      expect.stringContaining("client.unsafe('SELECT pg_notify($1, $2)')"),
    ])
  })

  it('is named in code by the Postgres wake-up transport only', () => {
    const files = sourceFiles()
    expect(files).toContain(TRANSPORT)
    const naming = files.filter((file) => statementLines(file).length > 0)
    expect(naming.sort()).toEqual([TRANSPORT, IDENTITY_NOTICES].sort())
  })

  it('goes out on a client that never opens a transaction', () => {
    const code = readFileSync(join(REPO_ROOT, TRANSPORT), 'utf8')
      .split('\n')
      .filter((line) => !COMMENT.test(line))
      .join('\n')
    expect(code).not.toMatch(/\bBEGIN\b|\.begin\(|\.reserve\(|\bSAVEPOINT\b|\bCOMMIT\b/i)
    // The notify and the listen are the only statements the file sends.
    expect(statementLines(TRANSPORT).filter((line) => /pg_notify|`LISTEN /.test(line))).toEqual([
      expect.stringContaining('SELECT pg_notify($1, ids.id)'),
      // POD-7291: the transport builds one LISTEN per signal channel, including jobs.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: match the transport's source text.
      expect.stringContaining('`LISTEN ${channel}`'),
    ])
  })
})
