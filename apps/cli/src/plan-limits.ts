import { formatPlanLimit, readPlanLimit } from '@podium/client-core/plan-limits'
import { deviceSignInCookieName } from '@podium/protocol'
import { loadConfig, localServerUrl, resolvePort } from '@podium/runtime/config'
import { operatorSessionToken } from './operator-client'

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
  const origin = localServerUrl(resolvePort())
  const token = await operatorSessionToken(origin)
  const headers = new Headers()
  if (token)
    headers.set(
      'cookie',
      `${deviceSignInCookieName(new URL(origin).protocol)}=${encodeURIComponent(token)}`,
    )
  const workspaceId = loadConfig().workspaceId
  if (workspaceId) headers.set('Podium-Workspace-Id', workspaceId)
  const response = await fetch(`${origin}/auth/admin/viewer`, { headers })
  if (!response.ok) return false
  const viewer = (await response.json()) as { sections?: string[] }
  return viewer.sections?.includes('people') === true
}
