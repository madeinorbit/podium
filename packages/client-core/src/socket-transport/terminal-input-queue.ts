import type { SessionId } from '@podium/model'
import type { TerminalInputReceipt, TerminalInputResultMessage } from '@podium/protocol'

interface Input {
  readonly sessionId: SessionId
  readonly data: string
  readonly input: TerminalInputReceipt
  sentAt?: number
  receiptSent?: boolean
}

/** Keeps bytes until the daemon confirms them. One outstanding batch per session
 * preserves ordering across retries; other sessions can progress independently. */
export class TerminalInputQueue {
  private readonly pending: Input[] = []
  private readonly stream = crypto.randomUUID()
  private sequence = 0
  private mode: 'pending' | 'legacy' | 'receipts' = 'pending'
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly ports: {
    ready(sessionId: SessionId): boolean
    send(input: { sessionId: SessionId; data: string; input?: TerminalInputReceipt }): void
    refused(sessionId: SessionId): void
  }) {}

  push(sessionId: SessionId, data: string): void {
    if (!data) return
    if (this.pending.length >= 1000 || this.pending.reduce((n, item) => n + item.data.length, 0) + data.length > 1024 * 1024) {
      this.ports.refused(sessionId)
      return
    }
    this.pending.push({ sessionId, data, input: { stream: this.stream, seq: ++this.sequence } })
    this.flush()
  }

  transport(mode: 'pending' | 'legacy' | 'receipts'): void {
    this.mode = mode
    for (const input of this.pending) delete input.sentAt
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.flush()
  }

  result(result: TerminalInputResultMessage): void {
    const index = this.pending.findIndex((entry) => entry.sessionId === result.sessionId && entry.input.stream === result.input.stream && entry.input.seq === result.input.seq)
    if (index < 0) return
    if (result.outcome === 'accepted') this.pending.splice(index, 1)
    else if (result.outcome === 'rejected') {
      this.clear(result.sessionId)
      this.ports.refused(result.sessionId)
    }
    // Retry responses wait for the same bounded timer as a lost receipt.
    this.flush()
  }

  clear(sessionId?: SessionId): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (sessionId === undefined || this.pending[i]?.sessionId === sessionId) this.pending.splice(i, 1)
    }
    if (this.pending.length === 0 && this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  flush(): void {
    if (this.mode === 'pending') return
    const seen = new Set<SessionId>()
    const now = Date.now()
    for (const entry of [...this.pending]) {
      if (!this.pending.includes(entry)) continue
      if (this.mode === 'receipts' && seen.has(entry.sessionId)) continue
      seen.add(entry.sessionId)
      if (!this.ports.ready(entry.sessionId)) continue
      // A rolling downgrade cannot prove whether an earlier write happened.
      // Surface it instead of replaying acknowledged-protocol bytes blindly.
      if (this.mode === 'legacy' && entry.receiptSent) {
        this.clear(entry.sessionId)
        this.ports.refused(entry.sessionId)
        continue
      }
      if (entry.sentAt !== undefined && now - entry.sentAt < 1000) continue
      entry.sentAt = now
      if (this.mode === 'receipts') entry.receiptSent = true
      this.ports.send({ sessionId: entry.sessionId, data: entry.data, ...(this.mode === 'receipts' ? { input: entry.input } : {}) })
      if (this.mode === 'legacy') this.pending.splice(this.pending.indexOf(entry), 1)
    }
    if (this.pending.length > 0 && this.timer === undefined) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush() }, 250)
    }
  }
}
