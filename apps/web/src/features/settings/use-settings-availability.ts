import { useCloudSettings } from '@/features/machines/cloud-place'
import { useFeaturesState } from '@/lib/use-feature'
import type { AdminViewer } from './admin-viewer'
import type { SettingsAvailability } from './surfaces'

/** Members keep access to their own facts after switching to a channel without the lab.
 * Only an enabled Concertmaster gets a preview, even where the lab is listed. */
export function useSettingsAvailability(viewer: AdminViewer): SettingsAvailability {
  const cloud = useCloudSettings()
  const lab = useFeaturesState()?.flags.find((flag) => flag.id === 'concertmaster')
  const concertmaster = lab?.enabled === true
  return {
    cloud,
    memory: concertmaster || lab?.listed === true || viewer.capabilities?.hasMemoryFacts === true,
    concertmaster,
  }
}
