/** Feed receipts for the load driver's writes, including receipts ahead of the API answer. */
interface PendingWrite {
  readonly sentAt: number
  answeredAt: number | undefined
  /** The first arrival on each client app's feed. */
  readonly seen: Map<number, number>
  entity: string | undefined
  superseded: boolean
}

export class LoadWrites {
  private readonly pending = new Map<string, PendingWrite>()

  constructor(
    private readonly feedCount: () => number,
    private readonly sample: (fromAnswer: number, fromSend: number) => void,
  ) {}

  async track<T extends { ok: boolean }>(
    send: () => Promise<T>,
    token: string | undefined,
    entity?: string,
  ): Promise<{ answer: T; sentAt: number; answeredAt: number }> {
    const sentAt = Date.now()
    const write: PendingWrite | undefined =
      token === undefined
        ? undefined
        : { sentAt, answeredAt: undefined, seen: new Map(), entity, superseded: false }
    // The feeds can arrive even before send() returns its promise.
    if (token !== undefined && write) this.pending.set(token, write)
    let answer: T
    try {
      answer = await send()
    } catch (error) {
      if (token !== undefined) this.pending.delete(token)
      throw error
    }
    const answeredAt = Date.now()
    if (token !== undefined && write) {
      if (!answer.ok) this.pending.delete(token)
      else {
        write.answeredAt = answeredAt
        if (entity !== undefined) {
          for (const older of this.pending.values()) {
            if (older !== write && older.answeredAt !== undefined && older.entity === entity)
              older.superseded = true
          }
        }
        // Only confirmed writes contribute samples; retain each feed's actual arrival time.
        for (const at of write.seen.values()) this.record(write, at)
        if (write.seen.size >= this.feedCount()) this.pending.delete(token)
      }
    }
    return { answer, sentAt, answeredAt }
  }

  changeArrived(feed: number, change: Record<string, unknown>): void {
    if (this.pending.size === 0) return
    const text = JSON.stringify(change.value ?? null)
    for (const match of text.matchAll(/mwmark-\d{3}-[a-z]\d+x/g)) {
      const token = match[0]
      const write = this.pending.get(token)
      if (write === undefined || write.seen.has(feed)) continue
      const at = Date.now()
      write.seen.set(feed, at)
      if (write.answeredAt === undefined) continue
      this.record(write, at)
      if (write.seen.size >= this.feedCount()) this.pending.delete(token)
    }
  }

  /** A created issue's id is known only after its API answer. */
  setEntity(token: string, entity: string): void {
    const write = this.pending.get(token)
    if (write) write.entity = entity
  }

  collect(now: number): { token: string; seen: number; superseded: boolean }[] {
    const expired: { token: string; seen: number; superseded: boolean }[] = []
    for (const [token, write] of this.pending) {
      if (write.answeredAt === undefined || now - write.answeredAt < 60_000) continue
      this.pending.delete(token)
      expired.push({ token, seen: write.seen.size, superseded: write.superseded })
    }
    return expired
  }

  private record(write: PendingWrite, at: number): void {
    if (write.answeredAt === undefined) return
    this.sample(Math.max(0, at - write.answeredAt), at - write.sentAt)
  }
}
