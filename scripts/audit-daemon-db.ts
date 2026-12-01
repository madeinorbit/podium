/**
 * THE DAEMON DATABASE BOUNDARY AUDIT (POD-7685).
 *
 * Run:
 *   bun run audit:daemon-db            # the gate — exit 1 on any finding
 *   bun run audit:daemon-db --json
 *   bun run audit:daemon-db --probe    # prove every check can say YES
 *
 * The daemon's own database lives behind `apps/daemon/src/db/`: every statement, every drizzle
 * table and the connection itself stay in that folder, and the rest of the daemon calls its
 * functions. The rule matters because the folder is where the one-writer and one-transaction
 * guarantees are kept; a second place that opens the file or builds a query is a second place
 * that can break them without the folder knowing. Three checks, over every source file in
 * apps/daemon outside `src/db/` (tests included — a test is where a driver import first looks
 * harmless):
 *
 *  1. `driver-import` — the file imports `bun:sqlite`, `drizzle-orm` or `drizzle-kit`, by any
 *     subpath, statically, dynamically or through `require(…)`. The `createRequire(…)(…)` form
 *     is not scanned here: `src/claude-sdk-isolation.test.ts` already bans `createRequire`
 *     from the daemon's whole import graph, outside a short list of pinned loads.
 *  2. `deep-import` — the file imports a module inside `src/db/` other than its `index.ts`. The
 *     connection, the schema and the migrator are the folder's own.
 *  3. `file-name` — the file names `daemon.db` in a string: opening the file around the access
 *     layer needs no driver import of its own (`@podium/runtime/sqlite` serves the server's
 *     database to apps/daemon legitimately), so the file name is what gives it away. Code
 *     outside the folder uses `daemonDatabasePath()`.
 *
 * `--probe` runs each check against planted sources containing what it hunts and fails if it
 * does not find it. It runs first, always: a green gate whose zero could only mean "the scan
 * broke" is this audit's own worst failure mode.
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractImports, stripComments } from './architecture-manifest'

export interface Finding {
  check: 'driver-import' | 'deep-import' | 'file-name'
  where: string
  detail: string
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DAEMON_DIR = 'apps/daemon'
const DB_DIR = 'apps/daemon/src/db/'
const DB_BARREL = new Set([
  'apps/daemon/src/db',
  'apps/daemon/src/db/index',
  'apps/daemon/src/db/index.ts',
])
const SKIP_DIRS = new Set(['node_modules', 'dist', '.turbo', 'coverage'])
const SOURCE = /\.(?:[cm]?[jt]sx?)$/

const DRIVER_SPECIFIER = /^(?:bun:sqlite|drizzle-(?:orm|kit))(?:\/|$)/
const FILE_NAME_STRING = /(['"`])[^'"`\n]*\bdaemon\.db\b[^'"`\n]*\1/

const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length

/** Every source file under apps/daemon outside `src/db/`, keyed by repository-relative path. */
export function daemonSources(root = ROOT): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs)) {
      if (SKIP_DIRS.has(entry)) continue
      const full = join(abs, entry)
      // lstat: a symlinked directory is skipped rather than followed out of the checkout.
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        walk(full)
        continue
      }
      if (!SOURCE.test(entry) || entry.endsWith('.d.ts')) continue
      const rel = relative(root, full).split('\\').join('/')
      if (rel.startsWith(DB_DIR)) continue
      out.set(rel, readFileSync(full, 'utf8'))
    }
  }
  walk(join(root, DAEMON_DIR))
  return out
}

/** Resolve a relative specifier against the importing file, repository-relative, no extension. */
function resolveRelative(file: string, specifier: string): string {
  return relative('/', resolve('/', dirname(file), specifier))
    .split('\\')
    .join('/')
    .replace(/\.(?:[cm]?[jt]sx?)$/, '')
}

export function auditSources(files: ReadonlyMap<string, string>): Finding[] {
  const findings: Finding[] = []
  for (const [file, source] of files) {
    if (file.startsWith(DB_DIR)) continue
    const code = stripComments(source)
    for (const ref of extractImports(source)) {
      if (DRIVER_SPECIFIER.test(ref.specifier)) {
        findings.push({
          check: 'driver-import',
          where: file,
          detail:
            `imports '${ref.specifier}'. SQL and drizzle for the daemon's own state live in ` +
            `${DB_DIR} only; call a function exported from its index.ts instead.`,
        })
        continue
      }
      if (!ref.specifier.startsWith('.')) continue
      const target = resolveRelative(file, ref.specifier)
      if (`${target}/`.startsWith(DB_DIR) && !DB_BARREL.has(target)) {
        findings.push({
          check: 'deep-import',
          where: file,
          detail:
            `imports '${ref.specifier}', inside ${DB_DIR}. Outside the folder, import its ` +
            'index.ts only: the connection, schema and migrator are the folder’s own.',
        })
      }
    }
    const fileName = FILE_NAME_STRING.exec(code)
    if (fileName) {
      findings.push({
        check: 'file-name',
        where: `${file}:${lineOf(code, fileName.index)}`,
        detail:
          `names the daemon database file (${fileName[0]}). Opening it around ${DB_DIR} ` +
          'bypasses the one-writer guard; use daemonDatabasePath() from its index.ts.',
      })
    }
  }
  return findings
}

