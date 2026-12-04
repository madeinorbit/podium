import { asSessionId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTerminalBridge,
  decodeFrameBytes,
  initialBridgeState,
  type TerminalDomActions,
  type TerminalDomBatch,
} from './terminal-dom-bridge'
import {
  createTerminalOutputQueue,
  TERMINAL_OUTPUT_BATCH_BYTES,
  TERMINAL_OUTPUT_BATCH_EVENTS,
} from './terminal-output-queue'

const SESSION = asSessionId('output-fixture')
const raw = (length: number) => Uint8Array.from({ length }, (_, i) => i % 256)
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing fixture value')
  return value
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('native terminal output scheduling', () => {
  it('defers a large replay, preserves every byte, and bounds each turn and in-flight batch', () => {
    const sent: TerminalDomBatch[] = []
    const queue = createTerminalOutputQueue((batch) => sent.push(batch))
    // Include a subarray, all byte values, split UTF-8 and base64 padding lengths.
    const bytes = raw(2 * 1024 * 1024 + 19).subarray(3)
    queue.frame(bytes)
    queue.frame(new Uint8Array([0xe2]))
    queue.frame(new Uint8Array([0x82, 0xac]))
    expect(sent).toEqual([])
    expect(queue.pendingBytes()).toBe(bytes.length + 3)
    const expected = new Uint8Array(bytes.length + 3)
    expected.set(bytes)
    expected.set([0xe2, 0x82, 0xac], bytes.length)
    const received = new Uint8Array(expected.length)
    let receivedOffset = 0
    while (queue.pendingBytes() > 0) {
      const before = sent.length
      vi.runOnlyPendingTimers()
      expect(sent).toHaveLength(before + 1)
      const batch = required(sent.at(-1))
      const decoded = batch.events.flatMap((event) =>
        event.type === 'frame' ? [...decodeFrameBytes(event.data)] : [],
      )
      expect(decoded.length).toBeLessThanOrEqual(TERMINAL_OUTPUT_BATCH_BYTES)
      expect(batch.events.length).toBeLessThanOrEqual(TERMINAL_OUTPUT_BATCH_EVENTS)
      received.set(decoded, receivedOffset)
      receivedOffset += decoded.length
      // No more encoding/dispatch until the exact batch is consumed.
      vi.runOnlyPendingTimers()
      queue.consumed(batch.id + 1)
      vi.runOnlyPendingTimers()
      expect(sent).toHaveLength(before + 1)
      queue.consumed(batch.id)
    }
    expect(receivedOffset).toBe(expected.length)
    expect(received.findIndex((byte, index) => byte !== expected[index])).toBe(-1)
    queue.dispose()
  })

  it('lets input/navigation tasks run between output batches even with immediate acknowledgements', () => {
    const turns: string[] = []
    const queue = createTerminalOutputQueue((batch) => {
      turns.push('output')
      queue.consumed(batch.id)
    })
    queue.frame(raw(3 * TERMINAL_OUTPUT_BATCH_BYTES))
    setTimeout(() => turns.push('input'), 0)
    setTimeout(() => turns.push('navigation'), 0)
    vi.runAllTimers()
    expect(turns).toEqual(['output', 'input', 'navigation', 'output', 'output'])
    queue.dispose()
  })

  it('bounds floods of state-only and empty-frame events too', () => {
    const sent: TerminalDomBatch[] = []
    const queue = createTerminalOutputQueue((batch) => sent.push(batch))
    for (let i = 0; i < 1000; i++) {
      queue.state({ ...initialBridgeState(SESSION), epoch: i })
      queue.frame(new Uint8Array())
    }
    let count = 0
    while (vi.getTimerCount()) {
      vi.runOnlyPendingTimers()
      const batch = required(sent.at(-1))
      expect(batch.events.length).toBeLessThanOrEqual(TERMINAL_OUTPUT_BATCH_EVENTS)
      count += batch.events.length
      queue.consumed(batch.id)
    }
    expect(count).toBe(2000)
    queue.dispose()
  })

  it('drops disposed pending work and rejects stale acknowledgements after reattach', () => {
    const sent: TerminalDomBatch[] = []
    const first = createTerminalOutputQueue((batch) => sent.push(batch))
    first.frame(raw(2 * TERMINAL_OUTPUT_BATCH_BYTES))
    vi.runOnlyPendingTimers()
    const stale = required(sent[0]).id
    first.dispose()
    first.consumed(stale)
    first.frame(raw(10))
    expect(first.pendingBytes()).toBe(0)
    const second = createTerminalOutputQueue((batch) => sent.push(batch))
    second.frame(raw(2 * TERMINAL_OUTPUT_BATCH_BYTES))
    vi.runOnlyPendingTimers()
    expect(sent).toHaveLength(2)
    second.consumed(stale)
    vi.runOnlyPendingTimers()
    expect(sent).toHaveLength(2)
    second.consumed(required(sent[1]).id)
    second.dispose() // Also cancel a scheduled drain before it starts.
    vi.runAllTimers()
    expect(sent).toHaveLength(2)
  })
})

