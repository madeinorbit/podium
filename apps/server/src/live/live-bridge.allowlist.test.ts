/**
 * THE LIVE LAYER STAYS BEHIND ITS DOORS (POD-8102 acceptance 15; design POD-8084, sections 2.3
 * and 2.6). A scan of the server's own code (tests excluded):
 *
 * - every file that calls `liveOf(` has a row in `LIVE_BRIDGE_ALLOWLIST`, and every row names a
 *   file that still calls it; a debt row is POD-8105's, a `machine-route` row stays (POD-8091);
 * - `SessionRegistry.create(` is called only in `live/` (and the oracle's own harness);
 * - no socket code compares a bound workspace with `registry.sessionStore.workspaceId`;
 * - the edge's old `boundServedWorkspaceOf` and the tRPC context's "reached the registry of"
 *   throw are gone, and so is the old option that switched the loops (its name is checked below).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LIVE_BRIDGE_ALLOWLIST } from './live-bridge-allowlist'

const SERVER_SRC = fileURLToPath(new URL('../', import.meta.url))

/** Every source file of the server, tests and test support excluded, relative to `src/`. */
function sourceFiles(): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        if (name === 'node_modules' || name === 'test-support' || name === 'migrations') continue
        walk(path)
        continue
      }
      if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue
      if (/\.(test|bench|typecheck)\.ts$/.test(name) || name.includes('.test.')) continue
      files.push(relative(SERVER_SRC, path))
    }
  }
  walk(SERVER_SRC)
  return files
}

const sources = new Map(
  sourceFiles().map((file) => [file, readFileSync(join(SERVER_SRC, file), 'utf8')]),
)
const filesWith = (pattern: RegExp): string[] =>
  [...sources].filter(([, text]) => pattern.test(text)).map(([file]) => file)

/** The bridge itself and its list name `liveOf(` in their own text. */
const BRIDGE_FILES = new Set(['live/live-bridge.ts', 'live/live-bridge-allowlist.ts'])

describe('the live bridge and the live layer (POD-8102)', () => {
  it('has a row for every file that calls liveOf(, and no row without a caller', () => {
    const callers = filesWith(/\bliveOf\(/).filter((file) => !BRIDGE_FILES.has(file))
    const rows = new Set(LIVE_BRIDGE_ALLOWLIST.map((row) => row.file))
    expect(callers.filter((file) => !rows.has(file))).toEqual([])
    expect([...rows].filter((file) => !callers.includes(file))).toEqual([])
    for (const row of LIVE_BRIDGE_ALLOWLIST) {
      if (row.kind === 'debt') expect(row.owner).toBe('POD-8105')
    }
  })

  it('names exactly the two kinds of row it has (POD-8091)', () => {
    expect(
      LIVE_BRIDGE_ALLOWLIST.map((row) => `${row.kind} ${row.file}: ${row.caller}`).sort(),
    ).toEqual([
      'debt server.ts: the tRPC context getters ctx.registry, ctx.repos and ctx.modules',
      'machine-route server.ts: the /desktop-stream/* HTTP handlers',
    ])
  })

  it('creates a SessionRegistry only in live/ (and in the oracle harness)', () => {
    const creators = [...sources]
      .filter(
        ([file]) => !file.startsWith('live/') && file !== 'modules/sessions/oracle-support.ts',
      )
      .filter(([, text]) =>
        text
          .split('\n')
          // A comment that names the call is not a call.
          .some(
            (line) => line.includes('SessionRegistry.create(') && !line.trim().startsWith('//'),
          ),
      )
      .map(([file]) => file)
    expect(creators).toEqual([])
  })

  it('leaves no workspace comparison with the registry in the socket code', () => {
    expect(
      filesWith(/registry\.sessionStore\.workspaceId/).filter((file) =>
        file.startsWith('gateway/'),
      ),
    ).toEqual([])
  })

  it('keeps none of the single-workspace leftovers', () => {
    expect(filesWith(/reached the registry of/)).toEqual([])
    expect(filesWith(/\bboundServedWorkspaceOf\b/)).toEqual([])
    expect(filesWith(/\bbackgroundWork\b/)).toEqual([])
  })
})
