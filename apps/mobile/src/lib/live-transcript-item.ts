import type { TranscriptItem } from '@podium/model'

/**
 * The in-progress assistant text as a separate feed item. Keeping it separate
 * from the settled item array preserves the settled transcript's identity, so
 * each streaming paint shapes only this row instead of the complete history.
 * Blank live text adds nothing (the spinner covers that beat).
 */
export function liveTranscriptItem(liveText: string, running: boolean): TranscriptItem | undefined {
  const text = liveText.trim()
  return running && text ? { id: 'headless:live', role: 'assistant', text } : undefined
}
