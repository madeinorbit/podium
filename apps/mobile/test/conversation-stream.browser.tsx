/** Phone web path with real chat, pool, transcript viewport and composer. */

import { DraftStore } from '@podium/client-core/conversation'
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider } from '@podium/client-core/react'
import { asUserId, type TranscriptItem } from '@podium/model/browser'
import { createRoot } from 'react-dom/client'
import { createStreamFixture, installStreamDriver } from '../../web/test/conversation-stream-driver'
import { attachMobilePool } from '../src/client/mobile-pool'
import type { MobileTrpc } from '../src/client/trpc'
import { useSessionContextSession } from '../src/client/use-session-context'
import { SessionConversation } from '../src/components/SessionConversation'
import { TranscriptList } from '../src/components/TranscriptList'
import { MobileConversation } from '../src/lib/mobile-conversation'

const source = createStreamFixture()
const { fixture, errors, listeners } = source
/** The live hub, for the streamed-answer driver below. */
let liveHub: unknown
function Surface() {
  const session = useSessionContextSession(source.id)
  return session ? <SessionConversation session={session} issue={undefined} /> : null
}

/** `?surface=preview` (POD-9050): the phone's real transcript list over a real
 *  phone conversation of 2,000 settled items, with the default frame scheduler.
 *  Its hub and transcript source are this page's, so frames and the finished
 *  item go straight in. */
const previewMode = new URLSearchParams(location.search).get('surface') === 'preview'
const previewHub = new Map<string, Set<(...args: unknown[]) => void>>()
let previewIntake: ((items: TranscriptItem[], meta: { reset: boolean }) => void) | undefined
const previewSeed: TranscriptItem[] = Array.from({ length: 2000 }, (_, index) => ({
  id: `stream-${index}`,
  role: index % 2 ? 'assistant' : 'user',
  answer: index % 2 === 1,
  text:
    index % 2
      ? `Reply ${index}. **Structured prose** with a small \`code\` sample.`
      : `Question ${index}: explain the next step.`,
  ts: new Date(1_700_000_000_000 + index * 1000).toISOString(),
}))
const previewConversation = previewMode
  ? new MobileConversation({
      sessionId: source.id,
      drafts: new DraftStore({
        storage: { get: () => null, set: () => {} },
        hub: { on: () => () => {}, sendDraftEdit: () => true },
      }),
      hub: {
        on(kind: string, listener: (...args: unknown[]) => void) {
          const set = previewHub.get(kind) ?? new Set()
          set.add(listener)
          previewHub.set(kind, set)
          return () => set.delete(listener)
        },
      } as never,
      transcript: {
        initialLimit: previewSeed.length,
        retainHistory: () => true,
        source: {
          read: async () => ({ items: previewSeed, hasMore: false }),
          // The conversation's follow (POD-9057): the driver's items arrive as `items` events.
          follow: (
            _id: unknown,
            _fromRev: unknown,
            listener: (event: { kind: 'items'; items: TranscriptItem[] }) => void,
          ) => {
            previewIntake = (items) => listener({ kind: 'items', items })
            return {
              refollow() {},
              close() {
                previewIntake = undefined
              },
            }
          },
        } as never,
      },
      sends: {
        createDeliveryId: () => 'delivery',
        deliver: async () => ({ state: 'sent' as const }),
      },
    })
  : undefined
function PreviewSurface({ conversation }: { conversation: MobileConversation }) {
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <TranscriptList
        transcript={conversation.transcript}
        presentation={conversation.presentation}
        preview={conversation}
        transcriptQuestion={null}
        live
        onAnswer={async () => {}}
      />
    </div>
  )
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
      hub.followTranscript = (_id, _fromRev, listener) => {
        const deliver = (items: TranscriptItem[]) => listener({ kind: 'items', items })
        listeners.add(deliver)
        return {
          refollow() {},
          close() {
            listeners.delete(deliver)
          },
        }
      }
      return attachMobilePool(runtime, (error) => errors.push(error.message))
    }}
  >
    <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
      {previewConversation ? <PreviewSurface conversation={previewConversation} /> : <Surface />}
    </main>
  </StoreProvider>,
)
installStreamDriver(source, () => root.unmount())
void previewConversation?.start()

