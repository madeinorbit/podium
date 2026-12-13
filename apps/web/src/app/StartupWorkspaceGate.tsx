import { useUi, useUiValue } from '@podium/client-core/react'
import { UI_STATE_KEYS } from '@podium/client-core/ui-state'
import { autorun } from 'mobx'
import { type ReactNode, useEffect } from 'react'
import { StartupSelectionReplay } from '@/features/worklist/pool-sidebar'
import { useStartupWorklistPool, WorklistPoolScope } from './store-worklist-pool'

/** Keep the same workspace mounted when the rest of the pool is published.
 * Its local scope exposes only an admitted mission; global readers still wait. */
export function StartupWorkspaceGate({ children }: { children: ReactNode }) {
  const ui = useUi()
  const selected = useUiValue('selectedIssueId')
  const startup = useStartupWorklistPool()
  const prioritize = startup?.prioritize
  useEffect(() => {
    if (!prioritize) return
    return autorun(() => {
      const intent = ui.getDevicePref(UI_STATE_KEYS.worklistOpenIntent)
      const issueId = intent === ui.selectedIssueId ? intent : ui.selectedIssueId
      if (issueId) void prioritize(issueId)
    })
  }, [ui, prioritize])
  const selection = startup?.selection
  const pool =
    selection && (selected === selection.issueId || selected === selection.rootId)
      ? startup.pool
      : null
  return (
    <WorklistPoolScope pool={pool}>
      {pool && <StartupSelectionReplay pool={pool} />}
      {startup && !pool ? (
        <div
          className="flex min-w-0 flex-1 items-center justify-center text-text-faint"
          role="status"
        >
          Opening workspace…
        </div>
      ) : (
        children
      )}
    </WorklistPoolScope>
  )
}
