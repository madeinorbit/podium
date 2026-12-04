import { STICKY_PROMPTS_KEY } from '@podium/client-core/ui-state'
import {
  type ChatRow,
  chatActivityState,
  chatSessionReference,
  composerState,
  isOperatorPromptRow,
  pendingAskFromState,
  type SuperThreadRef,
  transcriptActivityFacts,
  transcriptAttributionTable,
  transcriptPhase,
} from '@podium/client-core/values'
import { isConcertmasterSession } from '@podium/client-graph/concertmaster'
import { here, omitGone } from '@podium/client-graph/lookup'
import { currentMessageRecord } from '@podium/client-graph/message-models'
import type { SessionModel } from '@podium/client-graph/models'
import { lazy } from '@podium/mobx-helpers'
import { isAgentComputing, isMachineOfflineForLiveTerminal } from '@podium/model/browser'
import { actionBound, compareShallow, compareStructural, observable, observableRef } from 'mobx'
import type { PendingItem } from './chat'
import { ConversationPresentation } from './conversation-presentation'
import { MailReply } from './mail-reply'
import { buildTurnPreviewMembers } from './turn-line-model'
import type { WebConversation } from './use-conversation'

/** One mounted reader. Shared transcript and send facts stay on Conversation. */
export class ChatViewModel {
  readonly presentation = new ConversationPresentation(undefined, (row) =>
    this.isOperatorPromptRow(row),
  )
  @observable accessor active = true
  @lazy get stickyPrompts(): boolean {
    return this.conversation.runtime.ui.getDevicePref(STICKY_PROMPTS_KEY) !== 'false'
  }
  @observable accessor ctxSeq: number | null = null
  @observableRef accessor backendPick: {
    model?: string
    effort?: string
    agentKind?: string | null
  } = {}
  readonly reply: MailReply
  private release: (() => void) | undefined
  private releaseReveal: (() => void) | undefined
  @observableRef accessor transcriptReveal:
    | import('@podium/client-core/ui').TranscriptRevealRequest
    | null = null
  @actionBound revealTranscript(
    request: import('@podium/client-core/ui').TranscriptRevealRequest,
  ): void {
    this.transcriptReveal = request
  }
  @actionBound clearTranscriptReveal(nonce: number): void {
    if (this.transcriptReveal?.nonce === nonce) this.transcriptReveal = null
  }

  constructor(
    readonly conversation: WebConversation,
    readonly compact: boolean,
    readonly superThread: SuperThreadRef | undefined,
    private readonly clearAttachedSession: () => void,
  ) {
    this.reply = new MailReply(
      conversation.pool,
      {
        show: (id) => conversation.runtime.api.messages.show.query({ id }),
        reply: (id, body) => conversation.runtime.api.messages.reply.mutate({ id, body }),
      },
      (id) => currentMessageRecord(conversation.pool, conversation.runtime.replica, id),
    )
  }

