import { asSessionId } from '@podium/model'
import { afterEach, expect, it, vi } from 'vitest'
import { TerminalInputQueue } from './terminal-input-queue'

const A = asSessionId('a')
const B = asSessionId('b')
const queues: TerminalInputQueue[] = []
afterEach(() => {
  for (const queue of queues.splice(0)) queue.clear()
  vi.useRealTimers()
})
function world() {
  vi.useFakeTimers()
  const ports = { ready: vi.fn(() => true), send: vi.fn(), refused: vi.fn() }
  const queue = new TerminalInputQueue(ports)
  queues.push(queue)
  return { queue, ports }
}

it('waits for negotiation and attached control, then keeps one batch per session in order', () => {
  const { queue, ports } = world()
  queue.push(A, 'a')
  queue.push(A, '\r')
  expect(ports.send).not.toHaveBeenCalled()
  ports.ready.mockReturnValue(false)
  queue.transport('receipts')
  expect(ports.send).not.toHaveBeenCalled()
  ports.ready.mockReturnValue(true)
  queue.flush()
  expect(ports.send).toHaveBeenCalledTimes(1)
  queue.push(B, 'b')
  expect(ports.send).toHaveBeenCalledTimes(2)
  const first = ports.send.mock.calls[0]![0]
  queue.result({
    type: 'terminalInputResult',
    sessionId: A,
    input: first.input,
    outcome: 'accepted',
  })
  expect(ports.send.mock.calls[2]![0].data).toBe('\r')
})

it('retries the same receipt after timeout and reconnect, and ignores foreign receipts', () => {
  const { queue, ports } = world()
  queue.transport('receipts')
  queue.push(A, 'λ\r')
  const first = ports.send.mock.calls[0]![0]
  vi.advanceTimersByTime(1000)
  expect(ports.send.mock.calls[1]![0]).toEqual(first)
  queue.transport('pending')
  vi.advanceTimersByTime(5000)
  expect(ports.send).toHaveBeenCalledTimes(2)
  queue.transport('receipts')
  expect(ports.send.mock.calls[2]![0]).toEqual(first)
  queue.result({
    type: 'terminalInputResult',
    sessionId: A,
    input: { stream: 'foreign', seq: 1 },
    outcome: 'accepted',
  })
  queue.result({
    type: 'terminalInputResult',
    sessionId: A,
    input: first.input,
    outcome: 'accepted',
  })
  vi.advanceTimersByTime(5000)
  expect(ports.send).toHaveBeenCalledTimes(3)
})

it('surfaces refusal and capacity overflow, and never replays to a peer without deduplication', () => {
  const { queue, ports } = world()
  queue.transport('receipts')
  queue.push(A, 'once\r')
  queue.transport('pending')
  queue.transport('legacy')
  expect(ports.send).toHaveBeenCalledTimes(1)
  expect(ports.refused).toHaveBeenCalledWith(A)
  queue.push(B, 'safe legacy')
  expect(ports.send.mock.calls[1]![0]).toEqual({ sessionId: B, data: 'safe legacy' })
  queue.transport('pending')
  queue.push(A, 'x'.repeat(1024 * 1024 + 1))
  expect(ports.refused).toHaveBeenCalledTimes(2)
})

it('falls back for a definite first-attempt refusal from an older daemon, but never after an uncertain write', () => {
  const { queue, ports } = world()
  queue.transport('receipts')
  queue.push(A, 'old-daemon')
  const first = ports.send.mock.calls[0]![0]
  queue.result({ type: 'terminalInputResult', sessionId: A, input: first.input, outcome: 'legacy' })
  expect(ports.send.mock.calls[1]![0]).toEqual({ sessionId: A, data: 'old-daemon' })
  expect(ports.refused).not.toHaveBeenCalled()
  queue.push(B, 'uncertain\r')
  const other = ports.send.mock.calls[2]![0]
  vi.advanceTimersByTime(1000)
  queue.result({ type: 'terminalInputResult', sessionId: B, input: other.input, outcome: 'legacy' })
  expect(ports.send).toHaveBeenCalledTimes(4)
  expect(ports.refused).toHaveBeenCalledWith(B)
})
