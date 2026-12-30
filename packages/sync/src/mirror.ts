import { createLogger } from '@podium/logger'
import { type MachineId, machineScopedKey } from '@podium/model'
import {
  type LakeSegment,
  LakeWriteConflict,
  type LakeWriter,
  type PartedLake,
} from './lake-parted'

/** Node-only half of this package; same namespace convention as `sync:ledger`. */
const log = createLogger('sync:mirror')

/** The conversation-segment surface MirrorService needs — narrow on purpose so
 *  this package depends on neither apps/server's full ConversationsRepository
 *  nor SessionStore (packages must not import apps/*). apps/server's
 *  ConversationsRepository (store/conversations.ts) satisfies this structurally
 *  — it's passed straight through at the call site. */
export interface MirrorStore {
  segmentsToMirror(
    machineId: MachineId,
  ): Promise<{ nativeId: string; path: string; mirroredBytes: number }[]>
  segmentsToMirrorDirty(
    machineId: MachineId,
  ): Promise<{ nativeId: string; path: string; mirroredBytes: number }[]>
  setReportedBytes(machineId: MachineId, nativeId: string, bytes: number): void | Promise<void>
  mirrorCursor(machineId: MachineId, nativeId: string): number | Promise<number>
  /**
   * Compare-and-set the mirrored cursor (POD-6963 design 2.3, the fleet fence):
   * write `bytes` only while the cursor still equals `expected`. False when
   * another writer moved it first; the caller re-reads and starts over.
   */
  setMirrorCursor(
    machineId: MachineId,
    nativeId: string,
    expected: number,
    bytes: number,
    at: string,
  ): boolean | Promise<boolean>
  activeIncarnation(
    machineId: MachineId,
    nativeId: string,
  ):
    | { sequence: number; device: string; inode: string }
    | undefined
    | Promise<{ sequence: number; device: string; inode: string } | undefined>
  startIncarnation(
    machineId: MachineId,
    nativeId: string,
    identity: { device: string; inode: string },
    at: string,
  ): void | Promise<void>
  /**
   * Retire the observed active incarnation `from` and start the next one at a
   * clean cursor. False when `from` is no longer active (another writer rotated
   * first); the caller re-reads and continues on the new incarnation.
   */
  rotateIncarnation(
    machineId: MachineId,
    nativeId: string,
    from: { sequence: number; device: string; inode: string },
    identity: { device: string; inode: string },
    archivedBytes: number,
    at: string,
  ): boolean | Promise<boolean>
}

/** One ranged read answered by the daemon (the `transcript.mirror-read` machine query). */
export interface MirrorReadResult {
  data: string // base64
  fileSize: number
  eof: boolean
  device?: string
  inode?: string
  error?: string
}

/** Execution and pacing knobs (docs/spec/transcript-mirror.md §2.3 "Pacing"). Defaults are the
 *  production posture; tests inject 0-delay / huge-budget to stay fast. */
export interface MirrorServiceOptions {
  /** Run an unawaited drain outside the enqueue caller's database scope. The
   *  server supplies its root runner so a drain never inherits a transaction
   *  or post-commit lease that queueing is about to release. */
  runAtRoot?: (run: () => Promise<void>) => Promise<void>
  /** Pause after every chunk write so the event loop breathes (unref'd setTimeout). */
  chunkDelayMs?: number
  /** Max bytes copied per machine per drain pass; leftover work waits for the next
   *  scan/attach trigger and resumes from the persisted cursors. */
  passBudgetBytes?: number
  /** Fires after each chunk write + cursor advance — the transcript indexer's feed
   *  (docs/spec/search-v1.md §2.3). MirrorService itself stays indexing-free. */
  onBytes?: (machineId: MachineId, nativeId: string) => void | Promise<void>
  /** Fires when a rewrite (source shrank) truncated the lake copy — the indexed
   *  content for the segment is invalid and must be dropped before the re-mirror. */
  onTruncate?: (machineId: MachineId, nativeId: string) => void | Promise<void>
  /** Fires when the same native id resolves to a different file identity. The
   *  predecessor incarnation has already been retired and the current cursor
   *  reset; consumers must reset current-incarnation state without treating the
   *  predecessor bytes as invalid. */
  onIncarnation?: (machineId: MachineId, nativeId: string) => void | Promise<void>
}

