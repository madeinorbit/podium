/**
 * THE SURFACE CENSUS (POD-8185, acceptance 4; design POD-8105, section 3.3 item 4).
 *
 * Every entry point the server serves has a row in `API_SURFACE`, and every row names an entry
 * point that exists: the served router's procedures (`appRouter._def.procedures`), the
 * registrations of `sync.submit` (the composed registry's names), and the HTTP routes, sockets,
 * hook and control socket of `WORKSPACE_ENTRY_POINTS` (an HTTP row is resolved through the
 * edge's own `entryPointOf`). A row with verdict b to f names its owner. The driven set and the
 * harness's inputs agree. No row has an open owner (POD-8190): every row is a, c, d, e or f,
 * except the vault's two, whose open owner is not the live part (POD-7826, working copies).
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { API_DRIVEN, API_SURFACE, type SurfaceRow, SYNC_REGISTRATIONS } from './api-surface'
import { makeOracle } from './modules/sessions/oracle-support'
import { appRouter } from './router'
import { API_ALONE_INPUTS } from './test-support/api-alone-inputs'
import { type EntryPoint, entryPointOf, WORKSPACE_ENTRY_POINTS } from './workspace-edge'

/** What the server serves, as the census walks it. */
interface Served {
  readonly procedures: readonly string[]
  readonly registrations: readonly string[]
  readonly entryPoints: readonly EntryPoint[]
}

/** An HTTP or socket row's entry point, through the edge's own lookup. */
function edgeOf(row: SurfaceRow, entryPoints: readonly EntryPoint[]): string | undefined {
  const name = row.entry.slice(row.entry.indexOf(':') + 1)
  if (row.kind === 'hook' || row.kind === 'unix') {
    return entryPoints.find((entry) => entry.transport === row.kind && entry.path === name)?.path
  }
  const [method, path] = row.kind === 'socket' ? ['GET', name] : name.split(' ')
  const sample = (path ?? '').replace(/:[^/]+/g, 'x').replace(/\*/g, 'x')
  const found = entryPointOf(method ?? 'GET', sample, row.kind === 'socket', 'self-hosted', [])
  return found.path
}

/** Every entry point without a row, and every row without an entry point. */
function surfaceProblems(served: Served, rows: readonly SurfaceRow[]): string[] {
  const problems: string[] = []
  const entries = new Set(rows.map((row) => row.entry))
  for (const row of rows) {
    if (rows.filter((other) => other.entry === row.entry).length > 1) {
      problems.push(`${row.entry}: more than one row`)
    }
    if (row.verdict !== 'a' && row.owners.length === 0) {
      problems.push(`${row.entry}: verdict ${row.verdict} names no owner`)
    }
    for (const owner of row.owners) {
      if (!/^POD-\d+$/.test(owner)) problems.push(`${row.entry}: owner '${owner}' is no issue`)
    }
  }
  for (const name of served.procedures) {
    if (!entries.has(`trpc:${name}`)) problems.push(`procedure ${name} has no API_SURFACE row`)
  }
  for (const row of rows.filter((candidate) => candidate.kind === 'trpc')) {
    const name = row.entry.slice('trpc:'.length)
    if (!served.procedures.includes(name)) problems.push(`${row.entry}: no such procedure`)
  }
  for (const name of served.registrations) {
    if (!entries.has(`sync:${name}`)) problems.push(`sync registration ${name} has no row`)
  }
  for (const row of rows.filter((candidate) => candidate.kind === 'sync')) {
    const name = row.entry.slice('sync:'.length)
    if (!served.registrations.includes(name)) problems.push(`${row.entry}: no such registration`)
  }
  const edgeRows = rows.filter((row) => !['trpc', 'sync'].includes(row.kind))
  const covered = new Set<string>()
  for (const row of edgeRows) {
    const reached = edgeOf(row, served.entryPoints)
    if (reached === undefined || reached !== row.edge) {
      problems.push(`${row.entry}: served under ${reached ?? 'nothing'}, not ${row.edge}`)
      continue
    }
    covered.add(`${row.kind} ${reached}`)
  }
  for (const entry of served.entryPoints) {
    if (!covered.has(`${entry.transport} ${entry.path}`)) {
      problems.push(`entry point ${entry.transport} ${entry.path} has no API_SURFACE row`)
    }
  }
  return problems
}

