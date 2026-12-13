/** The production daemon sender, with a small report outbox owned by this simulated daemon. */
import {
  type ControlMessage,
  MACHINE_REPORT_KINDS,
  type MachineReportsSavedMessage,
} from '@podium/protocol/daemon'
import type {
  DeclaredReportKind,
  MachineReportStore,
  NumberedReport,
} from '../../../../daemon/src/db'
import { MachineReportSender } from '../../../../daemon/src/machine-reports/sender'
import type { ReportLink } from '../machine-reports'

type Item = { kind: string; body?: unknown }

export class HarnessReportSender {
  private epoch = 0
  private issued = 0
  private confirmed = 0
  private link: ReportLink | undefined
  private readonly pending = new Map<number, NumberedReport>()
  private readonly current = new Map<string, Item>()
  private readonly listeners = new Set<(kind: string) => void>()
  private readonly waiters = new Set<{
    through: number
    resolve(saved: MachineReportsSavedMessage): void
  }>()
  private readonly kinds = new Map<string, DeclaredReportKind>(
    Object.values(MACHINE_REPORT_KINDS).map((spec) => [
      spec.kind,
      { spec, form: spec.form, minGapMs: 0 },
    ]),
  )
  private readonly sender: MachineReportSender

  constructor(databaseId: string) {
    // This is the simulated daemon's outbox, not a server table cache. Paged sources and
    // per-observer gaps are not simulated; transport admission/replay use the real sender.
    const store = {
      reports: {
        onStored: (listener: (kind: string) => void) => {
          this.listeners.add(listener)
          return () => this.listeners.delete(listener)
        },
      } as unknown as MachineReportStore['reports'],
      declared: () => this.kinds,
      position: () => ({ epoch: this.epoch, issued: this.issued, confirmed: this.confirmed }),
      pending: (limit: number) =>
        [...this.pending.values()].sort((a, b) => a.seq - b.seq).slice(0, limit),
      waiting: () => ({
        count: this.pending.size,
        oldestAt: this.pending.size
          ? Math.min(...[...this.pending.values()].map((row) => row.enqueuedAt))
          : undefined,
      }),
      resume: (epoch: number, through: number, serverKinds: readonly string[]) => {
        const newEpoch = epoch !== this.epoch
        this.epoch = epoch
        if (newEpoch) this.confirmed = 0
        const removed = this.saved(through)
        let reReported = 0
        if (newEpoch) {
          for (const item of this.current.values()) {
            if (!serverKinds.includes(item.kind)) continue
            this.enqueue(item)
            reReported++
          }
        }
        return { newEpoch, removed, reReported }
      },
      saved: (epoch: number, through: number) =>
        epoch === this.epoch ? this.saved(through) : undefined,
      restatePaged: async () => {},
      stopRestating: () => {},
      drop: (seq: number) => {
        const row = this.pending.get(seq)
        this.pending.delete(seq)
        return row
      },
      renumber: (seq: number) => {
        const row = this.pending.get(seq)
        if (!row) return undefined
        this.pending.delete(seq)
        const next = ++this.issued
        this.pending.set(next, { ...row, seq: next })
        return next
      },
    } satisfies Pick<
      MachineReportStore,
      | 'reports'
      | 'declared'
      | 'position'
      | 'pending'
      | 'waiting'
      | 'resume'
      | 'saved'
      | 'restatePaged'
      | 'stopRestating'
      | 'drop'
      | 'renumber'
    >
    this.sender = new MachineReportSender({
      // The sender consumes only the Pick checked above; the real store's declaration
      // methods and database handle belong to the native-store side of the policy test.
      store: store as unknown as MachineReportStore,
      databaseId,
      send: (message) => this.link?.send(message),
      linked: () => this.link !== undefined,
    })
  }

  private valueKey(item: Item): string | undefined {
    if (this.kinds.get(item.kind)?.form !== 'value') return undefined
    const sessionId = (item.body as { sessionId?: string } | undefined)?.sessionId
    if (sessionId) return `${item.kind}:${sessionId}`
    if (item.kind === 'machineInventory' || item.kind === 'machineHarnessDescriptors')
      return `${item.kind}:machine`
    throw new Error(`the harness needs an explicit value key for ${item.kind}`)
  }

  private enqueue(item: Item): number {
    const valueKey = this.valueKey(item)
    if (valueKey) {
      this.current.set(valueKey, item)
      for (const [seq, row] of this.pending) if (row.valueKey === valueKey) this.pending.delete(seq)
    }
    const seq = ++this.issued
    this.pending.set(seq, {
      seq,
      deliveryId: `harness-report-${seq}`,
      type: item.kind,
      body: JSON.stringify(item.body),
      enqueuedAt: Date.now(),
      ...(valueKey ? { valueKey } : {}),
    })
    for (const listener of this.listeners) listener(item.kind)
    return seq
  }

  private saved(through: number): NumberedReport[] {
    const removed = [...this.pending.values()].filter((row) => row.seq <= through)
    for (const row of removed) this.pending.delete(row.seq)
    this.confirmed = Math.max(this.confirmed, through)
    return removed
  }

  private wait(through: number): Promise<MachineReportsSavedMessage> {
    if (this.confirmed >= through)
      return Promise.resolve({
        type: 'machineReportsSaved',
        epoch: this.epoch,
        through: this.confirmed,
        refused: [],
      })
    return new Promise((resolve) => this.waiters.add({ through, resolve }))
  }

  async attach(
    link: ReportLink,
  ): Promise<Extract<ControlMessage, { type: 'machineReportsResume' }>> {
    this.link = link
    this.sender.linkUp()
    return await link.waitFor(
      (frame): frame is Extract<ControlMessage, { type: 'machineReportsResume' }> =>
        frame.type === 'machineReportsResume',
    )
  }

  receive(frame: ControlMessage): void {
    if (frame.type === 'machineReportsResume') this.sender.onResume(frame)
    else if (frame.type === 'machineReportsSaved') this.sender.onSaved(frame)
    else return
    for (const waiter of this.waiters)
      if (this.confirmed >= waiter.through) {
        this.waiters.delete(waiter)
        waiter.resolve({
          type: 'machineReportsSaved',
          epoch: this.epoch,
          through: this.confirmed,
          refused:
            frame.type === 'machineReportsSaved'
              ? frame.refused.filter((item) => item.seq <= waiter.through)
              : [],
        })
      }
  }

  linkDown(): void {
    this.link = undefined
    this.sender.linkDown()
  }

  close(): void {
    this.linkDown()
    this.sender.close()
  }

  save(items: readonly Item[]): { through: number } {
    for (const item of items) this.enqueue(item)
    return { through: this.issued }
  }

  async send(items: readonly Item[]): Promise<MachineReportsSavedMessage> {
    return await this.wait(this.save(items).through)
  }

  async flush(): Promise<MachineReportsSavedMessage | undefined> {
    return this.pending.size ? await this.wait(this.issued) : undefined
  }

  get waiting(): number {
    return this.pending.size
  }
}
