// The hand-over from text the agent is still writing to the finished item
// (POD-9049).
//
// A turn in progress reaches a client app as `turnPreview` frames: a whole
// snapshot of the turn so far, one row per stream identity. The finished item
// arrives separately, on the transcript, and nothing orders the two. So the
// client app owns the swap: what it draws for the turn is the newest frame's
// rows, plus rows it holds, minus every row whose finished item is already in
// the window. A row is on screen exactly once at every moment: as preview text
// until its item lands, then as the item, in the same action.
//
// The server drops a preview row when it sees the finished item too, and keeps
// doing so; correctness here no longer depends on it.

import { streamItemIdOf } from '@podium/harness/browser'
import type { TranscriptItem } from '@podium/model'
import type { TurnPreviewItem, TurnPreviewMessage } from '@podium/protocol'
import { type ChatBlock, isInteractiveTool } from '../values/chat'
import { freezePlain } from './frozen'

/** A frame that no newer frame followed for this long is dropped. */
export const TURN_PREVIEW_STALE_MS = 20_000
/** A row held because it left the newest frame is drawn at most this long. */
export const TURN_PREVIEW_HOLD_MS = 20_000
/** A row held because its turn ended is drawn at most this long. */
export const TURN_PREVIEW_DONE_HOLD_MS = 3_000

export interface TurnPreview {
  readonly turnEpoch: number
  /** The rows to draw, held rows first: each has no finished item in the window. */
  readonly items: readonly TurnPreviewItem[]
  /** False when every row is held. A held row is text waiting for its
   *  finished item, not work in progress. */
  readonly working: boolean
}

interface HeldRow {
  readonly row: TurnPreviewItem
  readonly turnEpoch: number
  readonly until: number
}

export interface TurnPreviewHandoverPorts {
  publish(preview: TurnPreview | null): void
  /** The stream identity of a finished item. Tests count calls through it. */
  identityOf?: (item: TranscriptItem) => string
}

/**
 * Frames in, the drawn preview out. Holds the stream identities of the
 * window's items as a set, updated as items arrive, so a frame costs one set
 * lookup per row however long the chat is.
 */
export class TurnPreviewHandover {
  private readonly finished = new Set<string>()
  private frame: { turnEpoch: number; seq: number; rows: readonly TurnPreviewItem[] } | null = null
  private readonly held = new Map<string, HeldRow>()
  private doneEpoch = -Infinity
  private staleTimer: ReturnType<typeof setTimeout> | undefined
  private holdTimer: ReturnType<typeof setTimeout> | undefined
  private holdTimerAt = Infinity
  private published: TurnPreview | null = null
  private disposed = false

  constructor(private readonly ports: TurnPreviewHandoverPorts) {}

  private identityOf(item: TranscriptItem): string {
    return (this.ports.identityOf ?? streamItemIdOf)(item)
  }

  /** The window was rebuilt: its identities are computed again, once. */
  resetWindow(items: Iterable<TranscriptItem>): void {
    this.finished.clear()
    for (const item of items) this.finished.add(this.identityOf(item))
    this.settle()
  }

  /** Items arrived or changed in the window. Only those are read. */
  windowChanged(items: Iterable<TranscriptItem>): void {
    let retires = false
    for (const item of items) {
      const identity = this.identityOf(item)
      if (this.finished.has(identity)) continue
      this.finished.add(identity)
      if (this.held.has(identity) || this.frame?.rows.some((row) => row.itemId === identity))
        retires = true
    }
    if (retires) this.settle()
  }

  apply(frame: TurnPreviewMessage): void {
    if (this.disposed || frame.turnEpoch <= this.doneEpoch) return
    const seen = this.frame
    const now = Date.now()
    if (frame.done) {
      if (seen && frame.turnEpoch < seen.turnEpoch) return
      this.doneEpoch = frame.turnEpoch
      this.dropHeldBefore(frame.turnEpoch)
      const until = now + TURN_PREVIEW_DONE_HOLD_MS
      for (const [identity, held] of this.held)
        if (held.until > until) this.held.set(identity, { ...held, until })
      if (seen?.turnEpoch === frame.turnEpoch)
        for (const row of seen.rows) this.hold(row, frame.turnEpoch, until)
      this.frame = null
      this.disarmStale()
      this.settle()
      return
    }
    if (
      seen &&
      (frame.turnEpoch < seen.turnEpoch ||
        (frame.turnEpoch === seen.turnEpoch && frame.seq <= seen.seq))
    )
      return
    this.dropHeldBefore(frame.turnEpoch)
    if (seen?.turnEpoch === frame.turnEpoch) {
      const kept = new Set(frame.items.map((row) => row.itemId))
      for (const row of seen.rows)
        if (!kept.has(row.itemId)) this.hold(row, frame.turnEpoch, now + TURN_PREVIEW_HOLD_MS)
    }
    // A row the newest frame carries again is drawn from it, not held.
    for (const row of frame.items) this.held.delete(row.itemId)
    this.frame = { turnEpoch: frame.turnEpoch, seq: frame.seq, rows: frame.items }
    this.disarmStale()
    this.staleTimer = setTimeout(() => {
      this.staleTimer = undefined
      this.frame = null
      this.settle()
    }, TURN_PREVIEW_STALE_MS)
    ;(this.staleTimer as { unref?: () => void }).unref?.()
    this.settle()
  }

