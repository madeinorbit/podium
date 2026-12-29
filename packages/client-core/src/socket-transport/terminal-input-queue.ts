import type { SessionId } from '@podium/model'
import type { TerminalInputReceipt, TerminalInputResultMessage } from '@podium/protocol'
import { randomUUID } from '../id'

interface Input {
  readonly sessionId: SessionId
  data: string
  readonly input: TerminalInputReceipt
  sentAt?: number
}

// Even at three UTF-8 bytes per code unit this fits the 1 MiB base64 field.
// Larger pastes keep their own frame. Control keys (especially the server's
// exact-match interrupt) and bracketed pastes keep their boundaries too.
const MAX_BATCH_UNITS = 64 * 1024
const plainText = /^[^\p{Cc}\p{Cs}]+$/u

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
    let size = data.length
    let head: Input | undefined
    let tail: Input | undefined
    for (const entry of this.pending) {
      size += entry.data.length
      if (entry.sessionId !== sessionId) continue
      head ??= entry
      tail = entry
    }
    if (this.pending.length >= 1000 || size > 1024 * 1024) {
      this.ports.refused(sessionId)
      return
    }
    // Only the head can have reached the daemon, even when a reconnect has
    // cleared sentAt. Keep its bytes fixed for retries and batch text behind it.
    if (
      tail &&
      tail !== head &&
      tail.data.length + data.length <= MAX_BATCH_UNITS &&
      plainText.test(tail.data) &&
      plainText.test(data)
    ) {
      tail.data += data
    } else {
      this.pending.push({ sessionId, data, input: { stream: this.stream, seq: ++this.sequence } })
    }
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
