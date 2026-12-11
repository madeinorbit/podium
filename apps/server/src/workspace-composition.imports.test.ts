/**
 * THE DATA COMPOSITION LOADS NOTHING OF THE LIVE LAYER (POD-8101, acceptance 3).
 *
 * An `api` process builds a workspace's data composition and never a registry. This walks the
 * value imports (static and dynamic; type-only imports are erased) from
 * `workspace-composition.ts` and fails when one reaches `relay.ts` or a file under `live/`:
 * a file that can load the registry is one an `api` process would load with it.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = import.meta.dirname
const ENTRY = 'workspace-composition.ts'

const STATIC_IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/gm
const DYNAMIC_IMPORT = /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g

const isLive = (name: string): boolean => name === 'relay.ts' || name.startsWith('live/')

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec)
  return [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base].find((candidate) =>
    candidate.endsWith('.ts') || candidate.endsWith('.tsx') ? existsSync(candidate) : false,
  )
}

/** Every file the entry loads, each with the file that loaded it first. */
function loadedFrom(entry: string): Map<string, string | undefined> {
  const start = join(SRC, entry)
  const previous = new Map<string, string | undefined>([[start, undefined]])
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.shift() as string
    const source = readFileSync(file, 'utf8')
    const specs = [
      ...[...source.matchAll(STATIC_IMPORT)].filter((m) => !m[1]).map((m) => m[2] as string),
      ...[...source.matchAll(DYNAMIC_IMPORT)].map((m) => m[1] as string),
    ]
    for (const spec of specs) {
      const next = resolveImport(file, spec)
      if (next === undefined || previous.has(next)) continue
      previous.set(next, file)
      queue.push(next)
    }
  }
  return previous
}

function chainTo(loaded: Map<string, string | undefined>, file: string): string[] {
  const chain: string[] = []
  for (let at: string | undefined = file; at !== undefined; at = loaded.get(at)) {
    chain.unshift(relative(SRC, at))
  }
  return chain
}

describe('workspace-composition.ts', () => {
  const loaded = loadedFrom(ENTRY)

  it('loads the ledger composition and the identity', () => {
    const names = [...loaded.keys()].map((file) => relative(SRC, file))
    expect(names).toContain('ledger-composition.ts')
    expect(names).toContain('identity/server-identity.ts')
  })

  it('loads neither relay.ts nor anything under live/, directly or through another file', () => {
    const reached = [...loaded.keys()]
      .filter((file) => isLive(relative(SRC, file)))
      .map((file) => chainTo(loaded, file).join(' -> '))
    expect(reached).toEqual([])
  })

  it('the live composition, which the walk must not reach, does load the registry', () => {
    const live = [...loadedFrom('live/live-composition.ts').keys()].map((file) =>
      relative(SRC, file),
    )
    expect(live).toContain('relay.ts')
  })
})

describe('background-worker.ts', () => {
  it('loads the Stop command status without the live composition (POD-8395)', () => {
    // Walk the production child's entry: importing a command directly in a store test would
    // register it for that test and conceal an omission from the worker's composition.
    const names = [...loadedFrom('background-worker.ts').keys()].map((file) => relative(SRC, file))
    expect(names).toContain('modules/sessions/interrupt-command.ts')
    // The existing diagnostic census counts constructions without building the live part.
    const live = names.filter((name) => isLive(name) && name !== 'live/live-census.ts')
    expect(live).toEqual([])
  })
})