/**
 * The error of a read refused because mirroring was turned off while work waited (POD-9520): the
 * machine's queue is dropped, its cursors stay, and the next sweep goes on from them.
 */
export const MIRRORING_OFF = 'mirroring-off'

/** Lost races in one pass after which the mirror leaves a segment to the other writer. */
const MAX_RESTARTS = 4

/**
 * Transcript lake mirror (docs/spec/transcript-mirror.md): server-driven ranged
 * pulls of native transcript files into the parted lake ({@link PartedLake}),
 * byte-verbatim, resumable via the per-segment `mirrored_bytes` cursor.
 *
 * Fleet fence (POD-6963 design 2.3): part writes are conditional and the cursor
 * advance is a compare-and-set, so two processes mirroring the same segment
 * cannot interleave bytes. A writer that loses either race re-reads the cursor
 * and starts the segment over.
 *
 * Scheduling posture (spec invariant 4): one in-flight read per machine, bounded
 * chunks, work enqueued from scans/attach — transcripts are cold data and must
 * never compete with the PTY path.
 *
 * Pacing (incident amendment, spec §2.3): an inter-chunk delay plus a per-pass
 * byte budget keep a big-lake bootstrap from pumping chunks back-to-back — the
 * 2026-07 deploy did exactly that on daemon attach, pegged the server CPU, and
 * the systemd watchdog SIGABRT'd it into a crash loop. Bootstrap now spreads
 * over many scan/attach triggers by design.
 */
export class MirrorService {
  /** Per-machine FIFO of segments awaiting a pull. */
  private readonly queues = new Map<MachineId, { nativeId: string; path: string }[]>()
  /** Machines with a drain loop running (single-flight per machine). */
  private readonly active = new Set<MachineId>()
  /** Segment keys queued or in flight — direct duplicates are no-ops; a fresh
   *  sweep observation may additionally arm one trailing pass. */
  private readonly queued = new Set<string>()
  /** Segment keys currently inside {@link mirrorOne}. A dirty sweep that sees
   *  one has observed new source state after this pass was selected. */
  private readonly inFlight = new Set<string>()
  /** In-flight segments that owe one coalesced trailing pass. Keep the latest
   *  path with the signal and queue it directly: reported-size state records
   *  dirtiness, but is not itself a work queue. */
  private readonly retriggered = new Map<string, { nativeId: string; path: string }>()
  /** Segment keys in error backoff until the mapped epoch-ms. */
  private readonly backoffUntil = new Map<string, number>()
  /**
   * Reversible write fence used while the server takes a transfer snapshot.
   * Unlike {@link stopped}, pausing preserves queues and dedup state so an abort
   * can resume every deferred segment from its persisted cursor.
   */
  private paused = false
  /** Pause callers waiting for every per-machine drain to reach the fence. */
  private readonly pauseWaiters = new Set<() => void>()
  /**
   * Set by {@link dispose}. Everything this service does after a chunk is async
   * and PACED, so at shutdown there is essentially always a drain mid-flight —
   * and its owner's store is closed the moment it returns. Without this flag the
   * loop went on to write backoff state and `console.warn` against a closed
   * SQLite handle up to a full read timeout AFTER the process reported a clean
   * stop (POD-1390; the same family as POD-1101's late index callback).
   */
  private stopped = false

