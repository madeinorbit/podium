import { PlanLimitReached, type WorkspaceLimitsOf } from '../../plan-limits'

/** The plan's machine limit, as read before a transaction; `undefined`: no limit. */
export interface MachineLimit {
  readonly allowed: number
  readonly upgradeUrl?: string
}

/** What a machine limit reads: the plan's answer and the workspace's live machines. */
export interface MachineLimitHost {
  readonly deps: {
    readonly workspaceLimits?: WorkspaceLimitsOf | undefined
    readonly store: { readonly machines: { liveCount(): Promise<number> } }
  }
}

/**
 * Read the plan's machine limit (POD-8439). Call it BEFORE the write transaction opens: on
 * hosted it is a query to another database, and the workspace's write lock must not be held
 * across it. Throws `LimitsUnavailable` when a plugin cannot answer.
 */
export async function machineLimit(host: MachineLimitHost): Promise<MachineLimit | undefined> {
  const limits = await host.deps.workspaceLimits?.()
  if (limits?.machines === undefined) return undefined
  return {
    allowed: limits.machines,
    ...(limits.upgradeUrl === undefined ? {} : { upgradeUrl: limits.upgradeUrl }),
  }
}

/**
 * Refuse one more live machine when the plan's are all in use. Inside the transaction that
 * enrols it, the count is read under the workspace write lock, so of two enrolments racing for
 * the last place one is refused; at a code's mint it is only an early, friendly refusal.
 */
export async function requireMachineRoom(
  host: MachineLimitHost,
  limit: MachineLimit | undefined,
): Promise<void> {
  const refusal = await machineRoomRefusal(host, limit)
  if (refusal) throw refusal
}

/** {@link requireMachineRoom}'s refusal, answered rather than thrown. */
export async function machineRoomRefusal(
  host: MachineLimitHost,
  limit: MachineLimit | undefined,
): Promise<PlanLimitReached | undefined> {
  if (limit === undefined) return undefined
  const current = await host.deps.store.machines.liveCount()
  return current >= limit.allowed
    ? new PlanLimitReached('machines', limit.allowed, current, limit.upgradeUrl)
    : undefined
}
