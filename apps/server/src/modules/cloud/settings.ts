import { CLOUD_MACHINE_CONTRACTS } from '@podium/commands'
import type { SandboxProvider, UserId } from '@podium/model'
import type { CloudProviderOffer, CloudRuntimeProvider } from '../../cloud-runtime'
import type { WorkspaceLimitsOf } from '../../plan-limits'
import type { WorkspaceLimits } from '../../plugins'

export function providerFull(reason: string) {
  return /full|no (room|capacity)|at capacity|cannot start another/i.test(reason)
}

/** The control plane can include diagnostics. Only send recognizable, safe explanations. */
export function providerSummary({
  id,
  name,
  sizes,
  available,
  reason = '',
}: CloudProviderOffer): SandboxProvider {
  const base = { id, name, sizes }
  if (available) return { ...base, state: 'connected' }
  if (providerFull(reason)) return { ...base, state: 'at-capacity' }
  if (/not[ _-]configured|unconfigured/i.test(reason)) return { ...base, state: 'not-configured' }
  const explanation = /image/i.test(reason)
    ? 'Sandbox image unavailable'
    : /not checked/i.test(reason)
      ? 'Waiting for a status check'
      : /no .*answers|unreachable/i.test(reason)
        ? 'Provider is offline'
        : 'Unavailable'
  return { ...base, state: 'unavailable', reason: explanation }
}

export interface CloudSettings {
  /** The server has an issuer. Repository access is checked when git asks. */
  githubApp: boolean
  canSetSleepAfter: boolean
  admin?: {
    /** null means the control plane could not answer. */
    providers: SandboxProvider[] | null
    limits: WorkspaceLimits['cloudMachines'] | null
  }
}

/** The read as the server's services offer it. */
export type CloudSettingsRead = (user: UserId | undefined) => Promise<CloudSettings>

/** Settings also reports plan limits to the current admin. */
export async function cloudSettings(
  deps: {
    cloud?:
      | (Pick<CloudRuntimeProvider, 'configured'> &
          Partial<Pick<CloudRuntimeProvider, 'capabilities'>>)
      | undefined
    githubApp: boolean
    workspaceLimits?: WorkspaceLimitsOf | undefined
    isAdmin: (user: UserId) => Promise<boolean>
  },
  user: UserId | undefined,
): Promise<CloudSettings> {
  const { githubApp, cloud } = deps
  const common = { githubApp, canSetSleepAfter: 'setSleepAfter' in CLOUD_MACHINE_CONTRACTS }
  if (!user || !(await deps.isAdmin(user))) return common
  const limits = (await deps.workspaceLimits?.())?.cloudMachines ?? null
  if (!cloud?.configured) return { ...common, admin: { providers: [], limits } }
  try {
    const status = await cloud.capabilities?.()
    const providers = status?.providers.map(providerSummary) ?? null
    return { ...common, admin: { providers, limits } }
  } catch {
    return { ...common, admin: { providers: null, limits } }
  }
}
