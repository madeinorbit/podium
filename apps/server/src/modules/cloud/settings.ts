import type { UserId } from '@podium/model'
import type { CloudRuntimeProvider } from '../../cloud-runtime'
import type { WorkspaceLimitsOf } from '../../plan-limits'
import type { WorkspaceLimits } from '../../plugins'

export interface CloudSettings {
  /** The server has an issuer. Repository access is checked when git asks. */
  githubApp: boolean
  admin?: {
    /** null means the control plane could not answer. */
    providers:
      | { id: string; name: string; state: 'connected' | 'not-configured' | 'at-capacity' }[]
      | null
    limits: WorkspaceLimits['cloudMachines'] | null
  }
}

/** Only an admin opening Settings waits for provider capacity. No machine command,
 * picker or ordinary member needs this read. Never forward provider diagnostics. */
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
  if (!user || !(await deps.isAdmin(user))) return { githubApp }
  const limits = (await deps.workspaceLimits?.())?.cloudMachines ?? null
  if (!cloud?.configured) return { githubApp, admin: { providers: [], limits } }
  try {
    const status = await cloud.capabilities?.()
    const providers =
      status?.providers.map(({ id, name, available, reason }) => ({
        id,
        name,
        state: available
          ? ('connected' as const)
          : /not[ _-]configured|unconfigured/i.test(reason ?? '')
            ? ('not-configured' as const)
            : ('at-capacity' as const),
      })) ?? null
    return { githubApp, admin: { providers, limits } }
  } catch {
    return { githubApp, admin: { providers: null, limits } }
  }
}
