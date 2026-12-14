import { router, useGlobalSearchParams, usePathname } from 'expo-router'
import { useEffect } from 'react'
import { useServerProfile } from './server-profile-context'

/** Expo routes replace their query. Keep the selected workspace on reloadable URLs. */
export function useWorkspaceRoute(): void {
  const { config } = useServerProfile()
  const pathname = usePathname()
  const params = useGlobalSearchParams<{ workspaceId?: string }>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: each navigation can replace the query even if the previous parameter was absent.
  useEffect(() => {
    if (config.workspaceId && params.workspaceId !== config.workspaceId)
      router.setParams({ workspaceId: config.workspaceId })
  }, [config.workspaceId, params.workspaceId, pathname])
}
