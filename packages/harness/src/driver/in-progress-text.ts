// The text of items still being written, kept by a streaming driver (POD-9051).
//
// A fragment on the fine plane is live-only: one sent while the daemon's link
// is down is gone. So the fragment says where it goes (`offset`, the length of
// the item's text before it), a consumer applies it only where it fits, and the
// driver keeps the whole text of every open item so it can send it again as a
// SNAPSHOT (`offset: 0`, the full text so far) when the link comes back or a
// fine watch is taken.
//
// The text is kept at every watch level, watched or not: a watch taken in the
// middle of an item has to start from the item's beginning, and the offsets of
// the fragments after it have to be right.

import type { TranscriptItemDelta } from './events.js'

export type TextDelta = Extract<TranscriptItemDelta, { kind: 'delta' }>

interface OpenItem {
  text: string
  /** The item's complete form was published: its text is on the record, and a
   *  snapshot of it would show it twice. Kept, not dropped, so a later fragment
   *  (a family that publishes the complete item before the stream ends) still
   *  carries the right offset. */
  finished: boolean
}

export class InProgressText {
  private readonly items = new Map<string, OpenItem>()

  /** One more fragment of `itemId`. Returns the delta to send. */
  append(itemId: string, textDelta: string): TextDelta {
    const item = this.items.get(itemId)
    const offset = item?.text.length ?? 0
    if (item) item.text += textDelta
    else this.items.set(itemId, { text: textDelta, finished: false })
    return { kind: 'delta', itemId, offset, textDelta }
  }

  /**
   * The item's whole text so far, from a family that reports it cumulatively.
   * Returns the delta to send: the new tail when the text grew, a snapshot when
   * it changed in some other way, and nothing when it did not change.
   */
  set(itemId: string, text: string): TextDelta | undefined {
    const item = this.items.get(itemId)
    if (!item) {
      this.items.set(itemId, { text, finished: false })
      return text ? { kind: 'delta', itemId, offset: 0, textDelta: text } : undefined
    }
    if (text === item.text) return undefined
    if (text.startsWith(item.text)) {
      const offset = item.text.length
      item.text = text
      return { kind: 'delta', itemId, offset, textDelta: text.slice(offset) }
    }
    item.text = text
    return { kind: 'delta', itemId, offset: 0, textDelta: text }
  }

  /** The item's complete form was published. */
  finish(itemId: string): void {
    const item = this.items.get(itemId)
    if (item) item.finished = true
  }

  /** The turn ended or a new one began: nothing is open any more. */
  clear(): void {
    this.items.clear()
  }

  /** One snapshot per open item with text, in the order the items began. */
  snapshots(): TextDelta[] {
    const out: TextDelta[] = []
    for (const [itemId, item] of this.items) {
      if (item.finished || item.text.length === 0) continue
      out.push({ kind: 'delta', itemId, offset: 0, textDelta: item.text })
    }
    return out
  }

  /** The text kept for one item. Test seam. */
  textOf(itemId: string): string | undefined {
    return this.items.get(itemId)?.text
  }
}
