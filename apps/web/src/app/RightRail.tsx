import { observer } from '@podium/client-graph/react'
import type { JSX } from 'react'
import { ConcertmasterRailCell } from '@/features/concertmaster/dock/ConcertmasterRailCell'
import { FirstArtifactDot, FirstArtifactMoment } from '@/features/issues/first-artifact-tip'
import { useFeature } from '@/lib/use-feature'
import { RIGHT_PANELS } from './RightDock'
import { type RightPanelTab, rightPanelAllowed } from './shell-state'

export const RightRail = observer(function RightRail({
  rightPanel,
  onPanelChange,
}: {
  rightPanel: RightPanelTab | null
  onPanelChange: (panel: RightPanelTab | null) => void
}): JSX.Element {
  const gitPanelEnabled = useFeature('git-panel')
  const messagesPanelEnabled = useFeature('messages-panel')
  const concertmasterEnabled = useFeature('concertmaster')
  const panelAllowed = (panel: RightPanelTab): boolean =>
    rightPanelAllowed(panel, {
      git: gitPanelEnabled,
      messages: messagesPanelEnabled,
      concertmaster: concertmasterEnabled,
    })
  return (
    <nav aria-label="Panels" className="right-rail" data-testid="right-rail">
      <FirstArtifactMoment />
      {RIGHT_PANELS.filter((panel) => panelAllowed(panel.id)).map((panel) => {
        if (panel.id === 'concertmaster') {
          return (
            <ConcertmasterRailCell
              key={panel.id}
              open={rightPanel === 'concertmaster'}
              onToggle={() => onPanelChange(rightPanel === panel.id ? null : panel.id)}
            />
          )
        }
        return (
          <button
            data-pressable
            key={panel.id}
            type="button"
            aria-label={panel.label}
            aria-pressed={rightPanel === panel.id}
            title={panel.label}
            onClick={() => onPanelChange(rightPanel === panel.id ? null : panel.id)}
            // The open panel's raised, ringed cell lives in
            // `.right-rail-cell[aria-pressed="true"]` (styles.css), so the rail's
            // one "you are here" recipe is written in one place.
            className="right-rail-cell relative"
          >
            <panel.icon size={17} strokeWidth={1.7} aria-hidden="true" />
            {panel.id === 'issue' && rightPanel !== 'issue' && <FirstArtifactDot />}
          </button>
        )
      })}
    </nav>
  )
})
