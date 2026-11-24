import { observer } from '@podium/client-graph/react'
import type { JSX } from 'react'
import { ConcertmasterRailCell } from '@/features/concertmaster/dock/ConcertmasterRailCell'
import { FirstArtifactDot, FirstArtifactMoment } from '@/features/issues/first-artifact-tip'
import { useFeature } from '@/lib/use-feature'
import { RIGHT_PANELS } from './RightDock'
import { useShellShipping } from './shell-data'
import { type RightPanelTab, rightPanelAllowed } from './shell-state'

/**
 * The 44px right rail (handoff §2.5): one cell per dock panel — Task,
 * Superagent, Git, Files, Shell, Messages, Shipping.
 *
 * The Superagent cell used to carry a numbered badge: the PORTFOLIO attention
 * count, every task anywhere waiting on a decision. Sitting on the superagent
 * glyph, the number read as a fact about the superagent — the one thing it
 * never was — so the rail now names panels and reports on nothing. The count
 * itself is unchanged and still readable where it belongs to something: the
 * Flight Deck's "Needs you" filter, on `issueIsActionable`, the predicate that
 * badge summed.
 *
 * The rail uses neutral chrome (POD-516 item 9). It hosts Superagent, Git,
 * Files, Shell and Messages alongside the task cell, so a tint pulled from the
 * selected issue asserted a relationship most of these cells do not have.
 */
export const RightRail = observer(function RightRail({
  rightPanel,
  onPanelChange,
}: {
  rightPanel: RightPanelTab | null
  onPanelChange: (panel: RightPanelTab | null) => void
}): JSX.Element {
  const gitPanelEnabled = useFeature('git-panel')
  const messagesPanelEnabled = useFeature('messages-panel')
  const shippingEnabled = useFeature('shipping')
  const shipping = useShellShipping()
  const concertmasterEnabled = useFeature('concertmaster')
  const panelAllowed = (panel: RightPanelTab): boolean =>
    rightPanelAllowed(panel, {
      git: gitPanelEnabled,
      messages: messagesPanelEnabled,
      shipping: shippingEnabled,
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
        const isShipping = panel.id === 'shipping'
        const shippingLabel =
          shipping.unfinishedCount === 0
            ? 'Shipping, no unfinished deliveries'
            : `Shipping, ${shipping.unfinishedCount} unfinished ${shipping.unfinishedCount === 1 ? 'delivery' : 'deliveries'}${
                shipping.decisionCount > 0
                  ? `, ${shipping.decisionCount} ${shipping.decisionCount === 1 ? 'needs' : 'need'} your decision`
                  : ''
              }`
        const label = isShipping ? shippingLabel : panel.label
        return (
          <button
            data-pressable
            key={panel.id}
            type="button"
            aria-label={label}
            aria-pressed={rightPanel === panel.id}
            data-attention={isShipping && shipping.decisionCount > 0 ? 'true' : undefined}
            title={label}
            onClick={() => onPanelChange(rightPanel === panel.id ? null : panel.id)}
            // The open panel's raised, ringed cell lives in
            // `.right-rail-cell[aria-pressed="true"]` (styles.css), so the rail's
            // one "you are here" recipe is written in one place.
            className="right-rail-cell relative"
          >
            <panel.icon size={17} strokeWidth={1.7} aria-hidden="true" />
            {panel.id === 'issue' && rightPanel !== 'issue' && <FirstArtifactDot />}
            {isShipping && shipping.unfinishedCount > 0 && (
              <span
                className="absolute -top-1 -right-1 flex min-w-4 items-center justify-center rounded-full border border-border bg-secondary px-1 font-mono text-[8px] leading-[14px] tabular-nums text-text-dim"
                aria-hidden="true"
              >
                {shipping.unfinishedCount > 99 ? '99+' : shipping.unfinishedCount}
              </span>
            )}
            {isShipping && shipping.decisionCount > 0 && (
              <span
                className="absolute top-1/2 -left-1 h-3 w-0.5 -translate-y-1/2 rounded-full bg-destructive"
                aria-hidden="true"
              />
            )}
          </button>
        )
      })}
    </nav>
  )
})
