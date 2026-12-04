import { createLogger } from '@podium/logger'
import {
  type MachineId,
  machineScopedKey,
  splitMessageContext,
  type TranscriptItem,
} from '@podium/model'
import type { TranscriptMirrorRepository } from '../../store/conversations/mirror'
import type { TranscriptIndexRepository } from '../../store/conversations/transcript-index'

const log = createLogger('server:memory')

/** Pacing knobs, mirroring MirrorServiceOptions (transcript-mirror spec §2.3
 *  "Pacing"). Defaults are the production posture; tests inject 0-delay /
 *  small-window / small-budget knobs to stay fast and to pin the pacing. */
export interface TranscriptIndexerOptions {
  /** Pause between successive index windows / backfill segments (unref'd). */
  chunkDelayMs?: number
  /** Max lake bytes consumed per {@link TranscriptIndexer.backfillMachine} call;
   *  leftover work waits for the next scan/attach trigger and resumes from the
   *  persisted indexed_bytes cursors. */
  passBudgetBytes?: number
  /** Max bytes read + parsed per index window — bounds the synchronous JSON/FTS
   *  work a single loop turn can pin. */
  windowBytes?: number
}

/**
 * Transcript FTS indexer (docs/spec/search-v1.md §2.3): consumes MirrorService's
 *  `onBytes`/`onTruncate` hooks and turns newly-mirrored lake bytes into
 *  `transcript_fts` rows. Reads windows of `indexed_bytes..mirrored_bytes`,
 *  splits COMPLETE lines only (a partial trailing line waits for the next chunk —
 *  the cursor is a byte offset, so nothing is lost), turns each window into
 *  cursor-stamped items through the Store's range reader (the `readItems` port,
 *  supplied by the lake that owns the chain) and indexes the plain text of
 *  user/assistant messages. The indexer never touches a harness's native records
 *  directly: unparseable lines are skipped but consumed inside the Store read,
 *  and tool calls/results, system lines and meta records carry no searchable
 *  prose. Live indexing rides the mirror's own pacing: one hook call per
 *  (already-paced) chunk. Because items arrive with the Store's stamp, an indexed
 *  `itemUuid` is the same id the lake and live reads return for that item
 *  (spec §5 identity invariant).
 *
 * Backfill: segments fully mirrored BEFORE the indexer existed never get an
 * `onBytes` hook, so `backfillMachine` sweeps every segment whose lake copy is
 * ahead of its index cursor. It is paced like the mirror's bootstrap (incident
 * amendment, transcript-mirror spec §2.3): bounded read windows, an unref'd
 * inter-window delay, and a per-call byte budget — a multi-hundred-MB lake
 * backfills over many scan/attach triggers instead of starving the event loop
 * into the systemd watchdog.
 *
 * FTS5 unavailable → every call is a no-op (the store flag gates it); the search
 * service simply has no transcript source in that degraded mode.
 */
export class TranscriptIndexer {
  /** Breather between index windows / backfill segments — same posture as the
   *  mirror's inter-chunk delay, and for the same reason (watchdog compat). */
  static readonly CHUNK_DELAY_MS = 25
  /** Per backfill pass per machine. Local file reads are far cheaper than the
   *  mirror's wire pulls, but each window also pays Store decode + FTS inserts on
   *  the loop, so the budget matches the mirror's (16 MB / pass). */
  static readonly PASS_BUDGET_BYTES = 16 * 1024 * 1024
  /** Bytes read + parsed per window. */
  static readonly WINDOW_BYTES = 4 * 1024 * 1024

