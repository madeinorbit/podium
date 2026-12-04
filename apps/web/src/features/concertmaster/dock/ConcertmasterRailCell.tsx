/**
 * THE CONCERTMASTER CELL OF THE RIGHT RAIL (POD-7524). It stands while the
 * session on screen is a Concertmaster (or while its panel is open, so the open
 * panel keeps its cell), and carries the count of what needs the person in the
 * signal colour: the rail's one reason to look at it.
 *
 * Its own component so the rail reads the pool only when the `concertmaster`
 * feature is on.
 */

import {
  concertmasterConversationHeld,
  isConcertmasterSession,
  openConcertmasterAskIds,
} from '@podium/client-graph/concertmaster'
import { here } from '@podium/client-graph/lookup'
import { observer } from '@podium/client-graph/react'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import { Music2 } from 'lucide-react'
import type { JSX } from 'react'
import { useShellDock } from '@/app/shell-data'
import { useWorklistPool } from '@/app/store-worklist-pool'

export const ConcertmasterRailCell = observer(function ConcertmasterRailCell({
  open,
  onToggle,
}: {
  open: boolean
  onToggle: () => void
}): JSX.Element | null {
  const pool = useWorklistPool()
  const active = useShellDock()?.active
  const sessionId = active && active !== LOADING ? (active.sessionId ?? null) : null
  const isConcertmaster =
    pool !== null &&
    pool !== undefined &&
    sessionId !== null &&
    isConcertmasterSession(pool, here(pool.model('session', sessionId)))
  // Reading the conversation holds it, so the count is true while the cell shows.
  if (pool && isConcertmaster && sessionId) concertmasterConversationHeld(pool, sessionId)
  const asks = pool && isConcertmaster && sessionId ? openConcertmasterAskIds(pool, sessionId).length : 0
  if (!isConcertmaster && !open) return null
  const label =
    asks > 0
      ? `Concertmaster, ${asks} ${asks === 1 ? 'thing needs' : 'things need'} you`
      : 'Concertmaster'
  return (
    <button
      data-pressable
      type="button"
      aria-label={label}
      aria-pressed={open}
      data-attention={asks > 0 ? 'true' : undefined}
      title={label}
      onClick={onToggle}
      className="right-rail-cell relative"
      data-testid="concertmaster-rail-cell"
    >
      <Music2 size={17} strokeWidth={1.7} aria-hidden="true" />
      {asks > 0 && (
        <span
          className="absolute -top-1 -right-1 flex min-w-4 items-center justify-center rounded-full bg-primary px-1 font-mono text-[8px] leading-[14px] font-semibold tabular-nums text-primary-foreground"
          aria-hidden="true"
          data-testid="concertmaster-rail-count"
        >
          {asks > 99 ? '99+' : asks}
        </span>
      )}
    </button>
  )
})
