/** Phone web path with real chat, pool, transcript viewport and composer. */

import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider } from '@podium/client-core/react'
import { asUserId } from '@podium/model/browser'
import { createRoot } from 'react-dom/client'
import { createStreamFixture, installStreamDriver } from '../../web/test/conversation-stream-driver'
import { attachMobilePool } from '../src/client/mobile-pool'
import type { MobileTrpc } from '../src/client/trpc'
import { useSessionContextSession } from '../src/client/use-session-context'
import { SessionConversation } from '../src/components/SessionConversation'

const source = createStreamFixture()
const { fixture, errors, listeners } = source
/** The live hub, for the streamed-answer driver below. */
let liveHub: unknown
function Surface() {
  const session = useSessionContextSession(source.id)
  return session ? <SessionConversation session={session} issue={undefined} /> : null
}
const root = createRoot(document.getElementById('root')!)
document.body.style.cssText = 'margin:0;background:#16191e;color:#eee'
root.render(
  <StoreProvider
    principal={asClientPrincipal(asUserId('operator'))}
    config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
    api={fixture.api as unknown as MobileTrpc}
    networkEnabled={false}
    createReplicaFn={() => source.replica()}
    onFatalError={(error) => errors.push(error)}
    attachRuntime={(runtime) => {
      const hub = runtime.services.connection.hub
      liveHub = hub
      fixture.bindHub(hub, undefined, runtime.live)
      fixture.publishMachines()
      hub.subscribeTranscript = (_id, _since, listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
      return attachMobilePool(runtime, (error) => errors.push(error.message))
    }}
  >
    <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
      <Surface />
    </main>
  </StoreProvider>,
)
installStreamDriver(source, () => root.unmount())

/** The answer being written (POD-9050): `turnPreview` frames through the real
 *  hub, then the finished item and the terminal frame. Reports every long
 *  animation frame with its script time, and how often the text is drawn. */
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
Object.assign(window, {
  __conversationPreview: {
    /** The chat is drawn and its transcript subscription is live. */
    ready: () => listeners.size > 0 && document.querySelectorAll('[data-row-key]').length > 1,
    diagnose: () => ({
      listeners: listeners.size,
      rowKeys: [...document.querySelectorAll('[data-row-key]')]
        .slice(0, 5)
        .map((node) => node.getAttribute('data-row-key')),
      errors: [...errors],
      body: document.body.innerText.slice(0, 600),
    }),
    async run({ chars = 5_000, step = 20, intervalMs = 16 } = {}) {
      const emit = (liveHub as { emit(kind: string, ...payload: unknown[]): void }).emit.bind(
        liveHub,
      )
      const sentence = (index: number) =>
        index % 7 === 6
          ? `\n\n- item ${index} with \`inline code\` and **bold words**\n- another item ${index}\n\n`
          : `Sentence ${index} of the answer explains one more step of the change in plain words. `
      let text = ''
      for (let index = 0; text.length < chars; index++) text += sentence(index)
      text = text.slice(0, chars)
      const frames: { durationMs: number; scriptMs: number; blockingMs: number }[] = []
      const loaf = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & {
          blockingDuration?: number
          scripts?: { duration: number }[]
        })[])
          frames.push({
            durationMs: entry.duration,
            scriptMs: (entry.scripts ?? []).reduce((sum, script) => sum + script.duration, 0),
            blockingMs: entry.blockingDuration ?? 0,
          })
      })
      loaf.observe({ type: 'long-animation-frame', buffered: false })
      const tasks: number[] = []
      const longTasks = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) tasks.push(entry.duration)
      })
      longTasks.observe({ type: 'longtask', buffered: false })
      const id = source.id
      let seq = 0
      let drawnWhileStreaming = 0
      let doubled = 0
      const started = performance.now()
      for (let end = step; ; end += step) {
        const slice = text.slice(0, Math.min(end, chars))
        emit('turnPreview', id, {
          type: 'turnPreview',
          sessionId: id,
          turnEpoch: 1,
          seq: ++seq,
          items: [{ kind: 'text', itemId: 'preview-reply', text: slice }],
        })
        await new Promise((done) => setTimeout(done, intervalMs))
        const rows = document.querySelectorAll('[data-testid="transcript-preview-text"]').length
        if (rows === 1) drawnWhileStreaming++
        if (rows > 1) doubled++
        if (end >= chars) break
      }
      const streamedMs = performance.now() - started
      await frame()
      await new Promise((done) => setTimeout(done, 100))
      const tail = text.slice(-40)
      const count = () =>
        [...document.querySelectorAll('[data-row-key]')].filter((node) =>
          node.textContent?.includes(tail),
        ).length
      const beforeHandOver = {
        previewRows: document.querySelectorAll('[data-testid="transcript-preview-text"]').length,
        rowsWithText: count(),
      }
      for (const listener of listeners)
        listener(
          [
            {
              id: 'preview-reply',
              role: 'assistant',
              answer: true,
              text,
              ts: new Date().toISOString(),
            },
          ],
          { reset: false },
        )
      await frame()
      const atHandOver = {
        previewRows: document.querySelectorAll('[data-testid="transcript-preview-text"]').length,
        rowsWithText: count(),
      }
      emit('turnPreview', id, {
        type: 'turnPreview',
        sessionId: id,
        turnEpoch: 1,
        seq: ++seq,
        items: [],
        done: true,
      })
      await frame()
      await new Promise((done) => setTimeout(done, 200))
      const afterDone = {
        previewRows: document.querySelectorAll('[data-testid="transcript-preview-text"]').length,
        rowsWithText: count(),
      }
      loaf.disconnect()
      longTasks.disconnect()
      return {
        chars,
        frames: seq,
        intervalMs,
        streamedMs,
        drawnWhileStreaming,
        doubled,
        beforeHandOver,
        atHandOver,
        afterDone,
        longAnimationFrames: frames,
        maxScriptMs: Math.max(0, ...frames.map((entry) => entry.scriptMs)),
        longTasksMs: tasks,
        errors: [...errors],
      }
    },
  },
})
