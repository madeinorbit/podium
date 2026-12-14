/**
 * THE PLAN LIMITS OF A WORKSPACE (POD-8439). Not the process limits of `workspace-limits.ts`.
 *
 * The server stores no plan and no limit. It asks the plugins (`PodiumPlugin.workspaceLimits`)
 * each time an action would take more of a workspace, before the action's transaction opens,
 * and compares inside it. A server without such a plugin (every self-hosted server) has no
 * limit, on the same code path.
 *
 * One refusal for every limit, on every transport: `plan_limit_reached` (HTTP 403, tRPC
 * `FORBIDDEN`) with `{ code, limit, allowed, current, upgradeUrl? }`, and `limits_unavailable`
 * (HTTP 503, tRPC `SERVICE_UNAVAILABLE`) when a plugin could not answer.
 */

import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import { CLIENT_REFUSAL, type RefusalCode } from './client-refusal'
import type { PodiumPlugin, WorkspaceLimits } from './plugins'

const log = createLogger('server:plan-limits')

/** A resource a plan limits. */
export type PlanLimit = 'members' | 'machines' | 'storedBytes'

/** What a refusal of a reached limit says, on HTTP and in tRPC's `data.planLimit`. */
export interface PlanLimitBody {
  readonly code: 'plan_limit_reached'
  readonly limit: PlanLimit
  readonly allowed: number
  readonly current: number
  readonly upgradeUrl?: string
}

/** One workspace's limits, asked of its plugins at each call; `null`: no limit. */
export type WorkspaceLimitsOf = () => Promise<WorkspaceLimits | null>

export interface WorkspacePlanUsage {
  readonly limits: WorkspaceLimits
  readonly current: {
    readonly members: number
    readonly machines: number
    readonly storedBytes: number
  }
}

/** Memberships come from the identity seam, including invitations in the hosted database. */
export async function workspacePlanUsage(deps: {
  limits: WorkspaceLimitsOf
  memberships: { list(): Promise<readonly { status: string }[]> }
  usage(): Promise<{ machines: number; storedBytes: number }>
}): Promise<WorkspacePlanUsage | null> {
  const limits = await deps.limits()
  if (
    !limits ||
    (limits.members === undefined &&
      limits.machines === undefined &&
      limits.storedBytes === undefined)
  )
    return null
  const [memberships, usage] = await Promise.all([deps.memberships.list(), deps.usage()])
  return {
    limits,
    current: {
      members: memberships.filter(
        (member) => member.status === 'active' || member.status === 'invited',
      ).length,
      machines: usage.machines,
      storedBytes: usage.storedBytes,
    },
  }
}

const NOUNS: Record<PlanLimit, readonly [string, string]> = {
  members: ['member', 'members'],
  machines: ['machine', 'machines'],
  storedBytes: ['byte of stored files', 'bytes of stored files'],
}

/** The limit in plain words: "This workspace's plan allows 3 members." */
export function planLimitMessage(limit: PlanLimit, allowed: number): string {
  const [one, many] = NOUNS[limit]
  return `This workspace's plan allows ${allowed} ${allowed === 1 ? one : many}.`
}

/** The workspace's plan allows no more of `limit`. */
export class PlanLimitReached extends Error {
  readonly code = 'plan_limit_reached' as const
  constructor(
    readonly limit: PlanLimit,
    readonly allowed: number,
    readonly current: number,
    readonly upgradeUrl?: string,
  ) {
    super(planLimitMessage(limit, allowed))
    this.name = 'PlanLimitReached'
  }

  get [CLIENT_REFUSAL](): RefusalCode {
    return 'FORBIDDEN'
  }

  body(): PlanLimitBody {
    return {
      code: this.code,
      limit: this.limit,
      allowed: this.allowed,
      current: this.current,
      ...(this.upgradeUrl === undefined ? {} : { upgradeUrl: this.upgradeUrl }),
    }
  }
}

/** Keep a plan refusal structured when a transport wraps the domain error. */
export function planLimitIn(error: unknown, depth = 0): PlanLimitBody | undefined {
  if (error instanceof PlanLimitReached) return error.body()
  if (depth < 5 && error instanceof Error && error.cause) return planLimitIn(error.cause, depth + 1)
  return undefined
}

/** A plugin could not say what the plan allows, so nothing more is given. */
export class LimitsUnavailable extends Error {
  readonly code = 'limits_unavailable' as const
  constructor() {
    super("This workspace's plan limits could not be read. Try again shortly.")
    this.name = 'LimitsUnavailable'
  }

  get [CLIENT_REFUSAL](): RefusalCode {
    return 'SERVICE_UNAVAILABLE'
  }
}

/** The HTTP answer of a limit refusal, or `undefined` for any other error. */
export function planLimitAnswer(
  error: unknown,
): { status: 403 | 503; body: Record<string, unknown> } | undefined {
  if (error instanceof PlanLimitReached)
    return { status: 403, body: { error: error.message, ...error.body() } }
  if (error instanceof LimitsUnavailable)
    return { status: 503, body: { error: error.message, code: error.code } }
  return undefined
}

const LIMITED: readonly PlanLimit[] = ['members', 'machines', 'storedBytes']

/**
 * Ask every plugin what `id`'s plan allows and merge the answers: the smallest value of each
 * field wins, and the first `upgradeUrl` given. `null` when no plugin limits anything. A plugin
 * that throws, or answers a limit that is not a count, refuses with {@link LimitsUnavailable}.
 */
export async function resolvePlanLimits(
  plugins: readonly PodiumPlugin[] | undefined,
  id: WorkspaceId,
): Promise<WorkspaceLimits | null> {
  let merged: { -readonly [K in keyof WorkspaceLimits]: WorkspaceLimits[K] } | null = null
  for (const plugin of plugins ?? []) {
    if (!plugin.workspaceLimits) continue
    let answer: WorkspaceLimits | null
    try {
      answer = await plugin.workspaceLimits(id)
    } catch (err) {
      log.warn('a plugin could not read the workspace limits; the action is refused', {
        plugin: plugin.name,
        workspaceId: id,
        err,
      })
      throw new LimitsUnavailable()
    }
    if (answer === null) continue
    merged ??= {}
    for (const key of LIMITED) {
      const value = answer[key]
      if (value === undefined) continue
      if (!Number.isInteger(value) || value < 0) {
        log.warn('a plugin answered a limit that is not a count; the action is refused', {
          plugin: plugin.name,
          workspaceId: id,
          limit: key,
        })
        throw new LimitsUnavailable()
      }
      const before = merged[key]
      merged[key] = before === undefined ? value : Math.min(before, value)
    }
    if (merged.upgradeUrl === undefined && answer.upgradeUrl !== undefined)
      merged.upgradeUrl = answer.upgradeUrl
    // The plan's cloud machines (POD-8516): the first plugin that names them.
    if (merged.cloudMachines === undefined && answer.cloudMachines !== undefined)
      merged.cloudMachines = answer.cloudMachines
  }
  return merged
}

/** `id`'s limits, asked of `plugins` at each call. */
export function workspaceLimitsOf(
  plugins: readonly PodiumPlugin[] | undefined,
  id: WorkspaceId,
): WorkspaceLimitsOf {
  return async () => await resolvePlanLimits(plugins, id)
}
