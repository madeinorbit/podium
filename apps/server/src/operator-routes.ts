/**
 * THE DEPLOYMENT OPERATOR'S VIEW OF ONE PROCESS (POD-8104; design POD-8084, task 5b, DESIGN 6).
 *
 * - `GET /operator/workspaces`: per workspace this process has loaded (live or data) or did work
 *   for, what it holds and what it did: client sockets, daemon links, holds by reason, sessions
 *   held in memory, load duration, statements in the last minute, and per entry point (requests,
 *   socket frames, job runs) the count and the summed wall time from start to settle; the
 *   process's event-loop delay beside them (when the process measures it).
 * - `POST /operator/workspaces/<id>/drain`: drain the workspace from this process, reason
 *   `moved`, in the order of POD-8102 (the live host first, whose close releases its hold on the
 *   data composition, then the data host). Its next connection loads it again, here or elsewhere.
 *
 * THE CREDENTIAL IS THE OPERATOR'S OWN: `PODIUM_OPERATOR_TOKEN` from the process's environment,
 * sent as `Authorization: Bearer <token>` and compared in constant time. Not a live grant key
 * (those sign grants) and not any member's sign-in: a member of a workspace cannot reach these.
 *
 * REGISTERED ONLY ON A HOSTED PROCESS WITH THE TOKEN SET, and never bound to a workspace (the
 * edge's `/operator/` row). They are reached on each process's own address inside the private
 * network, never through the front router, which picks a process by workspace id
 * (cloud-requirements.md R11).
 *
 * Nothing here is in the perf feed or on `/version`.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import type { Hono } from 'hono'
import {
  type EntryFigures,
  processLoopDelay,
  type WorkspaceEntryPoint,
  workspaceActivityFigures,
  workspacesWithActivity,
} from './workspace-activity'
import type { HoldReason, HostedWorkspaceFigures } from './workspace-host'

const log = createLogger('server:operator')

/** The environment variable that holds the operator token. */
export const OPERATOR_TOKEN_ENV = 'PODIUM_OPERATOR_TOKEN'

/** What a live composition says about itself, for the operator. */
export interface LiveWorkspaceFigures {
  readonly clientSockets: number
  readonly daemonLinks: number
  readonly sessionsInMemory: number
}

/** The process's hosts, as these routes read them. */
export interface OperatorHosts {
  readonly data: {
    figures(): HostedWorkspaceFigures[]
    drain(id: WorkspaceId, reason: 'moved'): Promise<void>
  }
  readonly live?: {
    figures(): HostedWorkspaceFigures[]
    drain(id: WorkspaceId, reason: 'moved'): Promise<void>
    /** The loaded live composition's own counts; undefined when it is not serving. */
    liveFigures(id: WorkspaceId): LiveWorkspaceFigures | undefined
  }
}

export interface OperatorRouteDeps {
  readonly token: string
  readonly hosts: OperatorHosts
  /** The process's holder id, as `/version` reports it. */
  readonly holderId: string
}

interface HostFigures {
  readonly state: HostedWorkspaceFigures['state']
  readonly holds: Readonly<Partial<Record<HoldReason, number>>>
  readonly loadMs: number | null
}

export interface OperatorWorkspaceFigures {
  readonly workspaceId: WorkspaceId
  /** Its data composition here, or null. */
  readonly data: HostFigures | null
  /** Its live composition here (machine role), or null. */
  readonly live: (HostFigures & Partial<LiveWorkspaceFigures>) | null
  readonly entries: Readonly<Record<WorkspaceEntryPoint, EntryFigures>>
  readonly statementsLastMinute: number
}

const NO_ENTRIES: Readonly<Record<WorkspaceEntryPoint, EntryFigures>> = {
  request: { count: 0, wallMs: 0 },
  frame: { count: 0, wallMs: 0 },
  job: { count: 0, wallMs: 0 },
}

/**
 * The operator token of a process, or undefined when the routes are not registered: only a
 * hosted process, and only with `PODIUM_OPERATOR_TOKEN` set (not empty).
 */
export function operatorTokenFor(
  mode: 'hosted' | 'self-hosted',
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (mode !== 'hosted') return undefined
  const token = env[OPERATOR_TOKEN_ENV]?.trim()
  return token ? token : undefined
}

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** Whether a request carries the operator token: hashed first, so the comparison is constant time. */
export function hasOperatorToken(request: Request, token: string): boolean {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  return timingSafeEqual(digest(match[1] as string), digest(token))
}

const hostFigures = (figures: HostedWorkspaceFigures | undefined): HostFigures | null =>
  figures === undefined
    ? null
    : { state: figures.state, holds: figures.holds, loadMs: figures.loadMs ?? null }

/** The figures of every workspace this process holds or did work for, by id. */
export function operatorWorkspaceFigures(hosts: OperatorHosts): OperatorWorkspaceFigures[] {
  const data = new Map(hosts.data.figures().map((entry) => [entry.id, entry]))
  const live = new Map((hosts.live?.figures() ?? []).map((entry) => [entry.id, entry]))
  const ids = new Set<WorkspaceId>([...data.keys(), ...live.keys(), ...workspacesWithActivity()])
  return [...ids].sort().map((id) => {
    const activity = workspaceActivityFigures(id)
    const liveEntry = live.get(id)
    return {
      workspaceId: id,
      data: hostFigures(data.get(id)),
      live:
        liveEntry === undefined
          ? null
          : { ...(hostFigures(liveEntry) as HostFigures), ...hosts.live?.liveFigures(id) },
      entries: activity?.entries ?? NO_ENTRIES,
      statementsLastMinute: activity?.statementsLastMinute ?? 0,
    }
  })
}

/** Register the two routes. The caller registers them only on a hosted process with a token. */
export function registerOperatorRoutes(app: Hono, deps: OperatorRouteDeps): void {
  app.use('/operator/*', async (c, next) => {
    c.header('cache-control', 'no-store')
    if (!hasOperatorToken(c.req.raw, deps.token)) return c.json({ error: 'unauthorized' }, 401)
    return await next()
  })
  app.get('/operator/workspaces', (c) =>
    c.json({
      process: {
        holderId: deps.holderId,
        loopDelayMs: processLoopDelay() ?? null,
      },
      workspaces: operatorWorkspaceFigures(deps.hosts),
    }),
  )
  app.post('/operator/workspaces/:id/drain', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    const before = {
      live: (deps.hosts.live?.figures() ?? []).some((entry) => entry.id === id),
      data: deps.hosts.data.figures().some((entry) => entry.id === id),
    }
    // A line about the drained workspace, written outside its own work: it names it itself.
    log.info('the operator drains a workspace from this process', { workspaceId: id, ...before })
    // The live host first: its close releases the `'live'` hold the data drain would refuse on.
    await deps.hosts.live?.drain(id, 'moved')
    await deps.hosts.data.drain(id, 'moved')
    return c.json({ workspaceId: id, drained: before })
  })
}
