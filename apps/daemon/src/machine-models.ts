import { createLogger } from '@podium/logger'
import type { MachineModelLists } from '@podium/model'
import type { MachineModelsReport } from '@podium/protocol'
import type { ReportValue } from './db'

const log = createLogger('daemon:models')
export const MODEL_PROBE_INTERVAL_MS = 24 * 60 * 60_000

export interface MachineModelsDeps {
  readonly report: Pick<ReportValue<MachineModelsReport>, 'set' | 'values'>
  readonly probe: (signal: AbortSignal) => Promise<MachineModelLists>
  readonly now?: () => number
}

/** Machine-owned model discovery: it runs even while the link is down. Only changed lists
 * enter the durable report store. Failed/omitted harnesses keep their last lists on disk. */
export class MachineModels {
  private pending: Promise<boolean> | undefined
  private inventorySeen = false
  private inventoryChanged = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly abort = new AbortController()

  constructor(private readonly deps: MachineModelsDeps) {}

  /** The first completed inventory starts discovery; later equal inventories do nothing. */
  inventoryProbed(changed: boolean): void {
    if (this.abort.signal.aborted) return
    const first = !this.inventorySeen
    this.inventorySeen = true
    if (first) this.schedule()
    if (!first && !changed) return
    if (this.pending) this.inventoryChanged = true
    else this.background()
  }

  private background(): void {
    void this.refresh().catch((err) => log.warn('model discovery failed', { err }))
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.background()
      this.schedule()
    }, MODEL_PROBE_INTERVAL_MS)
    this.timer.unref?.()
  }

  /** An explicit check shares an active probe. Its answer contains no model values. */
  refresh(): Promise<boolean> {
    this.abort.signal.throwIfAborted()
    if (this.pending) return this.pending
    const pending = this.probe().finally(() => {
      if (this.pending !== pending) return
      this.pending = undefined
      if (this.inventoryChanged && !this.abort.signal.aborted) {
        this.inventoryChanged = false
        this.background()
      }
    })
    this.pending = pending
    return pending
  }

  private async probe(): Promise<boolean> {
    const lists = await this.deps.probe(this.abort.signal)
    this.abort.signal.throwIfAborted()
    if (Object.keys(lists.byAgent).length === 0 && Object.keys(lists.byHome ?? {}).length === 0)
      return false
    const previous = this.deps.report.values()[0]
    const byHome = { ...previous?.byHome }
    for (const [home, models] of Object.entries(lists.byHome ?? {})) {
      byHome[home] = { ...byHome[home], ...models }
    }
    return (
      this.deps.report.set({
        byAgent: { ...previous?.byAgent, ...lists.byAgent },
        ...(Object.keys(byHome).length > 0 ? { byHome } : {}),
        probedAt: (this.deps.now ?? Date.now)(),
      }) !== undefined
    )
  }

  close(): void {
    this.abort.abort()
    if (this.timer) clearTimeout(this.timer)
  }
}
