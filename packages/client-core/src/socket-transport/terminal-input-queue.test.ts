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
  queue.transport('ready')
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
  queue.transport('ready')
  queue.push(A, 'λ\r')
  const first = ports.send.mock.calls[0]![0]
  vi.advanceTimersByTime(1000)
  expect(ports.send.mock.calls[1]![0]).toEqual(first)
  queue.transport('pending')
  vi.advanceTimersByTime(5000)
  expect(ports.send).toHaveBeenCalledTimes(2)
  queue.transport('ready')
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

it('surfaces explicit refusal and capacity overflow without discarding other sessions', () => {
  const { queue, ports } = world()
  queue.transport('ready')
  queue.push(A, 'once\r')
  queue.push(B, 'other')
  const first = ports.send.mock.calls[0]?.[0]
  queue.result({
    type: 'terminalInputResult',
    sessionId: A,
    input: first.input,
    outcome: 'rejected',
  })
  expect(ports.refused).toHaveBeenCalledWith(A)
  queue.push(A, 'x'.repeat(1024 * 1024 + 1))
  expect(ports.refused).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(1000)
  expect(ports.send.mock.calls.at(-1)?.[0].sessionId).toBe(B)
})
