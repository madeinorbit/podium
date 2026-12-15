import type { SessionId } from '@podium/model'
import type { TerminalInputReceipt, TerminalInputResultMessage } from '@podium/protocol'
import { randomUUID } from '../id'

interface Input {
  readonly sessionId: SessionId
  readonly data: string
  readonly input: TerminalInputReceipt
  sentAt?: number
}

/** Keeps bytes until the daemon confirms them. One outstanding batch per session
 * preserves ordering across retries; other sessions can progress independently. */
export class TerminalInputQueue {
  private readonly pending: Input[] = []
  private readonly stream = randomUUID()
  private sequence = 0
  private connected = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly ports: {
      ready(sessionId: SessionId): boolean
      send(input: { sessionId: SessionId; data: string; input: TerminalInputReceipt }): void
      refused(sessionId: SessionId): void
    },
  ) {}

  push(sessionId: SessionId, data: string): void {
    if (!data) return
    if (
      this.pending.length >= 1000 ||
      this.pending.reduce((n, item) => n + item.data.length, 0) + data.length > 1024 * 1024
    ) {
      this.ports.refused(sessionId)
      return
    }
    this.pending.push({ sessionId, data, input: { stream: this.stream, seq: ++this.sequence } })
    this.flush()
  }

  transport(state: 'pending' | 'ready'): void {
    this.connected = state === 'ready'
    for (const input of this.pending) delete input.sentAt
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.flush()
  }

  result(result: TerminalInputResultMessage): void {
    const index = this.pending.findIndex(
      (entry) =>
        entry.sessionId === result.sessionId &&
        entry.input.stream === result.input.stream &&
        entry.input.seq === result.input.seq,
    )
    if (index < 0) return
    if (result.outcome === 'accepted') this.pending.splice(index, 1)
    else if (result.outcome === 'rejected') this.refuse(result.sessionId)
    this.flush()
  }

  refuse(sessionId: SessionId): void {
    if (!this.pending.some((entry) => entry.sessionId === sessionId)) return
    this.clear(sessionId)
    this.ports.refused(sessionId)
  }

  clear(sessionId?: SessionId): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (sessionId === undefined || this.pending[i]?.sessionId === sessionId)
        this.pending.splice(i, 1)
    }
    if (this.pending.length === 0 && this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  flush(): void {
    if (!this.connected) return
    const seen = new Set<SessionId>()
    const now = Date.now()
    for (const entry of [...this.pending]) {
      if (!this.pending.includes(entry) || seen.has(entry.sessionId)) continue
      seen.add(entry.sessionId)
      if (
        !this.ports.ready(entry.sessionId) ||
        (entry.sentAt !== undefined && now - entry.sentAt < 1000)
      )
        continue
      entry.sentAt = now
      this.ports.send({ sessionId: entry.sessionId, data: entry.data, input: entry.input })
    }
    if (this.pending.length > 0 && this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, 250)
    }
  }
}
