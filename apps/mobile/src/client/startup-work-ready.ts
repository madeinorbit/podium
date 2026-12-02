import { useCallback, useEffect, useRef } from 'react'
import { startupTiming } from '../lib/startup-timing'
import { useProjectionFocus } from './projection-focus'

/** Join committed JS readiness with the native List's actual appearance.
 * Reporting must not rerender the list or count an unseen retained screen. The
 * sync boundary already admits cached/offline worlds; background refresh and
 * nonempty rows are deliberately not requirements for a usable Work list. */
export function useStartupWorkReady(ready: boolean) {
  const focused = useProjectionFocus()
  const status = useRef({ ready: false, focused: false, appeared: false })
  const report = useCallback(() => {
    const current = status.current
    const usable = current.ready && current.focused && current.appeared
    startupTiming.workReady(usable)
    if (!usable) return
    startupTiming.mark('work.ready')
    startupTiming.usable('work')
  }, [])
  useEffect(() => {
    Object.assign(status.current, { ready, focused })
    report()
    return () => {
      status.current.focused = false
      startupTiming.workReady(false)
    }
  }, [ready, focused, report])
  const onAppear = useCallback(() => {
    status.current.appeared = true
    startupTiming.mark('work.native-list-appear')
    report()
  }, [report])
  const onDisappear = useCallback(() => {
    status.current.appeared = false
    startupTiming.workReady(false)
  }, [])
  return { onAppear, onDisappear }
}
