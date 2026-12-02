import {
  encodeFrameBytes,
  initialBridgeState,
  type TerminalDomBatch,
} from '../src/terminal/terminal-dom-bridge'
import { createTerminalOutputQueue } from '../src/terminal/terminal-output-queue'
import { OUTPUT_FIXTURE, terminalFixtureBytes, timingSummary } from './terminal-output-fixture'

// App-JS stand-in runs in a separate JSC worker, so WebKit decode/parse is
// measured separately. This does not claim Hermes or RN native dispatch timing.
const worker = self as unknown as {
  onmessage: (event: MessageEvent) => void
  postMessage(message: unknown): void
}
const replay = terminalFixtureBytes(OUTPUT_FIXTURE.replayBytes)
const frame = terminalFixtureBytes(OUTPUT_FIXTURE.frameBytes)
const finish = new TextEncoder().encode(`\r\n${OUTPUT_FIXTURE.sentinel}\r\n`)
const state = initialBridgeState('fixture' as Parameters<typeof initialBridgeState>[0])
let queue: ReturnType<typeof createTerminalOutputQueue> | undefined
let producerDone = false
let started = 0
let mode: 'synchronous' | 'scheduled'
const tasks: number[] = []
const dispatch: number[] = []
const heartbeat: number[] = []
let lastBeat = 0
let beat: ReturnType<typeof setInterval>
let maxScriptBytes = 0
let dispatches = 0

const originalTimeout = globalThis.setTimeout
// Measure actual fixture/queue macrotasks without instrumenting production code.
globalThis.setTimeout = ((callback: () => void, delay?: number) =>
  originalTimeout(() => {
    const before = performance.now()
    callback()
    tasks.push(performance.now() - before)
  }, delay)) as typeof setTimeout

function send(method: string, value: unknown, bytes = 0) {
  const before = performance.now()
  const script = `window._domRefProxy.${method}(${JSON.stringify(value)})`
  dispatch.push(performance.now() - before)
  maxScriptBytes = Math.max(maxScriptBytes, script.length)
  dispatches += 1
  worker.postMessage({ type: 'dispatch', script, bytes })
}
function output(bytes: Uint8Array) {
  if (mode === 'scheduled') {
    queue?.state(state) // SessionConnection emits state before each output frame.
    queue?.frame(bytes)
  } else {
    send('state', state)
    send('frame', encodeFrameBytes(bytes), bytes.length)
  }
}
function complete() {
  clearInterval(beat)
  worker.postMessage({
    type: 'complete',
    report: {
      mode,
      producerMs: performance.now() - started,
      appJsTask: timingSummary(tasks),
      appJsHeartbeatGap: timingSummary(heartbeat),
      dispatch: { ...timingSummary(dispatch), calls: dispatches, maxScriptBytes },
    },
  })
}
worker.onmessage = ({ data }) => {
  if (data.type === 'consumed') {
    queue?.consumed(data.id)
    if (producerDone && queue?.pendingBytes() === 0) complete()
  } else if (data.type === 'drained') {
    complete()
  } else if (data.type === 'start') {
    mode = data.mode
    tasks.length = 0
    dispatch.length = 0
    heartbeat.length = 0
    dispatches = 0
    maxScriptBytes = 0
    producerDone = false
    // Isolate codec cost from JSON/dispatch and from WebKit parsing.
    const codec = [1024, 16384, 1048576, OUTPUT_FIXTURE.replayBytes].map((bytes) => {
      const input = replay.subarray(0, bytes)
      const samples = []
      for (let i = 0; i < 4; i++) {
        const before = performance.now()
        encodeFrameBytes(input)
        samples.push(performance.now() - before)
      }
      return { bytes, ...timingSummary(samples) }
    })
    worker.postMessage({ type: 'codec', codec })
    queue = createTerminalOutputQueue((batch: TerminalDomBatch) => send('output', batch))
    started = performance.now()
    lastBeat = started
    beat = setInterval(() => {
      const now = performance.now()
      heartbeat.push(now - lastBeat)
      lastBeat = now
    }, 8)
    setTimeout(() => {
      output(replay)
      let bursts = 0
      const burst = () => {
        for (let i = 0; i < OUTPUT_FIXTURE.burstFrames; i++) output(frame)
        if (++bursts < OUTPUT_FIXTURE.burstCount) setTimeout(burst, OUTPUT_FIXTURE.burstIntervalMs)
        else {
          output(finish)
          producerDone = true
          if (mode === 'synchronous') worker.postMessage({ type: 'drain' })
        }
      }
      burst()
    }, 0)
  }
}
worker.postMessage({ type: 'ready' })