  /** The live link dropped: nothing drawn survives it. */
  disconnected(): void {
    this.doneEpoch = -Infinity
    this.frame = null
    this.held.clear()
    this.disarmStale()
    this.settle()
  }

  dispose(): void {
    this.disposed = true
    this.disarmStale()
    this.disarmHold()
  }

  private hold(row: TurnPreviewItem, turnEpoch: number, until: number): void {
    if (this.finished.has(row.itemId)) return
    const current = this.held.get(row.itemId)
    this.held.set(row.itemId, { row, turnEpoch, until: Math.min(until, current?.until ?? until) })
  }

  /** A newer turn's frame ends the rows held from older turns. */
  private dropHeldBefore(turnEpoch: number): void {
    for (const [identity, held] of this.held)
      if (held.turnEpoch < turnEpoch) this.held.delete(identity)
  }

  /** Recompute what is drawn and publish it when it changed. */
  private settle(): void {
    if (this.disposed) return
    const now = Date.now()
    let next = Infinity
    for (const [identity, held] of this.held) {
      if (this.finished.has(identity) || held.until <= now) this.held.delete(identity)
      else next = Math.min(next, held.until)
    }
    this.armHold(next)
    const live = this.frame?.rows.filter((row) => !this.finished.has(row.itemId)) ?? []
    const items = [...[...this.held.values()].map((held) => held.row), ...live]
    const previous = this.published
    if (!items.length) {
      if (previous === null) return
      this.published = null
      this.ports.publish(null)
      return
    }
    const turnEpoch =
      this.frame?.turnEpoch ?? Math.max(...[...this.held.values()].map((held) => held.turnEpoch))
    const working = live.length > 0
    if (
      previous &&
      previous.turnEpoch === turnEpoch &&
      previous.working === working &&
      previous.items.length === items.length &&
      previous.items.every((row, index) => row === items[index])
    )
      return
    this.published = freezePlain({ turnEpoch, items, working })
    this.ports.publish(this.published)
  }

  private armHold(at: number): void {
    if (at === this.holdTimerAt) return
    this.disarmHold()
    if (at === Infinity) return
    this.holdTimerAt = at
    this.holdTimer = setTimeout(
      () => {
        this.holdTimer = undefined
        this.holdTimerAt = Infinity
        this.settle()
      },
      Math.max(0, at - Date.now()),
    )
    ;(this.holdTimer as { unref?: () => void }).unref?.()
  }

  private disarmHold(): void {
    if (this.holdTimer !== undefined) clearTimeout(this.holdTimer)
    this.holdTimer = undefined
    this.holdTimerAt = Infinity
  }

  private disarmStale(): void {
    if (this.staleTimer !== undefined) clearTimeout(this.staleTimer)
    this.staleTimer = undefined
  }
}

/** One drawn preview row, shaped like a chat member so every client app can
 *  place it where its finished item will land. */
export interface TurnPreviewMember {
  readonly id: string
  readonly index: number
  readonly block: ChatBlock
  /** The stream identity: the same key the finished item's member carries. */
  readonly key: string
  readonly blockIndex?: number
  /** Drawn from the preview, not from a finished item. */
  readonly preview?: true
}

/** Interactive tools are answered on their finished item, never from a
 *  preview. A thought being written is drawn as the thought line its finished
 *  item will be, running from when it began, never as answer text (POD-9068). */
export function buildTurnPreviewMembers(
  preview: TurnPreview | null | undefined,
): TurnPreviewMember[] {
  const entries =
    preview?.items.filter((item) => item.kind !== 'running' || !isInteractiveTool(item.item)) ?? []
  return entries.map((entry) => ({
    id: entry.kind === 'running' ? entry.item.id : entry.itemId,
    key: entry.itemId,
    index: -1,
    preview: true,
    block: previewBlock(entry),
  }))
}

function previewBlock(entry: TurnPreviewItem): ChatBlock {
  switch (entry.kind) {
    case 'text':
      return { item: { id: entry.itemId, role: 'assistant', text: entry.text } }
    case 'thinking':
      return {
        item: {
          id: entry.itemId,
          role: 'thinking',
          ts: entry.startedAt,
          text: entry.text,
          thinking: { visibility: 'full' },
        },
        running: true,
      }
    case 'running':
      return { item: entry.item }
  }
}
