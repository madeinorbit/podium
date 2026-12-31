import { codexQuestionReplyText, parseCodexQuestionReplies } from '@podium/harness/browser'
import { lazy } from '@podium/mobx-helpers'
import type { AgentState, SessionId, SessionOffer, TranscriptItem } from '@podium/model'
import type { PendingInteractionWire, TurnPreviewMessage } from '@podium/protocol'
import { action, compareStructural, observable, observableRef, reaction } from 'mobx'
import type { SocketHub } from '../socket-transport/socket-hub'
import type { TranscriptConnection } from '../transcript/contracts'
import { isCodexAsyncQuestion, isPendingAskQuestion } from '../values/ask-question'
import type {
  OlderMessages,
  OlderMessagesReason,
  SessionOlderMessages,
} from '../values/older-messages'
import { type ConversationContext, nativeSessionCanInterrupt } from './contracts'
import type { DraftStore } from './draft-store'
import {
  ConversationFrameScheduler,
  type ConversationFrameSchedulerOptions,
} from './frame-scheduler'
import { Sends, type SendsOptions } from './sends'
import { ThoughtDisclosure } from './thought-disclosure'
import { TranscriptGraph } from './transcript-graph'
import { type TranscriptChange, TranscriptLog, type TranscriptLogOptions } from './transcript-log'
import { type TurnPreview, TurnPreviewHandover } from './turn-preview'

export {
  buildTurnPreviewMembers,
  TURN_PREVIEW_DONE_HOLD_MS,
  TURN_PREVIEW_HOLD_MS,
  TURN_PREVIEW_STALE_MS,
  type TurnPreview,
  type TurnPreviewMember,
} from './turn-preview'

/** The addressed pool row. Reading this function in a reaction tracks its fields. */
export interface ConversationSession {
  status?: string
  agentStateName?: ConversationContext['agentStateName']
  agentSince?: string
  agentError?: ConversationContext['agentError']
  /** The activity time (the session model's `activityAt`, POD-8048). */
  activityAt?: string
  busy?: boolean | null
  agentState?: Pick<AgentState, 'state'> & Partial<AgentState>
  offer?: SessionOffer | null
  agentKind?: string
  /** What became of the history from before the item store (POD-9060). */
  historyState?: string | null
  /** Why that history is missing (POD-9195). */
  olderMessages?: SessionOlderMessages
  homeMachineName?: string
}

export interface ConversationOptions {
  sessionId: SessionId
  drafts: Pick<DraftStore, 'get' | 'set'>
  transcript: Omit<TranscriptLogOptions, 'sessionId' | 'enqueueFrame' | 'onChange' | 'connection'>
  sends: Omit<
    SendsOptions,
    'sessionId' | 'transcript' | 'drafts' | 'connection' | 'readContext' | 'compactionFor'
  >
  readSession?: () => ConversationSession | undefined
  streamSessionId?: () => SessionId | undefined
  /** Hosts can supply context while native context comes from the row. */
  readContext?: () => ConversationContext
  connection?: TranscriptConnection
  hub?: Pick<SocketHub, 'on'>
  scheduler?: ConversationFrameSchedulerOptions
  /** Platform presentation workers consume the same atomic transcript change. */
  onTranscriptChange?: (change: TranscriptChange) => void
}

/** Live transcript, stream and send machinery; record facts belong to the pool. */
export class ConversationService {
  readonly sessionId: SessionId
  readonly transcript: TranscriptLog
  readonly graph: TranscriptGraph
  readonly sends: Sends
  /** Which finished thoughts this reader opened (POD-9063): kept with the
   *  conversation so it survives scrolling away and a chat switch; never synced. */
  readonly thoughts = new ThoughtDisclosure()
  @observableRef accessor preview: TurnPreview | null = null
  @observable accessor turnError: string | null = null
  /** The failure this view already dismissed by sending or clearing: its time. */
  private readonly frames: ConversationFrameScheduler
  private readonly stops: (() => void)[] = []
  private started = false
  private disposed = false
  private startPromise: Promise<void> | undefined
  /** Owns the swap from streamed text to the finished item (POD-9049). */
  private readonly handover = new TurnPreviewHandover({
    publish: action((preview: TurnPreview | null) => {
      if (!this.disposed) this.preview = preview
    }),
  })

