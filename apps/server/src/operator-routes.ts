/**
 * THE DEPLOYMENT OPERATOR'S VIEW OF ONE PROCESS (POD-8104; design POD-8084, task 5b, DESIGN 6).
 *
 * - `GET /operator/version`: process totals, runtime health (sampled at most every 5 s) and
 *   component health. Anonymous hosted `/version` contains build identity only.
 * - `GET /operator/workspaces`: per workspace this process has loaded (live or data) or did work
 *   for, what it holds and what it did: client sockets, daemon links, holds by reason, sessions
 *   held in memory, load duration, calls in flight and busy answers on the internal pipe,
 *   statements in the last minute, and per entry point (requests,
 *   socket frames, job runs) the count and the summed wall time from start to settle; the
 *   process's event-loop delay beside them (when the process measures it). Per workspace its
 *   loop time in the last minute, and beside the process the ten workspaces that took the most
 *   loop time in the last minute (`topLoopTime`, POD-8459): the noisy neighbour, by name. Per
 *   workspace its level (POD-8491): `none`, `read_only`, `suspended` or `deleting`, read in one
 *   statement for all of them.
 * - `POST /operator/workspaces/<id>/drain`: drain the workspace from this process, reason
 *   `moved`, in the order of POD-8102 (the live host first, whose close releases its hold on the
 *   data composition, then the data host). Its next connection loads it again, here or elsewhere.
 * - `POST /operator/workspaces/<id>/take` (machine role, POD-9106; design POD-9105 section 7):
 *   MOVE ONE WORKSPACE TO THIS PROCESS. Asked of the TARGET process: it asks the current holder
 *   over the pipe between processes to let go (its drain clears the lease and closes the
 *   workspace's sockets with 4503), then loads it live here with the ordinary compare-and-set.
 *   Answers whether it won (`{ workspaceId, took, from, reason? }`). Nothing remembers the move:
 *   the redials resolve through the live directory, which reads the lease row.
 * - `GET /operator/workspaces/<id>/state`: what the service knows of the workspace (POD-8490,
 *   `workspace-lifecycle.ts`): whether it exists, its suspensions and their level.
 * - `PUT /operator/workspaces/<id>/suspensions/<kind>` (body `{ level, reason }`) and
 *   `DELETE /operator/workspaces/<id>/suspensions/<kind>`: set and lift the operator's own
 *   suspensions, kinds `abuse` and `billing` only; `deletion` has its own routes in the deletion
 *   task. The change records the authenticated `operator:<id>`. These are the database's, so any
 *   process answers them for any workspace.
 * - POST and DELETE /operator/workspaces/<id>/deletion schedule (explicit graceMs) and cancel deletion.
 * - `GET /operator/lifecycle`: database-wide suspension counts, parked/overdue purge jobs,
 *   overdue file removals and a bounded job diagnostic sample (POD-8533).
 *
 * - `POST /operator/workspaces/<id>/support-grants` (body `{ staffAccountId, hours, reason }`):
 *   BREAK-GLASS SUPPORT ACCESS (POD-8549). Opens a support grant for a Podium
 *   staff account the plugins name, at most 4 hours, with a reason, granted by
 *   `operator:<id>` from the credential; writes `support.access` on
 *   the workspace's trail and emits the `support.break-glass` data event the platform's mail
 *   consumes. THE ROUTE EXISTS ONLY WITH `PODIUM_SUPPORT_BREAK_GLASS=1`; without it the path
 *   answers 404 like any unknown one.
 *
 * THE CREDENTIAL IS THE OPERATOR'S OWN: `PODIUM_OPERATOR_TOKENS`, a JSON object mapping
 * operator ids to distinct tokens, sent as `Authorization: Bearer <token>` and compared in
 * constant time. The old shared `PODIUM_OPERATOR_TOKEN` permits diagnostic GETs only.
 *
 * REGISTERED ONLY ON A HOSTED PROCESS WITH THE TOKEN SET, and never bound to a workspace (the
 * edge's `/operator/` row). They answer for the process that receives them, so they are reached
 * on each process's own address inside the private network, never through the front (Caddy),
 * which answers them 404 and whose requests every process refuses (cloud-requirements.md R11).
 *
 * Nothing here is in the perf feed or on `/version`.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import type { Hono } from 'hono'
import type { RuntimeHealthSnapshot } from './runtime-health'
import type { StoreDatabase } from './store'
import {
  type EntryFigures,
  processLoopDelay,
  topWorkspacesByLoopTime,
  type WorkspaceEntryPoint,
  workspaceActivityFigures,
  workspacesWithActivity,
} from './workspace-activity'
import type { HoldReason, HostedWorkspaceFigures } from './workspace-host'
import {
  LifecycleRefusal,
  type SettableLevel,
  type WorkspaceLevel,
  type WorkspaceLifecycle,
} from './workspace-lifecycle'

const log = createLogger('server:operator')

/** The environment variable that holds the operator token. */
export const OPERATOR_TOKEN_ENV = 'PODIUM_OPERATOR_TOKEN'

