import type { TranscriptItem } from '@podium/model'
import { mergeTranscriptItems, retainedTranscriptBytes } from './transcript-merge'

// These windows bridge live gaps. Older history remains available by paging.
export const SESSION_TRANSCRIPT_BYTES = 8 * 1024 * 1024
export const WORKSPACE_TRANSCRIPT_BYTES = 64 * 1024 * 1024

/** Keep the newest suffix in merge order. Charge for the JSON array too. */
function tail(items: TranscriptItem[], limit: number) {
  let bytes = 1
  let start = items.length
  while (start > 0) {
    const item = items[start - 1]
    if (!item) break
    const next = bytes + retainedTranscriptBytes(item)
    if (next > limit) break
    bytes = next
    start--
  }
  return {
    items: start === 0 ? items : items.slice(start),
    bytes: start === items.length ? 0 : bytes,
  }
}

/** The runtime overlay survives a provider reset. Charge both windows even
 * when they share rows, reserving at least half the budget for visible items. */
export class TranscriptBuffer {
  private workspace: WorkspaceTranscriptBudget | undefined
  private visible: TranscriptItem[] = []
  private overlay: TranscriptItem[] = []

  get items(): TranscriptItem[] {
    return this.visible
  }

  get runtimeItems(): TranscriptItem[] {
    return this.overlay
  }

  setWorkspace(workspace: WorkspaceTranscriptBudget | undefined): void {
    this.workspace?.forget(this)
    this.workspace = workspace
    workspace?.record(this, this.trim(SESSION_TRANSCRIPT_BYTES))
  }

  apply(items: TranscriptItem[], reset: boolean, runtime: boolean): TranscriptItem[] {
    if (runtime) this.overlay = mergeTranscriptItems(reset ? [] : this.overlay, items)
    const delta = reset ? mergeTranscriptItems(items, this.overlay) : items
    this.visible = mergeTranscriptItems(reset ? [] : this.visible, delta)
    const bytes = this.trim(SESSION_TRANSCRIPT_BYTES)
    this.workspace?.record(this, bytes)
    return reset ? this.visible : delta
  }

  trim(limit: number): number {
    const overlay = tail(this.overlay, limit / 2)
    const visible = tail(this.visible, limit - overlay.bytes)
    this.overlay = overlay.items
    this.visible = visible.items
    return overlay.bytes + visible.bytes
  }
}

/** One per workspace repository. When full, reclaim old rows from the least
 * recently updated session first, without scanning every session per frame. */
export class WorkspaceTranscriptBudget {
  private readonly sizes = new Map<TranscriptBuffer, number>()
  private total = 0

  constructor(private readonly limit = WORKSPACE_TRANSCRIPT_BYTES) {}

  forget(buffer: TranscriptBuffer): void {
    this.total -= this.sizes.get(buffer) ?? 0
    this.sizes.delete(buffer)
  }

  record(buffer: TranscriptBuffer, bytes: number): void {
    this.forget(buffer)
    if (bytes === 0) return
    this.sizes.set(buffer, bytes)
    this.total += bytes
    for (const [oldest, size] of this.sizes) {
      if (this.total <= this.limit) break
      const kept = oldest.trim(Math.max(0, size - (this.total - this.limit)))
      this.total -= size - kept
      if (kept === 0) this.sizes.delete(oldest)
      else this.sizes.set(oldest, kept)
    }
  }
}
