import { buildTurnPreviewMembers } from '@podium/client-core/conversation'
import { STICKY_PROMPTS_KEY } from '@podium/client-core/ui-state'
import {
  type ChatRow,
  chatActivityState,
  chatSessionReference,
  composerState,
  isOperatorPromptRow,
  pendingAskFromState,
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
    return buildTurnPreviewMembers(this.preview)
  }
  @lazy private get previewByKey() {
    return new Map(this.previewMembers.map((member) => [member.key, member]))
  }
  previewMember(key: string) {
    return this.previewByKey.get(key)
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
  /** The live connection went down at this time and the follow has not caught up (POD-9057). */
  @lazy get behindSince(): number | null {
    return this.conversation.transcript.behindSince
  }
  /**
   * The session's older history is still being copied up from its machine (POD-9056, POD-9060):
   * the server has no word on it yet, and the machine can still send it. A revoked machine never
   * will, so then nothing is said.
   */
  @lazy get historyCopying(): boolean {
    const session = this.session
    if (!session?.machineId || session.historyState) return false
    const machine = here(this.conversation.pool.model('machine', session.machineId))
    return machine !== undefined && !machine.revokedAt
  }
  @lazy get canInterrupt(): boolean {
    return this.conversation.sends.canInterrupt
  }
  @lazy get interruptError() {
    return this.conversation.sends.interruptError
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

  @lazy get curated(): boolean {
    return isConcertmasterSession(this.conversation.pool, this.session)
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
    return this.presentation.renderRows(this.stickyEnabled, false)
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
      compact: this.compact,
    })
    return this.conversation.ready && !this.session?.configureChange?.inFlight
      ? state
      : { ...state, deliverable: false, sendable: false }
  }
  @lazy({ equals: compareStructural }) get activity() {
    return chatActivityState({
      session: this.session,
      justSent: this.conversation.sends.justSent,
    })
  }
  @lazy get turnActive(): boolean {
    return (
      (this.session !== undefined && isAgentComputing(this.session)) ||
      this.conversation.sends.justSent
    )
  }
  @lazy get turnError(): string | null {
    return this.conversation.turnError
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
    return this.conversation.sends.offer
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

  @actionBound captureContext(): void {
    if (!this.compact) return
    const id = this.conversation.runtime.ui.getUserFocus().issueId
    this.ctxSeq = id ? (here(this.conversation.pool.model('issue', id))?.seq ?? null) : null
  }
  isOperatorPromptRow = (row: ChatRow): boolean =>
    isOperatorPromptRow(row, {
      // Every conversation folds context blocks (POD-7777).
      collapseMachineContext: true,
      operatorTextOf: () =>
        row.kind === 'block'
          ? transcriptActivityFacts(row.block.item).envelopes?.operatorText
          : undefined,
    })
}
