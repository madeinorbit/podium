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
//
// A THOUGHT is kept the same way (POD-9068), with when it began. Every fragment
// of it carries the `thinking` mark, it starts with an EMPTY snapshot so the
// chat shows "Thinking…" the moment it begins even when no text ever follows,
// and its snapshot is resent while it is open even when it has no text.

import type { TranscriptItemDelta } from './events.js'

export type TextDelta = Extract<TranscriptItemDelta, { kind: 'delta' }>

interface OpenItem {
  text: string
  /** Set on a thought (POD-9068): when it began. */
  thinking?: { startedAt: string }
  /** The item's complete form was published: its text is on the record, and a
   *  snapshot of it would show it twice. Kept, not dropped, so a later fragment
   *  (a family that publishes the complete item before the stream ends) still
   *  carries the right offset. */
  finished: boolean
}

/** How many thoughts' times are kept for their finished items. */
const THOUGHT_TIMES_LIMIT = 256

export class InProgressText {
  private readonly items = new Map<string, OpenItem>()
  /** When each thought began and ended, kept past the turn's end: a family
   *  whose record of the thought lands after the turn closed still stamps
   *  it. Bounded, oldest first out. */
  private readonly times = new Map<string, { startedAt: string; endedAt?: string }>()

  /**
   * A THOUGHT BEGAN (POD-9068): `startedAt` is the harness's start event when
   * it has one. Returns the empty snapshot to send. A thought already open
   * keeps the start it has and returns nothing.
   */
  startThinking(itemId: string, startedAt: string): TextDelta | undefined {
    if (this.items.has(itemId)) return undefined
    const thinking = this.openThought(itemId, startedAt)
    this.items.set(itemId, { text: '', thinking, finished: false })
    return { kind: 'delta', itemId, offset: 0, textDelta: '', thinking }
  }

  /** The harness said the thought ended; its finished item takes this time. */
  endThinking(itemId: string, endedAt: string): void {
    const times = this.times.get(itemId)
    if (times && times.endedAt === undefined) times.endedAt = endedAt
  }

  /** When a thought began and ended, as kept here; the driver stamps them on
   *  the finished item. Undefined for anything that was not a thought. */
  thinkingTimes(itemId: string): { startedAt: string; endedAt?: string } | undefined {
    const times = this.times.get(itemId)
    return times ? { ...times } : undefined
  }

  private openThought(itemId: string, startedAt: string): { startedAt: string } {
    this.times.delete(itemId)
    this.times.set(itemId, { startedAt })
    for (const oldest of this.times.keys()) {
      if (this.times.size <= THOUGHT_TIMES_LIMIT) break
      this.times.delete(oldest)
    }
    return { startedAt }
  }

  /** One more fragment of `itemId`. Returns the delta to send. A fragment of
   *  a thought carries its mark; `thinking` opens one not yet started. */
  append(itemId: string, textDelta: string, thinking?: { startedAt: string }): TextDelta {
    const item = this.items.get(itemId)
    const offset = item?.text.length ?? 0
    if (item) item.text += textDelta
    else
      this.items.set(itemId, {
        text: textDelta,
        ...(thinking ? { thinking: this.openThought(itemId, thinking.startedAt) } : {}),
        finished: false,
      })
    return this.delta(itemId, offset, textDelta)
  }

  /**
   * The item's whole text so far, from a family that reports it cumulatively.
   * Returns the delta to send: the new tail when the text grew, a snapshot when
   * it changed in some other way, and nothing when it did not change.
   * `thinking` opens a thought not yet started.
   */
  set(itemId: string, text: string, thinking?: { startedAt: string }): TextDelta | undefined {
    const item = this.items.get(itemId)
    if (!item) {
      this.items.set(itemId, {
        text,
        ...(thinking ? { thinking: this.openThought(itemId, thinking.startedAt) } : {}),
        finished: false,
      })
      return text ? this.delta(itemId, 0, text) : undefined
    }
    if (text === item.text) return undefined
    if (text.startsWith(item.text)) {
      const offset = item.text.length
      item.text = text
      return this.delta(itemId, offset, text.slice(offset))
    }
    item.text = text
    return this.delta(itemId, 0, text)
  }

  private delta(itemId: string, offset: number, textDelta: string): TextDelta {
    const thinking = this.items.get(itemId)?.thinking
    return { kind: 'delta', itemId, offset, textDelta, ...(thinking ? { thinking } : {}) }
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

  /** One snapshot per open item with text, and per open thought with or
   *  without, in the order the items began. */
  snapshots(): TextDelta[] {
    const out: TextDelta[] = []
    for (const [itemId, item] of this.items) {
      if (item.finished || (item.text.length === 0 && !item.thinking)) continue
      out.push(this.delta(itemId, 0, item.text))
    }
    return out
  }

  /** The text kept for one item. Test seam. */
  textOf(itemId: string): string | undefined {
    return this.items.get(itemId)?.text
  }
}
