// Chat scroll code: a change here needs `bun run test:chat-scroll` on an agents VM (docs/agents/testing.md).
import {
  type UseDomTranscriptScrollOptions,
  type UseDomTranscriptScrollResult,
  useDomTranscriptScroll,
} from '@podium/client-core/react/transcript-scroll'
import type { SessionId } from '@podium/model/browser'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { type TranscriptLayout, transcriptGeometry } from './TranscriptWindow'

export interface UseTranscriptScrollOptions extends UseDomTranscriptScrollOptions {
  sessionId: SessionId
  stickyEnabled: boolean
}

export interface PinnedBrief {
  key: string
  html: string
  time: string
}

export interface UseTranscriptScrollResult extends UseDomTranscriptScrollResult {
  syncStickyPromptPositions: () => void
  pinnedBrief: PinnedBrief | null
  /** Scroll the feed back to the prompt the shelf is carrying, its top just
   *  under the scroller's edge. A no-op when nothing is pinned. */
  scrollToPinned: () => void
}

/** Breathing room above the prompt once the jump lands, so its first line is
 *  not flush against the top of the feed. */
const PIN_JUMP_MARGIN = 12

const PINNABLE = '[data-operator-prompt="true"][data-pinnable="true"]'

/** The last pinnable prompt whose bottom is above the shelf's line, found
 *  through the window's offset table: a binary search over the prompt rows,
 *  then rects of the one or two candidates (POD-9017). The window keeps the
 *  preceding prompt mounted, so the candidate is real DOM. */
export function pinnedFromLayout(
  layout: TranscriptLayout,
  scroller: HTMLElement,
  edge: number,
  pinned: HTMLElement | null,
): HTMLElement | null {
  const { prompts } = layout
  // Prompt rows that start above the widest line (edge + 18): only those can
  // have their bottom above it.
  const line = scroller.scrollTop + 18
  let low = 0,
    high = prompts.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (layout.top(prompts[mid]!) < line) low = mid + 1
    else high = mid
  }
  for (let at = low - 1; at >= 0; at--) {
    const row = layout.node(prompts[at]!)
    // A shell is not on screen and carries no prompt: nothing to pin from here.
    if (!row || row.hasAttribute('data-transcript-placeholder')) return null
    const prompt = row.querySelector<HTMLElement>(PINNABLE)
    if (!prompt) continue
    const limit = prompt === pinned ? edge + 18 : edge + 6
    if (prompt.getBoundingClientRect().bottom < limit) return prompt
  }
  return null
}

/** Desktop shelf presentation delegates all position and intent to the shared browser controller. */
export function useTranscriptScroll(opts: UseTranscriptScrollOptions): UseTranscriptScrollResult {
  const { sessionId, scrollerRef, stickyEnabled } = opts
  const [pinnedBrief, setPinnedBrief] = useState<PinnedBrief | null>(null)
  const pinnedEl = useRef<HTMLElement | null>(null)
  const syncStickyPromptPositions = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller || !stickyEnabled) {
      if (pinnedEl.current !== null) {
        pinnedEl.current = null
        setPinnedBrief(null)
      }
      return
    }
    const edge = scroller.getBoundingClientRect().top
    const layout = transcriptGeometry(scroller)?.read()
    let next: HTMLElement | null = null
    if (layout) next = pinnedFromLayout(layout, scroller, edge, pinnedEl.current)
    else
      for (const prompt of scroller.querySelectorAll<HTMLElement>(PINNABLE)) {
        const limit = prompt === pinnedEl.current ? edge + 18 : edge + 6
        if (prompt.getBoundingClientRect().bottom < limit) next = prompt
        else break
      }
    if (next === pinnedEl.current) return
    pinnedEl.current = next
    if (!next) {
      setPinnedBrief(null)
      return
    }
    const body = next.querySelector<HTMLElement>('.transcript-you-body')
    setPinnedBrief({
      key: next.dataset.rowKey ?? next.dataset.block ?? '',
      html: body?.querySelector<HTMLElement>('.chat-md')?.innerHTML ?? body?.innerHTML ?? '',
      time: next.querySelector<HTMLElement>('.chat-clk')?.textContent ?? '',
    })
  }, [scrollerRef, stickyEnabled])
  useLayoutEffect(() => {
    pinnedEl.current = null
    setPinnedBrief(null)
  }, [sessionId])
  const scroll = useDomTranscriptScroll({ ...opts, onPositionChange: syncStickyPromptPositions })
  const { scrollToOffset } = scroll
  const pinnedKey = pinnedBrief?.key
  const scrollToPinned = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    let target = pinnedEl.current
    // The row may have been re-rendered since it was pinned; find it again by key.
    if (!target?.isConnected && pinnedKey) {
      target =
        [...scroller.querySelectorAll<HTMLElement>('[data-operator-prompt="true"]')].find(
          (row) => (row.dataset.rowKey ?? row.dataset.block) === pinnedKey,
        ) ?? null
    }
    if (!target?.isConnected) return
    const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    scrollToOffset(scroller.scrollTop + top - PIN_JUMP_MARGIN)
  }, [scrollerRef, scrollToOffset, pinnedKey])
  return { ...scroll, syncStickyPromptPositions, pinnedBrief, scrollToPinned }
}
