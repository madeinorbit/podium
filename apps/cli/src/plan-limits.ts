import { formatPlanLimit, readPlanLimit } from '@podium/client-core/plan-limits'
import { operatorRequestHeaders, resolveServerEndpoint } from './operator-client'

/** A plan_limit_reached refusal keeps its structured details through both CLI transports. */
export async function cliPlanLimitMessage(
  error: unknown,
  readAdmin: () => Promise<boolean> = operatorIsAdmin,
): Promise<string | undefined> {
  if (!readPlanLimit(error)) return undefined
  const hint = (error as { canUpgrade?: unknown }).canUpgrade
  const admin = typeof hint === 'boolean' ? hint : await readAdmin().catch(() => false)
  const copy = formatPlanLimit(error, admin)
  if (!copy) return undefined
  return copy.upgradeUrl ? `${copy.message}\nUpgrade: ${copy.upgradeUrl}` : copy.message
}

async function operatorIsAdmin(): Promise<boolean> {
  const endpoint = resolveServerEndpoint()
  const response = await fetch(`${endpoint.origin}/auth/admin/viewer`, {
    headers: await operatorRequestHeaders(endpoint),
  })
  if (!response.ok) return false
  const viewer = (await response.json()) as { sections?: string[] }
  return viewer.sections?.includes('people') === true
}