/** Planted sources, each containing exactly what one check hunts. */
const PROBES: { check: Finding['check']; file: string; source: string }[] = [
  {
    check: 'driver-import',
    file: 'apps/daemon/src/probe-static.ts',
    source: "import { Database } from 'bun:sqlite'\n",
  },
  {
    check: 'driver-import',
    file: 'apps/daemon/src/probe-drizzle.ts',
    source:
      "import { eq } from 'drizzle-orm'\nimport { sqliteTable } from 'drizzle-orm/sqlite-core'\n",
  },
  {
    check: 'driver-import',
    file: 'apps/daemon/test/probe-dynamic.test.ts',
    source: "const kit = await import('drizzle-kit')\n",
  },
  {
    check: 'driver-import',
    file: 'apps/daemon/src/probe-require.ts',
    source: "const { Database } = require('bun:sqlite')\n",
  },
  {
    check: 'deep-import',
    file: 'apps/daemon/src/probe-deep.ts',
    source: "import { connectionOf } from './db/connection'\n",
  },
  {
    check: 'deep-import',
    file: 'apps/daemon/src/session/probe-schema.ts',
    source: "import { daemonMeta } from '../db/schema.ts'\n",
  },
  {
    check: 'file-name',
    file: 'apps/daemon/src/probe-file.ts',
    source: "const db = openDatabase(join(runtimeDir, 'daemon.db'))\n",
  },
]

/** Sources the checks must leave alone. */
const NEGATIVES: { file: string; source: string }[] = [
  { file: 'apps/daemon/src/ok-barrel.ts', source: "import { openDaemonDatabase } from './db'\n" },
  {
    file: 'apps/daemon/src/ok-index.ts',
    source: "import type { DaemonDatabase } from './db/index'\n",
  },
  {
    file: 'apps/daemon/src/db/open.ts',
    source: "import { drizzle } from 'drizzle-orm/bun-sqlite'\n",
  },
  {
    file: 'apps/daemon/src/ok-server-db.ts',
    source:
      "import { openDatabase } from '@podium/runtime/sqlite'\n// not 'daemon.db' in a comment\n",
  },
]

export function probe(): string[] {
  const failures: string[] = []
  for (const planted of PROBES) {
    const found = auditSources(new Map([[planted.file, planted.source]]))
    if (!found.some((f) => f.check === planted.check)) {
      failures.push(`${planted.check} did not fire on ${planted.file}: ${planted.source.trim()}`)
    }
  }
  for (const clean of NEGATIVES) {
    const found = auditSources(new Map([[clean.file, clean.source]]))
    if (found.length > 0)
      failures.push(`fired on a clean source ${clean.file}: ${found[0]?.detail}`)
  }
  return failures
}

function main(): void {
  const args = process.argv.slice(2)
  const probeFailures = probe()
  if (probeFailures.length > 0) {
    console.error('audit:daemon-db --probe FAILED — a check cannot see what it hunts:')
    for (const failure of probeFailures) console.error(`  ${failure}`)
    process.exit(1)
  }
  if (args.includes('--probe')) {
    console.log(
      `audit:daemon-db --probe: all ${PROBES.length} planted findings fire, ${NEGATIVES.length} clean sources stay clean`,
    )
    return
  }
  const files = daemonSources()
  const findings = auditSources(files)
  if (args.includes('--json')) {
    console.log(JSON.stringify({ files: files.size, findings }, null, 2))
  } else if (findings.length === 0) {
    console.log(`audit:daemon-db: ${files.size} files in ${DAEMON_DIR} outside ${DB_DIR} — clean`)
  } else {
    console.error(`audit:daemon-db: ${findings.length} finding(s):`)
    for (const f of findings) console.error(`  [${f.check}] ${f.where}: ${f.detail}`)
  }
  if (findings.length > 0) process.exit(1)
}

if (import.meta.main) main()
