import { asSessionId } from '@podium/model'
import { TerminalInputReceipts } from '@podium/protocol'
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
  const send = vi.fn<ConstructorParameters<typeof TerminalInputQueue>[0]['send']>()
  const ports = { ready: vi.fn(() => true), send, refused: vi.fn() }
  const queue = new TerminalInputQueue(ports)
  queues.push(queue)
  const sent = (index = -1) => {
    const call = send.mock.calls.at(index)
    if (!call) throw new Error(`Missing terminal input at index ${index}`)
    return call[0]
  }
  return { queue, ports, sent }
}

it('waits for negotiation and attached control, then keeps one batch per session in order', () => {
  const { queue, ports, sent } = world()
  queue.push(A, 'a')
  queue.push(A, 'b')
  expect(ports.send).not.toHaveBeenCalled()
  ports.ready.mockReturnValue(false)
  queue.transport('ready')
  expect(ports.send).not.toHaveBeenCalled()
  ports.ready.mockReturnValue(true)
  queue.flush()
  expect(ports.send).toHaveBeenCalledTimes(1)
  queue.push(B, 'b')
  queue.push(A, 'c')
  expect(ports.send).toHaveBeenCalledTimes(2)
  const first = sent(0)
  queue.result({
    type: 'terminalInputResult',
    sessionId: A,
    input: first.input,
    outcome: 'accepted',
  })
  expect(sent(2)).toMatchObject({ sessionId: A, data: 'bc' })
})

it('delivers text once and in order after a lost frame and a reconnect with a lost receipt', () => {
  const { queue, ports, sent } = world()
  const daemon = new TerminalInputReceipts()
  const writes: string[] = []
  const receive = () => {
    const { sessionId, input, data } = sent()
    const outcome = daemon.receive(input, () => {
      writes.push(data)
      return true
    })
    return { type: 'terminalInputResult' as const, sessionId, input, outcome }
  }

  queue.transport('ready')
  queue.push(A, 'λ')
  const first = sent()
  queue.push(A, 'a')
  queue.push(A, 'b')
  // The first frame never arrived. Nothing can overtake its retry.
  vi.advanceTimersByTime(1000)
  expect(sent(1)).toEqual(first)
  queue.result({
    type: 'terminalInputResult',
    sessionId: A,
    input: { stream: 'foreign', seq: 1 },
    outcome: 'accepted',
  })
  expect(ports.send).toHaveBeenCalledTimes(2)
  queue.result(receive())

  // The daemon wrote the second batch but the connection lost its answer.
  const lost = receive()
  queue.transport('pending')
  queue.push(A, 'c')
  vi.advanceTimersByTime(5000)
  expect(ports.send).toHaveBeenCalledTimes(3)
  queue.transport('ready')
  expect(sent(3)).toEqual(sent(2))
  queue.result(receive())
  queue.result(lost)
  queue.result(receive())
  vi.advanceTimersByTime(5000)
  expect(ports.send).toHaveBeenCalledTimes(5)
  expect(writes).toEqual(['λ', 'ab', 'c'])
})

it('keeps large pastes, interrupts and Enter separate from waiting text', () => {
  const { queue, ports, sent } = world()
  queue.transport('ready')
  const paste = '界'.repeat(200_000)
  for (const data of ['a', 'b', paste, 'c', '\x03', 'd', 'e', '\r']) queue.push(A, data)
  const expected = ['a', 'b', paste, 'c', '\x03', 'de', '\r']
  for (const data of expected) {
    const frame = sent()
    expect(frame.data).toBe(data)
    queue.result({
      type: 'terminalInputResult',
      sessionId: A,
      input: frame.input,
      outcome: 'accepted',
    })
  }
  expect(ports.send).toHaveBeenCalledTimes(expected.length)
})

it('surfaces explicit refusal and capacity overflow without discarding other sessions', () => {
  const { queue, ports, sent } = world()
  queue.transport('ready')
  queue.push(A, 'once\r')
  queue.push(B, 'other')
  const first = sent(0)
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
  expect(sent().sessionId).toBe(B)
})
