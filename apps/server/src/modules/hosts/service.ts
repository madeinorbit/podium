import type { MachineId } from '@podium/model'
import { type HostMemoryBreakdown, MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { MachineQueryService } from '../machine-queries/service'

export type MemoryBreakdown = HostMemoryBreakdown

export type ReclaimDiskEstimateState =
  | { status: 'unknown'; recoverableBytes: null; measuredAt: null; error?: string }
  | { status: 'measuring'; recoverableBytes: null; measuredAt: null }
  | { status: 'ready'; recoverableBytes: number; measuredAt: string }

interface ReclaimDiskEstimateCacheEntry {
  fingerprint: string
  state: ReclaimDiskEstimateState
  validUntilMs: number
}

const RECLAIM_DISK_ESTIMATE_TIMEOUT_MS = MACHINE_QUERY_KINDS.hostDiskReclaimEstimate.timeoutMs
const RECLAIM_DISK_ESTIMATE_CACHE_MS = 5 * 60_000
const RECLAIM_DISK_ESTIMATE_ERROR_RETRY_MS = 30_000
export interface HostsDeps {
  queries: Pick<MachineQueryService, 'ask'>
}

/**
 * Host health a request asks for: the reclaim-disk estimate, a machine query whose answer this
 * process keeps for a few minutes (issue #13 Phase 2). The samples a daemon pushes are the
 * machine process's (`live/host-metrics.ts`, POD-8187). Which idle sessions to park is the
 * daemon's own decision since POD-7681 (`apps/daemon/src/hibernation/`).
 */
export class HostsService {
  private readonly reclaimDiskEstimateByMachine = new Map<string, ReclaimDiskEstimateCacheEntry>()
  constructor(private readonly deps: HostsDeps) {}

  /**
   * Return the cached hardlink-aware estimate immediately and start a fresh
   * daemon worker measurement when the exact all/free path sets have changed.
   * A previous set's bytes are never relabelled as the current answer.
   */
  async reclaimDiskEstimate(
    roots: string[],
    reclaimRoots: string[],
    machineId?: MachineId,
  ): Promise<ReclaimDiskEstimateState> {
    // A workspace-wide inventory has paths from several machines. Measuring it
    // requires a named machine; an implicit daemon would receive foreign paths.
    if (machineId === undefined || roots.length === 0 || reclaimRoots.length === 0) {
      return { status: 'unknown', recoverableBytes: null, measuredAt: null }
    }
    const stableRoots = [...new Set(roots)].sort()
    const stableReclaimRoots = [...new Set(reclaimRoots)].sort()
    const fingerprint = JSON.stringify([stableRoots, stableReclaimRoots])
    const key = machineId
    const cached = this.reclaimDiskEstimateByMachine.get(key)
    if (cached?.fingerprint === fingerprint && cached.validUntilMs > Date.now()) {
      return cached.state
    }

    const measuring = {
      status: 'measuring',
      recoverableBytes: null,
      measuredAt: null,
    } as const
    this.reclaimDiskEstimateByMachine.set(key, {
      fingerprint,
      state: measuring,
      validUntilMs: Date.now() + RECLAIM_DISK_ESTIMATE_TIMEOUT_MS,
    })
    void this.deps.queries
      .ask(MACHINE_QUERY_KINDS.hostDiskReclaimEstimate, machineId, {
        roots: stableRoots,
        reclaimRoots: stableReclaimRoots,
      })
      .catch(
        (
          error: unknown,
        ): import('@podium/protocol').QueryAnswer<
          typeof MACHINE_QUERY_KINDS.hostDiskReclaimEstimate
        > => ({ error: error instanceof Error ? error.message : String(error) }),
      )
      .then((result) => {
        const current = this.reclaimDiskEstimateByMachine.get(key)
        if (current?.fingerprint !== fingerprint) return
        current.state =
          result.recoverableBytes === undefined || result.measuredAt === undefined
            ? {
                status: 'unknown',
                recoverableBytes: null,
                measuredAt: null,
                ...(result.error ? { error: result.error } : {}),
              }
            : {
                status: 'ready',
                recoverableBytes: result.recoverableBytes,
                measuredAt: result.measuredAt,
              }
        current.validUntilMs =
          Date.now() +
          (current.state.status === 'ready'
            ? RECLAIM_DISK_ESTIMATE_CACHE_MS
            : RECLAIM_DISK_ESTIMATE_ERROR_RETRY_MS)
      })
    return measuring
  }
}