  /** Segment keys with an index run in flight — a second onBytes marks a rerun
   *  instead of interleaving reads over the same cursor. */
  private readonly running = new Map<string, { rerun: boolean }>()
  /** Machines with a backfill sweep in flight (single-flight per machine). */
  private readonly backfilling = new Set<string>()
  /** Per-segment `${mirrored}:${indexed}` pair at the end of the last backfill
   *  attempt. A segment whose pair hasn't moved since is SKIPPED: its unindexed
   *  gap is a permanent partial trailing line (e.g. a lake file with no trailing
   *  newline — 42 in production) that re-reading can never drain. Retried as soon
   *  as either cursor moves (mirror append completes the line, or a truncate
   *  resets both). In-memory on purpose: a restart retries everything once. */
  private readonly lastBackfillGap = new Map<string, string>()
  /**
   * Set by {@link dispose}. The index loop is paced, so a shutdown almost always
   * lands mid-window: without this the next turn resumed, appended to a SQLite
   * handle its owner had already closed, and warned about the failure after
   * the server reported a clean stop (POD-1101 / POD-1390).
   */
  private stopped = false

  private readonly chunkDelayMs: number
  private readonly passBudgetBytes: number
  private readonly windowBytes: number

  constructor(
    private readonly deps: {
      mirror: TranscriptMirrorRepository
      index: TranscriptIndexRepository
      /**
       * Stamped items for the mirrored byte range `[from, to)` of this segment
       * (this issue): the Store's range read over the lake bytes with the
       * segment's own harness grammar, supplied by the lake that owns the chain
       * — a narrow typed SUBSET (spec §4.1), never the grammar itself.
       * Undefined when the segment has no file-chain grammar (unknown harness,
       * SQLite-backed) — the window is skipped rather than parsed with another
       * harness's conventions or faked. `consumed` is the complete-lines prefix
       * length; a partial trailing line waits for the next chunk.
       */
      readItems(
        machineId: MachineId,
        nativeId: string,
        from: number,
        to: number,
        windowBytes: number,
      ): Promise<{ items: TranscriptItem[]; consumed: number } | undefined>
    },
    options: TranscriptIndexerOptions = {},
  ) {
    this.chunkDelayMs = options.chunkDelayMs ?? TranscriptIndexer.CHUNK_DELAY_MS
    this.passBudgetBytes = options.passBudgetBytes ?? TranscriptIndexer.PASS_BUDGET_BYTES
    this.windowBytes = options.windowBytes ?? TranscriptIndexer.WINDOW_BYTES
  }

  /** Mirror hook: new bytes landed in the lake for this segment. The bytes are
   *  read through the `readItems` port — the indexer never opens the lake itself. */
  async onBytes(machineId: MachineId, nativeId: string): Promise<void> {
    if (this.stopped) return
    const key = machineScopedKey(machineId, nativeId)
    const active = this.running.get(key)
    if (active) {
      active.rerun = true
      return
    }
    this.running.set(key, { rerun: false })
    void (await this.run(key, machineId, nativeId))
  }
  /** Mirror hook: the lake copy was truncated for a re-mirror — the indexed
   *  content is invalid. Synchronous, so an in-flight run's cursor check below
   *  observes the reset before it can append stale rows. */
  async onTruncate(machineId: MachineId, nativeId: string): Promise<void> {
    this.lastBackfillGap.delete(machineScopedKey(machineId, nativeId))
    await this.deps.index.drop(machineId, nativeId)
  }

  /** A new file incarnation keeps the retired lake bytes readable, but the
   *  current file starts at byte zero. FTS rows are rebuilt from the current
   *  incarnation today because the index is still keyed by native id; transcript
   *  history itself remains lossless in the lake chain. */
  async onIncarnation(machineId: MachineId, nativeId: string): Promise<void> {
    this.lastBackfillGap.delete(machineScopedKey(machineId, nativeId))
    await this.deps.index.drop(machineId, nativeId)
  }

