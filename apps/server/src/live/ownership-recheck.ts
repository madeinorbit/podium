/**
 * AFTER A STALL, WHO HOLDS WHAT I HOLD? (POD-8469; gap 3 of `holder-check.ts` for a process
 * that only reads and fans out.)
 *
 * A process whose event loop was blocked longer than the holds call time limit
 * ({@link HOLDS_CALL_TIMEOUT_MS}) may have answered nobody's `holds` call meanwhile, and another
 * process may have taken some of its workspaces over. Its writes are fenced (the owner number on
 * `sync_feed`, `store/live-holder.ts`); a workspace it only reads and fans out writes nothing to
 * be refused. So, before it handles the next frame, it re-reads the live holder and owner number
 * of EVERY workspace it holds live in ONE statement (`StoreDatabase.readLiveHolders`), and drains
 * each one it lost.
 *
 * DRIVEN BY A REAL EVENT, NEVER A TIMER (operator rule; coordinator, 2026-12-12). The measure is
 * the frame's own: the socket plane reports each frame's wall time from receipt to settle
 * (`live/gateway/ws-server.ts`, the figure POD-8104 records per workspace). A blocked loop holds every
 * frame in flight across the block, so a frame that took longer than the limit is the stall's
 * evidence. One slow for its own I/O costs one extra read, nothing more. The frames that arrive
 * while the read runs wait for it, in order; a frame of a workspace found lost is dropped, as
 * every frame of a draining workspace is (design 3.6 step 1).
 *
 * What it cannot see: a stall while no frame was in flight. The next frame of such a process is
 * handled first; any write it makes is fenced all the same.
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import { HOLDS_CALL_TIMEOUT_MS } from './holder-check'

const log = createLogger('server:ownership-recheck')

/** A workspace this process holds live, at the owner number it took it at. */
export interface HeldWorkspace {
  readonly id: WorkspaceId
  readonly epoch: number
}

export interface OwnershipRecheckOptions {
  /** This process's holder id. */
  readonly holder: string
  /** The workspaces this process holds live now. */
  held(): readonly HeldWorkspace[]
  /** One statement: the live holder and owner number of each of `ids`. */
  read(
    ids: readonly WorkspaceId[],
  ): Promise<ReadonlyMap<WorkspaceId, { holder: string | null; epoch: number }>>
  /** Another process holds `id` now: stop its frames at once and drain it. */
  lost(id: WorkspaceId): void
  /** A test's short limit; {@link HOLDS_CALL_TIMEOUT_MS} otherwise. */
  readonly limitMs?: number
}

/** One per machine process: its socket plane gates every frame on it. */
export class OwnershipRecheck {
  private due = false
  private running: Promise<void> | undefined
  private readonly limitMs: number

  constructor(private readonly options: OwnershipRecheckOptions) {
    this.limitMs = options.limitMs ?? HOLDS_CALL_TIMEOUT_MS
  }

  /** A frame took `wallMs` from receipt to settle: past the limit, the next frame re-checks. */
  noteFrame(wallMs: number): void {
    if (wallMs > this.limitMs) this.due = true
  }

  /**
   * Before a frame: `undefined` to handle it now; a promise to handle it once the re-read that
   * a stall made due has run (and drained what it found lost).
   */
  gate(): Promise<void> | undefined {
    if (this.running) return this.running
    if (!this.due) return undefined
    this.due = false
    this.running = this.recheck().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async recheck(): Promise<void> {
    const held = this.options.held()
    if (held.length === 0) return
    let rows: Awaited<ReturnType<OwnershipRecheckOptions['read']>>
    try {
      rows = await this.options.read(held.map((workspace) => workspace.id))
    } catch (err) {
      // The fence still refuses every write of a workspace lost meanwhile.
      log.warn('the ownership re-check after a stall could not read the live holders', { err })
      return
    }
    for (const { id, epoch } of held) {
      const row = rows.get(id)
      if (row !== undefined && row.holder === this.options.holder && row.epoch === epoch) continue
      log.warn('another process holds a workspace this one held live: draining it', {
        workspaceId: id,
        epoch,
        holder: row?.holder ?? null,
        rowEpoch: row?.epoch ?? null,
      })
      this.options.lost(id)
    }
  }
}