/** Named credentials; the caller's payload never supplies this identity. */
export const OPERATOR_TOKENS_ENV = 'PODIUM_OPERATOR_TOKENS'
export interface OperatorToken {
  readonly id: string
  readonly token: string
}

export function operatorTokensFor(
  mode: 'hosted' | 'self-hosted',
  env: Readonly<Record<string, string | undefined>>,
): readonly OperatorToken[] {
  if (mode !== 'hosted' || !env[OPERATOR_TOKENS_ENV]?.trim()) return []
  const invalid = () =>
    new Error(
      `${OPERATOR_TOKENS_ENV} must map 1 to 32 operator ids to distinct tokens of at least 32 characters`,
    )
  let value: unknown
  try {
    value = JSON.parse(env[OPERATOR_TOKENS_ENV] as string)
  } catch {
    throw invalid()
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const entries = Object.entries(value)
  if (entries.length < 1 || entries.length > 32) throw invalid()
  const tokens: OperatorToken[] = []
  const seen = new Set<string>()
  for (const [id, token] of entries) {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) ||
      typeof token !== 'string' ||
      token.length < 32 ||
      token !== token.trim() ||
      seen.has(token)
    )
      throw invalid()
    seen.add(token)
    tokens.push({ id, token })
  }
  return tokens
}

/** The setting that turns on the break-glass support route (POD-8549): exactly `1`. */
export const SUPPORT_BREAK_GLASS_ENV = 'PODIUM_SUPPORT_BREAK_GLASS'

/** Whether this process serves the break-glass support route. */
export function supportBreakGlassEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[SUPPORT_BREAK_GLASS_ENV]?.trim() === '1'
}

/** A break-glass request, as the route validated it. */
export interface BreakGlassRequest {
  readonly staffAccountId: string
  readonly operatorId: string
  readonly hours: number
  readonly reason: string
}

/** The opened grant, or why it was not opened. */
export type BreakGlassAnswer =
  | {
      readonly grant: {
        readonly id: string
        readonly staffAccountId: string
        readonly expiresAt: string
        readonly grantedBy: string
      }
    }
  | { readonly refused: 'support_staff_unknown' | 'support_active' | 'already_a_member' }

/** Opens break-glass grants (server.ts builds it over the data host, only with the setting). */
export interface OperatorSupportGrants {
  open(id: WorkspaceId, request: BreakGlassRequest): Promise<BreakGlassAnswer>
}

/** What a live composition says about itself, for the operator. */
export interface LiveWorkspaceFigures {
  readonly clientSockets: number
  readonly daemonLinks: number
  readonly sessionsInMemory: number
}

/** The answer of an operator take (POD-9106). */
export interface TakeAnswer {
  /** The workspace is live here now. */
  readonly took: boolean
  /** The holder named before the take; null for none. */
  readonly from: string | null
  /** Why it was not taken: the host's refusal code. */
  readonly reason?: string
}