describe('API_SURFACE (POD-8185)', () => {
  let served: Served
  beforeAll(async () => {
    // The composed `sync.submit` registry, as a registry composes it.
    const oracle = await makeOracle()
    served = {
      procedures: Object.keys(appRouter._def.procedures),
      registrations: oracle.reg.services.syncWrite.registry.names(),
      entryPoints: WORKSPACE_ENTRY_POINTS,
    }
  })

  it('has a row for every procedure, sync registration, route and socket, and no other', () => {
    expect(surfaceProblems(served, API_SURFACE)).toEqual([])
    expect([...served.registrations].sort()).toEqual([...SYNC_REGISTRATIONS].sort())
  })

  it('has no row with an open owner: no verdict b but the vault working copies (POD-8190)', () => {
    const open = API_SURFACE.filter((row) => row.verdict === 'b').map(
      (row) => `${row.entry} ${row.owners.join(',')}`,
    )
    expect(open).toEqual(['trpc:vault.status POD-7826', 'trpc:vault.reset POD-7826'])
  })

  it('fails when a procedure is added without a row, or a row names nothing', () => {
    const withPlanted = { ...served, procedures: [...served.procedures, 'fixture.planted'] }
    expect(surfaceProblems(withPlanted, API_SURFACE)).toEqual([
      'procedure fixture.planted has no API_SURFACE row',
    ])
    const stray: SurfaceRow = {
      entry: 'trpc:fixture.gone',
      kind: 'trpc',
      verdict: 'a',
      owners: [],
      driven: false,
    }
    expect(surfaceProblems(served, [...API_SURFACE, stray])).toEqual([
      'trpc:fixture.gone: no such procedure',
    ])
    const unowned: SurfaceRow = { ...stray, entry: 'trpc:auth.status', verdict: 'b' }
    expect(
      surfaceProblems(served, [
        ...API_SURFACE.filter((row) => row.entry !== 'trpc:auth.status'),
        unowned,
      ]),
    ).toEqual(['trpc:auth.status: verdict b names no owner'])
  })

  it('fails when a route or socket of the edge has no row', () => {
    const withRoute = {
      ...served,
      entryPoints: [
        ...served.entryPoints,
        { transport: 'http', path: '/fixture/', binding: 'member', why: 'a planted route' },
      ] as EntryPoint[],
    }
    expect(surfaceProblems(withRoute, API_SURFACE)).toEqual([
      'entry point http /fixture/ has no API_SURFACE row',
    ])
  })

  it('drives only rows it has inputs for: a write needs its cases, a read may use its schema', () => {
    const procedures = appRouter._def.procedures as unknown as Record<
      string,
      { _def: { type: string } }
    >
    for (const entry of API_DRIVEN) {
      const row = API_SURFACE.find((candidate) => candidate.entry === entry)
      expect(row, entry).toBeDefined()
      const name = entry.slice(entry.indexOf(':') + 1)
      const read = row?.kind === 'trpc' && procedures[name]?._def.type === 'query'
      if (!read) expect(API_ALONE_INPUTS[entry]?.length ?? 0, entry).toBeGreaterThan(0)
    }
    for (const entry of Object.keys(API_ALONE_INPUTS)) {
      expect(API_DRIVEN.has(entry), `${entry} has inputs but is not driven`).toBe(true)
    }
  })

  it('counts the surface', () => {
    const count = (key: (row: SurfaceRow) => string): string => {
      const counts = new Map<string, number>()
      for (const row of API_SURFACE) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1)
      return [...counts]
        .sort()
        .map(([name, n]) => `${name} ${n}`)
        .join(', ')
    }
    console.info(
      `API_SURFACE: ${API_SURFACE.length} rows; ${count((row) => row.kind)}; ${count((row) => row.verdict)}; driven ${API_DRIVEN.size}`,
    )
    expect(API_SURFACE.length).toBeGreaterThan(400)
  })
})
