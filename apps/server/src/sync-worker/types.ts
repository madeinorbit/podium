// workspace-scoped (POD-6959)
import type { WorkspaceId } from '@podium/model'
import type {
  ClientType,
  CollectionInstance,
  Principal,
  SyncBootstrapRequiredReason,
  SyncMeta,
} from '@podium/protocol'

export const SYNC_WORKER_MAX_JOBS = 2
export const SYNC_WORKER_QUEUE_DEPTH = 8
export const SYNC_CHUNK_BYTES = 64 * 1024
export const SYNC_JOB_DEADLINE_MS = 10 * 60 * 1000

export interface BootstrapJob {
  mode?: 'snapshot'
  transferId: string
  principal: Principal
  feedId: string
  epoch: string
  encoding: 'identity' | 'gzip' | 'zstd'
  /** Whose policy orders the first download (POD-7085); absent is a browser's. */
  clientType?: ClientType
  /** What the visible view asked for: the first download's second step. */
  view?: readonly CollectionInstance[]
  /** Absolute epoch milliseconds; omitted means ten minutes from admission. */
  deadlineMs?: number
  /**
   * POD-7979 — the client wire version the request stated (`syncRequestWireVersion`):
   * `syncMeta.wireVersion` carries it, since a client refuses any other. Omitted means
   * this server's own `CLIENT_WIRE_VERSION`.
   */
  wireVersion?: number
  /**
   * The workspace whose feed and records the job reads (POD-6959 design 2.7):
   * every read the worker runs for it is that workspace's. The request binding
   * must name it explicitly, including for self-hosted requests.
   */
  workspaceId: WorkspaceId
}
/** A fetch of named collection instances (`POST /sync/collections`, POD-7085). */
export interface CollectionsJob extends Omit<BootstrapJob, 'mode' | 'view'> {
  mode: 'collections'
  instances: readonly CollectionInstance[]
}
export interface DeltaJob extends Omit<BootstrapJob, 'mode' | 'view'> {
  mode: 'delta'
  from: number
  to?: number
  pageRows?: number
  /**
   * POD-7979 — the gap cutoff when the `sync-delta-gap-cutoff` switch is on, resolved by the
   * route: a range of more changes than this is refused as `gap-too-large` before any change
   * row is read. Omitted: the switch is off and every range is served.
   */
  gapCutoff?: number
  /**
   * POD-7981 — present when the `sync-delta-collapse` switch is on, resolved by the route:
   * the answer sends each changed record once, in its last state in the range, and a range
   * of more than `scanBound` changes is refused as `gap-too-large` before any change row is
   * read. The gap cutoff then does not apply: it bounds an uncollapsed replay.
   */
  collapse?: { readonly scanBound: number }
}
export type SyncJob = BootstrapJob | DeltaJob | CollectionsJob
/** Missing scope is refused before any reads, including at the worker message boundary. */
export function jobWorkspaceId(job: SyncJob): WorkspaceId {
  if (!job.workspaceId) throw new Error('sync worker requires an explicit workspace')
  return job.workspaceId
}
/** The meta line as the producer writes it: in the version the request stated (POD-7979). */
export type SyncMetaSummary = Omit<SyncMeta, 'wireVersion'> & { wireVersion: number }
export type SyncFailureReason =
  | SyncBootstrapRequiredReason
  | 'queue-full'
  | 'cancelled'
  | 'deadline'
  | 'worker-crashed'
  | 'shutdown'
  | 'row-too-large'
  | 'producer-failed'
  | 'unavailable'
export class SyncWorkerError extends Error {
  constructor(readonly reason: SyncFailureReason) {
    super(`Sync bootstrap failed: ${reason}`)
    this.name = 'SyncWorkerError'
  }
}
export type ToWorker =
  | { type: 'start'; job: SyncJob }
  | { type: 'credit'; transferId: string; n: number }
  | { type: 'cancel'; transferId: string; reason?: SyncFailureReason }
  | { type: 'stop' }
export type FromWorker =
  | { type: 'ready' }
  | { type: 'heartbeat'; progressVersion: number; jobs: number }
  | { type: 'meta'; transferId: string; meta: SyncMetaSummary }
  | { type: 'bytes'; transferId: string; chunk: ArrayBuffer }
  | { type: 'metrics'; transferId: string; metrics: BootstrapMetrics }
  | { type: 'end'; transferId: string }
  | { type: 'error'; transferId: string; reason: SyncFailureReason }

export interface BootstrapMetrics {
  transferId: string
  phases: Record<string, { ms: number; bytes: number }>
  rows: number
  refs: number
  records: number
  bytesBefore: number
  bytesAfter: number
  queueWaitMs: number
  outcome: string
  /**
   * POD-7979 — a delta's gap, `to - from` in changes of the feed (visible or not), on every
   * delta past the future-cursor check. Read from the head alone, so a refused delta has it too.
   */
  gap?: number
  /** POD-7981 — on every served or refused delta: whether its answer was collapsed. */
  collapsed?: boolean
  /** POD-7981 — a collapsed delta's names read in its first pass (every change of the range). */
  scanned?: number
  /** RSS belongs to the process; heapUsed is sampled in the worker isolate. */
  peakProcessRss: number
  heapBefore: number
  heapAfterPrefetch: number
}