/** The process's hosts, as these routes read them. */
export interface OperatorHosts {
  /** The listener's active calls, including bodies still being read. */
  readonly pipeInFlight?: ReadonlyMap<string, number>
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

export interface ProcessDiagnostics {
  readonly process?: object
  readonly runtime?: RuntimeHealthSnapshot['runtime']
  readonly components: object
}

export interface OperatorRouteDeps {
  readonly token?: string | undefined
  readonly tokens?: readonly OperatorToken[] | undefined
  readonly hosts: OperatorHosts
  /** Process-only diagnostics, read after operator authentication. */
  readonly diagnostics?: () => Promise<ProcessDiagnostics>
  /** The process's holder id. */
  readonly holderId: string
  readonly lifecycleHealth?: {
    figures(): ReturnType<StoreDatabase['lifecycleHealthFigures']>
    diagnostics(): ReturnType<StoreDatabase['lifecycleHealthDiagnostics']>
  }
  /** The workspace lifecycle over this process's database (POD-8490). */
  readonly lifecycle: Pick<
    WorkspaceLifecycle,
    | 'stateOf'
    | 'suspend'
    | 'lift'
    | 'usageOf'
    | 'scheduleDeletion'
    | 'cancelDeletion'
    | 'recordDrain'
  > &
    Partial<Pick<WorkspaceLifecycle, 'hasSuspensionJob' | 'statesOf'>>
  /** Present only with `PODIUM_SUPPORT_BREAK_GLASS=1`: the break-glass route (POD-8549). */
  readonly supportGrants?: OperatorSupportGrants | undefined
  /** Present only on a process with the `machine` role: the take route (POD-9106). */
  readonly take?: ((id: WorkspaceId) => Promise<TakeAnswer>) | undefined
}

/** The longest break-glass grant, in hours (the identity package refuses longer ones too). */
const BREAK_GLASS_MAX_HOURS = 4

/** The suspension kinds the operator sets and lifts here (POD-8490). */
export const OPERATOR_SUSPENSION_KINDS = ['abuse', 'billing'] as const
type OperatorSuspensionKind = (typeof OPERATOR_SUSPENSION_KINDS)[number]
const OPERATOR_LEVELS: readonly SettableLevel[] = Object.freeze(['read_only', 'suspended'])

const operatorKind = (kind: string): OperatorSuspensionKind | undefined =>
  (OPERATOR_SUSPENSION_KINDS as readonly string[]).includes(kind)
    ? (kind as OperatorSuspensionKind)
    : undefined

/** The status a lifecycle refusal answers with. */
const refusalStatus = (refusal: LifecycleRefusal): 400 | 404 | 409 =>
  refusal.code === 'workspace_not_provisioned'
    ? 404
    : refusal.code === 'suspension_deleting'
      ? 409
      : 400

interface HostFigures {
  readonly state: HostedWorkspaceFigures['state']
  readonly holds: Readonly<Partial<Record<HoldReason, number>>>
  readonly loadMs: number | null
}

export interface OperatorWorkspaceFigures {
  readonly workspaceId: WorkspaceId
  readonly pipe: { readonly inFlight: number; readonly busy: number }
  /** Its data composition here, or null. */
  readonly data: HostFigures | null
  /** Its live composition here (machine role), or null. */
  readonly live: (HostFigures & Partial<LiveWorkspaceFigures>) | null
  readonly entries: Readonly<Record<WorkspaceEntryPoint, EntryFigures>>
  readonly statementsLastMinute: number
  /** Event-loop time spent on it in the last minute, ms (POD-8459; a lower bound). */
  readonly loopMsLastMinute: number
  /** Its level (POD-8491); null where the routes were given no state reader. */
  readonly level: WorkspaceLevel | null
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

/** Check every configured credential, including after a match. */
function operatorId(request: Request, tokens: readonly OperatorToken[]): string | undefined {
  let id: string | undefined
  for (const entry of tokens) if (hasOperatorToken(request, entry.token)) id = entry.id
  return id
}

const hostFigures = (figures: HostedWorkspaceFigures | undefined): HostFigures | null =>
  figures === undefined
    ? null
    : { state: figures.state, holds: figures.holds, loadMs: figures.loadMs ?? null }

/** The figures of every workspace this process holds or did work for, by id; `level` unread. */
export function operatorWorkspaceFigures(hosts: OperatorHosts): OperatorWorkspaceFigures[] {
  const data = new Map(hosts.data.figures().map((entry) => [entry.id, entry]))
  const live = new Map((hosts.live?.figures() ?? []).map((entry) => [entry.id, entry]))
  const ids = new Set<WorkspaceId>([...data.keys(), ...live.keys(), ...workspacesWithActivity()])
  return [...ids].sort().map((id) => {
    const activity = workspaceActivityFigures(id)
    const liveEntry = live.get(id)
    return {
      workspaceId: id,
      pipe: { inFlight: hosts.pipeInFlight?.get(id) ?? 0, busy: activity?.pipeBusy ?? 0 },
      data: hostFigures(data.get(id)),
      live:
        liveEntry === undefined
          ? null
          : { ...(hostFigures(liveEntry) as HostFigures), ...hosts.live?.liveFigures(id) },
      entries: activity?.entries ?? NO_ENTRIES,
      statementsLastMinute: activity?.statementsLastMinute ?? 0,
      loopMsLastMinute: activity?.loopMsLastMinute ?? 0,
      level: null,
    }
  })
}

/** Register the two routes. The caller registers them only on a hosted process with a token. */
export function registerOperatorRoutes(app: Hono, deps: OperatorRouteDeps): void {
  const tokens = deps.tokens ?? []
  const authenticatedId = (request: Request): string => {
    const id = operatorId(request, tokens)
    if (id === undefined) throw new Error('operator identity required')
    return id
  }
  const by = (request: Request): string => `operator:${authenticatedId(request)}`
  app.use('/operator/*', async (c, next) => {
    c.header('cache-control', 'no-store')
    if (operatorId(c.req.raw, tokens) === undefined) {
      if (!deps.token || !hasOperatorToken(c.req.raw, deps.token))
        return c.json({ error: 'unauthorized' }, 401)
      if (c.req.method !== 'GET') return c.json({ error: 'operator_identity_required' }, 403)
    }
    return await next()
  })
  if (deps.diagnostics) {
    const diagnostics = deps.diagnostics
    app.get('/operator/version', async (c) => c.json(await diagnostics()))
  }
  app.get('/operator/workspaces', async (c) => {
    const figures = operatorWorkspaceFigures(deps.hosts)
    const states = await deps.lifecycle.statesOf?.(figures.map((entry) => entry.workspaceId))
    return c.json({
      process: {
        holderId: deps.holderId,
        loopDelayMs: processLoopDelay() ?? null,
        topLoopTime: topWorkspacesByLoopTime(),
      },
      workspaces: figures.map((entry) => ({
        ...entry,
        level: states?.get(entry.workspaceId)?.level ?? null,
      })),
    })
  })
  app.get('/operator/lifecycle', async (c) => {
    if (!deps.lifecycleHealth) return c.json({ error: 'unavailable' }, 503)
    const [figures, jobs] = await Promise.all([
      deps.lifecycleHealth.figures(),
      deps.lifecycleHealth.diagnostics(),
    ])
    return c.json({
      ...figures,
      jobs,
      jobsTruncated: figures.purgeJobs.reduce((total, row) => total + row.count, 0) > jobs.length,
    })
  })
  app.post('/operator/workspaces/:id/drain', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    const before = {
      live: (deps.hosts.live?.figures() ?? []).some((entry) => entry.id === id),
      data: deps.hosts.data.figures().some((entry) => entry.id === id),
    }
    // A line about the drained workspace, written outside its own work: it names it itself.
    const actor = by(c.req.raw)
    try {
      await deps.lifecycle.recordDrain(id, actor, deps.holderId)
    } catch (error) {
      if (!(error instanceof LifecycleRefusal)) throw error
      return c.json({ error: error.code, message: error.message }, refusalStatus(error))
    }
    log.info('the operator drains a workspace from this process', {
      workspaceId: id,
      by: actor,
      ...before,
    })
    // The live host first: its close releases the `'live'` hold the data drain would refuse on.
    await deps.hosts.live?.drain(id, 'moved')
    await deps.hosts.data.drain(id, 'moved')
    return c.json({ workspaceId: id, drained: before })
  })
  const take = deps.take
  if (take !== undefined) {
    app.post('/operator/workspaces/:id/take', async (c) => {
      const id = asWorkspaceId(c.req.param('id'))
      const actor = by(c.req.raw)
      log.info('the operator moves a workspace to this process', { workspaceId: id, by: actor })
      const answer = await take(id)
      log.info('the operator move of a workspace ended', { workspaceId: id, by: actor, ...answer })
      return c.json({ workspaceId: id, ...answer })
    })
  }
  app.get('/operator/workspaces/:id/state', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    return c.json({ workspaceId: id, ...(await deps.lifecycle.stateOf(id)) })
  })
  app.get('/operator/workspaces/:id/usage', async (c) => {
    return c.json(await deps.lifecycle.usageOf(asWorkspaceId(c.req.param('id'))))
  })
  app.post('/operator/workspaces/:id/deletion', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    const body = await c.req.json<{ graceMs?: unknown }>().catch(() => undefined)
    const graceMs = body?.graceMs
    if (typeof graceMs !== 'number' || !Number.isSafeInteger(graceMs) || graceMs < 0)
      return c.json(
        { error: 'suspension_invalid', message: 'Provide a non-negative integer graceMs.' },
        400,
      )
    return answered(id, 'deletion', () =>
      deps.lifecycle.scheduleDeletion(id, { by: by(c.req.raw), graceMs }),
    )
  })
  app.delete('/operator/workspaces/:id/deletion', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    return answered(id, 'deletion', () => deps.lifecycle.cancelDeletion(id, by(c.req.raw)))
  })
  app.put('/operator/workspaces/:id/suspensions/:kind', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    const kind = operatorKind(c.req.param('kind'))
    if (kind === undefined) return kindRefused(c.req.param('kind'))
    const body = (await c.req.json().catch(() => undefined)) as
      | { level?: unknown; reason?: unknown }
      | undefined
    const level = OPERATOR_LEVELS.find((candidate) => candidate === body?.level)
    const reason = typeof body?.reason === 'string' ? body.reason : ''
    if (level === undefined || reason.trim() === '') {
      return Response.json(
        {
          error: 'suspension_invalid',
          message: `the body is { level: ${OPERATOR_LEVELS.join(' | ')}, reason: a non-empty text }`,
        },
        { status: 400 },
      )
    }
    return await answered(id, kind, async () => {
      const actor = by(c.req.raw)
      log.info('the operator suspends a workspace', { workspaceId: id, kind, level, by: actor })
      return await deps.lifecycle.suspend(id, { kind, level, reason, by: actor })
    })
  })
  app.delete('/operator/workspaces/:id/suspensions/:kind', async (c) => {
    const id = asWorkspaceId(c.req.param('id'))
    const kind = operatorKind(c.req.param('kind'))
    if (kind === undefined) return kindRefused(c.req.param('kind'))
    return await answered(id, kind, async () => {
      const actor = by(c.req.raw)
      log.info('the operator lifts a suspension of a workspace', {
        workspaceId: id,
        kind,
        by: actor,
      })
      return await deps.lifecycle.lift(id, kind, actor)
    })
  })

  // BREAK-GLASS SUPPORT ACCESS (POD-8549): registered only with its setting.
  const supportGrants = deps.supportGrants
  if (supportGrants !== undefined) {
    app.post('/operator/workspaces/:id/support-grants', async (c) => {
      const id = asWorkspaceId(c.req.param('id'))
      const body = (await c.req.json().catch(() => undefined)) as
        | { staffAccountId?: unknown; hours?: unknown; reason?: unknown }
        | undefined
      const staffAccountId = typeof body?.staffAccountId === 'string' ? body.staffAccountId : ''
      const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
      const hours = body?.hours
      const operatorId = authenticatedId(c.req.raw)
      if (
        staffAccountId.trim() === '' ||
        reason === '' ||
        typeof hours !== 'number' ||
        !Number.isInteger(hours) ||
        hours < 1 ||
        hours > BREAK_GLASS_MAX_HOURS
      ) {
        return Response.json(
          {
            error: 'support_grant_invalid',
            message: `the body is { staffAccountId, hours: 1 to ${BREAK_GLASS_MAX_HOURS}, reason: a non-empty text }`,
          },
          { status: 400 },
        )
      }
      // A line about the grant, never its reason (the operator's words go to the audit trail).
      log.warn('the operator opens break-glass support access', {
        workspaceId: id,
        staffAccountId,
        hours,
        by: `operator:${operatorId}`,
      })
      const answer = await supportGrants.open(id, { staffAccountId, operatorId, hours, reason })
      if ('refused' in answer) {
        return Response.json(
          { error: answer.refused },
          { status: answer.refused === 'support_staff_unknown' ? 400 : 409 },
        )
      }
      return Response.json({ workspaceId: id, ...answer })
    })
  }

  /** The answer of a suspension change: the workspace's state after it, or the refusal. */
  async function answered(
    id: WorkspaceId,
    kind: OperatorSuspensionKind | 'deletion',
    change: () => Promise<boolean>,
  ): Promise<Response> {
    try {
      const changed = await change()
      return Response.json({
        workspaceId: id,
        changed,
        ...(await deps.lifecycle.stateOf(id)),
        ...(deps.lifecycle.hasSuspensionJob?.(kind)
          ? { notification: { status: changed ? 'queued' : 'unchanged' } }
          : {}),
      })
    } catch (error) {
      if (!(error instanceof LifecycleRefusal)) throw error
      return Response.json(
        { error: error.code, message: error.message },
        { status: refusalStatus(error) },
      )
    }
  }
}

/** A kind the operator does not set here: `deletion` has its own routes. */
function kindRefused(kind: string): Response {
  return Response.json(
    {
      error: 'suspension_kind_refused',
      message:
        `the operator sets suspensions of kind ${OPERATOR_SUSPENSION_KINDS.join(' or ')} here, ` +
        `not '${kind}'`,
    },
    { status: 400 },
  )
}