describe('ordered WebKit consumption', () => {
  function fixture() {
    const events: string[] = []
    const parsed: Array<() => void> = []
    const actions = {
      onAttachTerminal: vi.fn(async () => {}),
      onDetachTerminal: vi.fn(async () => {}),
      onSendInput: vi.fn(async () => {}),
      onViewportRequest: vi.fn(async () => {}),
      onOutputConsumed: vi.fn(async (id: number) => queue.consumed(id)),
    } satisfies TerminalDomActions
    const bridge = createTerminalBridge(SESSION, { current: actions })
    const queue = createTerminalOutputQueue((batch) =>
      bridge.push.batch(batch, (done) => parsed.push(done)),
    )
    const attach = () =>
      bridge.hub.attach(SESSION, {
        onFrame: (bytes) => events.push(`bytes:${[...bytes].join(',')}`),
        onState: (state) => events.push(`state:${state.epoch}:${state.cols}`),
        onReset: () => events.push('reset'),
        onAttached: () => events.push('attached'),
      })
    return { events, parsed, actions, bridge, queue, attach }
  }

  it('keeps state, legacy resets, reconnect attach and picture bytes in order behind parsing', () => {
    const f = fixture()
    const conn = f.attach()
    f.queue.frame(new Uint8Array([0xe2]))
    f.queue.state({ ...initialBridgeState(SESSION), epoch: 2, cols: 90 })
    f.queue.reset()
    f.queue.attached()
    // RIS in a host picture stays ordinary bytes. No takeover/reset shortcut.
    f.queue.frame(new Uint8Array([0x1b, 0x63, 0x82, 0xac]))
    vi.runOnlyPendingTimers()
    expect(f.events).toEqual(['bytes:226'])
    expect(f.actions.onOutputConsumed).not.toHaveBeenCalled()
    // Input and resize/control reach native while output is waiting for WebKit.
    conn.sendInput('x\r')
    const viewport = {
      geometry: { cols: 62, rows: 36 },
      visible: true,
      mode: 'native' as const,
      claimControl: true,
    }
    conn.sendViewportRequest(viewport)
    expect(f.actions.onSendInput).toHaveBeenCalledWith('x\r')
    expect(f.actions.onViewportRequest).toHaveBeenCalledWith(viewport)
    required(f.parsed.shift())()
    expect(f.events).toEqual([
      'bytes:226',
      'state:2:90',
      'reset',
      'attached',
      'bytes:27,99,130,172',
    ])
    expect(conn.state().cols).toBe(90)
    expect(f.actions.onOutputConsumed).not.toHaveBeenCalled()
    required(f.parsed.shift())()
    expect(f.actions.onOutputConsumed).toHaveBeenCalledTimes(1)
    f.queue.dispose()
    f.bridge.hub.detach(SESSION)
  })

  it('does not continue a batch into a reattached mount after a delayed parse callback', () => {
    const f = fixture()
    f.attach()
    f.queue.frame(raw(10))
    f.queue.frame(raw(20))
    vi.runOnlyPendingTimers()
    expect(f.events).toHaveLength(1)
    f.bridge.hub.detach(SESSION)
    f.queue.dispose()
    f.attach()
    required(f.parsed.shift())()
    expect(f.events).toHaveLength(1)
    expect(f.actions.onOutputConsumed).not.toHaveBeenCalled()
    f.bridge.hub.detach(SESSION)
  })
})
