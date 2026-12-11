import type { BlobStore } from '@podium/blob-store'
import {
  type ChainEntry,
  fileChainSource,
  fileIdFor,
  readIndexWindow,
  type TranscriptRecordMapper,
} from '@podium/harness/store'
import type { AgentKind, MachineId, ResumeRef, TranscriptItem, WorkspaceId } from '@podium/model'
import { MirrorService, PartedLake } from '@podium/sync'
import type { ConversationsRepository } from '../../store/conversations'
import { type DaemonRequestPort, daemonRequestKind } from '../daemon-request'
import { TranscriptIndexer } from './transcript-indexer'

const READ_TIMEOUT_MS = 10_000

interface MirrorReadReply {
  data: string
  fileSize: number
  eof: boolean
  device?: string
  inode?: string
  error?: string
}

/** What an abandoned (disposed) ranged read resolves to. The mirror turns any
 *  `error` into a throw, and its own disposed flag then swallows it silently. */
const DISPOSED_READ: MirrorReadReply = { data: '', fileSize: 0, eof: false, error: 'disposed' }

/** The mirror's ranged-read request family (POD-318). One prefix, one result
 *  type, one registry — see `modules/daemon-request.ts`. */
const MIRROR_READ = daemonRequestKind<{
  data: string
  fileSize: number
  eof: boolean
  device?: string
  inode?: string
  error?: string
}>('mr')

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

export interface LakeReadSession {
  machineId: MachineId
  agentKind: AgentKind
  resume?: ResumeRef | undefined
}

export interface TranscriptLakeDeps {
  store: ConversationsRepository
  now(): number
  /**
   * The ONE daemon-RPC correlator (POD-318), taken as the broker's own exported
   * port rather than re-declared here.
   *
   * This used to be a structural COPY of a six-argument `daemonRequest` function
   * type — the same port written out again in `hosts/service.ts` and implemented
   * a third time in `machines/rpc.ts` (inventory §6.5 rule 1). The copy is also
   * what forced the pending map below to exist: a function type that hands back
   * a resolver can only work if the caller owns the registry. Depending on the
   * port instead puts the registry, the timeout AND the answering-machine check
   * (POD-1175) in the broker, and leaves this owner with just the read.
   */
  daemonRequest: DaemonRequestPort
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

/**
 * Transcript lake + byte-verbatim mirror. MirrorService's watchdog pacing is
 * consumed unchanged; this owner only supplies its repositories and hooks.
 */
export class TranscriptLake {
  private readonly mirror?: MirrorService
  private readonly lake?: PartedLake
  private readonly indexer?: TranscriptIndexer
  /** Resolvers for ranged reads still outstanding against a daemon. */
  private readonly outstandingReads = new Set<(result: MirrorReadReply) => void>()
  private stopped = false

