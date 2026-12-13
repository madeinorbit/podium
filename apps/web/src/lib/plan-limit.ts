import { formatPlanLimit, type PlanLimitCopy, readPlanLimit } from '@podium/client-core/plan-limits'
import { serverConfig } from '@/app/trpc'
import { authRequest } from './member-api'

/** Ask who can upgrade only after a plan_limit_reached refusal, never on a successful action. */
export async function planLimitCopy(error: unknown): Promise<PlanLimitCopy | undefined> {
  if (!readPlanLimit(error)) return undefined
  const origin = serverConfig(window.location).httpOrigin
  const viewer = await authRequest<{ sections: string[] }>(origin, 'admin/viewer').catch(() => null)
  return formatPlanLimit(error, viewer?.sections?.includes('people') === true)
}
