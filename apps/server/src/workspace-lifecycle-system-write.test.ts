/**
 * WHO HOLDS THE SYSTEM WRITE PASS (POD-8490, POD-7368 Q4). A transaction that carries the pass
 * takes a suspended workspace's lock, so it reaches only code that must change a suspended
 * workspace: the lifecycle itself and the files listed here. No request path may import it.
 * `mintSystemWrite` is called once, by the lifecycle module, and nowhere else.
 *
 * The scan reads every TypeScript file of the server and resolves each import: a file that
 * imports `systemWrite` from the lifecycle module, or the module whole, must be listed. The
 * fake importer below proves the scan sees one.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT } from './test-support/definition-census'

const SERVER_SRC = 'apps/server/src'
const LIFECYCLE_MODULE = `${SERVER_SRC}/workspace-lifecycle`
const MINT_MODULE = `${SERVER_SRC}/store/executor/transaction-context`

/** The files that may import the pass, each with why. */
const SYSTEM_WRITE_IMPORTERS: Record<string, string> = {
  'apps/server/src/modules/credentials/vault-rewrap-job.ts':
    'vault.rewrap must replace outside wraps in suspended workspaces before retiring an old outside key; it changes no data key or sealed secret (POD-8743)',
  'apps/server/src/identity/server-identity.ts':
    'Membership catch-up must revoke access and erase personal data during suspension (POD-8499)',
  'apps/server/src/modules/usage/measure-job.ts':
    'usage.measure must commit install-owned accounting while its workspace is suspended; blob listing and row estimation stay outside the transaction (POD-8505)',
  'apps/server/src/modules/workspace-package/importer.ts':
    "an import's abort purges a workspace it wrote at level 'deleting' with the purge's batches (POD-9039); its other writes go through the lifecycle's own import steps",
  'apps/server/src/modules/workspace-purge/purge-job.ts':
    "workspace.purge deletes a workspace at level 'deleting': its batches, its vault step and its last transaction are system writes, run by the purge job only (POD-8495)",
  'apps/server/src/workspace-lifecycle.test.ts':
    "proves a system write passes a suspended workspace's lock",
}

/** The one file that mints the pass. */
const MINTERS = ['apps/server/src/workspace-lifecycle.ts']

const IMPORT = /\bimport\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
const EXPORT_FROM = /\bexport\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g

/** `specifier` as seen from `file`, without its extension; undefined for a package. */
function resolved(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  return normalize(join(dirname(file), specifier)).replace(/\.(ts|tsx|js)$/, '')
}

/** Whether the import clause `clause` (between `import` and `from`) can bind `name`. */
function bindsName(clause: string, name: string): boolean {
  if (/^\*\s+as\s+\w+$/.test(clause.trim())) return true
  const named = /\{([\s\S]*)\}/.exec(clause)?.[1] ?? ''
  return named
    .split(',')
    .map((part) => part.trim().replace(/^type\s+/, ''))
    .some((part) => part === name || part.startsWith(`${name} `))
}

/** The files of `sources` that import `name` (or the whole module) from `module`. */
function importersOf(sources: ReadonlyMap<string, string>, module: string, name: string): string[] {
  const found: string[] = []
  for (const [file, text] of sources) {
    if (`${file.replace(/\.(ts|tsx)$/, '')}` === module) continue
    let imports = false
    for (const pattern of [IMPORT, EXPORT_FROM]) {
      for (const match of text.matchAll(pattern)) {
        if (match[1] !== undefined) continue // a type-only import binds no value
        const clause = match[2] ?? ''
        if (resolved(file, match[3] ?? '') === module && bindsName(clause, name)) imports = true
      }
    }
    for (const match of text.matchAll(DYNAMIC_IMPORT)) {
      if (resolved(file, match[1] ?? '') === module) imports = true
    }
    if (imports) found.push(file)
  }
  return found.sort()
}

/** Every TypeScript file of the server's source, by repo path. */
function serverSources(): Map<string, string> {
  const sources = new Map<string, string>()
  const entries = readdirSync(join(REPO_ROOT, SERVER_SRC), { recursive: true }) as string[]
  for (const entry of entries) {
    if (!/\.(ts|tsx)$/.test(entry) || entry.includes('node_modules')) continue
    const file = `${SERVER_SRC}/${entry.split('\\').join('/')}`
    sources.set(file, readFileSync(join(REPO_ROOT, file), 'utf8'))
  }
  return sources
}

const unlisted = (sources: ReadonlyMap<string, string>): string[] =>
  importersOf(sources, LIFECYCLE_MODULE, 'systemWrite').filter(
    (file) => SYSTEM_WRITE_IMPORTERS[file] === undefined,
  )

describe('the system write pass', () => {
  const sources = serverSources()

  it('is imported only by the files the allowlist names', () => {
    expect(sources.size).toBeGreaterThan(500)
    expect(unlisted(sources)).toEqual([])
    // Every listed file still imports it: a stale entry is a hole for the next importer.
    expect(importersOf(sources, LIFECYCLE_MODULE, 'systemWrite')).toEqual(
      Object.keys(SYSTEM_WRITE_IMPORTERS).sort(),
    )
  })

  it('is minted by the lifecycle module only', () => {
    expect(importersOf(sources, MINT_MODULE, 'mintSystemWrite')).toEqual(MINTERS)
  })

  it('catches a fake importer outside the allowlist', () => {
    const fake = 'apps/server/src/modules/fake/route.ts'
    for (const text of [
      "import { systemWrite } from '../../workspace-lifecycle'\n",
      "import { type SettableLevel, systemWrite as pass } from '../../workspace-lifecycle.ts'\n",
      "import * as lifecycle from '../../workspace-lifecycle'\n",
      "const lifecycle = await import('../../workspace-lifecycle')\n",
      "export { systemWrite } from '../../workspace-lifecycle'\n",
    ]) {
      const withFake = new Map(sources)
      withFake.set(fake, text)
      expect(unlisted(withFake), text).toEqual([fake])
    }
    // Neither a type-only import nor another module's `systemWrite` is the pass.
    for (const text of [
      "import type { SystemWrite } from '../../store/executor/transaction-context'\n",
      "import type { systemWrite } from '../../workspace-lifecycle'\n",
      "import { systemWrite } from '../machine-commands/command-status'\n",
      "import { WorkspaceLifecycle } from '../../workspace-lifecycle'\n",
    ]) {
      const withFake = new Map(sources)
      withFake.set(fake, text)
      expect(unlisted(withFake), text).toEqual([])
    }
  })
})