  static readonly CHUNK_BYTES = 256 * 1024
  /** Breather after each chunk write — bounds mirror duty cycle to roughly
   *  chunk-cost/(chunk-cost+25ms), keeping the loop responsive (sd_notify pings,
   *  daemon replies) even during a cold-lake bootstrap. */
  static readonly CHUNK_DELAY_MS = 25
  /** Per drain pass per machine. At 25ms/chunk a 16 MB pass takes ~2s of paced
   *  work; a multi-GB lake bootstraps over minutes-to-hours of ~15s scan ticks —
   *  fine, transcripts are cold data (spec invariant 4). */
  static readonly PASS_BUDGET_BYTES = 16 * 1024 * 1024
  private static readonly ERROR_BACKOFF_MS = 5 * 60_000

  private readonly chunkDelayMs: number
  private readonly passBudgetBytes: number
  private readonly runAtRoot: (run: () => Promise<void>) => Promise<void>
  private readonly onBytes: (machineId: MachineId, nativeId: string) => void | Promise<void>
  private readonly onTruncate: (machineId: MachineId, nativeId: string) => void | Promise<void>
  private readonly onIncarnation: (machineId: MachineId, nativeId: string) => void | Promise<void>

  constructor(
    private readonly store: MirrorStore,
    readonly lake: PartedLake,
    private readonly read: (
      machineId: MachineId,
      req: { path: string; offset: number; maxBytes: number },
    ) => Promise<MirrorReadResult>,
    private readonly now: () => number = Date.now,
    options: MirrorServiceOptions = {},
  ) {
    this.chunkDelayMs = options.chunkDelayMs ?? MirrorService.CHUNK_DELAY_MS
    this.passBudgetBytes = options.passBudgetBytes ?? MirrorService.PASS_BUDGET_BYTES
    this.runAtRoot = options.runAtRoot ?? ((run) => run())
    this.onBytes = options.onBytes ?? (() => {})
    this.onTruncate = options.onTruncate ?? (() => {})
    this.onIncarnation = options.onIncarnation ?? (() => {})
  }

  /** Enqueue every path-known segment of a machine — the FULL sweep. Kept as the
   *  manual-reconcile / test seam; the scan/attach triggers use {@link enqueueDirty}
   *  instead (spec §2.3 "Dirty-driven"): a full sweep of a caught-up fleet still
   *  costs one daemon eof-check round trip PER SEGMENT (~1,150 reads ≈ 2s wall on
   *  the hot control channel per attach), which is exactly the regression the
   *  dirty set eliminates. */
  async enqueueMachine(machineId: MachineId): Promise<void> {
    for (const seg of await this.store.segmentsToMirror(machineId)) {
      await this.enqueueForSweep(machineId, seg.nativeId, seg.path)
    }
  }

  /** Enqueue ONLY the machine's dirty segments: daemon-reported size ≠ mirrored
   *  cursor, plus never-reported (NULL) rows which stay dirty until one pull
   *  records their observed size (upgrade path — the fleet converges, then a
   *  caught-up machine enqueues NOTHING and issues ZERO mirror reads). */
  async enqueueDirty(machineId: MachineId): Promise<void> {
    for (const seg of await this.store.segmentsToMirrorDirty(machineId)) {
      await this.enqueueForSweep(machineId, seg.nativeId, seg.path)
    }
  }

  async enqueue(machineId: MachineId, nativeId: string, path: string): Promise<void> {
    await this.enqueueSegment(machineId, nativeId, path, false)
  }

  /** Sweep triggers carry a fresh source observation. If its segment is already
   *  being read, preserve that observation as one trailing pass; plain direct
   *  enqueues retain their strict duplicate-suppression contract. */
  private async enqueueForSweep(
    machineId: MachineId,
    nativeId: string,
    path: string,
  ): Promise<void> {
    await this.enqueueSegment(machineId, nativeId, path, true)
  }

