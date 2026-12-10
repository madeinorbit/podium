/**
 * EVERY SERVER ROLE KNOWS THE MACHINE COMMAND KINDS WITH FILES (POD-8060, acceptance A).
 *
 * An `api` process creates a save and waits for it, a `machine` process answers the daemon's
 * reads and applies its reports, the background worker expires and purges. Each needs the kind
 * `file.write` (its status, its files, its end rules) defined in its own process, so each entry
 * must load `modules/files/write-command.ts`: `workspace-composition.ts` (the data composition
 * every `api` and `machine` process builds) and `background-worker.ts`. The walk reads value
 * imports only, as `workspace-composition.imports.test.ts` does.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { commandStatusOf } from '@podium/protocol/command-status'
import { describe, expect, it } from 'vitest'

const SRC = import.meta.dirname
const KIND_MODULE = join(SRC, 'modules/files/write-command.ts')

const STATIC_IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/gm
const DYNAMIC_IMPORT = /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec)
  return [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find((candidate) =>
    existsSync(candidate),
  )
}

/** Every source file `entry` loads through value imports. */
function loads(entry: string): Set<string> {
  const start = join(SRC, entry)
  const seen = new Set<string>([start])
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
      if (next === undefined || seen.has(next)) continue
      seen.add(next)
      queue.push(next)
    }
  }
  return seen
}

describe('the file.write kind in every role', () => {
  for (const [role, entry] of [
    ['api and machine (the data composition)', 'workspace-composition.ts'],
    ['worker', 'background-worker.ts'],
  ] as const) {
    it(`${role}: ${entry} loads its definition`, () => {
      const loaded = loads(entry)
      // A canary: the walk reaches the machine command module at all.
      expect(loaded.has(join(SRC, 'modules/machine-commands/index.ts'))).toBe(true)
      expect(loaded.has(KIND_MODULE)).toBe(true)
    })
  }

  it('loading the data composition defines the kind, its status and its file', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const kind = machineCommandKinds.get('file.write')
    expect(kind?.files?.in?.text).toMatchObject({ maxBytes: 10 * 1024 * 1024 })
    expect(kind?.scrubOnEnd).toBeUndefined()
    expect(kind?.status).toBeDefined()
    expect(commandStatusOf('file.write')?.title).toBe('Save file')
  })
})
