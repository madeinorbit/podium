/** The machine samples its logins with the link up or down (ADR 15 D2, D4, D6). */
import { scanQuotaHistory } from '@podium/harness/inventory'
import { createLogger } from '@podium/logger'
import type { QuotaHistorySampleWire } from '@podium/protocol'
import { MACHINE_QUOTA_MIN_GAP_MS, MACHINE_REPORT_KINDS } from '@podium/protocol/daemon'
import { type DaemonDatabase, type DaemonReportKinds, readDaemonMeta, writeDaemonMeta } from './db'
import { type HarnessManagementContext, resolveManagementAccount } from './harness-management'

const log = createLogger('daemon:quota')
export const QUOTA_SAMPLE_BOOT_DELAY_MS = 30_000
export const QUOTA_IDLE_INTERVAL_MS = 15 * 60_000
export const QUOTA_WORKING_INTERVAL_MS = MACHINE_QUOTA_MIN_GAP_MS
const HISTORY_MARK = 'quota_history_reported'
const HISTORY_RETENTION_MS = 90 * 24 * 60 * 60_000

/** Split at UTF-8 byte boundaries of whole samples, in observation order. */
export function quotaHistoryChunks(samples: QuotaHistorySampleWire[]): QuotaHistorySampleWire[][] {
  const limit = MACHINE_REPORT_KINDS.machineQuotaHistory.maxBytes
  const chunks: QuotaHistorySampleWire[][] = []
  let chunk: QuotaHistorySampleWire[] = []
  let bytes = Buffer.byteLength('{"samples":[]}')
  for (const sample of [...samples].sort((a, b) => a.atMs - b.atMs)) {
    const size = Buffer.byteLength(JSON.stringify(sample))
    if (size + Buffer.byteLength('{"samples":[]}') > limit)
      throw new Error('A quota history sample exceeds the report size limit')
    if (bytes + size + (chunk.length ? 1 : 0) > limit) {
      chunks.push(chunk)
      chunk = []
      bytes = Buffer.byteLength('{"samples":[]}')
    }
    bytes += size + (chunk.length ? 1 : 0)
    chunk.push(sample)
  }
  if (chunk.length) chunks.push(chunk)
  return chunks
}

export interface QuotaReportingDeps {
  readonly db: DaemonDatabase
  readonly reading: DaemonReportKinds['machineQuota']
  readonly history: DaemonReportKinds['machineQuotaHistory']
  readonly context: HarnessManagementContext
  readonly hasLogin: () => boolean
  readonly working: () => boolean
  readonly scanHistory?: () => Promise<QuotaHistorySampleWire[]>
  readonly now?: () => number
}

export class MachineQuotaReporting {
  private timer: ReturnType<typeof setTimeout> | undefined
  private historyTimer: ReturnType<typeof setTimeout> | undefined
  private pending: Promise<boolean> | undefined
  private stopped = false
  private lastSample = 0
  private readonly now: () => number

  constructor(private readonly deps: QuotaReportingDeps) {
    this.now = deps.now ?? Date.now
  }

  /** A refresh waits for a new observation to be saved, not for its delivery. */
  sample(): Promise<boolean> {
    if (this.stopped || !this.deps.hasLogin()) return Promise.resolve(false)
    if (this.pending) return this.pending
    const pending = (async () => {
      const ctx = this.deps.context
      // Force the underlying memo to await this fetch; a stale memo is not a new sample.
      const [agents, homes] = await Promise.all([
        ctx.quotaFetcher.getAgentQuota(true),
        ctx.homeQuota?.(true) ?? Promise.resolve([]),
      ])
      if (this.stopped) return false
      this.lastSample = this.now()
      return (
        this.deps.reading.set({
          agents: [...agents, ...homes],
          sampledAt: new Date(this.now()).toISOString(),
        }) !== undefined
      )
    })().finally(() => {
      if (this.pending === pending) this.pending = undefined
    })
    this.pending = pending
    return pending
  }

  /** The completion mark and all history chunks commit together, once per daemon database. */
  async reportHistory(): Promise<void> {
    if (this.stopped || readDaemonMeta(this.deps.db, HISTORY_MARK) !== undefined) return
    const samples = await (this.deps.scanHistory?.() ?? this.scanHistory())
    if (this.stopped) return
    const chunks = quotaHistoryChunks(samples)
    this.deps.db.transaction(() => {
      if (readDaemonMeta(this.deps.db, HISTORY_MARK) !== undefined) return
      for (const chunk of chunks) this.deps.history.report({ samples: chunk })
      writeDaemonMeta(this.deps.db, HISTORY_MARK, '1', this.now())
    })
  }

  private async scanHistory(): Promise<QuotaHistorySampleWire[]> {
    const ctx = this.deps.context
    const account = await resolveManagementAccount(ctx)
    return account
      ? await scanQuotaHistory({
          sinceMs: this.now() - HISTORY_RETENTION_MS,
          machineId: ctx.machineId,
          homeDir: account.home,
          env: account.machineEnv,
          ...(account.ownLoginHomes ? { homeDirs: account.ownLoginHomes } : {}),
        })
      : []
  }

  start(): void {
    const tick = async () => {
      this.timer = undefined
      if (this.stopped) return
      try {
        if (
          this.lastSample === 0 ||
          this.deps.working() ||
          this.now() - this.lastSample >= QUOTA_IDLE_INTERVAL_MS
        )
          await this.sample()
      } catch (err) {
        log.warn('quota sample failed', { err })
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => void tick(), QUOTA_WORKING_INTERVAL_MS)
        this.timer.unref?.()
      }
    }
    this.timer = setTimeout(() => void tick(), QUOTA_SAMPLE_BOOT_DELAY_MS)
    this.timer.unref?.()
    this.historyTimer = setTimeout(() => {
      this.historyTimer = undefined
      void this.reportHistory().catch((err) => log.warn('quota history scan failed', { err }))
    }, 0)
    this.historyTimer.unref?.()
  }

  close(): void {
    this.stopped = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    if (this.historyTimer !== undefined) clearTimeout(this.historyTimer)
  }
}
