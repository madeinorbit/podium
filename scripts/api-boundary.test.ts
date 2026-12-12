/**
 * WHAT A REQUEST MAY IMPORT (POD-8185, acceptance 2 and 3): the four rules of
 * `api-boundary.ts` pass on the real tree with their allowlists, and each fails on a planted
 * fixture. A fixture is overlaid on the real tree (nothing is written to disk) and reached from
 * a real root: `api-services.ts` is overlaid with an import of it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  API_COMPUTED_IMPORT_RULE,
  API_EVENT_BUS_RULE,
  API_LIVE_REACH_RULE,
  API_MODULE_STATE_RULE,
  API_SERVICES_FILE,
  type ApiBoundaryAllowlists,
  runApiBoundary,
} from './api-boundary'
import {
  API_EVENT_BUS_ALLOWLIST,
  API_LIVE_REACH_ALLOWLIST,
  API_MODULE_STATE_ALLOWLIST,
} from './api-boundary-allowlist'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC = 'apps/server/src/'
const realServices = readFileSync(join(REPO_ROOT, API_SERVICES_FILE), 'utf8')

/** The tasks of the design "API without session objects" (POD-8105, section 8.1) and its outside owners. */
const DESIGN_TASKS = new Set([
  'POD-8127',
  'POD-8156',
  'POD-8161',
  'POD-8162',
  'POD-8164',
  'POD-8167',
  'POD-8168',
  'POD-8187',
  'POD-8190',
])

/** The real tree with `files` overlaid and `api-services.ts` importing the first of them. */
function planted(files: Record<string, string>, services = realServices) {
  const overlay = new Map<string, string>()
  const [first] = Object.keys(files)
  const relativeToSrc = (first ?? '').slice(SRC.length).replace(/\.ts$/, '')
  overlay.set(API_SERVICES_FILE, `${services}\nexport type * from './${relativeToSrc}'\n`)
  for (const [file, text] of Object.entries(files)) overlay.set(file, text)
  return runApiBoundary(REPO_ROOT, { overlay })
}

describe('the api boundary on the real tree', () => {
  const result = runApiBoundary(REPO_ROOT)

  it('passes with its allowlists, and no entry is stale', () => {
    expect(result.errors.map((violation) => violation.message)).toEqual([])
    expect(result.stale).toEqual([])
  })

  it('walks the router: a walk that reaches little proves nothing', () => {
    expect(result.reached).toBeGreaterThan(300)
  })

  it('names an owner task for every reach into live/, and a reason for every module state', () => {
    for (const entry of API_LIVE_REACH_ALLOWLIST) {
      expect(DESIGN_TASKS.has(entry.owner), `${entry.from} -> ${entry.to}`).toBe(true)
      expect(entry.why.length, `${entry.from} -> ${entry.to}`).toBeGreaterThan(20)
    }
    for (const entry of API_MODULE_STATE_ALLOWLIST) {
      expect(entry.reason.length, `${entry.file} ${entry.name}`).toBeGreaterThan(20)
    }
    for (const entry of API_EVENT_BUS_ALLOWLIST) expect(entry.owner).toBe('POD-8187')
  })

  it('fails an allowlist entry that matches nothing', () => {
    const allowlists: ApiBoundaryAllowlists = {
      liveReach: [...API_LIVE_REACH_ALLOWLIST, { from: 'nowhere.ts', to: 'live/nothing.ts' }],
      moduleState: API_MODULE_STATE_ALLOWLIST,
      eventBus: API_EVENT_BUS_ALLOWLIST,
    }
    const stale = runApiBoundary(REPO_ROOT, { allowlists }).stale
    expect(stale).toHaveLength(1)
    expect(stale[0]).toContain('nowhere.ts|live/nothing.ts')
  })
})

