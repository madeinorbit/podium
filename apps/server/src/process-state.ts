/**
 * THE ROUTE GROUPS THAT STILL READ THE PERMANENT COMPOSITIONS (POD-8102; design POD-8084,
 * section 2.3).
 *
 * These registrations have not moved onto `workspaceOf(request)` yet: they read the permanent
 * data and live compositions of a self-hosted server (or of a test's held workspace). In a
 * process that has none, or for a request bound to another workspace, they answer
 * `503 route_not_converted`. Each row names the task that converts it (task 2 = POD-8090,
 * task 3 = POD-8091). This is NOT the live bridge's list: those two tasks empty this one, and
 * POD-8095 deletes it.
 */
export interface RouteNotConverted {
  /** The route group, as `startServer` registers it. */
  readonly group: string
  /** The path prefixes it answers under (`*` ends a prefix). */
  readonly paths: readonly string[]
  /** The task that converts it. */
  readonly task: 'POD-8090' | 'POD-8091'
}

export const ROUTES_NOT_CONVERTED: readonly RouteNotConverted[] = [
  { group: 'files', paths: ['/files/*'], task: 'POD-8091' },
  { group: 'artifacts', paths: ['/files/artifact/*'], task: 'POD-8091' },
  { group: 'mcp', paths: ['/mcp', '/mcp/*'], task: 'POD-8091' },
  { group: 'live grants', paths: ['/live/*'], task: 'POD-8091' },
  { group: 'desktop stream HTTP', paths: ['/desktop-stream/*'], task: 'POD-8091' },
  { group: 'version providers', paths: ['/version'], task: 'POD-8091' },
  { group: 'well-known', paths: ['/.well-known/*'], task: 'POD-8091' },
  { group: 'locate proof', paths: ['/locate-proof'], task: 'POD-8091' },
]

/** The row a path belongs to, the longest prefix first; undefined for a converted path. */
export function routeNotConvertedOf(path: string): RouteNotConverted | undefined {
  let best: { row: RouteNotConverted; length: number } | undefined
  for (const row of ROUTES_NOT_CONVERTED) {
    for (const pattern of row.paths) {
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern
      const matches = pattern.endsWith('*') ? path.startsWith(prefix) : path === prefix
      if (matches && (best === undefined || prefix.length > best.length))
        best = { row, length: prefix.length }
    }
  }
  return best?.row
}

/** A route this process cannot answer here yet: no permanent composition serves its workspace. */
export class RouteNotConvertedError extends Error {
  override readonly name = 'RouteNotConvertedError'
  readonly code = 'route_not_converted'
  readonly status = 503
  constructor(readonly row: RouteNotConverted | undefined) {
    super(
      `route_not_converted: ${row ? `${row.group} (converted by ${row.task})` : 'this route'} ` +
        'answers only for the permanent workspace of a self-hosted server',
    )
  }
}

/**
 * PROCESS-LEVEL STATE (design POD-8084 section 2.5, layer 3). One row per binding or field that
 * lives as long as the process and is not inside a composition: where it is, what it is keyed
 * by, and the verdict (SHARED-OK: keyed by workspace or holds nothing of one). POD-8103 brings
 * the full list and the script that checks it; these rows were added by the tasks that made the
 * state.
 */
export interface ProcessStateEntry {
  /** The file and the binding or field. */
  readonly where: string
  /** What its entries are keyed by. */
  readonly key: string
  readonly verdict: 'SHARED-OK' | 'INSTALL'
  /** Why the verdict holds, and its bound. */
  readonly reason: string
}

export const PROCESS_STATE: readonly ProcessStateEntry[] = [
  {
    where: 'live/holder-check.ts HolderCheck.notAnswering (one HolderCheck per process, server.ts)',
    key: '(workspace id, holder id)',
    verdict: 'SHARED-OK',
    reason:
      'the time a holder of the workspace first did not answer `holds` (POD-8180); holds ' +
      'nothing of a workspace but its id; bounded, least recently used, 1,000 entries',
  },
  {
    where:
      'admission-refusals.ts AdmissionRefusals.byAddress (one per hosted process: server.ts, ' +
      'sync-process.ts)',
    key: 'caller address',
    verdict: 'SHARED-OK',
    reason:
      "a caller's refused admissions in the current minute and the end of its block (POD-8093); " +
      'holds nothing of a workspace; bounded, least recently used, 10,000 entries',
  },
  {
    where:
      'admission-refusals.ts AdmissionRefusals.byWorkspaceAndAddress (one per hosted process: ' +
      'server.ts, sync-process.ts)',
    key: '(workspace id, caller address)',
    verdict: 'SHARED-OK',
    reason:
      "a caller's refused admissions in one workspace in the current minute and the end of its " +
      'block (POD-8093); holds nothing of a workspace but its id; bounded, least recently used, ' +
      '10,000 entries',
  },
  {
    where: 'gateway/ordered-client-send.ts sharedBudget (one per process)',
    key: 'none: one byte count',
    verdict: 'SHARED-OK',
    reason:
      "the queued client bytes of every socket in the process; each workspace's sockets reserve " +
      'through a WorkspaceSendBudget of their composition, at most a quarter of it (POD-8093)',
  },
  {
    where: 'store/executor/scheduler.ts Scheduler leasesHeld (one per store executor)',
    key: 'workspace id',
    verdict: 'SHARED-OK',
    reason:
      'the read leases each workspace holds now (POD-8093), at most 3; an entry leaves with the ' +
      'last lease',
  },
]
