import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CLIENT_ONLY_PACKAGES,
  checkProcessGuardsInput,
  type GuardEntry,
  type GuardHelper,
  notServerReached,
  type ServerPackage,
  scanGuards,
  serverFiles,
  serverPackages,
  unlistedMessage,
} from './check-process-guards'

const SERVER = 'apps/server/src/modules/example/service.ts'
const PACKAGE = 'packages/blob-store/src/example.ts'
const HELPERS: GuardHelper[] = [
  { name: 'KeyedMutex', why: 'a per-key promise chain in one process' },
]
const HELPER_CLASS = {
  file: 'packages/blob-store/src/internal.ts',
  source: 'export class KeyedMutex {}',
}

/** One service class around `body`, as a feature author would write it. */
const service = (body: string) => `export class ExampleService {\n${body}\n}`

/** The names the scan reports for one source. */
const names = (source: string, file = SERVER) =>
  scanGuards(file, source, new Set(['KeyedMutex'])).map((site) => site.name)

/** The check over one source and a list. */
function check(source: string, entries: GuardEntry[] = [], file = SERVER): string[] {
  return checkProcessGuardsInput({
    sources: [{ file, source }, HELPER_CLASS],
    entries,
    helpers: HELPERS,
  })
}

const entry = (name: string, file = SERVER): GuardEntry => ({
  file,
  name,
  reason: 'coalescing',
  why: 'A second run would be correct: the job row decides (modules/jobs/schedule.ts).',
})

/** THE SHAPES of fact 5 (POD-8132): each is a guard, whatever its type. */
const SHAPES: Record<string, { source: string; name: string }> = {
  'a Set': {
    name: 'ExampleService.busy',
    source: service(`
  private readonly busy = new Set<string>()
  async run(id: string) {
    if (this.busy.has(id)) return
    this.busy.add(id)
    try { await this.work(id) } finally { this.busy.delete(id) }
  }`),
  },
  'a Map of promises': {
    name: 'ExampleService.inFlight',
    source: service(`
  private readonly inFlight = new Map<string, Promise<void>>()
  run(id: string) {
    const running = this.inFlight.get(id)
    if (running) return running
    const run = this.work(id).finally(() => this.inFlight.delete(id))
    this.inFlight.set(id, run)
    return run
  }`),
  },
  'a promise tail': {
    name: 'ExampleService.tail',
    source: service(`
  private tail: Promise<void> = Promise.resolve()
  run(id: string) {
    const next = this.tail.then(() => this.work(id))
    this.tail = next.catch(() => undefined)
    return next
  }`),
  },
  'a boolean': {
    name: 'ExampleService.running',
    source: service(`
  private running = false
  async run() {
    if (this.running) return
    this.running = true
    try { await this.work() } finally { this.running = false }
  }`),
  },
  'a counter': {
    name: 'ExampleService.admissionsInFlight',
    source: service(`
  private admissionsInFlight = 0
  async admit() {
    if (this.admissionsInFlight > 0) return
    this.admissionsInFlight++
    try { await this.work() } finally { this.admissionsInFlight-- }
  }`),
  },
  'a value or undefined': {
    name: 'ExampleService.admission',
    source: service(`
  private admission: Promise<void> | undefined
  async admit() {
    if (this.admission) return this.admission
    this.admission = this.work()
    try { await this.admission } finally { this.admission = undefined }
  }`),
  },
  'a Map of objects': {
    name: 'ExampleService.running',
    source: service(`
  private readonly running = new Map<string, { rerun: boolean }>()
  async index(key: string) {
    const active = this.running.get(key)
    if (active) { active.rerun = true; return }
    this.running.set(key, { rerun: false })
    try { await this.work(key) } finally { this.running.delete(key) }
  }`),
  },
  'a helper instance': {
    name: 'ExampleService.mutex',
    source: service(`
  private readonly mutex = new KeyedMutex()
  write(key: string) { return this.mutex.run(key, () => this.work(key)) }`),
  },
  'a field assigned in the constructor': {
    name: 'ExampleService.pending',
    source: service(`
  private readonly pending
  constructor() { this.pending = new Set() }
  async run(id) {
    if (this.pending.has(id)) return
    this.pending.add(id)
    await this.work(id)
    this.pending.delete(id)
  }`),
  },
  'a closure variable of a factory': {
    name: 'createExample:inFlight',
    source: `export function createExample(work: () => Promise<string>) {
  let inFlight: Promise<string> | null = null
  return {
    async get() {
      if (inFlight) return inFlight
      inFlight = work()
      try { return await inFlight } finally { inFlight = null }
    },
  }
}`,
  },
}

