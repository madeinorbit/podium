import { agentLabel } from '@podium/client-core/values'
import { observer } from '@podium/client-graph/react'
import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react'
import { useMachinePairing } from '@/features/machines/machine-pairing'
import { useSettingsCatalog } from '@/features/settings/readers'
import { useSettingsClient } from '@/features/settings/stable-access'
import { useHarnessDescriptors } from '@/lib/use-harness-descriptors'
import { FirstRunChecklistView } from './FirstRunChecklistView'
import { type ChecklistState, showsChecklist } from './first-run-checklist'
import { useFirstRunFacts } from './first-run-facts'

/**
 * THE EMPTY DECK'S FIRST-RUN CHOICE (POD-8556). Shows the getting-started
 * checklist to the person who set this workspace up until they put it away or
 * the workspace is usable (a machine online and a first session); otherwise,
 * and once they choose to start a session, it renders `composer`.
 */
export const FirstRunChecklistGate = observer(function FirstRunChecklistGate({
  composer,
}: {
  composer: ReactNode
}): ReactNode {
  const facts = useFirstRunFacts()
  const [composing, setComposing] = useState(false)
  const visible =
    facts.dismissalReady &&
    !composing &&
    showsChecklist({
      state: facts.state,
      creator: facts.creator,
      hosted: facts.hosted,
      dismissed: facts.dismissed,
    })
  if (!visible) return composer
  return (
    <ConnectedChecklist
      state={facts.state}
      hosted={facts.hosted}
      setupRoutes={facts.setupRoutes}
      onStartSession={() => setComposing(true)}
      onDismiss={() => facts.setDismissed(true)}
    />
  )
})

function ConnectedChecklist({
  state,
  hosted,
  setupRoutes,
  onStartSession,
  onDismiss,
}: {
  state: ChecklistState
  hosted: boolean
  setupRoutes: boolean
  onStartSession: () => void
  onDismiss: () => void
}): JSX.Element {
  const { trpc, setView, setSettingsTab } = useSettingsClient()
  const { machines } = useSettingsCatalog()
  const pairing = useMachinePairing({ trpc, machines })
  const { served } = useHarnessDescriptors(state.online?.id)
  // One command as soon as the step is open: the first thing a new workspace needs.
  const minted = useRef(false)
  const needsMachine = !state.paired
  useEffect(() => {
    if (!needsMachine || minted.current) return
    minted.current = true
    void pairing.mint()
  }, [needsMachine, pairing])
  const openSettings = (tab: 'members' | 'access') => {
    setSettingsTab(tab)
    setView('settings')
  }
  return (
    <FirstRunChecklistView
      state={state}
      hosted={hosted}
      pairing={{
        command: pairing.joinCommand,
        loading: pairing.loading,
        error: pairing.error,
        noAddress: pairing.pairingCode !== null && pairing.joinCommand === null,
      }}
      agentName={(id) => agentLabel(id, served)}
      onNewCode={() => void pairing.mint()}
      {...(setupRoutes ? { onOpenAccess: () => openSettings('access') } : {})}
      onStartSession={onStartSession}
      onOpenMembers={() => openSettings('members')}
      onDismiss={onDismiss}
    />
  )
}
