/**
 * THE CONTROL PLANE'S END REPORT (POD-8516; design record docs/design/cloud-machines.md 5.5 and
 * 9.2): `POST /internal/cloud-machines/operation-ended`.
 *
 * The control plane calls this when an operation it ran for a cloud machine ended, with
 * `{ workspaceId, runtimeRef, operationId, kind, status, state, failure }`. Podium writes the
 * reported state to the machine's `power_observed` ONLY when `operationId` is the operation the
 * row is waiting for (`operation_ref`): a report of an older generation, or a repeat, changes
 * nothing and still answers 204, so the control plane stops sending it. A delete that ended
 * revokes the machine (`observe.ts`).
 *
 * 404 `{}` for a wrong token, an unknown or deleted workspace, and a runtime the workspace does
 * not have: the control plane then stops retrying. A suspended workspace answers 503, and the
 * control plane tries again later. Anything else that fails is a 5xx it retries too.
 *
 * UNBOUND by the edge (the `/internal/` row): the workspace is the report's. The route is meant
 * for the process's own address inside the private network; the front (Caddy) forwards
 * `/internal/*` to an api process, so the credential is what refuses a caller there. It is
 * `PODIUM_CLOUD_CALLBACK_TOKEN` (or the comma-separated `PODIUM_CLOUD_CALLBACK_TOKENS`, so a
 * token can be rotated), sent as `Authorization: Bearer`, compared in constant time. Without
 * either setting the route is not registered.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createLogger } from '@podium/logger'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import { observationOf, observeCloudMachine } from './observe'

const log = createLogger('server:cloud')

export const OPERATION_ENDED_PATH = '/internal/cloud-machines/operation-ended'

export const CLOUD_CALLBACK_TOKEN_ENV = 'PODIUM_CLOUD_CALLBACK_TOKEN'
export const CLOUD_CALLBACK_TOKENS_ENV = 'PODIUM_CLOUD_CALLBACK_TOKENS'

/** The accepted callback tokens; empty: the route is not served. */
export function cloudCallbackTokens(env: Readonly<Record<string, string | undefined>>): string[] {
  const listed = [
    env[CLOUD_CALLBACK_TOKEN_ENV],
    ...(env[CLOUD_CALLBACK_TOKENS_ENV] ?? '').split(','),
  ]
  return [...new Set(listed.map((token) => token?.trim() ?? '').filter((token) => token !== ''))]
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

/** Whether the request carries one of `tokens`; every token is compared, in constant time. */
export function hasCallbackToken(request: Request, tokens: readonly string[]): boolean {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  const sent = digest(match[1] as string)
  let found = false
  for (const token of tokens) found = timingSafeEqual(sent, digest(token)) || found
  return found
}

const RUNTIME_STATES = [
  'provisioning',
  'awake',
  'sleeping',
  'asleep',
  'waking',
  'restoring',
  'failed',
  'deleting',
  'deleted',
  'quarantined',
] as const

export const OperationEndedReport = z.object({
  workspaceId: z.string().min(1).max(512),
  runtimeRef: z.string().min(1).max(512),
  operationId: z.string().min(1).max(512),
  kind: z.string().min(1).max(64),
  status: z.enum(['succeeded', 'failed']),
  state: z.enum(RUNTIME_STATES),
  failure: z.object({ code: z.string().max(256), message: z.string().max(4096) }).nullable(),
})
export type OperationEndedReport = z.infer<typeof OperationEndedReport>

/** What applying a report did. */
export type ReportAnswer = 'applied' | 'stale' | 'unknown-runtime'

/** Apply one report in the caller's transaction. */
export async function applyOperationEnded(
  store: SessionStore,
  report: OperationEndedReport,
  now: () => number = Date.now,
): Promise<ReportAnswer> {
  const row = await store.cloudMachines.byRuntimeRef(report.runtimeRef)
  if (row === undefined) return 'unknown-runtime'
  if (row.operationRef !== report.operationId) return 'stale'
  const at = new Date(now()).toISOString()
  const observation =
    report.status === 'failed'
      ? observationOf('failed', report.failure, at)
      : observationOf(report.state, report.failure, at)
  await observeCloudMachine(store, row, observation)
  return 'applied'
}

/** How the route reaches a workspace's store: the process's data host. */
export interface OperationEndedDeps {
  readonly tokens: readonly string[]
  /** `true`, or why the workspace cannot be served now. */
  admission(id: WorkspaceId): Promise<true | 'unknown' | 'suspended'>
  /** Run `body` with the workspace's store held. */
  withStore<T>(id: WorkspaceId, body: (store: SessionStore) => Promise<T>): Promise<T>
  readonly now?: () => number
}

export function registerOperationEndedRoute(app: Hono, deps: OperationEndedDeps): void {
  app.post(OPERATION_ENDED_PATH, async (c) => {
    if (!hasCallbackToken(c.req.raw, deps.tokens)) return c.json({}, 404)
    const parsed = OperationEndedReport.safeParse(await c.req.json().catch(() => undefined))
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
    const report = parsed.data
    const id = asWorkspaceId(report.workspaceId)
    const admission = await deps.admission(id)
    if (admission === 'unknown') return c.json({}, 404)
    if (admission === 'suspended') return c.json({ error: 'unavailable' }, 503)
    const answer = await deps.withStore(
      id,
      async (store) =>
        await store.transact(async () => await applyOperationEnded(store, report, deps.now)),
    )
    if (answer === 'unknown-runtime') return c.json({}, 404)
    if (answer === 'applied') {
      log.info('cloud operation ended', {
        workspaceId: id,
        operationId: report.operationId,
        kind: report.kind,
        status: report.status,
      })
    }
    return c.body(null, 204)
  })
}
