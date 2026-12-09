/**
 * THE LINK HOLDER'S ROWS OF `machine_links` (POD-8030; design POD-8009 section 5.1).
 *
 * A process whose pipe listens writes the machine's row when a daemon attaches here (insert or
 * replace: the latest attach anywhere wins) and deletes it when this process's link ends and no
 * other link of this process replaced it, only where `holder` is its own id. At a clean stop it
 * deletes every row it holds. Nothing renews a row: a steady link writes nothing, and there is
 * no timer. A stale row (its process died) is found by the asker when used (`service.ts`).
 *
 * The writes of one machine go one after another, so a detach right after an attach cannot
 * delete the row before the attach wrote it. A failed write is logged; the asker copes with a
 * missing row (`machine-offline`) or a stale one (`link-lost`, or `{ held: false }`).
 */
import { createLogger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type { MachineLinksRepository } from '../../store/machine-links'

const log = createLogger('server:machine-links')

export interface LinkRowsDeps {
  readonly links: Pick<MachineLinksRepository, 'hold' | 'release' | 'releaseAll'>
  /** This process's random id. */
  readonly holder: string
  /** Where other processes reach this one's pipe; `undefined` while it does not listen. */
  readonly address: () => string | undefined
  /** Does this process hold a link to the machine now? */
  readonly linked: (machineId: MachineId) => boolean
  readonly now?: () => number
}

export class LinkRows {
  private readonly writes = new Map<MachineId, Promise<void>>()
  private readonly now: () => number
  private stopped = false

  constructor(private readonly deps: LinkRowsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** A daemon attached here: this process holds the machine's link. */
  attached(machineId: MachineId): void {
    const address = this.deps.address()
    if (address === undefined || this.stopped) return
    this.queue(machineId, async () => {
      // A detach queued meanwhile runs after this and deletes what it wrote.
      await this.deps.links.hold(machineId, this.deps.holder, address, this.now())
    })
  }

  /** A link of this process ended. The row goes only when no other link here replaced it. */
  ended(machineId: MachineId): void {
    if (this.deps.address() === undefined || this.stopped) return
    this.queue(machineId, async () => {
      if (this.deps.linked(machineId)) return
      await this.deps.links.release(machineId, this.deps.holder)
    })
  }

  /** A clean stop: no row is written from now on, and every row this process holds is deleted. */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    await Promise.allSettled([...this.writes.values()])
    if (this.deps.address() === undefined) return
    try {
      await this.deps.links.releaseAll(this.deps.holder)
    } catch (err) {
      log.warn('could not delete the machine link rows of this process', { err })
    }
  }

  /** Writes in flight, for tests. */
  get pending(): number {
    return this.writes.size
  }

  private queue(machineId: MachineId, write: () => Promise<void>): void {
    const previous = this.writes.get(machineId) ?? Promise.resolve()
    const next = previous
      .then(write)
      .catch((err: unknown) => log.warn('could not write a machine link row', { machineId, err }))
      .finally(() => {
        if (this.writes.get(machineId) === next) this.writes.delete(machineId)
      })
    this.writes.set(machineId, next)
  }
}
