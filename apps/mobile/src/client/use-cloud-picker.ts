import { type CloudCapabilities, cloudPicker, lastPlace } from '@podium/client-core/cloud-place'
import { instancePreferences } from '@podium/client-graph/instance-preferences'
import type { CloudPlace } from '@podium/model'
import { useEffect, useState } from 'react'
import { AppState } from 'react-native'
import { usePersistedUiState } from '../hooks/usePersistedUiState'
import { useTrpc } from './hooks'
import { useMobilePool } from './mobile-pool'
import { useProjectionFocus } from './projection-focus'

/** One answer per visible launcher. A plan change takes effect on return
 * to the page. A missing answer never blocks the person's own machines. */
export function useCloudPicker(choice?: CloudPlace, active = true) {
  const client = useTrpc()
  const pool = useMobilePool()
  const focused = useProjectionFocus()
  const [capabilities, setCapabilities] = useState<CloudCapabilities>()
  const [last, remember] = usePersistedUiState('podium.launch.place', lastPlace, JSON.stringify)
  useEffect(() => {
    if (!focused || !active) return
    let request = 0
    const refresh = async () => {
      const current = ++request
      try {
        const answer = await client.cloud.capabilities.query()
        if (request === current) setCapabilities(answer)
      } catch {
        // Older servers have no Cloud picker.
      }
    }
    void refresh()
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh()
    })
    return () => {
      request++
      subscription.remove()
    }
  }, [active, client, focused])
  const order = pool ? instancePreferences(pool)?.sandboxProviderOrder : undefined
  const picker = cloudPicker(capabilities, last, choice, order)
  return {
    ...picker,
    pool,
    last,
    remember(machineId: string, next = picker.place) {
      if (!picker.enabled) return
      const { size, provider } = cloudPicker(capabilities, last, next, order).place
      remember({ ...last, machineId, size, provider })
    },
  }
}
