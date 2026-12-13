import { formatPlanLimit, type PlanLimitCopy, readPlanLimit } from '@podium/client-core/plan-limits'
import type { MobileTrpc } from './trpc'

/** Only a plan_limit_reached refusal asks for the viewer's upgrade hint. */
export async function mobilePlanLimitCopy(
  error: unknown,
  trpc: MobileTrpc,
): Promise<PlanLimitCopy | undefined> {
  if (!readPlanLimit(error)) return undefined
  let admin = false
  try {
    admin = (await trpc.workspace.limits.query())?.canUpgrade === true
  } catch {
    /* Keep member guidance when offline. */
  }
  return formatPlanLimit(error, admin)
}
