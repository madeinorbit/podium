/**
 * The Harnesses section of Settings › Machine: the "Set up agents" panel
 * embedded without dialog chrome (origin `settings`, so it hands nothing
 * back and its footer has no Done).
 */

import type { MachineModel } from '@podium/client-graph'
import type { AgentSetupView } from '@podium/client-graph/agent-setup-view'
import { observer } from '@podium/client-graph/react'
import { Section } from '@/features/settings/sections/shared'
import { SetupAgentsPanel } from './SetupAgentsPanel'
import { useAgentSetupView } from './use-agent-setup-view'

export const MachineAgentSetup = observer(function MachineAgentSetup({
  machine,
}: {
  machine: MachineModel
}) {
  const view = useAgentSetupView({ machine, origin: 'settings' })
  return <MachineAgentSetupSection view={view} />
})

/** The same settings section in the real page and the stubbed layout harness. */
export const MachineAgentSetupSection = observer(function MachineAgentSetupSection({
  view,
}: {
  view: AgentSetupView
}) {
  return (
    <Section
      title="Harnesses"
      hint="The agents Podium can run on this machine. Open one for its versions, updates and sign-in."
      list={false}
    >
      {view.checking ? (
        <p className="settings-prose" role="status">
          Checking which agents {view.machineName} has…
        </p>
      ) : (
        <SetupAgentsPanel view={view} variant="embedded" />
      )}
    </Section>
  )
})
