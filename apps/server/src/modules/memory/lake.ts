import type { BlobStore } from '@podium/blob-store'
import {
  type ChainEntry,
  fileChainSource,
  fileIdFor,
  type ReadBackWindow,
  readChainNewestFirst,
  readIndexWindow,
  type TranscriptRecordMapper,
} from '@podium/harness/store'
import type { AgentKind, MachineId, ResumeRef, TranscriptItem, WorkspaceId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { MIRRORING_OFF, MirrorService, PartedLake } from '@podium/sync'
import { runAtRoot } from '../../publication-scope'
import type { ConversationsRepository } from '../../store/conversations'
import { MachineQueryRefused, type MachineQueryService } from '../machine-queries'
import { defineQueryKind } from '../machine-queries/kinds'
import { TranscriptIndexer } from './transcript-indexer'

// Only the mirror asks it, as server code, with a path from recorded discovery evidence.
defineQueryKind({ kind: K.transcriptMirrorRead })

interface MirrorReadReply {
  data: string
  fileSize: number
  eof: boolean
  device?: string
  inode?: string
  error?: string
}

/** What an abandoned (disposed) ranged read resolves to. The mirror turns any
 *  `error` into a throw, and its own disposed flag then swallows it silently. A refused
 *  read has the same shape with the refusal's reason as its `error`. */
const DISPOSED_READ: MirrorReadReply = { data: '', fileSize: 0, eof: false, error: 'disposed' }

/**
 * Where the lake keeps its parts: the workspace's blob store and its id
 * (POD-6963 design 2.3). The id makes every lake source's cache identity
 * unique across workspaces that share a process.
 */
export interface TranscriptLakeStorage {
  blobs: BlobStore
  workspaceId: WorkspaceId
  /** Self-hosted upgrades read legacy sources and fence writers during conversion. */
  lake?: PartedLake
}

/** A session's mirrored copy, read once through ({@link TranscriptLakeReads.readNewestFirst}). */
export interface LakeCopy {
  /** The bytes that are stored, of all its incarnations: less than mirrored when parts are gone. */
  readonly storedBytes: number
  /** An incarnation before the newest lost bytes: its items would leave a hole before the next. */
  readonly holed: boolean
  /** Its items, a window at a time, the newest window first. */
  readonly windows: AsyncGenerator<ReadBackWindow>
}

export interface LakeReadSession {
  machineId: MachineId
  agentKind: AgentKind
  resume?: ResumeRef | undefined
}

/** The rows the lake's reads ask for: one segment's cursor and incarnations, and its path. */
export interface TranscriptLakeRows {
  readonly mirror: Pick<
    ConversationsRepository['mirror'],
    'activeIncarnation' | 'incarnations' | 'mirrorCursor'
  >
  readonly registry: Pick<ConversationsRepository['registry'], 'segmentPath'>
}

/** What the lake's reads need: its rows and the harness grammars. */
export interface TranscriptLakeReadDeps {
  store: TranscriptLakeRows
  /**
   * Resolve a session's adapter grammar parse function by harness kind — the
   * Store's grammar parameter for lake reads (POD-4471). Injected so the lake
   * imports parsing ONLY from `@podium/harness/store`: the declaration lookup
   * stays at the composition root, the record→items conversion happens inside
   * the Store's file-chain reader. SQLite-backed harnesses resolve to undefined
   * (no JSONL mapper); see readWindow.
   */
  parseForAgentKind(agentKind: AgentKind): TranscriptRecordMapper | undefined
  /**
   * Find the live session a mirrored segment resumes into, by native id.
   * Feeds the search indexer its per-segment window reads: lake bytes are
   * harness-native, and the indexer must read each segment with its own
   * harness's grammar rather than assuming one. A segment with no live session
   * resolves to undefined and is skipped until one appears (a restart retries
   * everything once, like every other backfill gap here).
   */
  findSessionByNativeId(
    machineId: MachineId,
    nativeId: string,
  ): Promise<{ agentKind: AgentKind } | undefined>
}

export interface TranscriptLakeDeps extends TranscriptLakeReadDeps {
  store: ConversationsRepository
  now(): number
  /**
   * How the mirror asks a machine for a byte range: the `transcript.mirror-read` machine
   * query (POD-8163), over this process's link or through its link holder. A refusal is a
   * read with an `error`, which the mirror backs off on.
   */
  queries: Pick<MachineQueryService, 'ask'>
  /** Whether transcripts may be copied now: the person's switch, read at each sweep and at each
   *  range, so turning it off stops the mirror at once (POD-9520). Absent: always. */
  mirrors?: () => Promise<boolean>
}

/**
 * THE LAKE'S READS (POD-8163): the mirrored copy of a session's transcript, read from the
 * lake's rows and parts in any process. No loop, no daemon link: an api process serves a
 * transcript from it when the machine is offline, as the machine process does.
 */
export class TranscriptLakeReads {
  constructor(
    private readonly deps: TranscriptLakeReadDeps,
    /** Absent under `transcriptLake: 'off'`: nothing is mirrored, so nothing is read. */
    private readonly lake: PartedLake | undefined,
  ) {}

  async pathHint(
    machineId: MachineId,
    nativeId: string,
  ): Promise<{ pathHint: string } | undefined> {
    const path = await this.deps.store.registry.segmentPath(machineId, nativeId)
    return path ? { pathHint: path } : undefined
  }

  async hasPredecessors(machineId: MachineId, nativeId: string): Promise<boolean> {
    return (await this.deps.store.mirror.incarnations(machineId, nativeId)).some(
      (incarnation) => !incarnation.active && incarnation.mirroredBytes > 0,
    )
  }

  async readWindow(
    session: LakeReadSession,
    input: { anchor?: string; direction: 'before' | 'after'; limit: number },
  ): Promise<
    { items: TranscriptItem[]; head?: string; tail?: string; hasMore: boolean } | undefined
  > {
    const nativeId = session.resume?.value
    const lake = this.lake
    if (!lake || !nativeId) return undefined
    const chain = await this.chainOf(lake, session.machineId, nativeId)
    if (chain.length === 0) return undefined
    // The Store's grammar parameter, injected at the composition root: the lake
    // parses every harness through the same file-chain reader the live path
    // uses, never a harness's records directly. SQLite-backed sessions (opencode
    // today) resolve to undefined — HOST-ONLY until their database is mirrored
    // (open point): the lake serves them live off the machine while it is
    // reachable, and does not fake a lake copy.
    const recordToItems = this.deps.parseForAgentKind(session.agentKind)
    if (!recordToItems) return undefined
    const slice = await fileChainSource(chain, recordToItems).readSlice({
      ...(input.anchor ? { anchor: input.anchor } : {}),
      direction: input.direction,
      limit: input.limit,
      cached: true,
    })
    return slice.items.length > 0 ? slice : undefined
  }

  /**
   * EVERY ITEM OF A SESSION'S MIRRORED COPY, newest first, in bounded memory (POD-9204): the chain
   * {@link readWindow} pages, with the same grammar and the same item ids, read once through
   * (`readChainNewestFirst`). Undefined when nothing can be read: the lake is off, no byte is
   * mirrored, or the harness has no file grammar.
   */
  async readNewestFirst(
    session: LakeReadSession,
    windowBytes?: number,
  ): Promise<LakeCopy | undefined> {
    const nativeId = session.resume?.value
    if (!this.lake || !nativeId) return undefined
    const recordToItems = this.deps.parseForAgentKind(session.agentKind)
    if (!recordToItems) return undefined
    const chain = await this.chainOf(this.lake, session.machineId, nativeId)
    if (chain.length === 0) return undefined
    let storedBytes = 0
    let holed = false
    for (const [index, { source, mirroredBytes }] of chain.entries()) {
      const size = await source.size()
      storedBytes += size
      if (size < mirroredBytes && index < chain.length - 1) holed = true
    }
    return { storedBytes, holed, windows: readChainNewestFirst(chain, recordToItems, windowBytes) }
  }

  /**
   * One source per incarnation, oldest first: an archived incarnation is bounded by its recorded
   * byte count, the active one by the live cursor. A segment mirrored before file identities
   * existed has no row; its bytes are sequence 1 (design 2.3, "Keys").
   */
  private async chainOf(
    lake: PartedLake,
    machineId: MachineId,
    nativeId: string,
  ): Promise<(ChainEntry & { readonly mirroredBytes: number })[]> {
    const liveCursor = async () => await this.deps.store.mirror.mirrorCursor(machineId, nativeId)
    const incarnations = await this.deps.store.mirror.incarnations(machineId, nativeId)
    if (incarnations.length > 0)
      return incarnations
        .filter((incarnation) => incarnation.mirroredBytes > 0)
        .map((incarnation) => ({
          source: lake.source(
            { machineId, nativeId, incarnation: incarnation.sequence },
            incarnation.active ? liveCursor : () => incarnation.mirroredBytes,
          ),
          fileId: fileIdFor(nativeId, incarnation.active ? undefined : incarnation.sequence),
          mirroredBytes: incarnation.mirroredBytes,
        }))
    const mirroredBytes = await liveCursor()
    if (mirroredBytes === 0) return []
    return [
      {
        source: lake.source({ machineId, nativeId, incarnation: 1 }, liveCursor),
        fileId: fileIdFor(nativeId),
        mirroredBytes,
      },
    ]
  }

  /**
   * The search indexer's window read (this issue): cursor-stamped items for the
   * mirrored byte range `[from, to)` of one segment, through the Store's range
   * reader with the segment's own harness grammar — the same file-chain reader
   * and the same stamp `readWindow` below applies, so an indexed `itemUuid` is
   * the id the lake returns for that item. Undefined when the segment has no
   * file-chain grammar (no live session yet, an unrecognized kind, or a
   * SQLite-backed harness like opencode): the indexer skips it rather than
   * parsing with another harness's conventions. SQLite-backed sessions have no
   * mirrored chain; the lake serves them live off the machine while it is
   * reachable, and never fakes a lake copy here either.
   */
  async readIndexItems(
    machineId: MachineId,
    nativeId: string,
    from: number,
    to: number,
    windowBytes: number,
  ): Promise<{ items: TranscriptItem[]; consumed: number } | undefined> {
    const lake = this.lake
    if (!lake) return undefined
    const session = await this.deps
      .findSessionByNativeId(machineId, nativeId)
      .catch(() => undefined)
    if (!session) return undefined
    const recordToItems = this.deps.parseForAgentKind(session.agentKind)
    if (!recordToItems) return undefined
    // The indexer reads the ACTIVE incarnation; a rotation resets its cursor.
    const active = await this.deps.store.mirror.activeIncarnation(machineId, nativeId)
    return readIndexWindow(
      lake.source(
        { machineId, nativeId, incarnation: active?.sequence ?? 1 },
        async () => await this.deps.store.mirror.mirrorCursor(machineId, nativeId),
      ),
      fileIdFor(nativeId),
      recordToItems,
      from,
      to,
      windowBytes,
    )
  }
}

/**
 * Transcript lake + byte-verbatim mirror. MirrorService's watchdog pacing is
 * consumed unchanged; this owner only supplies its repositories and hooks.
 */
export class TranscriptLake {
  private readonly mirror?: MirrorService
  private readonly indexer?: TranscriptIndexer
  /** The lake's reads, which any process may make (POD-8163). */
  readonly reads: TranscriptLakeReads
  /** Resolvers for ranged reads still outstanding against a daemon. */
  private readonly outstandingReads = new Set<(result: MirrorReadReply) => void>()
  /** Cancels the ranged reads still asked of a machine when the lake stops. */
  private readonly stop = new AbortController()
  private stopped = false

  constructor(
    private readonly deps: TranscriptLakeDeps,
    options: { transcriptLake?: TranscriptLakeStorage } = {},
  ) {
    const lake = transcriptLakeParts(options.transcriptLake)
    const reads = new TranscriptLakeReads(deps, lake)
    this.reads = reads
    if (!lake) return
    const indexer = new TranscriptIndexer({
      mirror: deps.store.mirror,
      index: deps.store.transcriptIndex,
      readItems: async (machineId, nativeId, from, to, windowBytes) =>
        await reads.readIndexItems(machineId, nativeId, from, to, windowBytes),
    })
    this.indexer = indexer
    this.mirror = new MirrorService(
      deps.store.mirror,
      lake,
      async (machineId, request) => await this.read(machineId, request),
      deps.now,
      {
        runAtRoot,
        onBytes: async (machineId, nativeId) => await indexer.onBytes(machineId, nativeId),
        onTruncate: async (machineId, nativeId) => await indexer.onTruncate(machineId, nativeId),
        onIncarnation: async (machineId, nativeId) =>
          await indexer.onIncarnation(machineId, nativeId),
      },
    )
  }

  /**
   * Whether this lake actually mirrors.
   *
   * `false` is the deliberate no-op shape: a deployment that set
   * `transcriptLake: 'off'` (PDM-26), or a test that constructed the registry
   * without a lake dir. Exposed so "mirroring is off here" is a fact something
   * can assert on rather than an absence of traffic to notice.
   */
  get mirroring(): boolean {
    return this.mirror !== undefined
  }

  /**
   * Stop every paced loop this lake owns, and abandon the ranged reads it is
   * waiting on, BEFORE the store closes underneath them.
   *
   * The abandonment is the part that is easy to leave out and expensive to
   * omit. A ranged read waits on its machine query for up to its 10s limit; at
   * shutdown the daemon has already detached, so nothing will ever answer it.
   * Left alone, the mirror's drain woke ten seconds after a "clean" stop, tried
   * to write backoff state to a closed SQLite handle and logged the failure —
   * the process had reported success and then complained about itself
   * afterwards (POD-1390). Resolving them here collapses that window to zero,
   * and the queries still waiting are cancelled.
   */
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    this.mirror?.dispose()
    this.indexer?.dispose()
    for (const abandon of [...this.outstandingReads]) abandon(DISPOSED_READ)
    this.outstandingReads.clear()
    this.stop.abort()
  }

  /** Ranged reads still waiting on a daemon — a shutdown/test seam in the same
   *  spirit as MirrorService.settled(), not API. A clean stop drives this to
   *  zero synchronously; left running, each entry lingers for the full read
   *  timeout with a store write queued behind it. */
  get pendingReads(): number {
    return this.outstandingReads.size
  }

  /**
   * Fence transcript-lake writes and wait for every current mirror drain to
   * settle. Queued and newly dirtied segments remain armed for an abort path.
   */
  async pauseMirroring(): Promise<void> {
    if (this.stopped) return
    await this.mirror?.pause()
  }

  /**
   * Lift the transfer-snapshot fence and restart all mirror work accumulated
   * while paused. Safe as a no-op when mirroring is disabled or disposed.
   */
  async resumeMirroring(): Promise<void> {
    if (this.stopped) return
    await this.mirror?.resume()
  }

  async triggerSweep(machineId: MachineId): Promise<void> {
    if (this.stopped) return
    if (!this.mirror || !(await this.mirrors())) return
    await this.mirror.enqueueDirty(machineId)
    await this.indexer?.backfillMachine(machineId)
  }

  private async mirrors(): Promise<boolean> {
    return (await this.deps.mirrors?.()) ?? true
  }

  private async read(
    machineId: MachineId,
    request: { path: string; offset: number; maxBytes: number },
  ): Promise<MirrorReadReply> {
    if (this.stopped) return await Promise.resolve(DISPOSED_READ)
    // Wrapped rather than returned bare so `dispose()` can settle it at once, before the
    // cancelled query's refusal comes back.
    return new Promise<MirrorReadReply>((resolve) => {
      let settled = false
      const settle = (result: MirrorReadReply): void => {
        if (settled) return
        settled = true
        this.outstandingReads.delete(settle)
        resolve(result)
      }
      this.outstandingReads.add(settle)
      void this.requestRead(machineId, request).then(settle, (error: unknown) =>
        settle({ ...DISPOSED_READ, error: String(error) }),
      )
    })
  }

  private async requestRead(
    machineId: MachineId,
    request: { path: string; offset: number; maxBytes: number },
  ): Promise<MirrorReadReply> {
    try {
      if (!(await this.mirrors())) return { ...DISPOSED_READ, error: MIRRORING_OFF }
      return await this.deps.queries.ask(K.transcriptMirrorRead, machineId, request, {
        signal: this.stop.signal,
      })
    } catch (error) {
      // A refused read is one the mirror backs off on, its cursor untouched.
      if (error instanceof MachineQueryRefused) return { ...DISPOSED_READ, error: error.reason }
      throw error
    }
  }
}

/** The lake's parts, or none under `transcriptLake: 'off'` (PDM-26). */
export function transcriptLakeParts(
  storage: TranscriptLakeStorage | undefined,
): PartedLake | undefined {
  if (!storage) return undefined
  return storage.lake ?? new PartedLake(storage.blobs, storage.workspaceId)
}
