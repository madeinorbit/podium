import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@podium/logger'
import type { AgentState } from '@podium/model'

const log = createLogger('daemon:agent-state')
const SETTLE_MS = 300
const SIGN_IN_MS = 3_000
const CHANGE_LIMIT = 30
const WINDOW_MS = 60_000
const FUSED_GAP_MS = 5_000

function holdMs({ state, need }: AgentState): number {
  if (state === 'idle') return SETTLE_MS
  if (state !== 'blocked') return 0
  if (need?.kind === 'auth') return SIGN_IN_MS
  return need?.summary || need?.ask || need?.interview ? 0 : SETTLE_MS
}

/** One gate per session, on the report path only. Local readers see each change immediately. */
export function createSendGate({ send, now }: { send(state: AgentState): void; now(): number }) {
  const changes: number[] = []
  let fused = false
  let sent: AgentState | undefined
  let sentAt = -Infinity
  let pending: AgentState | undefined
  let readyAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerAt = 0
  let closed = false

  function flush() {
    timer = undefined
    if (!pending) return
    sent = pending
    pending = undefined
    sentAt = now()
    send(sent)
  }

  function offer(state: AgentState) {
    if (closed || isDeepStrictEqual(pending ?? sent, state)) return
    const at = now()

    // Count distinct inputs, including those held back. Only the last 30 times are needed
    // to decide whether this change crosses the rolling one-minute limit.
    const oldest = changes.length === CHANGE_LIMIT ? changes.shift() : undefined
    changes.push(at)
    const overLimit = oldest !== undefined && at - oldest < WINDOW_MS
    if (overLimit && !fused) {
      log.error(
        'Agent state changed more than 30 times in a minute. Limiting reports to one every 5 seconds.',
      )
    }
    fused = overLimit

    if (pending && isDeepStrictEqual(state, sent)) {
      clearTimeout(timer)
      timer = undefined
      pending = undefined
      return
    }

    // Replacing content during the same wait keeps its original deadline. A completed
    // request drops its wait immediately. The fuse and the content wait run together.
    const hold = holdMs(state)
    if (!pending || pending.state !== state.state || holdMs(pending) !== hold) readyAt = at + hold
    pending = state
    const due = fused ? Math.max(readyAt, sentAt + FUSED_GAP_MS) : readyAt
    if (timer !== undefined && timerAt === due && due > at) return
    clearTimeout(timer)
    if (due <= at) {
      flush()
    } else {
      timerAt = due
      timer = setTimeout(flush, due - at)
    }
  }

  function close() {
    closed = true
    clearTimeout(timer)
    flush()
  }

  return { offer, close }
}