  constructor(private readonly options: ConversationOptions) {
    this.sessionId = options.sessionId
    this.frames = new ConversationFrameScheduler(options.scheduler)

    this.transcript = new TranscriptLog({
      ...options.transcript,
      sessionId: options.sessionId,
      connection: options.connection,
      questions: ['userEcho', 'latestRecordedAt'],
      enqueueFrame: (work) => this.frames.enqueue(work),
      onChange: (change) => this.transcriptChanged(change),
    })
    this.graph = new TranscriptGraph(this.transcript.items)
    this.sends = new Sends({
      ...options.sends,
      sessionId: options.sessionId,
      transcript: this.transcript,
      compactionFor: (id) => this.graph.compaction(id),
      drafts: options.drafts,
      connection: options.connection,
      readContext: () => this.context,
      deliver: (turn) => {
        this.clearTurnFailure()
        return options.sends.deliver(turn)
      },
    })
    // Hydration from the device cache can precede this line; the window's
    // identities start from whatever it already holds.
    this.handover.resetWindow(this.transcript.items)
  }

  @lazy get draft(): string {
    return this.options.drafts.get(this.sessionId)
  }
  set draft(text: string) {
    this.options.drafts.set(this.sessionId, text)
  }
  @lazy get status(): string | undefined {
    return this.options.readSession?.()?.status
  }
  @lazy get context(): ConversationContext {
    return this
  }

  /** Only a question without a paired result can occupy the native pending slot. */
  @lazy get pendingQuestion(): TranscriptItem | null {
    const id = this.graph.pendingQuestionId
    const block = id === undefined ? undefined : this.graph.block(id)
    return block?.item ?? null
  }

  /** Both clients answer async interviews through the ordinary send lifecycle. */
  async replyToAsyncQuestion(reply: {
    itemId: string
    question: string
    text: string
  }): Promise<void> {
    const block = this.graph.block(reply.itemId)
    if (
      !block ||
      !isCodexAsyncQuestion(block.item) ||
      !isPendingAskQuestion(block) ||
      this.graph.pendingQuestionId !== reply.itemId ||
      block.item.toolInputJson !== reply.question
    ) {
      throw new Error('The question changed; wait for the current question.')
    }
    if (
      this.sends.pending.some((turn) =>
        parseCodexQuestionReplies(turn.wire)?.some(
          (answer) => answer.callId === block.item.toolUseId,
        ),
      )
    )
      return
    await this.sends.submit({
      text: codexQuestionReplyText(reply.text) ?? reply.text,
      wire: reply.text,
    })
  }

  @lazy get agentSince(): string | undefined {
    return this.options.readContext
      ? this.options.readContext().agentSince
      : (this.options.readSession?.()?.agentSince ??
          this.options.readSession?.()?.agentState?.since)
  }
  @lazy get agentStateName(): ConversationContext['agentStateName'] {
    return this.options.readContext
      ? this.options.readContext().agentStateName
      : (this.options.readSession?.()?.agentStateName ??
          this.options.readSession?.()?.agentState?.state)
  }
  @lazy get agentError(): ConversationContext['agentError'] {
    return this.options.readContext
      ? this.options.readContext().agentError
      : (this.options.readSession?.()?.agentError ??
          this.options.readSession?.()?.agentState?.error)
  }
  @lazy get agentActivityAt(): string | undefined {
    return this.options.readContext
      ? this.options.readContext().agentActivityAt
      : this.options.readSession?.()?.activityAt
  }
  @lazy get offer(): SessionOffer | null | undefined {
    return this.options.readContext
      ? this.options.readContext().offer
      : this.options.readSession?.()?.offer
  }
  @lazy get canInterrupt(): boolean {
    return this.options.readContext
      ? this.options.readContext().canInterrupt
      : nativeSessionCanInterrupt(this.status)
  }
  @lazy get latestOperatorPrompt(): string | null | undefined {
    return this.options.readContext
      ? this.options.readContext().latestOperatorPrompt
      : this.transcript.latestOperatorPrompt
  }