  @actionBound open(): void {
    this.release = this.conversation.addView(this.presentation)
    const sessionId = this.conversation.sessionId
    if (sessionId)
      this.releaseReveal = this.conversation.runtime.transcriptReveals.listen(
        sessionId,
        this.revealTranscript,
      )
  }
  @actionBound close(): void {
    this.reply.cancel()
    this.releaseReveal?.()
    this.releaseReveal = undefined
    this.transcriptReveal = null
    this.release?.()
    this.release = undefined
  }
  @actionBound setActive(active: boolean): void {
    this.active = active
  }
  @lazy get session(): SessionModel | undefined {
    return this.conversation.session
  }
  @lazy get draft(): string {
    return this.reply.active
      ? this.reply.draft
      : this.conversation.pool.sessionObject(this.conversation.sessionId).messageDraft
  }
  @actionBound setDraft(text: string): void {
    if (this.reply.active) this.reply.setDraft(text)
    else this.conversation.pool.sessionObject(this.conversation.sessionId).setMessageDraft(text)
  }
  @lazy get preview() {
    return this.conversation.preview
  }
  /** Only preview identity affects row structure. Streaming characters are
   * read by the line and entry leaves, never by the feed's row layout. */
  @lazy({ equals: compareStructural }) get previewSeed() {
    const first = this.previewMembers[0]
    return first
      ? { id: first.key, role: first.block.item.role, toolName: first.block.item.toolName }
      : null
  }
  @lazy({ equals: compareShallow }) get previewMembers() {
    return buildTurnPreviewMembers(this.conversation.sessionId, this.preview, this.overlay)
  }
  @lazy private get previewByKey() {
    return new Map(this.previewMembers.map((member) => [member.key, member]))
  }
  previewMember(key: string) {
    return this.previewByKey.get(key)
  }
  @lazy get overlay() {
    return this.headless ? this.conversation.headless : null
  }
  @lazy get overlayStatus() {
    return this.overlay?.status
  }
  @lazy get loadingOlder(): boolean {
    return this.conversation.transcript.loadingOlder
  }
  @lazy get transcriptFreshness() {
    return this.conversation.transcript.freshness
  }
  @lazy get offlineAsOf() {
    return this.conversation.transcript.offlineAsOf
  }
  @lazy get offlineMachineName() {
    return this.conversation.transcript.offlineMachineName
  }
  @lazy get canInterrupt(): boolean {
    return this.conversation.sends.canInterrupt
  }
  @lazy get interruptError() {
    return this.conversation.sends.interruptError
  }
  @lazy get superagent(): boolean {
    return this.superThread !== undefined
  }
  @lazy get reference() {
    const row = omitGone(this.conversation.pool.row('sessionExit', this.conversation.sessionId))
    const exit = row && typeof row !== 'symbol' ? row.kind : undefined
    return chatSessionReference(
      this.conversation.sessionId,
      this.session ? [this.session] : [],
      () => exit,
    )
  }
  @lazy get cwd(): string {
    return this.session?.cwd ?? '/'
  }
  @lazy get headless(): boolean {
    return this.superThread !== undefined || this.session?.headless === true
  }
  /**
   * This chat is a Concertmaster's curated conversation (POD-7211): the feed
   * shows what its agent sent, its person's messages and its asks, and never
   * the transcript. The session's mark with the feature on, and never a
   * superagent thread.
   */
  @lazy get curated(): boolean {
    return (
      this.superThread === undefined && isConcertmasterSession(this.conversation.pool, this.session)
    )
  }
  @lazy get stickyEnabled(): boolean {
    return this.stickyPrompts && !this.compact
  }
  @lazy get phase() {
    return transcriptPhase({
      reference: this.reference,
      blockCount: this.presentation.blockCount,
      pendingCount: this.conversation.hasPending ? 1 : 0,
      initialLoaded: this.conversation.transcript.initialLoaded && this.presentation.computeReady,
    })
  }
  @lazy get gone(): boolean {
    return this.phase === 'gone'
  }
  @lazy get moreAbove(): boolean {
    const log = this.conversation.transcript
    return this.presentation.renderStart > 0 || (log.hasMoreOlder && log.head !== undefined)
  }
  @lazy get rowsToRender() {
    return this.presentation.renderRows(this.stickyEnabled, this.headless)
  }
  @lazy get livePendingAskIndex(): number {
    return this.session?.status === 'live' || this.session?.status === 'starting'
      ? this.presentation.pendingAskIndex
      : -1
  }
  @lazy({ equals: compareStructural }) get pendingAskBlock() {
    return pendingAskFromState(
      this.session?.agentNeed,
      this.session?.status,
      this.session?.agentPhase,
      this.livePendingAskIndex >= 0,
      this.question,
    )
  }
  @lazy({ equals: compareStructural }) get attribution() {
    return transcriptAttributionTable(this.session)
  }
  @lazy({ equals: compareStructural }) get composer() {
    const state = composerState({
      session: this.session,
      headless: this.headless,
      turnRunning: this.conversation.turnRunning,
      compact: this.compact,
    })
    return this.conversation.ready && !this.session?.configureChange?.inFlight
      ? state
      : { ...state, deliverable: false, sendable: false }
  }
  @lazy({ equals: compareStructural }) get activity() {
    return chatActivityState({
      session: this.session,
      headless: this.headless,
      turnRunning: this.conversation.turnRunning,
      justSent: this.conversation.sends.justSent,
    })
  }
  @lazy get turnActive(): boolean {
    return this.headless
      ? this.conversation.turnRunning
      : (this.session !== undefined && isAgentComputing(this.session)) ||
          this.conversation.sends.justSent
  }
  @lazy get turnError(): string | null {
    return this.conversation.turnError ?? this.conversation.visibleFailure?.message ?? null
  }
  @lazy({ equals: compareShallow }) get pending(): PendingItem[] {
    return this.conversation.sends.bubbles.map((bubble) =>
      bubble.error === undefined
        ? bubble
        : {
            ...bubble,
            failure:
              bubble.notice !== undefined || bubble.error.startsWith('not sent')
                ? bubble.error
                : `not delivered — ${bubble.error}`,
          },
    )
  }
  @lazy get offer() {
    return this.headless ? null : this.conversation.sends.offer
  }
  @lazy get question() {
    const reader = omitGone(this.conversation.pool.row('chatContextReader', 'reader'))
    return reader && typeof reader !== 'symbol'
      ? reader.interactions(this.conversation.sessionId).question
      : undefined
  }
  @lazy get blocked(): boolean {
    const reader = omitGone(this.conversation.pool.row('chatContextReader', 'reader'))
    return reader && typeof reader !== 'symbol'
      ? reader.interactions(this.conversation.sessionId).blocked
      : false
  }
  @lazy get presenceOfflineMachineName(): string | null {
    if (!this.active) return null
    const pool = this.conversation.pool
    const id = this.session?.machineId
    // Presence is the machine model's LiveStore reading. Its durable row has
    // no online flag and cannot answer whether a terminal is disconnected.
    const machine = id === undefined ? undefined : here(pool.model('machine', id))
    return machine && isMachineOfflineForLiveTerminal(machine)
      ? machine.name || this.session?.machineName || id || null
      : null
  }
  @lazy({ equals: compareStructural }) get attached() {
    if (!this.superThread) return null
    const pool = this.conversation.pool
    const window = omitGone(pool.row('chatWindow', 'window'))
    const id = window && typeof window !== 'symbol' ? window.attachedSessionId : null
    if (!id) return null
    const session = here(pool.model('session', id))
    return {
      sessionId: id,
      label: session?.name ?? session?.title ?? id,
      clear: this.clearAttachedSession,
    }
  }
  @lazy({ equals: compareStructural }) get backend() {
    const model = this.backendPick.model ?? this.conversation.thread?.model ?? 'auto'
    return {
      model,
      effort: this.backendPick.effort ?? this.conversation.thread?.effort ?? 'auto',
      agentKind:
        this.backendPick.agentKind !== undefined
          ? (this.backendPick.agentKind ?? undefined)
          : model !== 'auto'
            ? this.conversation.thread?.agentKind
            : undefined,
    }
  }
  @actionBound setBackendModel(model: string, agentKind?: string): void {
    this.backendPick = {
      ...this.backendPick,
      model,
      agentKind: model === 'auto' ? null : (agentKind ?? this.backendPick.agentKind),
      effort: 'auto',
    }
    this.saveBackend({ model, effort: 'auto' })
  }
  @actionBound setBackendEffort(effort: string): void {
    this.backendPick = { ...this.backendPick, effort }
    this.saveBackend({ effort })
  }
  /**
   * The pick is the thread's own choice (POD-6675): a queued edit of its
   * record, its one writer, so it holds for later turns and on my other
   * devices. The send still carries the pick for its own turn, which runs with
   * it even when the edit has not landed yet. A thread with no record yet (a
   * concierge intake before its first send) has nothing to edit.
   */
  private saveBackend(choice: { model?: string; effort?: string }): void {
    const thread = this.conversation.thread
    if (this.superThread === undefined || thread === undefined) return
    void this.conversation.runtime.commands.threads.setBackend(thread.id, choice).catch(() => {})
  }
  @actionBound captureContext(): void {
    if (!this.compact) return
    const id = this.conversation.runtime.ui.getUserFocus().issueId
    this.ctxSeq = id ? (here(this.conversation.pool.model('issue', id))?.seq ?? null) : null
  }
  isOperatorPromptRow = (row: ChatRow): boolean =>
    isOperatorPromptRow(row, {
      // Every conversation folds context blocks (POD-7777), headless or not.
      collapseMachineContext: true,
      operatorTextOf: () =>
        row.kind === 'block'
          ? transcriptActivityFacts(row.block.item).envelopes?.operatorText
          : undefined,
    })
}
