import { totalmem } from 'node:os'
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

  constructor(
    private readonly limit = WORKSPACE_TRANSCRIPT_BYTES,
    private readonly process: ProcessTranscriptBudget = processTranscriptBudget(),
  ) {}

  /** What its sessions retain now, in bytes. */
  get bytes(): number {
    return this.total
  }

  forget(buffer: TranscriptBuffer): void {
    this.total -= this.sizes.get(buffer) ?? 0
    this.sizes.delete(buffer)
    this.process.record(this)
  }

  record(buffer: TranscriptBuffer, bytes: number): void {
    this.total -= this.sizes.get(buffer) ?? 0
    this.sizes.delete(buffer)
    if (bytes > 0) {
      this.sizes.set(buffer, bytes)
      this.total += bytes
    }
    this.shrinkTo(this.limit)
    this.process.record(this)
  }

  /** Trim the least recently updated sessions first until it retains `limit` at most. */
  shrinkTo(limit: number): number {
    for (const [oldest, size] of this.sizes) {
      if (this.total <= limit) break
      const kept = oldest.trim(Math.max(0, size - (this.total - limit)))
      this.total -= size - kept
      if (kept === 0) this.sizes.delete(oldest)
      else this.sizes.set(oldest, kept)
    }
    return this.total
  }
}

/**
 * EVERY WORKSPACE'S TRANSCRIPTS IN ONE PROCESS (POD-8714). A machine process holds up to
 * `PODIUM_WORKSPACE_MAX_LOADED` workspaces (500 by default), each allowed
 * {@link WORKSPACE_TRANSCRIPT_BYTES}: 31.25 GiB in all, and one sign-up may own several. So the
 * process has its own budget, sized to the machine's memory, and when it is past it the workspace
 * updated least recently gives up its oldest rows first, across workspaces. Older history stays
 * available by paging, as for a session trimmed by its own window.
 *
 * A workspace whose sessions all left drops out once it retains nothing; one unloaded with rows
 * still counted is the least recently updated, so it is the first trimmed.
 */
export class ProcessTranscriptBudget {
  /** Least recently updated first: a record moves its workspace to the end. */
  private readonly sizes = new Map<WorkspaceTranscriptBudget, number>()
  private total = 0
  /** Bytes given up across workspaces since start. */
  reclaimed = 0

  constructor(readonly limit: number) {}

  /** What every workspace retains now, in bytes. */
  get bytes(): number {
    return this.total
  }

  record(workspace: WorkspaceTranscriptBudget): void {
    this.total -= this.sizes.get(workspace) ?? 0
    this.sizes.delete(workspace)
    const bytes = workspace.bytes
    if (bytes > 0) {
      this.sizes.set(workspace, bytes)
      this.total += bytes
    }
    for (const [oldest, size] of this.sizes) {
      if (this.total <= this.limit) break
      const kept = oldest.shrinkTo(Math.max(0, size - (this.total - this.limit)))
      this.reclaimed += size - kept
      this.total -= size - kept
      if (kept === 0) this.sizes.delete(oldest)
      else this.sizes.set(oldest, kept)
    }
  }
}

/** The process setting for the budget of {@link ProcessTranscriptBudget}. */
export const TRANSCRIPT_PROCESS_SETTING = 'PODIUM_TRANSCRIPT_PROCESS_BYTES'
const MIB = 1024 * 1024

/**
 * The bytes of transcript every workspace of this process may retain together: an eighth of the
 * machine's memory, at least 256 MiB and at most 4 GiB, unless the setting says otherwise. Counted
 * as the rows' JSON, a few times smaller than what they take in memory. A malformed value fails
 * the start, naming the setting.
 */
export function resolveTranscriptProcessBytes(
  env: Readonly<Record<string, string | undefined>>,
  machineBytes: number = totalmem(),
): number {
  const raw = env[TRANSCRIPT_PROCESS_SETTING]
  if (raw !== undefined && raw.trim() !== '') {
    const value = Number(raw.trim())
    if (!Number.isSafeInteger(value) || value < WORKSPACE_TRANSCRIPT_BYTES)
      throw new Error(
        `${TRANSCRIPT_PROCESS_SETTING} must be a whole number of bytes, at least ${WORKSPACE_TRANSCRIPT_BYTES}, got ${JSON.stringify(raw)}`,
      )
    return value
  }
  return Math.min(4096 * MIB, Math.max(256 * MIB, Math.floor(machineBytes / 8)))
}

let processBudget: ProcessTranscriptBudget | undefined

/** The process's budget: the one configured at start, else one sized from the environment. */
export function processTranscriptBudget(): ProcessTranscriptBudget {
  processBudget ??= new ProcessTranscriptBudget(resolveTranscriptProcessBytes(process.env))
  return processBudget
}

/** Install the process's budget. Called once by the server at start, before any workspace loads. */
export function configureProcessTranscriptBudget(next: ProcessTranscriptBudget): void {
  processBudget = next
}