  constructor(
    private readonly deps: TranscriptLakeDeps,
    options: { transcriptLake?: TranscriptLakeStorage } = {},
  ) {
    if (!options.transcriptLake) return
    const lake =
      options.transcriptLake.lake ??
      new PartedLake(options.transcriptLake.blobs, options.transcriptLake.workspaceId)
    this.lake = lake
    const indexer = new TranscriptIndexer({
      mirror: deps.store.mirror,
      index: deps.store.transcriptIndex,
      readItems: async (machineId, nativeId, from, to, windowBytes) =>
        await this.readIndexItems(machineId, nativeId, from, to, windowBytes),
    })
    this.indexer = indexer
    this.mirror = new MirrorService(
      deps.store.mirror,
      lake,
      async (machineId, request) => await this.read(machineId, request),
      deps.now,
      {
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
   * omit. A ranged read sits in the daemon-request broker until its 10s timeout;
   * at shutdown the daemon has already detached, so nothing will ever answer it.
   * Left alone, the mirror's drain woke ten seconds after a "clean" stop, tried
   * to write backoff state to a closed SQLite handle and logged the failure —
   * the process had reported success and then complained about itself
   * afterwards (POD-1390). Resolving them here collapses that window to zero;
   * the broker's own timer is unref'd, so its later expiry costs nothing.
   */
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    this.mirror?.dispose()
    this.indexer?.dispose()
    for (const abandon of [...this.outstandingReads]) abandon(DISPOSED_READ)
    this.outstandingReads.clear()
  }

  /** Ranged reads still waiting on a daemon — a shutdown/test seam in the same
   *  spirit as MirrorService.settled(), not API. A clean stop drives this to
   *  zero synchronously; left running, each entry lingers for the full read
   *  timeout with a store write queued behind it. */
  get pendingReads(): number {
    return this.outstandingReads.size
  }

  /** {@link pendingReads} as a call, for the memory service that reaches this lake by a port. */
  pendingReadCount(): number {
    return this.pendingReads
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
    if (!this.mirror) return
    await this.mirror.enqueueDirty(machineId)
    await this.indexer?.backfillMachine(machineId)
  }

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
    if (!this.mirror || !lake || !nativeId) return undefined
    const { machineId } = session
    const liveCursor = async () => await this.deps.store.mirror.mirrorCursor(machineId, nativeId)
    const incarnations = await this.deps.store.mirror.incarnations(machineId, nativeId)
    // One source per incarnation, oldest first: an archived incarnation is
    // bounded by its recorded byte count, the active one by the live cursor. A
    // segment mirrored before file identities existed has no row; its bytes
    // are sequence 1 (design 2.3, "Keys").
    const chain: ChainEntry[] =
      incarnations.length > 0
        ? incarnations
            .filter((incarnation) => incarnation.mirroredBytes > 0)
            .map((incarnation) => ({
              source: lake.source(
                { machineId, nativeId, incarnation: incarnation.sequence },
                incarnation.active ? liveCursor : () => incarnation.mirroredBytes,
              ),
              fileId: fileIdFor(nativeId, incarnation.active ? undefined : incarnation.sequence),
            }))
        : (await liveCursor()) > 0
          ? [
              {
                source: lake.source({ machineId, nativeId, incarnation: 1 }, liveCursor),
                fileId: fileIdFor(nativeId),
              },
            ]
          : []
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
    if (!this.mirror || !lake) return undefined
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

  private async read(
    machineId: MachineId,
    request: { path: string; offset: number; maxBytes: number },
  ): Promise<MirrorReadReply> {
    if (this.stopped) return await Promise.resolve(DISPOSED_READ)
    // Wrapped rather than returned bare so `dispose()` can settle it: the broker
    // holds the only other handle on this promise and has no cancel.
    return new Promise<MirrorReadReply>((resolve) => {
      let settled = false
      const settle = (result: MirrorReadReply): void => {
        if (settled) return
        settled = true
        this.outstandingReads.delete(settle)
        resolve(result)
      }
      this.outstandingReads.add(settle)
      void this.requestRead(machineId, request).then(settle)
    })
  }

  private async requestRead(
    machineId: MachineId,
    request: { path: string; offset: number; maxBytes: number },
  ): Promise<MirrorReadReply> {
    return await this.deps.daemonRequest.request({
      kind: MIRROR_READ,
      timeoutMs: READ_TIMEOUT_MS,
      onTimeout: () => ({ data: '', fileSize: 0, eof: false, error: 'timeout' }),
      build: (requestId) => ({
        type: 'transcriptMirrorRead',
        requestId,
        path: request.path,
        offset: request.offset,
        maxBytes: request.maxBytes,
      }),
      machineId,
    })
  }

  /** The daemon's transcriptMirrorResult reply, settled through the one
   *  correlator. `machineId` is who ANSWERED: the broker drops a reply from a
   *  machine other than the one this ranged read was sent to (POD-1175). */
  onMirrorResult(
    machineId: MachineId,
    message: {
      requestId: string
      data: string
      fileSize: number
      eof: boolean
      device?: string
      inode?: string
      error?: string
    },
  ): void {
    this.deps.daemonRequest.settle(MIRROR_READ, message.requestId, machineId, {
      data: message.data,
      fileSize: message.fileSize,
      eof: message.eof,
      ...(message.device === undefined ? {} : { device: message.device }),
      ...(message.inode === undefined ? {} : { inode: message.inode }),
      ...(message.error === undefined ? {} : { error: message.error }),
    })
  }
}
