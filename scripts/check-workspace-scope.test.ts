import { describe, expect, it } from 'vitest'
import {
  type CheckInput,
  checkWorkspaceScopeInput,
  type ListedEntry,
  REMOVED_NAMES,
  scanSource,
} from './check-workspace-scope'

const SERVER = 'apps/server/src/modules/example/thing.ts'
const RUNTIME = 'packages/runtime/src/example.ts'
const CASES = 'apps/server/src/store/workspace-scope.test.ts'

/** One check over the given sources and lists; every other input is empty or present. */
function check(input: Partial<CheckInput> & Pick<CheckInput, 'sources'>): string[] {
  const files: Record<string, string> = {
    [CASES]: "it('the case of B', () => {})",
    'apps/server/src/store.ts':
      'export class StoreDatabase { private readonly workspaces = new Map() }',
  }
  return checkWorkspaceScopeInput({
    listed: [],
    byHand: [],
    readFile: (file) => files[file],
    caseNames: (file) => new Set(file === CASES ? ['the case of B'] : ([] as string[])),
    ...input,
  })
}

describe('the workspace scope check', () => {
  it('refuses a top-level new Map() under the server', () => {
    const errors = check({
      sources: [{ file: SERVER, source: 'const cache = new Map<string, number>()' }],
    })
    expect(errors).toEqual([expect.stringContaining(`${SERVER}:1: [unlisted] cache (new: Map)`)])
  })

  it('refuses a top-level call of an unknown factory in packages/runtime', () => {
    const errors = check({ sources: [{ file: RUNTIME, source: 'export const x = createThing()' }] })
    expect(errors).toEqual([
      expect.stringContaining(`${RUNTIME}:1: [unlisted] x (call: createThing)`),
    ])
  })

  it('refuses a mutable static field', () => {
    const errors = check({
      sources: [{ file: SERVER, source: 'export class Thing {\n  static count = 0\n}' }],
    })
    expect(errors).toEqual([
      expect.stringContaining(`${SERVER}:2: [unlisted] Thing.count (static-mutable)`),
    ])
  })

  it('refuses a hand-list entry whose symbol was renamed', () => {
    const byHand: ListedEntry[] = [
      { file: 'apps/server/src/store.ts', symbol: 'StoreDatabase.workspaces' },
      { file: 'apps/server/src/store.ts', symbol: 'StoreDatabase.openStores' },
    ]
    expect(check({ sources: [], byHand })).toEqual([
      '[hand list] apps/server/src/store.ts StoreDatabase.openStores: openStores not found in the file',
    ])
  })

  it('refuses SessionRegistry.create( outside the composition files', () => {
    const source =
      'export async function build(store) { return await SessionRegistry.create(store) }'
    expect(check({ sources: [{ file: SERVER, source }] })).toEqual([
      expect.stringContaining(`${SERVER}:1: [composition] SessionRegistry.create(`),
    ])
    expect(
      check({ sources: [{ file: 'apps/server/src/live/live-composition.ts', source }] }),
    ).toEqual([])
  })

  it('refuses database.workspace( and openServerIdentity( outside the composition files', () => {
    const source =
      'export async function f(process, store) {\n  await process.database.workspace(id)\n  await openServerIdentity(store)\n}'
    expect(check({ sources: [{ file: SERVER, source }] })).toEqual([
      expect.stringContaining(`${SERVER}:2: [composition] database.workspace(`),
      expect.stringContaining(`${SERVER}:3: [composition] openServerIdentity(`),
    ])
  })

  it('refuses every name of the one-workspace process in the server, and none in its tests (POD-8095)', () => {
    const names = [
      'loadedWorkspaceId',
      'hostedWorkspaceId',
      'storeWorkspace:',
      'opts.workspaceSlug',
      'opts.workspaceId',
      'reached the registry of',
      'ROUTES_NOT_CONVERTED',
    ]
    expect([...REMOVED_NAMES]).toEqual(names)
    for (const name of names) {
      const source = `export const ok = 1\n// ${name}`
      expect(check({ sources: [{ file: SERVER, source }] }), name).toEqual([
        expect.stringContaining(`${SERVER}:2: [removed] ${name} names the one-workspace process`),
      ])
      // A test, test support or a file outside the server may say it.
      for (const file of [
        'apps/server/src/modules/example/thing.test.ts',
        'apps/server/src/test-support/example.ts',
        RUNTIME,
      ])
        expect(check({ sources: [{ file, source }] }), `${name} in ${file}`).toEqual([])
    }
  })

  it('refuses an entry whose named two-workspace case does not exist', () => {
    const sources = [{ file: SERVER, source: 'export const byWorkspace = new Map()' }]
    const listed: ListedEntry[] = [
      { file: SERVER, symbol: 'byWorkspace', testCase: 'no such case' },
    ]
    expect(check({ sources, listed })).toEqual([
      `[case] ${SERVER} byWorkspace names the two-workspace case "no such case", which ${CASES} does not have`,
    ])
    expect(check({ sources, listed: [{ ...listed[0]!, testCase: 'the case of B' }] })).toEqual([])
  })

  it('refuses a listed entry the code no longer has', () => {
    expect(check({ sources: [], listed: [{ file: SERVER, symbol: 'gone' }] })).toEqual([
      `[stale] ${SERVER} gone is listed but the scan no longer finds it; remove the entry`,
    ])
  })

  it('accepts a top-level prepared(…) and z.object(…) under the server', () => {
    const source = [
      "import { z } from 'zod'",
      'const readThing = prepared((db, t) => db.select().from(t.things).prepare())',
      'export const Thing = z.object({ id: z.string() }).strict()',
      'export const Wider = Thing.extend({ name: z.string() })',
    ].join('\n')
    expect(check({ sources: [{ file: SERVER, source }] })).toEqual([])
  })

  it('accepts constant tables, and refuses the same table once something writes into it', () => {
    const constant = [
      "const KINDS = new Set(['a', 'b'])",
      "const NAMES = ['a', 'b']",
      'const UPPER = NAMES.map((name) => name.toUpperCase())',
      'const TABLE = { a: 1 } as const',
      'const FROZEN = Object.freeze({ a: 1 })',
    ].join('\n')
    expect(scanSource(SERVER, constant)).toEqual([])
    const written = `${constant}\nexport function add(kind) { KINDS.add(kind); NAMES.push(kind) }`
    expect(scanSource(SERVER, written).map((c) => c.symbol)).toEqual(['KINDS', 'NAMES'])
  })

  it('counts an exported table written in another file, and any empty container or let', () => {
    const table = {
      file: SERVER,
      source: 'export const REGISTRY = { a: 1 }\nlet count = 0\nconst list = []',
    }
    const writer = { file: 'apps/server/src/other.ts', source: 'REGISTRY.b = 2' }
    expect(check({ sources: [table] }).map((e) => e.split(' ')[2])).toEqual(['count', 'list'])
    expect(check({ sources: [table, writer] }).map((e) => e.split(' ')[2])).toEqual([
      'REGISTRY',
      'count',
      'list',
    ])
  })
})
