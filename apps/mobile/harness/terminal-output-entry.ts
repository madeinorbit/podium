import { asSessionId } from '@podium/model'
import { type MountedSession, mountSession } from '@podium/terminal-client/session-mount'
import {
  createTerminalBridge,
  initialBridgeState,
  type TerminalDomBatch,
} from '../src/terminal/terminal-dom-bridge'
import { OUTPUT_FIXTURE, timingSummary } from './terminal-output-fixture'

const SESSION = asSessionId('fixture')
const element = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id)
  if (!found) throw new Error(`Missing ${id}`)
  return found as T
}
let mounted: MountedSession | undefined
let worker: Worker | undefined
let running = false
let inputEvents = 0
let navigations = 0
let report: unknown
element('input').addEventListener('input', () => inputEvents++)
element('navigate').addEventListener('click', () => {
  navigations += 1
  const terminal = element('terminal')
  terminal.hidden = !terminal.hidden
  element('navigation-count').textContent = `${navigations}`
})

async function run(mode: 'synchronous' | 'scheduled') {
  if (running) throw new Error('Already running')
  running = true
  mounted?.dispose()
  worker?.terminate()
  const terminal = element('terminal')
  terminal.replaceChildren()
  terminal.hidden = false
  element('status').textContent = `Running ${mode}…`
  const decodeSubmit: number[] = []
  const parseWait: number[] = []
  const evaluate: number[] = []
  const mainGaps: number[] = []
  let pendingBytes = 0
  let maxPendingBytes = 0
  let receivedBytes = 0
  let lastBeat = performance.now()
  const heartbeat = setInterval(() => {
    const now = performance.now()
    mainGaps.push(now - lastBeat)
    lastBeat = now
  }, 8)
  const frameStart = inputEvents
  const navStart = navigations
  let codec: unknown
  const bridge = createTerminalBridge(SESSION, {
    current: {
      onAttachTerminal: async () => {},
      onDetachTerminal: async () => {},
      onSendInput: async () => {},
      onViewportRequest: async () => {},
      onOutputConsumed: async (id) => worker?.postMessage({ type: 'consumed', id }),
    },
  })
  mounted = mountSession(terminal, {
    hub: bridge.hub,
    sessionId: SESSION,
    initialGeometry: { cols: 80, rows: 24 },
    active: false,
    crop: 'scroll',
    focusOnMount: false,
  })
  bridge.push.state({ ...initialBridgeState(SESSION), connected: true, cols: 80, rows: 24 })
  bridge.push.attached()
  const view = mounted.view
  // Mirror Expo's imperative proxy. The scripts use the identical JSON call
  // construction, but cross a worker boundary rather than RN's native module.
  ;(window as unknown as { _domRefProxy: unknown })._domRefProxy = {
    state: bridge.push.state,
    frame: (data: string) => {
      const start = performance.now()
      bridge.push.frame(data)
      decodeSubmit.push(performance.now() - start)
    },
    output: (batch: TerminalDomBatch) => {
      let start = performance.now()
      bridge.push.batch(batch, (parsed) => {
        decodeSubmit.push(performance.now() - start)
        view.write('', () => {
          start = performance.now()
          parsed()
        })
      })
    },
  }
  const originalWrite = view.write.bind(view)
  view.write = (bytes, parsed) => {
    if (typeof bytes !== 'string') {
      const submitted = performance.now()
      receivedBytes += bytes.length
      pendingBytes += bytes.length
      maxPendingBytes = Math.max(maxPendingBytes, pendingBytes)
      originalWrite(bytes, () => {
        parseWait.push(performance.now() - submitted)
        pendingBytes -= bytes.length
        parsed?.()
      })
    } else originalWrite(bytes, parsed)
  }
  return await new Promise((resolve, reject) => {
    worker = new Worker('/terminal-output-worker.js', { type: 'module' })
    worker.onerror = (error) => {
      clearInterval(heartbeat)
      running = false
      reject(error.message)
    }
    worker.onmessage = ({ data }) => {
      if (data.type === 'ready') worker?.postMessage({ type: 'start', mode })
      else if (data.type === 'codec') {
        codec = data.codec
        // Codec calibration is deliberately outside the burst responsiveness sample.
        mainGaps.length = 0
        lastBeat = performance.now()
      } else if (data.type === 'dispatch') {
        const start = performance.now()
        Function(data.script)()
        evaluate.push(performance.now() - start)
      } else if (data.type === 'drain') {
        view.write('', () => {
          worker?.postMessage({ type: 'drained' })
        })
      } else if (data.type === 'complete') {
        clearInterval(heartbeat)
        running = false
        report = {
          ...data.report,
          fixture: OUTPUT_FIXTURE,
          codec,
          engine: navigator.userAgent,
          receivedBytes,
          expectedBytes:
            OUTPUT_FIXTURE.replayBytes +
            OUTPUT_FIXTURE.burstCount * OUTPUT_FIXTURE.burstFrames * OUTPUT_FIXTURE.frameBytes +
            new TextEncoder().encode(`\r\n${OUTPUT_FIXTURE.sentinel}\r\n`).length,
          webkit: {
            scriptEvaluation: timingSummary(evaluate),
            decodeSubmit: timingSummary(decodeSubmit),
            parseWait: timingSummary(parseWait),
            heartbeatGap: timingSummary(mainGaps),
            maxPendingBytes,
          },
          inputEvents: inputEvents - frameStart,
          navigations: navigations - navStart,
          sentinelVisible: view.screenText().includes(OUTPUT_FIXTURE.sentinel),
        }
        element('status').textContent = `${mode} finished`
        element('report').textContent = JSON.stringify(report, null, 2)
        resolve(report)
      }
    }
  })
}
element('synchronous').addEventListener('click', () => {
  void run('synchronous')
})
element('scheduled').addEventListener('click', () => {
  void run('scheduled')
})
;(window as unknown as { terminalOutputFixture: unknown }).terminalOutputFixture = {
  run,
  report: () => report,
}
