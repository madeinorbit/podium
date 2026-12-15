import type { SessionId } from '@podium/model'
import type { TerminalInputReceipt, TerminalInputResultMessage } from '@podium/protocol'
import { randomUUID } from '../id'

interface Input {
  readonly sessionId: SessionId
  readonly data: string
  readonly input: TerminalInputReceipt
  sentAt?: number
  receiptSent?: boolean
  attempts?: number
}

/** Keeps bytes until the daemon confirms them. One outstanding batch per session
 * preserves ordering across retries; other sessions can progress independently. */
export class TerminalInputQueue {
  private readonly pending: Input[] = []
  private readonly stream = randomUUID()
  private sequence = 0
  private readonly legacySessions = new Set<SessionId>()
  private mode: 'pending' | 'legacy' | 'receipts' = 'pending'
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly ports: {
      ready(sessionId: SessionId): boolean
      send(input: { sessionId: SessionId; data: string; input?: TerminalInputReceipt }): void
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

  transport(mode: 'pending' | 'legacy' | 'receipts'): void {
    this.mode = mode
    this.legacySessions.clear()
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
    else if (result.outcome === 'legacy' && this.pending[index]?.attempts === 1) {
      // A definite refusal of the first attempt is safe to send once to an
      // older daemon. After a retry, an earlier write could already have landed.
      this.legacySessions.add(result.sessionId)
      delete this.pending[index]?.receiptSent
      delete this.pending[index]?.sentAt
    } else if (result.outcome === 'rejected' || result.outcome === 'legacy') {
      this.clear(result.sessionId)
      this.ports.refused(result.sessionId)
    }
    // Retry responses wait for the same bounded timer as a lost receipt.
    this.flush()
  }

  refuse(sessionId: SessionId): void {
    if (!this.pending.some((entry) => entry.sessionId === sessionId)) return
    this.clear(sessionId)
    this.ports.refused(sessionId)
  }

  clear(sessionId?: SessionId): void {
    if (sessionId === undefined) this.legacySessions.clear()
    else this.legacySessions.delete(sessionId)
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
    if (this.mode === 'pending') return
    const seen = new Set<SessionId>()
    const now = Date.now()
    for (const entry of [...this.pending]) {
      if (!this.pending.includes(entry)) continue
      const reliable = this.mode === 'receipts' && !this.legacySessions.has(entry.sessionId)
      if (reliable && seen.has(entry.sessionId)) continue
      seen.add(entry.sessionId)
      if (!this.ports.ready(entry.sessionId)) continue
      // A rolling downgrade cannot prove whether an earlier write happened.
      // Surface it instead of replaying acknowledged-protocol bytes blindly.
      if (!reliable && entry.receiptSent) {
        this.clear(entry.sessionId)
        this.ports.refused(entry.sessionId)
        continue
      }
      if (entry.sentAt !== undefined && now - entry.sentAt < 1000) continue
      entry.sentAt = now
      if (reliable) {
        entry.receiptSent = true
        entry.attempts = (entry.attempts ?? 0) + 1
      }
      this.ports.send({
        sessionId: entry.sessionId,
        data: entry.data,
        ...(reliable ? { input: entry.input } : {}),
      })
      if (!reliable) this.pending.splice(this.pending.indexOf(entry), 1)
    }
    if (this.pending.length > 0 && this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, 250)
    }
  }
}