describe('the import check fails on a planted fixture (acceptance 2)', () => {
  it('a file outside live/ that imports live/ directly', () => {
    const result = planted({
      [`${SRC}__api-fixture-direct.ts`]:
        "export type { LiveComposition } from './live/live-composition'\n",
    })
    const found = result.errors.filter((violation) => violation.rule === API_LIVE_REACH_RULE)
    expect(found.map((violation) => [violation.file, violation.key])).toEqual([
      [`${SRC}__api-fixture-direct.ts`, 'live/live-composition.ts'],
    ])
    // A type-only import counts: a type names a live object a request could be handed.
    expect(found[0]?.message).toContain('api-services.ts -> __api-fixture-direct.ts')
  })

  it('a re-export of a live/ value through a gateway/ file', () => {
    const result = planted({
      [`${SRC}gateway/__api-fixture-reexport.ts`]: "export { liveOf } from '../live/live-bridge'\n",
    })
    const found = result.errors.filter((violation) => violation.rule === API_LIVE_REACH_RULE)
    expect(found.map((violation) => [violation.file, violation.key])).toEqual([
      [`${SRC}gateway/__api-fixture-reexport.ts`, 'live/live-bridge.ts'],
    ])
  })

  it('a computed import(x) in a reached file', () => {
    const result = planted({
      [`${SRC}__api-fixture-computed.ts`]:
        "const where = './live/live-bridge'\nexport const load = async () => await import(where)\n",
    })
    expect(
      result.errors
        .filter((violation) => violation.rule === API_COMPUTED_IMPORT_RULE)
        .map((violation) => [violation.file, violation.key]),
    ).toEqual([[`${SRC}__api-fixture-computed.ts`, 'line 2']])
  })

  it('a literal dynamic import and a plain one pass', () => {
    const result = planted({
      [`${SRC}__api-fixture-clean.ts`]:
        "export const load = async () => await import('./build-version')\n",
    })
    expect(result.errors).toEqual([])
  })
})

describe('the EventBus rule and the module-state list (acceptance 3)', () => {
  const services = (member: string) =>
    `import type { FixtureService } from './__api-fixture-service'\nexport interface ApiServiceMembers {\n  ${member}: FixtureService\n}\n`

  it('fails on a member whose constructor takes an EventBus', () => {
    const result = planted(
      {
        [`${SRC}__api-fixture-service.ts`]:
          "import type { EventBus } from './modules/bus'\nexport class FixtureService {\n  constructor(private readonly bus: EventBus) {}\n}\n",
      },
      services('fixture'),
    )
    expect(
      result.errors
        .filter((violation) => violation.rule === API_EVENT_BUS_RULE)
        .map((violation) => violation.key),
    ).toEqual(['fixture'])
  })

  it('fails on a member whose constructor takes the bus inside its deps', () => {
    const result = planted(
      {
        [`${SRC}__api-fixture-service.ts`]:
          "import type { EventBus as Bus } from './modules/bus'\ninterface Deps {\n  readonly store: unknown\n  readonly bus: Bus\n}\nexport class FixtureService {\n  constructor(private readonly deps: Deps) {}\n}\n",
      },
      services('fixture'),
    )
    expect(
      result.errors
        .filter((violation) => violation.rule === API_EVENT_BUS_RULE)
        .map((violation) => violation.key),
    ).toEqual(['fixture'])
  })

  it('passes a member without the bus, and fails one it cannot resolve', () => {
    const clean = planted(
      {
        [`${SRC}__api-fixture-service.ts`]:
          'export class FixtureService {\n  constructor(private readonly store: unknown) {}\n}\n',
      },
      services('fixture'),
    )
    expect(clean.errors).toEqual([])
    const blind = planted(
      { [`${SRC}__api-fixture-service.ts`]: 'export const nothing = 1\n' },
      services('fixture'),
    )
    expect(
      blind.errors
        .filter((violation) => violation.rule === API_EVENT_BUS_RULE)
        .map((violation) => violation.key),
    ).toEqual(['fixture'])
  })

  it("passes a member typed by a workspace package's type: no package imports the server", () => {
    const result = planted(
      { [`${SRC}__api-fixture-service.ts`]: 'export const nothing = 1\n' },
      "import type { MutationLedger } from '@podium/sync'\nexport interface ApiServiceMembers {\n  mutations: MutationLedger\n}\n",
    )
    expect(result.errors.filter((violation) => violation.rule === API_EVENT_BUS_RULE)).toEqual([])
  })

  it('fails on a planted top-level new Map( in a reached file, not on a constant table', () => {
    const result = planted({
      [`${SRC}__api-fixture-state.ts`]: [
        'const planted = new Map<string, number>()',
        "const KINDS = new Set(['a', 'b'])",
        'export const remember = (key: string) => planted.set(key, KINDS.size)',
        '',
      ].join('\n'),
    })
    expect(
      result.errors
        .filter((violation) => violation.rule === API_MODULE_STATE_RULE)
        .map((violation) => [violation.file, violation.key]),
    ).toEqual([[`${SRC}__api-fixture-state.ts`, 'planted']])
  })

  it('lists a top-level let, and a constant table its file changes', () => {
    const result = planted({
      [`${SRC}__api-fixture-state.ts`]: [
        'let counter = 0',
        "const SEEN = new Set(['a'])",
        "export const bump = () => { counter += 1; SEEN.add('b') }",
        '',
      ].join('\n'),
    })
    expect(
      result.errors
        .filter((violation) => violation.rule === API_MODULE_STATE_RULE)
        .map((violation) => violation.key)
        .sort(),
    ).toEqual(['SEEN', 'counter'])
  })
})