  private async enqueueSegment(
    machineId: MachineId,
    nativeId: string,
    path: string,
    retriggerInFlight: boolean,
  ): Promise<void> {
    const key = machineScopedKey(machineId, nativeId)
    if (this.queued.has(key)) {
      if (retriggerInFlight && this.inFlight.has(key)) {
        this.retriggered.set(key, { nativeId, path })
      }
      return
    }
    const backoff = this.backoffUntil.get(key)
    if (backoff !== undefined) {
      if (backoff > this.now()) return
      this.backoffUntil.delete(key) // expired — drop the entry (bounded map)
    }
    this.queued.add(key)
    let queue = this.queues.get(machineId)
    if (!queue) {
      queue = []
      this.queues.set(machineId, queue)
    }
    queue.push({ nativeId, path })
    // Enqueue acknowledges queued work; pause/settled own drain completion.
    if (!this.paused) this.startDrain(machineId)
  }

  /**
   * Fence lake mutation and wait for every active per-machine drain to stop.
   *
   * A drain already inside a filesystem write is allowed to finish that write
   * and persist its matching cursor before it exits. A drain waiting on a
   * daemon read discards that response without writing and puts the segment
   * back at the head of its queue. New enqueue/dirty triggers keep accumulating
   * while paused; {@link resume} restarts them all from persisted cursors.
   */
  async pause(): Promise<void> {
    if (this.stopped) return
    this.paused = true
    if (this.active.size === 0) return
    await new Promise<void>((resolve) => this.pauseWaiters.add(resolve))
  }

  /** Lift a reversible pause and restart every preserved machine queue. */
  async resume(): Promise<void> {
    if (this.stopped || !this.paused) return
    this.paused = false
    for (const [machineId, queue] of this.queues) {
      if (queue.length > 0) this.startDrain(machineId)
    }
  }

  /**
   * Stop for good: no further pulls are enqueued, the in-flight drain returns at
   * its next checkpoint, and nothing after this point touches the store or the
   * console. Idempotent, synchronous, and deliberately NOT awaited — the owner
   * calls it while the store is still open, and an already-issued ranged read
   * may still be outstanding against a daemon that will never answer.
   */
  dispose(): void {
    this.stopped = true
    for (const machineId of [...this.queues.keys()]) this.dropQueue(machineId)
  }

  /** Resolves when the machine's queue is idle — a test/shutdown seam, not API. */
  async settled(machineId: MachineId): Promise<void> {
    while (this.active.has(machineId)) await new Promise((r) => setTimeout(r, 5))
  }

  private startDrain(machineId: MachineId): void {
    // Queueing can be awaited by a post-commit follow-up; this paced loop
    // outlives it and must acquire its own database admission.
    void this.runAtRoot(() => this.drain(machineId)).catch((err) =>
      this.reportDrainFailure(machineId, err),
    )
  }

  private reportDrainFailure(machineId: MachineId, err: unknown): void {
    if (this.stopped) return
    log.warn('mirror drain failed', { machineId, err })
  }