/** One shape by its name. */
function shape(key: string): { source: string; name: string } {
  const found = SHAPES[key]
  if (!found) throw new Error(`no shape ${key}`)
  return found
}

describe('the process guard check', () => {
  it('refuses a new Set guard in a server service with the text of the rule, and passes it listed', () => {
    const { source, name } = shape('a Set')
    expect(check(source)).toEqual([
      `${SERVER}:3: [keyed exit, held across an await] ${unlistedMessage(SERVER, name)}`,
    ])
    expect(unlistedMessage(SERVER, name)).toBe(
      `New in-memory guard ${SERVER} ExampleService.busy. With several server processes it guards nothing. ` +
        'Use a job key, a command id, a decision inside the write transaction or a unique row ' +
        "(docs/agents/server-data.md, 'One at a time across server processes'), or list it in " +
        'apps/server/src/process-guards.ts with its reason.',
    )
    expect(check(source, [entry(name)])).toEqual([])
  })

  it('refuses a listed entry whose code is gone as stale', () => {
    expect(check('export class ExampleService {}', [entry('ExampleService.busy')])).toEqual([
      expect.stringContaining(`[stale entry] ${SERVER} ExampleService.busy is listed`),
    ])
  })

  for (const [shape, { source, name }] of Object.entries(SHAPES))
    it(`finds ${shape}`, () => {
      expect(names(source)).toEqual([name])
      expect(check(source)).toEqual([expect.stringContaining(unlistedMessage(SERVER, name))])
      expect(check(source, [entry(name)])).toEqual([])
    })

  it('finds a guard in a package the server runs', () => {
    const { source } = shape('a boolean')
    expect(check(source, [], PACKAGE)).toEqual([
      expect.stringContaining(unlistedMessage(PACKAGE, 'ExampleService.running')),
    ])
  })

  it('finds a guard by its shape, not its name: a field called gate', () => {
    const source = shape('a boolean').source.replaceAll('running', 'gate')
    expect(names(source)).toEqual(['ExampleService.gate'])
  })

  it('does not report a plain data Map: read with get, no wait', () => {
    const source = service(`
  private readonly cache = new Map<string, { value: number }>()
  put(key: string, value: number) { this.cache.set(key, { value }) }
  drop(key: string) { this.cache.delete(key) }
  read(key: string) {
    const found = this.cache.get(key)
    if (!found) return undefined
    return found.value
  }`)
    expect(names(source)).toEqual([])
  })

  it('does not report a flag that is only ever set, or a timer handle', () => {
    const source = service(`
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | undefined
  stop() { this.stopped = true }
  async run() {
    if (this.stopped) return
    await this.work()
  }
  later() {
    if (this.timer) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.run() }, 10)
  }`)
    expect(names(source)).toEqual([])
  })

  it('does not report a local of one call that its callback writes', () => {
    const source = service(`
  async run(signal: AbortSignal) {
    let aborted = false
    signal.addEventListener('abort', () => { aborted = true })
    if (aborted) return
    await this.work()
  }`)
    expect(names(source)).toEqual([])
  })

  it('refuses an entry with an unknown reason, no why, or an owner missing', () => {
    const { source, name } = shape('a Set')
    const refused = (overrides: Partial<GuardEntry>) =>
      check(source, [{ ...entry(name), ...overrides } as GuardEntry]).filter((e) =>
        e.startsWith('[entry]'),
      )
    expect(refused({ reason: 'busy' as GuardEntry['reason'] })).toEqual([
      expect.stringContaining('reason "busy" is not one of'),
    ])
    expect(refused({ why: 'coalescing' })).toEqual([
      expect.stringContaining('why must be a sentence'),
    ])
    expect(
      refused({ reason: 'owned', why: 'Owned by the task that converts it, some day.' }),
    ).toEqual([expect.stringContaining("carries until: 'POD-<n>'")])
    expect(
      refused({ why: 'A second run would be correct, it only costs a little time again.' }),
    ).toEqual([expect.stringContaining('names the stored value or fenced write, with its file')])
    expect(refused({ name: '*' })).toEqual([expect.stringContaining('never a whole file')])
  })

  describe('the folders it leaves out, proven through the import graph', () => {
    const SYNC: ServerPackage = {
      name: '@podium/sync',
      dir: 'packages/sync',
      exports: { '.': './src/index.ts', './replica': './src/replica/index.ts' },
    }
    const LEFT_OUT = [{ path: 'packages/sync/src/replica/' }]
    const tree = (server: string) =>
      new Map([
        [SERVER, server],
        [
          'packages/sync/src/index.ts',
          "export * from './authority'\nexport * from './replica/index'",
        ],
        ['packages/sync/src/authority.ts', 'export function applyDelta() {}'],
        ['packages/sync/src/replica/index.ts', "export { Replica } from './replica'"],
        [
          'packages/sync/src/replica/replica.ts',
          "import { applyDelta } from '../authority'\nexport class Replica {}",
        ],
      ])
    const reached = (server: string) => notServerReached(tree(server), [SYNC], LEFT_OUT)

    it('passes when the server uses only names declared elsewhere, through an index that re-exports the folder', () => {
      expect(reached("import { applyDelta } from '@podium/sync'")).toEqual([])
      expect(reached("import type { Replica } from '@podium/sync'")).toEqual([])
    })

    it('refuses a name of the folder taken through the index, its subpath or a dynamic import', () => {
      const refusal = expect.stringContaining(
        `[not server] packages/sync/src/replica/ is left out of the scan, but the server uses packages/sync/src/replica/replica.ts: ${SERVER} -> packages/sync/src/replica/replica.ts`,
      )
      expect(reached("import { Replica } from '@podium/sync'")).toEqual([refusal])
      expect(reached("import { Replica as R } from '@podium/sync/replica'")).toEqual([refusal])
      expect(reached("const m = await import('@podium/sync/replica')")).toEqual([
        expect.stringContaining('the server uses packages/sync/src/replica/'),
      ])
    })

    it('follows a used file of a package to what it imports', () => {
      const files = tree("import { reconcile } from '@podium/sync/helper'")
      files.set(
        'packages/sync/src/helper.ts',
        "import { Replica } from './replica/replica'\nexport const reconcile = () => new Replica()",
      )
      const pkg = { ...SYNC, exports: { ...SYNC.exports, './helper': './src/helper.ts' } }
      expect(notServerReached(files, [pkg], LEFT_OUT)).toEqual([
        expect.stringContaining(
          `${SERVER} -> packages/sync/src/helper.ts -> packages/sync/src/replica/replica.ts`,
        ),
      ])
    })

    it('holds for the left-out folders of this repository', () => {
      const root = dirname(dirname(fileURLToPath(import.meta.url)))
      const packages = serverPackages(root)
      expect(notServerReached(serverFiles(root, packages), packages)).toEqual([])
    })
  })

  it('scans the packages of the server package file, without the client-only ones', () => {
    const root = dirname(dirname(fileURLToPath(import.meta.url)))
    const found = serverPackages(root).map((pkg) => pkg.name)
    expect(found).toContain('@podium/blob-store')
    expect(found).toContain('@podium/identity')
    for (const pkg of CLIENT_ONLY_PACKAGES) expect(found).not.toContain(pkg.name)
  })
})
