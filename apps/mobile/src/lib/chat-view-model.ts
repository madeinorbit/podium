import type { ConversationSendInput } from '@podium/client-core/conversation'
import { chatTailText, composerState, phoneChatActivity } from '@podium/client-core/values'
import type { MobxPool } from '@podium/client-graph'
import { here } from '@podium/client-graph/lookup'
import { MailReply, type MailReplyApi } from '@podium/client-graph/mail-reply'
import type { CurrentMessageRecord } from '@podium/client-graph/message-models'

import { lazy } from '@podium/mobx-helpers'
import { sessionDoing } from '@podium/model'
import { actionBound, compareStructural, observable } from 'mobx'
import { MobileTranscriptSearch } from './conversation-presentation'
import type { MobileConversation } from './mobile-conversation'

/** One phone reader. The warm service owns the stream, never the reader's choices. */
export class MobileChatViewModel {
  readonly find: MobileTranscriptSearch
  @observable accessor following = true
  @observable accessor searching = false

  /** A reply to the agent that asked the operator a question (POD-2380): the
   *  web's shared flow, so a written reply goes to the asker over the existing
   *  `messages.reply`, never into the session prompt. */
  readonly reply: MailReply
  constructor(
    private readonly service: MobileConversation,
    private readonly pool: MobxPool,
    replyApi: MailReplyApi = UNWIRED_REPLY,
    current?: CurrentMessageRecord,
  ) {
    this.find = new MobileTranscriptSearch(service.presentation)
    this.reply = new MailReply(pool, replyApi, current)
  }

  @lazy get session() {
    return here(this.pool.model('session', this.service.sessionId))
  }
  /** While replying, the composer writes the reply's own draft and the session's
   *  prompt draft waits untouched underneath, as on the web. */
  @lazy get draft(): string {
    return this.reply.active
      ? this.reply.draft
      : this.pool.sessionObject(this.service.sessionId).messageDraft
  }
  @actionBound setDraft(text: string): void {
    if (this.reply.active) this.reply.setDraft(text)
    else this.pool.sessionObject(this.service.sessionId).setMessageDraft(text)
  }
  @actionBound setFollowing(value: boolean): void {
    this.following = value
  }
  @actionBound setSearching(value: boolean): void {
    this.searching = value
  }
  open(): () => void {
    const release = this.service.addReader(() => !this.following || this.searching)
    return () => {
      this.reply.cancel()
      release()
    }
  }

  // Transcript port: screens and rows read this view, never the warm log.
  @lazy get ids() {
    return this.service.transcript.ids
  }
  @lazy get byId() {
    return this.service.transcript.byId
  }
  get items() {
    return this.service.transcript.items
  }
  @lazy get initialLoaded() {
    return this.service.transcript.initialLoaded
  }
  @lazy get storedSettled() {
    return this.service.transcript.storedSettled
  }
  @lazy get hasMoreOlder() {
    return this.service.transcript.hasMoreOlder
  }
  /** Why the messages above the oldest one are missing (POD-9195). */
  @lazy get olderMessages() {
    return this.service.olderMessages
  }
  @lazy get loadingOlder() {
    return this.service.transcript.loadingOlder
  }
  @lazy get pendingQuestion() {
    return this.service.pendingQuestion
  }
  @lazy get freshness() {
    return this.service.transcript.freshness
  }
  @lazy get offlineAsOf() {
    return this.service.transcript.offlineAsOf
  }
  /** The live link has been down a while (POD-9057): the chat is behind since then. */
  @lazy get behindSince() {
    return this.service.transcript.behindSince
  }
  @lazy get presentation() {
    return this.service.presentation
  }
  // Preview port (POD-9050): the answer being written. Only the footer's
  // observer reads the rows; the screen reads whether there is text.
  @lazy get previewRows() {
    return this.service.previewRows
  }
  @lazy get previewWorking() {
    return this.service.previewWorking
  }
  @lazy get hasPreviewText() {
    return this.service.hasPreviewText
  }
  /** The warm service's opened thoughts (POD-9063): the reader's choice
   *  outlives this view, so a chat switch and back finds them as left. */
  get thoughts() {
    return this.service.thoughts
  }
  markRendered(): void {
    this.service.transcript.markRendered()
  }
  loadOlder(): Promise<boolean> {
    return this.service.transcript.loadOlder()
  }

  // Send port: record-backed bubbles come from the shared message models.
  @lazy get bubbles() {
    return this.service.sends.bubbles
  }
  @lazy get pending() {
    return this.service.sends.pending
  }
  @lazy get offer() {
    return this.service.sends.offer
  }
  @lazy get canInterrupt() {
    return this.service.sends.canInterrupt
  }
  @lazy get interruptError() {
    return this.service.sends.interruptError
  }
  @lazy({ equals: compareStructural }) get activity() {
    return phoneChatActivity(this.session, this.justSent, this.service.sends.wakeRequestedAt)
  }
  @lazy get tailLabel() {
    const activity = this.activity
    return chatTailText(activity, this.session)?.shortLabel ?? activity?.label
  }
  @lazy get tailSince() {
    const activity = this.activity
    if (activity?.transient === 'waking') return this.service.sends.wakeSince
    if (activity?.transient === 'just-sent' || this.tailLabel === 'interrupted') return undefined
    // "was working, 3 min ago" has its age already.
    if (this.session?.standing.stale) return undefined
    return this.session?.agentSince
  }
  @lazy({ equals: compareStructural }) get composer() {
    return composerState({
      session: this.session,
      compact: false,
      phoneWakeRequestedAt: this.service.sends.wakeRequestedAt,
    })
  }
  @lazy get turnActive(): boolean {
    const session = this.session
    return (session !== undefined && sessionDoing(session).doing === 'working') || this.justSent
  }
  @lazy get justSent() {
    return this.service.sends.justSent
  }
  @lazy get turnError() {
    return this.service.turnError
  }

  submit(input: ConversationSendInput) {
    return this.service.sends.submit(input)
  }
  replyToAsyncQuestion(reply: Parameters<MobileConversation['replyToAsyncQuestion']>[0]) {
    return this.service.replyToAsyncQuestion(reply)
  }
  retry(id: string) {
    return this.service.sends.retry(id)
  }
  sendAgain(id: string) {
    return this.service.sends.sendAgain(id)
  }
  discard(id: string) {
    return this.service.sends.discard(id)
  }
  retract(id: string) {
    return this.service.sends.retract(id)
  }
  sendOffer(prompt: string, at: string) {
    return this.service.sends.sendOffer(prompt, at)
  }
  dismissOffer(at: string) {
    return this.service.sends.dismissOffer(at)
  }
  interrupt(draft = this.draft, options?: { restore?: boolean }) {
    return this.service.sends.interrupt(draft, options)
  }
  clear(): void {
    this.service.clear()
  }
  setTurnError(error: string): void {
    this.service.setTurnError(error)
  }
}

const UNWIRED_REPLY: MailReplyApi = {
  show: () => Promise.reject(new Error('Replies are not available here.')),
  reply: () => Promise.reject(new Error('Replies are not available here.')),
}