  private async drain(machineId: MachineId): Promise<void> {
    if (this.stopped || this.paused || this.active.has(machineId)) return
    this.active.add(machineId)
    try {
      // Per-pass byte budget (incident amendment): one drain pass copies at most
      // this many bytes, then stops and DROPS the rest of the queue (queued-state
      // cleared). Cursors are persisted per chunk, so the next scan/attach trigger
      // re-enqueues and resumes exactly where this pass stopped.
      const pass = { remainingBytes: this.passBudgetBytes }
      for (;;) {
        if (this.stopped) return
        if (this.paused) return
        if (pass.remainingBytes <= 0) {
          this.dropQueue(machineId)
          return
        }
        const item = this.queues.get(machineId)?.shift()
        if (!item) return
        const key = machineScopedKey(machineId, item.nativeId)
        let preserveQueued = false
        let completed = false
        this.inFlight.add(key)
        try {
          const mirrorCompleted = await this.mirrorOne(machineId, item.nativeId, item.path, pass)
          if (!mirrorCompleted) {
            // Pause won while this item was in flight. It stays deduplicated and
            // returns to the FRONT so resume retries it before later segments.
            preserveQueued = true
            this.queues.get(machineId)?.unshift(item)
            return
          }
          completed = true
        } catch (err) {
          // Disposed while this pull was outstanding: the store is closing or
          // closed, so neither branch below may run. The failure is an artifact
          // of the shutdown, not news — reporting it is exactly the noise that
          // makes a clean stop indistinguishable from a broken one.
          if (this.stopped) return
          if (err instanceof Error && err.message === MIRRORING_OFF) {
            this.dropQueue(machineId)
          } else if (err instanceof Error && err.message === 'denied') {
            // The daemon can't serve this path anymore — the native file was
            // DELETED (the exact scenario the lake is the backup for). Nothing
            // will ever be pullable again and no scan will refresh its size, so
            // without this it would retry every backoff window forever. Mark it
            // converged; if the file ever reappears, the scan reports a fresh
            // size and it turns dirty again.
            await this.store.setReportedBytes(
              machineId,
              item.nativeId,
              await this.store.mirrorCursor(machineId, item.nativeId),
            )
            log.info('source gone — the lake copy is now the only copy', {
              machineId,
              nativeId: item.nativeId,
            })
          } else {
            // Unreadable/timeout: back off this segment, cursor untouched — the
            // next scan/attach after the window retries from where we stopped.
            this.backoffUntil.set(key, this.now() + MirrorService.ERROR_BACKOFF_MS)
            log.warn('mirror failed — backing this segment off, cursor untouched', {
              machineId,
              nativeId: item.nativeId,
              err,
            })
          }
        } finally {
          this.inFlight.delete(key)
          const retriggered = this.retriggered.get(key)
          this.retriggered.delete(key)
          if (!preserveQueued && completed && retriggered && !this.stopped) {
            // A scan observed this segment dirty while the current pass still
            // owned its queue marker. Do not query dirtiness again: run once more
            // from the persisted cursor and let file identity arbitrate the
            // source using the latest observed path.
            preserveQueued = true
            this.queues.get(machineId)?.push(retriggered)
          }
          if (!preserveQueued) this.queued.delete(key)
        }
        // A retrigger is a new sweep pass. If the old pass spent its budget,
        // leave the coalesced item queued and restart it with a fresh budget
        // after this drain releases the per-machine single-flight marker.
        if (preserveQueued && completed && pass.remainingBytes <= 0) return
      }
    } finally {
      const restart = !this.stopped && !this.paused && (this.queues.get(machineId)?.length ?? 0) > 0
      this.active.delete(machineId)
      if (this.active.size === 0) {
        for (const resolve of this.pauseWaiters) resolve()
        this.pauseWaiters.clear()
      }
      if (restart) this.startDrain(machineId)
    }
  }

  /** Budget exhausted: clear the machine's remaining queue AND its queued-state,
   *  so the next trigger can re-enqueue everything that was deferred. */
  private dropQueue(machineId: MachineId): void {
    const queue = this.queues.get(machineId)
    if (!queue) return
    for (const item of queue) this.queued.delete(machineScopedKey(machineId, item.nativeId))
    queue.length = 0
  }