/** The answer being written (POD-9050): `turnPreview` frames through the real
 *  hub, then the finished item and the terminal frame. Reports every long
 *  animation frame with its script time, and how often the text is drawn. */
/** The streamed answer: prose with a short list every seventh sentence. */
function answerText(chars: number): string {
  const sentence = (index: number) =>
    index % 7 === 6
      ? `\n\n- item ${index} with \`inline code\` and **bold words**\n- another item ${index}\n\n`
      : `Sentence ${index} of the answer explains one more step of the change in plain words. `
  let text = ''
  for (let index = 0; text.length < chars; index++) text += sentence(index)
  return text.slice(0, chars)
}
const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))
Object.assign(window, {
  __conversationPreview: {
    /** The chat is drawn and its transcript subscription is live. */
    ready: () =>
      (previewMode ? previewIntake !== undefined : listeners.size > 0) &&
      document.querySelectorAll('[data-row-key]').length > 1,
    diagnose: () => ({
      listeners: listeners.size,
      rowKeys: [...document.querySelectorAll('[data-row-key]')]
        .slice(0, 5)
        .map((node) => node.getAttribute('data-row-key')),
      errors: [...errors],
      body: document.body.innerText.slice(0, 600),
    }),
    /** Today's arrival, for comparison: the finished item with no streaming
     *  before it. Reports the longest script time of a frame around it. */
    async arrivalOnly({ chars = 5_000, id = 'arrival-only' } = {}) {
      const text = answerText(chars)
      const scripts: number[] = []
      const loaf = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & {
          scripts?: { duration: number }[]
        })[])
          scripts.push((entry.scripts ?? []).reduce((sum, script) => sum + script.duration, 0))
      })
      loaf.observe({ type: 'long-animation-frame', buffered: false })
      const item = { id, role: 'assistant', answer: true, text, ts: new Date().toISOString() }
      if (previewMode) previewIntake?.([item as TranscriptItem], { reset: false })
      else for (const listener of listeners) listener([item as TranscriptItem], { reset: false })
      await frame()
      await new Promise((done) => setTimeout(done, 300))
      loaf.disconnect()
      return { chars, maxScriptMs: Math.max(0, ...scripts), longFrames: scripts.length }
    },
    async run({ chars = 5_000, step = 20, intervalMs = 16 } = {}) {
      const emit = previewMode
        ? (kind: string, ...payload: unknown[]) => {
            for (const listener of previewHub.get(kind) ?? []) listener(...payload)
          }
        : (liveHub as { emit(kind: string, ...payload: unknown[]): void }).emit.bind(liveHub)
      const deliver = (items: TranscriptItem[]) => {
        if (previewMode) previewIntake?.(items, { reset: false })
        else for (const listener of listeners) listener(items, { reset: false })
      }
      const text = answerText(chars)
      const frames: {
        atMs: number
        scripts: string[]
        durationMs: number
        scriptMs: number
        blockingMs: number
      }[] = []
      const started = performance.now()
      const loaf = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & {
          blockingDuration?: number
          scripts?: {
            duration: number
            invoker?: string
            sourceFunctionName?: string
            sourceCharPosition?: number
            forcedStyleAndLayoutDuration?: number
          }[]
        })[])
          frames.push({
            atMs: Math.round(entry.startTime - started),
            scripts: (entry.scripts ?? []).map(
              (script) =>
                `${Math.round(script.duration)}ms (layout ${Math.round(script.forcedStyleAndLayoutDuration ?? 0)}) ${script.invoker ?? ''} ${script.sourceFunctionName ?? ''}@${script.sourceCharPosition ?? ''}`,
            ),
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
      let handOverAtMs = 0
      await frame()
      await new Promise((done) => setTimeout(done, 100))
      const tail = text.slice(-40)
      const count = () =>
        [...document.querySelectorAll('[data-row-key]')].filter((node) =>
          (node as HTMLElement).innerText.includes(tail),
        ).length
      const beforeHandOver = {
        previewRows: document.querySelectorAll('[data-testid="transcript-preview-text"]').length,
        rowsWithText: count(),
      }
      handOverAtMs = performance.now() - started
      deliver([
        {
          id: 'preview-reply',
          role: 'assistant',
          answer: true,
          text,
          ts: new Date().toISOString(),
        },
      ])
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
        handOverAtMs,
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
