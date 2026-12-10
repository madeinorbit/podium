/**
 * ONLY A SYNC PROCESS LOADS THE SERVING EDGE (POD-7769).
 *
 * Saved data reaches a client app on `/feed`, from a Sync process; no process that writes serves
 * it. This walks the static value imports (type-only imports are erased) from each entry a
 * non-Sync process loads, and fails when one reaches `gateway/feed-serving.ts` or
 * `gateway/feed-tail.ts`: a role that can construct the serving edge is one that may start to.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = import.meta.dirname
const SERVING_EDGE = ['gateway/feed-serving.ts', 'gateway/feed-tail.ts']

/** What a process of the api, machine and worker roles loads, and the package barrel. */
const NON_SYNC_ENTRIES = [
  'relay.ts',
  'server.ts',
  'server-process.ts',
  'background-worker.ts',
  'sync-child.ts',
  'index.ts',
]

const VALUE_IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/gm

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec)
  return [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base].find((candidate) =>
    candidate.endsWith('.ts') || candidate.endsWith('.tsx') ? existsSync(candidate) : false,
  )
}

/** The chain of files from `entry` to the first serving-edge file it loads, if any. */
function pathToServingEdge(
  entry: string,
  forbidden: (name: string) => boolean = (name) => SERVING_EDGE.includes(name),
): string[] | undefined {
  const start = join(SRC, entry)
  const previous = new Map<string, string | undefined>([[start, undefined]])
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.shift() as string
    const name = relative(SRC, file)
    if (forbidden(name)) {
      const chain: string[] = []
      for (let at: string | undefined = file; at !== undefined; at = previous.get(at)) {
        chain.unshift(relative(SRC, at))
      }
      return chain
    }
    for (const match of readFileSync(file, 'utf8').matchAll(VALUE_IMPORT)) {
      if (match[1]) continue
      const next = resolveImport(file, match[2] as string)
      if (next === undefined || previous.has(next)) continue
      previous.set(next, file)
      queue.push(next)
    }
  }
  return undefined
}

describe('the serving edge is loaded by a Sync process only', () => {
  it.each(NON_SYNC_ENTRIES)('%s does not load it', (entry) => {
    expect(pathToServingEdge(entry)).toBeUndefined()
  })

  it('the Sync process does: the walk can say yes', () => {
    expect(pathToServingEdge('sync-process.ts')).toEqual([
      'sync-process.ts',
      'gateway/feed-serving.ts',
    ])
  })

  it('the Sync process loads no relay or live layer', () => {
    expect(
      pathToServingEdge(
        'sync-process.ts',
        (name) => name === 'relay.ts' || name.startsWith('live/'),
      ),
    ).toBeUndefined()
  })
})
