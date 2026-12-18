// Test adapters preserve the old behavior scenarios while the stores themselves
// expose only direct observables. Each legacy transcript push enters a real log action.

import type { MessageRecordWire, SessionId, SessionOffer, TranscriptItem } from '@podium/model'
import { action, computed, observable, reaction } from 'mobx'
import type { ConversationContext, ConversationSendOptions } from './contracts'
import type { ConversationBubble, ConversationPendingTurn } from './projection'
import { Sends } from './sends'
import { TranscriptGraph } from './transcript-graph'
import { TranscriptLog } from './transcript-log'

interface FixtureOptions extends ConversationSendOptions {
  transcript: {
    getSnapshot(): { items: readonly TranscriptItem[] }
    subscribe(listener: () => void): () => void
  }
  initialDraft?: string
  onDraftChange?: (text: string) => void
}
interface FixtureSurface {
  sessionId: SessionId
  pending: ConversationPendingTurn[]
  bubbles: ConversationBubble[]
  offer: SessionOffer | null
  dismissedOfferAt: string | null
  justSent: boolean
  canInterrupt: boolean
  interruptError: string | null
  interruptMessageId: string | null
}

export function createSendsFixture(options: FixtureOptions) {
  const context = observable.box<ConversationContext>({ canInterrupt: false }, { deep: false })
  const draft = observable.box(options.initialDraft ?? '')
  let active = false
  let sends: Sends | undefined
  let graph: TranscriptGraph | undefined
  const transcript = new TranscriptLog({
    sessionId: options.sessionId,
    source: {
      // The legacy test port explicitly pushes each snapshot. An empty authority
      // probe preserves that stream without leaking an unrelated asynchronous
      // full-history read into a later action's bounded-work measurement.
      read: async () => ({ items: [], hasMore: false }),
      follow: () => ({ refollow() {}, close() {} }),
    },
    onChange: (change) => {
      if (graph) {
        if (change.rebuild) graph.reset(transcript.items)
        else graph.apply(change)
      }
      if (active) sends?.reconcile(change)
    },
  })
  // The legacy port's first snapshot is held before start, as a stored page was.
  const seed = options.transcript.getSnapshot().items
  if (seed.length > 0) transcript.merge([...seed])
  graph = new TranscriptGraph(transcript.items)
  // Standalone fixture record store; production supplies the application pool.
  const looked = observable.map<string, MessageRecordWire>(undefined, { deep: false })
  sends = new Sends({
    messageRecords: {
      read: (id) =>
        options.records?.getSnapshot().find((record) => record.id === id) ?? looked.get(id),
      ingest: action((records) => {
        for (const record of records) looked.set(record.id, record)
      }),
    },
    ...options,
    transcript,
    compactionFor: (id) => graph?.compaction(id),
    readContext: () => context.get(),
    drafts: {
      get: () => draft.get(),
      set: action((_id, text) => {
        draft.set(text)
        options.onDraftChange?.(text)
      }),
    },
  })
  const model = sends
  let offTranscript: (() => void) | undefined
  const surface = computed<FixtureSurface>(() => ({
    sessionId: options.sessionId,
    pending: model.pending,
    bubbles: model.bubbles,
    offer: model.offer,
    dismissedOfferAt: model.dismissedOfferAt,
    justSent: model.justSent,
    canInterrupt: model.canInterrupt,
    interruptError: model.interruptError,
    interruptMessageId: model.interruptMessageId,
  }))
  const snapshot = computed<FixtureSurface & { draft: string }>(() => ({
    ...surface.get(),
    draft: model.draft,
  }))
  // A mounted observer keeps derived identities cached. Release it with the fixture.
  const retain = reaction(
    () => surface.get(),
    () => {},
  )
  const retainSnapshot = reaction(
    () => snapshot.get(),
    () => {},
  )
  return {
    model,
    transcript,
    getSnapshot: () => snapshot.get(),
    getSurfaceSnapshot: () => surface.get(),
    subscribe: (listener: () => void) => reaction(() => snapshot.get(), listener),
    subscribeSurface: (listener: () => void) => reaction(() => surface.get(), listener),
    updateContext: action((next: ConversationContext) => context.set(next)),
    setDraft: model.setDraft.bind(model),
    replaceDraft: action((text: string) => draft.set(text)),
    start: () => {
      if (active) return
      transcript.merge([...options.transcript.getSnapshot().items], { reset: true })
      active = true
      offTranscript = options.transcript.subscribe(() =>
        transcript.merge([...options.transcript.getSnapshot().items], { reset: true }),
      )
      model.start()
    },
    stop: () => {
      active = false
      offTranscript?.()
      offTranscript = undefined
      model.stop()
    },
    dispose: () => {
      active = false
      model.dispose()
      transcript.dispose()
      graph?.dispose()
      offTranscript?.()
      retain()
      retainSnapshot()
    },
    submit: model.submit.bind(model),
    sendOffer: model.sendOffer.bind(model),
    retry: model.retry.bind(model),
    discard: model.discard.bind(model),
    sendAgain: model.sendAgain.bind(model),
    retract: model.retract.bind(model),
    dismissOffer: model.dismissOffer.bind(model),
    interrupt: model.interrupt.bind(model),
    markInterrupted: model.markInterrupted.bind(model),
  }
}