  /**
   * WHY THE MESSAGES ABOVE THE OLDEST ONE ARE MISSING, or null (POD-9195): the one place that
   * decides, for every client app; `olderMessagesNote` says it. Nothing while older messages can
   * still be paged in, or when the chat is known to be whole.
   */
  @lazy({ equals: compareStructural }) get olderMessages(): OlderMessages | null {
    const log = this.transcript
    const empty = log.ids.length === 0
    if (!log.initialLoaded || (!empty && log.hasMoreOlder)) return null
    const session = this.options.readSession?.()
    if (session?.agentKind === 'shell') return null
    const reason = log.pageRead
      ? this.missingOlder(session)
      : log.connected === false
        ? 'app-offline'
        : 'not-read'
    if (reason === undefined) return null
    return {
      reason,
      machine: session?.homeMachineName ?? 'the machine it ran on',
      oldestAt: this.oldestAt,
      empty,
    }
  }
  /** Why, once the server's page was read: the read's own answer when the messages are only on the
   *  session's machine (POD-9520), else what the session's record says. */
  private missingOlder(session: ConversationSession | undefined): OlderMessagesReason | undefined {
    const onMachine = session?.historyState ? undefined : this.transcript.onMachine
    switch (onMachine) {
      case undefined:
        return session?.olderMessages
      case 'more':
      case 'end':
        return undefined
      case 'offline':
        return session?.olderMessages === 'machine-gone' ? 'machine-gone' : 'machine-offline'
      case 'failed':
        return 'not-read'
      default:
        return onMachine
    }
  }
  /** When the oldest message that has a time was written. */
  @lazy private get oldestAt(): number | undefined {
    for (const id of this.transcript.ids) {
      const at = Date.parse(this.transcript.getItem(id)?.ts ?? '')
      if (Number.isFinite(at)) return at
    }
    return undefined
  }
  /** Older messages arrived at the server while the chat is open: page the first of them in, so
   *  a reader at the start of the chat sees them without a move. */
  protected showArrivedOlder(): void {
    void this.transcript.loadOlder().catch(() => {})
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.started) return this.startPromise ?? Promise.resolve()
    this.started = true
    const hub = this.options.hub
    if (hub) {
      this.stops.push(
        hub.on('turnPreview', (sessionId, frame) => {
          if (
            sessionId ===
            (this.options.streamSessionId ? this.options.streamSessionId() : this.sessionId)
          )
            this.frames.enqueue(() => this.applyPreview(frame))
        }),
      )
    }
    if (this.options.connection)
      this.stops.push(
        this.options.connection.subscribe((connected) => {
          if (connected) return
          this.frames.clear()
          this.handover.disconnected()
        }),
      )
    this.stops.push(
      reaction(
        () => this.options.readSession?.()?.historyState === 'done',
        (done) => {
          if (done && this.transcript.historyStored()) this.showArrivedOlder()
        },
        { fireImmediately: true },
      ),
      reaction(
        // `loading`: nothing is stored and the machine is online.
        () => this.options.readSession?.()?.olderMessages === 'loading',
        (online) => {
          if (online && this.transcript.machineBack()) this.showArrivedOlder()
        },
      ),
    )
    this.sends.start()
    this.startPromise = this.transcript.start()
    return this.startPromise
  }

  @action clear(): void {
    this.clearTurnFailure()
    this.transcript.merge([], { reset: true })
    this.sends.clear()
  }

  @action setTurnError(message: string | null): void {
    if (!this.disposed) this.turnError = message
  }
  @action clearTurnFailure(): void {
    // The record keeps the failure until the next turn starts on the server;
    // this view stops showing it at once.
    this.turnError = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.frames.dispose()
    for (const stop of this.stops.splice(0)) stop()
    this.handover.dispose()
    this.sends.dispose()
    this.transcript.dispose()
    this.graph.dispose()
  }

  @action private transcriptChanged(change: TranscriptChange): void {
    // Cache hydration precedes graph construction. Later updates reach both
    // addressed graph cells and sends inside the transcript's owning action.
    if (this.graph) {
      if (change.rebuild) this.graph.reset(this.transcript.items)
      else this.graph.apply(change)
    }
    // Cache hydration occurs before Sends is constructed. start() sets its baseline.
    this.sends?.reconcile(change)
    // Same action as the transcript change: the finished item and the end of
    // its preview row are one publication, so the text is never drawn twice.
    if (this.transcript) {
      if (change.rebuild) this.handover.resetWindow(this.transcript.items)
      // `changed` carries every arriving item, new ones included.
      else if (change.changed.length) this.handover.windowChanged(change.changed)
    }
    this.options.onTranscriptChange?.(change)
  }

  @action private applyPreview(frame: TurnPreviewMessage): void {
    if (!this.disposed) this.handover.apply(frame)
  }
}

/** Compatibility import for existing hosts; this is a service, never a record model. */
export { ConversationService as Conversation }
