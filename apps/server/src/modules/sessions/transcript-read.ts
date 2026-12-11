/**
 * A SESSION'S TRANSCRIPT, READ FROM ITS MACHINE OR FROM THE LAKE (POD-8163).
 *
 * One read for the chat view (`sessions.transcriptRead`), the read toolkit (`sessions.read`,
 * `sessions.recap`), the answer synthesis and delivery, and the credential switch's tail. It
 * reads the session's row, never a resident session, and asks the session's machine the
 * `transcript.read` machine query: over this process's link where it holds one, through the
 * link holder otherwise (POD-8030). Any process serves it; nothing of it waits in memory past
 * the kind's time limit.
 *
 * Where the page comes from, in order (POD-4783, docs/spec/search-v1.md §2.2):
 * 1. a session whose lake holds an archived predecessor file: the lake, because only it can
 *    answer a cursor across the whole chain;
 * 2. the machine, when it holds a link: its native file is fresher than the mirror;
 * 3. the lake, when the machine is offline, refuses, or answers an empty page.
 * A machine without a link marks the page `offline` with its name, so an empty page does not
 * read as "done" (POD-4808).
 */
import {
  AgentKind,
  type MachineId,
  type ResumeRef,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type QueryParsedRequest } from '@podium/protocol'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import { MachineQueryRefused, type MachineQueryService } from '../machine-queries'
import { defineQueryKind, type ForMachineContext } from '../machine-queries/kinds'
import type { LakeReadSession, MemoryLake, MemoryReader } from '../memory/service'
import { DEPLOYMENT, perf } from '../perf/registry'
import { storedRuntimeTranscript } from './runtime-transcript'
import { mergeLatestTranscriptPage } from './transcript-merge'

/** A page of a session's transcript as the server answers it. */
export interface TranscriptSlice {
  /** The client's buffer is replaced: a retired cursor was read as a first page. */
  reset?: boolean
  items: TranscriptItem[]
  head?: string
  tail?: string
  hasMore: boolean
  /** The session's machine has no live link, so this page is the best the server could do
   *  without it (POD-4808). Present whenever the machine is offline — even when the lake
   *  served mirrored history. The name is the machine row's. */
  offline?: { machineName: string }
}

/** What a transcript read asks for. */
export interface TranscriptReadInput {
  sessionId: SessionId
  anchor?: string
  direction: 'before' | 'after'
  limit: number
}

/** Prefix of the retired runtime-history cursor namespace (POD-4783). Only this prefix check
 *  remains, so a client holding an old cursor gets a clean first page instead of an error. */
const LEGACY_RUNTIME_HISTORY_PREFIX = 'runtime-history:'

type AddressedRequest = QueryParsedRequest<typeof K.transcriptRead>

/**
 * Fill where the transcript is from the session's row: its harness, folder, resume reference
 * and the path discovery recorded. The machine asked must be the session's own.
 */
async function transcriptAddress<R extends Pick<AddressedRequest, 'sessionId'>>(
  request: R,
  { store, machineId }: ForMachineContext,
): Promise<R & Omit<AddressedRequest, 'anchor' | 'direction' | 'limit'>> {
  const session = transcriptSessionOf(await store.sessions.getSession(request.sessionId))
  if (!session || session.machineId !== machineId)
    throw new MachineQueryRefused('forbidden', 'That session is not on this machine.')
  const nativeId = session.resume?.value
  const pathHint = nativeId
    ? await store.conversations.registry.segmentPath(machineId, nativeId)
    : undefined
  return {
    ...request,
    agentKind: session.agentKind,
    cwd: session.cwd,
    ...(session.resume ? { resume: session.resume } : {}),
    ...(pathHint ? { pathHint } : {}),
  }
}

/** Where a session's transcript is, from its row; undefined for no row or a deleted one. */
export function transcriptSessionOf(
  row: SessionRow | undefined,
): (LakeReadSession & { cwd: string }) | undefined {
  if (!row || row.deletedAt) return undefined
  const agentKind = AgentKind.safeParse(row.agentKind)
  if (!agentKind.success) return undefined
  return {
    machineId: row.machineId,
    agentKind: agentKind.data,
    cwd: row.cwd,
    ...(row.resumeKind && row.resumeValue
      ? { resume: { kind: row.resumeKind, value: row.resumeValue } as ResumeRef }
      : {}),
  }
}

// Asked by server code only: the caller has checked the reader before it asks.
defineQueryKind({
  kind: K.transcriptRead,
  serverFields: ['agentKind', 'cwd', 'resume', 'pathHint'],
  forMachine: transcriptAddress,
})
defineQueryKind({
  kind: K.transcriptContext,
  serverFields: ['agentKind', 'cwd', 'resume', 'pathHint'],
  forMachine: transcriptAddress,
})

export interface SessionTranscriptsDeps {
  readonly store: Pick<SessionStore, 'sessions' | 'events' | 'machineLinks'>
  readonly queries: Pick<MachineQueryService, 'ask'>
  readonly lake: MemoryLake
  /** Whether the reader may read the session's transcript. */
  readonly canReadSession: (reader: MemoryReader, sessionId: SessionId) => Promise<boolean>
  /** The machine row's name, its id when it has none. */
  readonly machineName: (machineId: MachineId) => Promise<string>
  /**
   * Whether THIS process holds the machine's link; `undefined` where it cannot know (a process
   * without the machine role), and the `machine_links` row decides.
   */
  readonly linkedHere: (machineId: MachineId) => boolean | undefined
}

export class SessionTranscripts {
  constructor(private readonly deps: SessionTranscriptsDeps) {}

  /** Whether a machine holds a live link now: this process's own, else its row. */
  private async linked(machineId: MachineId): Promise<boolean> {
    if (this.deps.linkedHere(machineId) === true) return true
    return (await this.deps.store.machineLinks.of(machineId)) !== undefined
  }

