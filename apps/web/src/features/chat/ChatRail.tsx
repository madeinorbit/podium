import type { ChatRow } from '@podium/client-core/values'
import { Search } from 'lucide-react'
import type { JSX } from 'react'
import { cn } from '@/lib/utils'
import { type ClosedFold, Minimap } from './Minimap'

export function ChatRail({
  rows,
  baseIndex,
  isOperatorPromptRow,
  scrollerRef,
  scrollToOffset,
  matches,
  activeMatch,
  closedFolds,
  revealRow,
  onFind,
  findOpen,
}: {
  rows: ChatRow[]
  /** Absolute index of `rows[0]` — the feed's `renderStart`, which is what the
   *  map's [data-block] readings are relative to. */
  baseIndex: number
  isOperatorPromptRow: (row: ChatRow) => boolean
  scrollerRef: React.RefObject<HTMLDivElement | null>
  scrollToOffset: (offset: number) => void
  matches: readonly number[]
  activeMatch: number | undefined
  closedFolds?: readonly ClosedFold[]
  revealRow?: (index: number) => boolean
  onFind: () => void
  findOpen: boolean
}): JSX.Element {
  return (
    <div className="chat-rail">
      <div className="chat-rail-head">
        <button
          data-pressable
          type="button"
          className={cn('chat-rail-btn', findOpen && 'chat-rail-btn--on')}
          title="Find in transcript"
          aria-label="Find in transcript"
          aria-pressed={findOpen}
          onClick={onFind}
        >
          <Search size={12} aria-hidden="true" />
        </button>
      </div>
      <Minimap
        rows={rows}
        baseIndex={baseIndex}
        isOperatorPromptRow={isOperatorPromptRow}
        scrollerRef={scrollerRef}
        scrollToOffset={scrollToOffset}
        matches={matches}
        activeMatch={activeMatch}
        closedFolds={closedFolds}
        revealRow={revealRow}
      />
    </div>
  )
}