  /**
   * Catch-up sweep (scan / daemon-attach trigger, alongside the mirror's
   * enqueueMachine): index every segment whose lake copy holds bytes the FTS
   * index hasn't consumed — lakes mirrored before this indexer deployed, and
   * whatever a budget-stopped earlier pass left behind. Cheap no-op when nothing
   * is behind; single-flight per machine.
   */
  async backfillMachine(machineId: MachineId): Promise<void> {
    if (this.stopped) return
    if (this.backfilling.has(machineId)) return
    // Unavailable for either of two reasons: this SQLite build has no FTS5, or
    // search is off for this boot (`command-palette`, PDM-25). Both mean the same
    // thing here — index nothing, and let `indexed_bytes` sit where it is so a
    // later boot with the index back on resumes from that cursor.
    if (!this.deps.index.isAvailable) return
    // Unchanged-gap skip: drop segments whose (mirrored, indexed) pair is exactly
    // where the last attempt left it — that gap is a partial trailing line the
    // indexer already proved it cannot consume (newline-less lake tail); reading
    // it again every sweep is pure waste. Either cursor moving re-qualifies it.
    const behind = (await this.deps.index.segmentsToIndex(machineId)).filter(
      (s) =>
        this.lastBackfillGap.get(machineScopedKey(machineId, s.nativeId)) !==
        `${s.mirroredBytes}:${s.indexedBytes}`,
    )
    if (behind.length === 0) return
    this.backfilling.add(machineId)
    void (await this.backfill(
      machineId,
      behind.map((s) => s.nativeId),
    ))
  }

  private async backfill(machineId: MachineId, nativeIds: string[]): Promise<void> {
    try {
      // Per-pass byte budget (mirror incident amendment): one sweep consumes at
      // most this many lake bytes, then stops. indexed_bytes persists per window,
      // so the next scan/attach trigger resumes exactly where this pass stopped.
      const pass = { remainingBytes: this.passBudgetBytes }
      for (const nativeId of nativeIds) {
        if (this.stopped) return
        if (pass.remainingBytes <= 0) return
        const key = machineScopedKey(machineId, nativeId)
        // A live onBytes run is already catching this segment up — skip it here.
        if (this.running.has(key)) continue
        const indexedBefore = await this.deps.index.indexedCursor(machineId, nativeId)
        this.running.set(key, { rerun: false })
        await this.run(key, machineId, nativeId, pass)
        // Unchanged-gap bookkeeping: a ZERO-progress attempt proves the remaining
        // gap is undrainable as-is (partial trailing line / read error) — record
        // the pair so the next sweep skips it until a cursor moves. An attempt
        // that DID progress must not record (a budget stop mid-file leaves a
        // perfectly drainable gap; the next sweep resumes it).
        if ((await this.deps.index.indexedCursor(machineId, nativeId)) === indexedBefore) {
          this.lastBackfillGap.set(
            key,
            `${await this.deps.mirror.mirrorCursor(machineId, nativeId)}:${indexedBefore}`,
          )
        } else {
          this.lastBackfillGap.delete(key)
        }
        // Breathe between segments, not just between windows within one.
        if (this.chunkDelayMs > 0) await this.sleep(this.chunkDelayMs)
      }
    } finally {
      this.backfilling.delete(machineId)
    }
  }

  /**
   * Stop for good: no new window is read, no row is appended, and nothing after
   * this point reaches the store or the console. Idempotent and synchronous —
   * the owner calls it while the store is still open.
   */
  dispose(): void {
    this.stopped = true
  }

  /** Resolves when every in-flight index run and backfill sweep has settled —
   *  a test seam, not API. */
  async settled(): Promise<void> {
    while (this.running.size > 0 || this.backfilling.size > 0) {
      await new Promise((r) => setTimeout(r, 5))
    }
  }