  /**
   * Pull one segment from its persisted cursor to eof (or the pass budget).
   * False when a pause won mid-flight. A lost race (a refused part write, a
   * lost cursor compare-and-set or a lost rotation) re-reads the cursor and
   * starts over. After a few losses in one pass another writer is evidently
   * mirroring the segment, so this pass ends and leaves it to that writer; the
   * next scan re-enqueues it if it is still dirty.
   */
  private async mirrorOne(
    machineId: MachineId,
    nativeId: string,
    path: string,
    pass: { remainingBytes: number },
  ): Promise<boolean> {
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.mirrorPass(machineId, nativeId, path, pass)
      if (outcome !== 'restart') return outcome
      if (this.stopped) return true
      if (attempt >= MAX_RESTARTS) {
        log.info('another writer is mirroring this segment — leaving it to that writer', {
          machineId,
          nativeId,
        })
        return true
      }
    }
  }

  private async mirrorPass(
    machineId: MachineId,
    nativeId: string,
    path: string,
    pass: { remainingBytes: number },
  ): Promise<boolean | 'restart'> {
    let cursor = await this.store.mirrorCursor(machineId, nativeId)
    let segment = this.segmentOf(
      machineId,
      nativeId,
      await this.store.activeIncarnation(machineId, nativeId),
    )
    // Ops-event guard: if the lake holds FEWER bytes than the cursor (lake
    // wiped or partially restored while the DB kept its cursors, or a crash
    // lost the open part's last non-durable rewrite), fall back to what is
    // actually stored and re-pull from there; the re-pull is byte-identical.
    let writer = await this.lake.openWriter(segment, cursor)
    if (this.stopped) return true
    if (this.paused) return false
    if (writer.storedSize < cursor) {
      if (!(await this.advance(machineId, nativeId, cursor, writer.storedSize))) return 'restart'
      cursor = writer.storedSize
    }
    try {
      for (;;) {
        if (this.paused) return false
        const res = await this.read(machineId, {
          path,
          offset: cursor,
          maxBytes: MirrorService.CHUNK_BYTES,
        })
        // Every line below writes to the store; disposal can have closed it while
        // this read was outstanding. Bail before the write, not after it throws.
        if (this.stopped) return true
        // The ranged read itself is harmless to the snapshot. If the fence went
        // up while it was outstanding, preserve the item and never turn its reply
        // into a lake write.
        if (this.paused) return false
        if (res.error) throw new Error(res.error)
        const identity =
          res.device !== undefined && res.inode !== undefined
            ? { device: res.device, inode: res.inode }
            : undefined
        const active = identity
          ? await this.store.activeIncarnation(machineId, nativeId)
          : undefined
        // Another writer rotated since this pass read the incarnation: its
        // cursor and parts belong to the old one, so neither a rotation nor a
        // shrink may act on them. Start over on the incarnation now active.
        if (active && active.sequence !== segment.incarnation) return 'restart'
        if (identity && !active) {
          // Rolling-upgrade adoption: the lake and its cursor predate
          // file-identity replies. Attach identity without disturbing either;
          // the adopted row is sequence 1, which is where these bytes already
          // live, so no key changes.
          await this.store.startIncarnation(machineId, nativeId, identity, this.nowIso())
          const adopted = await this.store.activeIncarnation(machineId, nativeId)
          if (adopted && adopted.sequence !== segment.incarnation) return 'restart'
        } else if (
          identity &&
          active &&
          (active.device !== identity.device || active.inode !== identity.inode)
        ) {
          // A replacement file is a NEW immutable transcript segment, even when
          // the provider reused the same native session id. The predecessor's
          // parts already sit under its own sequence: rotating only retires the
          // row with its readable byte count and starts the next sequence at a
          // clean cursor. No rewrite hook, because the predecessor remains
          // valid history.
          const predecessor = this.segmentOf(machineId, nativeId, active)
          const archivedBytes = await this.lake.readableSize(predecessor, cursor)
          const rotated = await this.store.rotateIncarnation(
            machineId,
            nativeId,
            active,
            identity,
            archivedBytes,
            this.nowIso(),
          )
          // Another writer rotated first: continue on the incarnation it started.
          if (!rotated) return 'restart'
          await this.onIncarnation(machineId, nativeId)
          segment = this.segmentOf(
            machineId,
            nativeId,
            await this.store.activeIncarnation(machineId, nativeId),
          )
          cursor = await this.store.mirrorCursor(machineId, nativeId)
          writer = await this.lake.openWriter(segment, cursor)
          if (writer.storedSize < cursor) return 'restart'
          continue
        }
        if (res.fileSize < cursor) {
          // The native file SHRANK — it was rewritten, not appended. Verbatim-mirror
          // correctness: drop our copy and re-pull from zero (spec §2.3). Everything
          // indexed off the old copy is invalid too — signal BEFORE the re-pull so
          // the reindex starts from a clean slate as chunks arrive. Every part
          // goes, durably, before the cursor resets (design 2.3, "Shrink").
          // A cursor that moved means another writer is on this segment and
          // this pass's view is stale; deleting on it would destroy their bytes.
          if ((await this.store.mirrorCursor(machineId, nativeId)) !== cursor) return 'restart'
          await this.onTruncate(machineId, nativeId)
          await this.lake.clear(segment, cursor)
          // Disposal may close the store while the delete is outstanding. The
          // lake can be repaired from its persisted cursor on the next start;
          // touching the closed store here cannot be repaired.
          if (this.stopped) return true
          if (!(await this.advance(machineId, nativeId, cursor, 0))) return 'restart'
          cursor = 0
          writer = await this.lake.openWriter(segment, 0)
          if (this.paused) return false
          continue
        }
        const bytes = Buffer.from(res.data, 'base64')
        if (bytes.length > 0) {
          // Lake write BEFORE cursor advance (spec invariant 2): a crash between the
          // two re-pulls this chunk and rewrites it byte-identically at the cursor.
          await this.writeChunk(writer, bytes)
          // dispose() is synchronous and the owner closes the store immediately
          // afterwards. A write already awaiting the store may finish, but it
          // must not advance cursors or notify the indexer after that boundary.
          if (this.stopped) return true
          const next = cursor + bytes.length
          if (!(await this.advance(machineId, nativeId, cursor, next))) return 'restart'
          cursor = next
          await this.onBytes(machineId, nativeId)
          pass.remainingBytes -= bytes.length
          // A pause may have arrived while the write was awaiting the store.
          // Cursor and lake are consistent now; stop before another read/write.
          if (this.paused) return false
          // Inter-chunk breather (incident amendment): never pump chunks
          // back-to-back — the 2026-07 bootstrap starved the event loop doing so.
          if (this.chunkDelayMs > 0) {
            await this.sleep(this.chunkDelayMs)
            if (this.paused) return false
          }
        } else if (!res.eof) {
          throw new Error('empty non-eof mirror chunk') // defensive: avoid a spin
        }
        if (res.eof) {
          // Fully caught up: the cursor IS the file size we just observed — record
          // it as the reported size so the dirty set drops this segment. This is
          // what quiets NULL-reported rows (pre-upgrade / size-less providers), and
          // it is FRESHER than the scan's stat (a grow that raced the scan report is
          // covered: we mirrored to the real eof). A later grow re-dirties via the
          // next scan's sizeBytes.
          // A dirty sweep may have persisted a newer source size while this older
          // read was still in flight. Its trailing pass owns convergence; do not
          // erase that observation with this response's stale EOF size.
          if (!this.retriggered.has(machineScopedKey(machineId, nativeId))) {
            await this.store.setReportedBytes(machineId, nativeId, cursor)
          }
          return true
        }
        // Budget hit mid-file: cursor persisted, next pass resumes. This is normal
        // pass completion rather than a pause, so the next scan may re-enqueue it.
        if (pass.remainingBytes <= 0) return true
      }
    } catch (error) {
      // Another writer changed a part under this one (design 2.3, the fleet
      // fence): nothing this writer put is counted, so start over.
      if (error instanceof LakeWriteConflict && !this.stopped) return 'restart'
      throw error
    }
  }

  /** The lake address of a segment's active incarnation: its row's sequence, or 1 with no row. */
  private segmentOf(
    machineId: MachineId,
    nativeId: string,
    active: { sequence: number } | undefined,
  ): LakeSegment {
    return { machineId, nativeId, incarnation: active?.sequence ?? 1 }
  }

  /** The cursor compare-and-set; false when another writer moved it first. */
  private async advance(
    machineId: MachineId,
    nativeId: string,
    expected: number,
    bytes: number,
  ): Promise<boolean> {
    return await this.store.setMirrorCursor(machineId, nativeId, expected, bytes, this.nowIso())
  }

  /** One chunk into the lake at the writer's position. A seam for the pause tests. */
  private async writeChunk(writer: LakeWriter, bytes: Uint8Array): Promise<void> {
    await writer.append(bytes)
  }

  /** Unref'd sleep — pacing must never hold the process open at shutdown. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }
}