  /** One page of the session's transcript, for a reader who may read it; else an empty page. */
  async read(input: TranscriptReadInput, reader: MemoryReader): Promise<TranscriptSlice> {
    const startedAt = performance.now()
    const recordTotal = (): void => {
      perf.record('phase', 'transcriptRead.total', performance.now() - startedAt, DEPLOYMENT)
    }
    if (!(await this.deps.canReadSession(reader, input.sessionId))) {
      recordTotal()
      return { items: [], hasMore: false }
    }
    const session = transcriptSessionOf(await this.deps.store.sessions.getSession(input.sessionId))
    if (!session) {
      recordTotal()
      return { items: [], hasMore: false }
    }
    const { machineId } = session
    const nativeId = session.resume?.value
    const hasPredecessors = nativeId
      ? await this.deps.lake.hasPredecessors(machineId, nativeId)
      : false
    let offlineName = (await this.linked(machineId))
      ? undefined
      : await this.deps.machineName(machineId)
    const withOffline = (slice: TranscriptSlice): TranscriptSlice =>
      offlineName ? { ...slice, offline: { machineName: offlineName } } : slice
    // Retired runtime-history cursors have no Store interpretation. A client holding one gets
    // a clean first page (latest window + reset) rather than an error.
    let sourceReset = false
    if (input.anchor?.startsWith(LEGACY_RUNTIME_HISTORY_PREFIX)) {
      input = { sessionId: input.sessionId, direction: 'before', limit: input.limit }
      sourceReset = true
    }
    const archivePage = async (page: TranscriptSlice): Promise<TranscriptSlice> => {
      const projected = await this.withRuntimeItems(page, input)
      return sourceReset ? { ...projected, reset: true } : projected
    }
    // Leg timing [POD-701]: transcriptRead.daemon / transcriptRead.lake record the leg that
    // served the response; transcriptRead.items carries the item count in the ms slot. The
    // `.wait` phases also record a leg that returned an empty page and lost to the other.
    let fromLake: TranscriptSlice | undefined
    let lakeMs = 0
    let lakeAttempted = false
    const readLake = async (): Promise<TranscriptSlice | undefined> => {
      lakeAttempted = true
      const tLake0 = performance.now()
      try {
        return await this.deps.lake.readWindow(session, input)
      } finally {
        lakeMs = performance.now() - tLake0
        perf.record('phase', 'transcriptRead.lake.wait', lakeMs, DEPLOYMENT)
      }
    }
    // A machine can resolve only the provider's CURRENT file. Once the lake has an immutable
    // predecessor, it is the only source that can answer an opaque cursor across the complete
    // chain, so it is read first even while the machine is online.
    if (hasPredecessors) {
      fromLake = await readLake()
      if (fromLake) {
        perf.record('phase', 'transcriptRead.lake', lakeMs, DEPLOYMENT)
        perf.record('phase', 'transcriptRead.items', fromLake.items.length, DEPLOYMENT)
        recordTotal()
        return withOffline(await archivePage(fromLake))
      }
    }
    let fromMachine: TranscriptSlice | undefined
    let machineMs: number | undefined
    // A machine with no live link cannot answer at all: straight to the lake rather than
    // stalling the chat view to learn that.
    if (!offlineName) {
      const t0 = performance.now()
      try {
        fromMachine = await this.deps.queries.ask(K.transcriptRead, machineId, {
          sessionId: input.sessionId,
          ...(input.anchor ? { anchor: input.anchor } : {}),
          direction: input.direction,
          limit: input.limit,
        })
      } catch (error) {
        if (!(error instanceof MachineQueryRefused)) throw error
        // The link went between the presence read and the ask: the page is the lake's.
        if (error.reason === 'machine-offline') offlineName = await this.deps.machineName(machineId)
      } finally {
        machineMs = performance.now() - t0
        perf.record('phase', 'transcriptRead.daemon.wait', machineMs, DEPLOYMENT)
      }
    }
    if (fromMachine && fromMachine.items.length > 0) {
      perf.record('phase', 'transcriptRead.daemon', machineMs ?? 0, DEPLOYMENT)
      perf.record('phase', 'transcriptRead.items', fromMachine.items.length, DEPLOYMENT)
      recordTotal()
      return await archivePage(fromMachine)
    }
    // An empty or refused answer (or no machine): serve from the mirrored copy.
    if (!lakeAttempted) fromLake = await readLake()
    if (fromLake) {
      perf.record('phase', 'transcriptRead.lake', lakeMs, DEPLOYMENT)
      perf.record('phase', 'transcriptRead.items', fromLake.items.length, DEPLOYMENT)
    }
    recordTotal()
    const fallback = fromLake ?? fromMachine ?? { items: [], hasMore: false }
    const projected = withOffline(await archivePage(fallback))
    if (projected !== fallback) {
      perf.record('phase', 'transcriptRead.items', projected.items.length, DEPLOYMENT)
    }
    return projected
  }

  /**
   * The driver's own items on the unanchored latest page: the stored runtime transcript is an
   * overlay there only. Anchored paging stays the provider source's and its cursor's.
   */
  private async withRuntimeItems(
    slice: TranscriptSlice,
    input: TranscriptReadInput,
  ): Promise<TranscriptSlice> {
    if (input.anchor || input.direction !== 'before') return slice
    const runtimeItems = await storedRuntimeTranscript(this.deps.store.events, input.sessionId)
    if (runtimeItems.length === 0) return slice
    const merged = mergeLatestTranscriptPage(slice.items, runtimeItems, input.limit)
    return { ...slice, items: merged.items, hasMore: slice.hasMore || merged.hasMore }
  }
}