  /** Drive one segment to caught-up (or budget exhaustion), one bounded window
   *  per iteration with a breather in between. Owns the `running` entry. A
   *  segment whose harness is unknown (or SQLite-backed) skips the whole pass:
   *  every window resolves to undefined without consuming. */
  private async run(
    key: string,
    machineId: MachineId,
    nativeId: string,
    pass?: { remainingBytes: number },
  ): Promise<void> {
    try {
      for (;;) {
        if (this.stopped) return
        const state = this.running.get(key)
        if (!state) return
        state.rerun = false
        let consumed = 0
        try {
          consumed = await this.indexWindow(machineId, nativeId, pass !== undefined)
        } catch (err) {
          // Disposed mid-window: the store is closing or closed, so the failure
          // is an artifact of the shutdown rather than news. Reporting it is the
          // noise that makes a clean stop look like a broken one.
          if (this.stopped) return
          // Unreadable lake file / SQLite error: cursor untouched, the next
          // mirrored chunk or backfill sweep retries the same window.
          log.warn('transcript index failed', { err, nativeId })
          return
        }
        if (pass) pass.remainingBytes -= consumed
        const behind =
          (await this.deps.index.indexedCursor(machineId, nativeId)) <
          (await this.deps.mirror.mirrorCursor(machineId, nativeId))
        // consumed 0 with bytes still behind = only a partial trailing line so
        // far — nothing more to do until the mirror completes the record.
        if ((consumed === 0 || !behind) && !state.rerun) return
        if (pass && pass.remainingBytes <= 0) return // budget hit mid-file: resume next pass
        if (this.chunkDelayMs > 0) await this.sleep(this.chunkDelayMs)
      }
    } finally {
      this.running.delete(key)
    }
  }

  /** Index one bounded window from the segment's cursor; returns the bytes
   *  consumed (0 = caught up, unindexable as this harness, or only a partial
   *  trailing line remains). */
  private async indexWindow(
    machineId: MachineId,
    nativeId: string,
    pruneMissingLake: boolean,
  ): Promise<number> {
    if (!this.deps.index.isAvailable) return 0
    const from = await this.deps.index.indexedCursor(machineId, nativeId)
    const to = await this.deps.mirror.mirrorCursor(machineId, nativeId)
    if (to <= from) return 0
    let result: { items: TranscriptItem[]; consumed: number } | undefined
    try {
      result = await this.deps.readItems(machineId, nativeId, from, to, this.windowBytes)
    } catch (err) {
      // Backfill consumes durable cursor state, and that state can outlive the
      // canonical lake file (for example after a lake-dir cleanup). ENOENT is
      // therefore reconciliation, not one warning per orphan on every boot.
      // Reset only if neither cursor moved while the Store read was failing;
      // preserving reported_bytes makes the mirror dirty so it can re-pull
      // from byte zero.
      if (pruneMissingLake && isEnoent(err)) {
        await this.deps.index.resetMissingLake(machineId, nativeId, {
          mirroredBytes: to,
          indexedBytes: from,
        })
        return 0
      }
      throw err
    }
    if (!result || result.consumed <= 0) return 0
    // The read above is async; a dispose during it means the append below would
    // hit a closed handle.
    if (this.stopped) return 0
    const rows = toMessageRows(result.items)
    // Optimistic-concurrency check: an onTruncate during the (async) read above
    // reset the cursor — these rows were computed from dead content, drop them.
    // No await between this check and the append, so the check can't go stale.
    if ((await this.deps.index.indexedCursor(machineId, nativeId)) !== from) return 0
    await this.deps.index.append(machineId, nativeId, rows, from + result.consumed)
    return result.consumed
  }

  /** Unref'd sleep — pacing must never hold the process open at shutdown. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
  }
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

/** Plain-text FTS rows for the user/assistant messages among stamped Store items.
 *  Tool calls/results, system lines and meta records carry no searchable prose.
 *  Items arrive with the Store's identity stamp — the same ids the lake and live
 *  reads return — and unparseable lines were already skipped but consumed inside
 *  the Store's range read, so the byte cursor advances past them exactly once. */
function toMessageRows(
  items: TranscriptItem[],
): { content: string; itemUuid?: string; ts?: string }[] {
  const rows: { content: string; itemUuid?: string; ts?: string }[] = []
  for (const item of items) {
    if (item.role !== 'user' && item.role !== 'assistant') continue
    if (item.toolName !== undefined) continue // a tool call, not prose
    // A message context block is the server's, not the person's words
    // (POD-7777): only the message after it is searchable.
    const content = (
      item.role === 'user' ? (splitMessageContext(item.text)?.body ?? item.text) : item.text
    ).trim()
    if (!content) continue
    rows.push({
      content,
      itemUuid: item.id,
      ...(item.ts !== undefined ? { ts: item.ts } : {}),
    })
  }
  return rows
}
