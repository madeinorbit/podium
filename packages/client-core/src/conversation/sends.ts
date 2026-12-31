import type { SenderFocus } from '@podium/commands'
import { lazy } from '@podium/mobx-helpers'
import type { MessageRecordWire, SessionId, SessionOffer, TranscriptItem } from '@podium/model'
import { formatAgentError } from '@podium/model'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import {
  action,
  actionBound,
  compareShallow,
  compareStructural,
  observable,
  observableRef,
  reaction,
  runInAction,
} from 'mobx'
import type {
  ConversationClock,
  ConversationContext,
  ConversationMessage,
  ConversationSendInput,
  ConversationSendOptions,
} from './contracts'
import { CATCH_UP_BATCH, NOT_STORED } from './contracts'
import type { DraftStore } from './draft-store'
import { freezePlain } from './frozen'
import {
  type ConversationBubble,
  type ConversationPendingTurn,
  projectConversation,
} from './projection'
import type { TranscriptChange, TranscriptLog } from './transcript-log'

export interface SendsOptions extends ConversationSendOptions {
  transcript: TranscriptLog
  compactionFor?: (receiptId: string) => TranscriptItem | undefined
  drafts: Pick<DraftStore, 'get' | 'set'>
  /** Reads the observable pool session row; no updateContext pushes. */
  readContext: () => ConversationContext
}

interface OpenSend {
  seq: number
  since: string | null
  queuedBehindTurn: boolean
  /** The message sent; absent for a session's first prompt. */
  deliveryId?: string
}

const defaultClock: ConversationClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (token) => globalThis.clearTimeout(token as ReturnType<typeof setTimeout>),
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class Sends {
  readonly pending = observable.array<ConversationPendingTurn>([], { deep: false })
  @observable accessor dismissedOfferAt: string | null = null
  @observable accessor justSent = false
  @observable accessor interruptError: string | null = null
  @observable accessor interruptMessageId: string | null = null
  private readonly clock: ConversationClock
  private disposed = false
  @observable private accessor started = false
  private stoppedBubbles: ConversationBubble[] = []
  @observableRef private accessor feedIds: readonly string[] = []
  private pendingSeq = 0
  private sendSeq = 0
  private interruptAttempt = 0
  /** The observation a local Stop refusal belongs to, not a second session state. */
  private interruptErrorContext: Pick<
    ConversationContext,
    'agentSince' | 'agentStateName' | 'agentActivityAt'
  > = {}
  private openSend: OpenSend | null = null
  private readonly seenUserIds = observable.set<string>([], { deep: false })
  private seenUserTailId: string | null = null
  private userBaselineReady = false
  private readonly unsubscribes: (() => void)[] = []
  private sendTimer: unknown = null
  /** Turns whose delivery is being awaited, so a restart does not wait twice. */
  private readonly following = new Set<string>()
  /** The sends on their way to the server, by message id; each settles, never rejects. */
  private readonly leaving = new Map<string, Promise<void>>()
  /** Message ids whose record this view has seen at all, and seen before it
   *  was confirmed. A local turn whose record came and went has left the feed;
   *  a confirmed record never seen open is history and shows no bubble. */
  private readonly seenRecord = new Set<string>()
  private readonly seenOpen = observable.set<string>([], { deep: false })
  /**
   * Message ids whose notice is being dismissed. Hidden while the request is in
   * flight (`null`), and after the server agreed, until its record leaves the
   * feed or moves on from the status it had then — the answer and the feed's
   * update travel separately, and the bubble must not flash back between them.
   */
  private readonly hidden = observable.map<string, MessageRecordWire['status'] | null>(undefined, {
    deep: false,
  })
  /**
   * This device's retracts (POD-4776): in flight, or answered but not yet on
   * the record (`{}`), until the record carries the request or leaves; or
   * failed, with why, until the next attempt.
   */
  private readonly retracting = observable.map<string, { error?: string }>(undefined, {
    deep: false,
  })
  /**
   * Records read by id for this device's own sends the feed does not carry
   * (POD-4811). Each stands in for the feed's record of that message while a
   * local turn still shows it; the feed's own record wins whenever it has one.
   */
  private readonly looked = observable.set<string>()
  /** A catch-up read is in flight; one asked for meanwhile runs after it. */
  private catchingUp = false
  private catchUpAgain = false

  constructor(private readonly options: SendsOptions) {
    if (options.lookupRecords && !options.messageRecords)
      throw new Error('Message lookup requires the shared record pool')
    this.clock = options.clock ?? defaultClock
    const pending = [...(options.initialPending ?? [])]
    runInAction(() => {
      for (const turn of pending) this.seenOpen.add(turn.deliveryId)
    })
    if (options.initialJustSent) {
      this.openSend = { seq: 0, since: null, queuedBehindTurn: false }
    }
    runInAction(() => this.pending.replace(pending.map(freezePlain)))
    this.justSent = options.initialJustSent === true

    this.observeRecords(false)
  }

  @lazy get context(): ConversationContext {
    return this.options.readContext()
  }
  @lazy get offer(): SessionOffer | null {
    const offer = this.context.offer
    return !offer || offer.createdAt === this.dismissedOfferAt ? null : offer
  }
  @lazy get canInterrupt(): boolean {
    return this.context.canInterrupt
  }
  @lazy get draft(): string {
    return this.options.drafts.get(this.options.sessionId)
  }
  setDraft(text: string): void {
    if (!this.disposed) this.options.drafts.set(this.options.sessionId, text)
  }

  @lazy({ equals: compareShallow }) get bubbles(): ConversationBubble[] {
    if (!this.started) return this.stoppedBubbles
    return projectConversation({
      turns: this.pending,
      records: this.currentRecords(),
      transcriptIds: this.options.transcript.byId,
      seenOpen: this.seenOpen,
      seenHistory: this.seenUserIds,
      receiptIsProven: (record) => this.receiptIsProven(record),
      hidden: new Set(this.hidden.keys()),
      retracting: this.retracting,
    })
  }

  /** Server time of the newest message still in flight, or null when every
   * visible attempt failed. Local times cannot be compared with stoppedAt. */
  @lazy get wakeRequestedAt(): number | null | undefined {
    let latest: number | undefined
    let inFlight = false
    let failed = false
    for (const bubble of this.bubbles) {
      if (bubble.state === 'failed' || bubble.state === 'unknown') failed = true
      if (
        bubble.state !== 'sending' &&
        bubble.state !== 'queued' &&
        bubble.state !== 'sent' &&
        bubble.state !== 'accepted'
      )
        continue
      inFlight = true
      if (!bubble.record) continue
      const at = Date.parse(bubble.record.createdAt)
      if (Number.isFinite(at) && (latest === undefined || at > latest)) latest = at
    }
    return latest ?? (!inFlight && failed ? null : undefined)
  }

  /** The wake clock starts with the queued message. Until the server stamps it, show no age. */
  @lazy get wakeSince(): string | undefined {
    const at = this.wakeRequestedAt
    return at == null ? undefined : new Date(at).toISOString()
  }

  @action start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.reconcile({ changed: this.options.transcript.items, added: [], rebuild: true }, true)
    this.unsubscribes.push(
      reaction(
        () => [
          this.context.agentSince,
          this.context.agentStateName,
          this.context.agentError,
          this.interruptError !== null ? this.context.agentActivityAt : undefined,
          this.context.offer,
          this.context.canInterrupt,
        ],
        () => this.observeContext(this.context),
        { fireImmediately: true, equals: compareStructural },
      ),
    )
    if (this.options.records) {
      this.unsubscribes.push(this.options.records.subscribe(() => this.observeRecords()))
    }
    if (this.options.outbox) {
      this.unsubscribes.push(this.options.outbox.subscribe(() => this.observeOutbox()))
    }
    this.observeRecords()
    const connection = this.options.connection
    if (connection) {
      let wasConnected = connection.connected()
      this.unsubscribes.push(
        connection.subscribe((connected) => {
          const back = connected && !wasConnected
          wasConnected = connected
          if (back) this.catchUp()
        }),
      )
    }
    this.catchUp()
    // A turn seeded as `sending` is a send the sender still holds from before
    // this controller existed — a reload, a remount. Its delivery is idempotent
    // by id, so asking again just waits on the send already under way.
    for (const turn of this.pending) {
      if (turn.state === 'sending') void this.follow(turn)
    }
    this.armSendTimer()
  }

  @actionBound private observeContext(context: ConversationContext): void {
    if (!context.offer || context.offer.createdAt !== this.dismissedOfferAt)
      this.dismissedOfferAt = null
    this.applyTerminalAgentError(context)
    this.reconcileOpenSend()
    this.reconcileInterruptError(context)
  }

  private reconcileInterruptError(context: ConversationContext): void {
    if (
      this.interruptError !== null &&
      (!context.canInterrupt ||
        context.agentSince !== this.interruptErrorContext.agentSince ||
        context.agentStateName !== this.interruptErrorContext.agentStateName ||
        context.agentActivityAt !== this.interruptErrorContext.agentActivityAt)
    )
      this.patch({ interruptError: null })
  }

  /**
   * A terminal provider failure fails every turn still in flight (POD-2604).
   * Only `sending` turns are rewritten: one that reached `sent` crossed the
   * send boundary, and calling it "not delivered" would be a claim about a
   * message that did arrive.
   */
  private applyTerminalAgentError(context: ConversationContext): void {
    const error =
      context.agentStateName === 'error' && context.agentError?.retryable === false
        ? context.agentError
        : undefined
    if (!error) return
    const failure = formatAgentError(error)
    let changed = false
    const pending = this.pending.map((turn) => {
      if (turn.state !== 'sending') return turn
      changed = true
      return { ...turn, state: 'failed' as const, error: failure }
    })
    if (changed) this.patch({ pending })
  }

  @action clear(): void {
    this.endOpenSend()
    this.pending.clear()
  }

  @action async submit(input: ConversationSendInput): Promise<ConversationPendingTurn | null> {
    const turn = this.createTurn(input, 'message')
    if (!turn) return null
    this.setDraft('')
    const retired = this.retireOffer()
    await this.dispatch(turn, retired, false)
    return turn
  }

  @action async sendOffer(
    prompt: string,
    offerCreatedAt: string,
  ): Promise<ConversationPendingTurn | null> {
    const turn = this.createTurn({ text: prompt, wire: prompt }, 'offer')
    if (!turn) return null
    this.dismissedOfferAt = offerCreatedAt
    this.patch({ dismissedOfferAt: offerCreatedAt })
    await this.dispatch(turn, offerCreatedAt, true)
    return turn
  }

  /** Send again a message this device never got through: the SAME message,
   *  under its own id (POD-4762). */
  @action async retry(id: string): Promise<void> {
    if (this.disposed) return
    const bubble = this.bubble(id)
    if (!bubble || bubble.state !== 'failed' || bubble.notice !== undefined) return
    if (bubble.retryable === false) return
    const turn = this.pending.find((candidate) => candidate.id === id)
    if (!turn) return
    const next = { ...turn, state: 'sending' as const }
    delete next.error
    this.replacePending(next)
    await this.dispatch(next, null, false)
  }

  /**
   * Let a failed message go. One this device never got through: its outbox
   * entry is dropped with the bubble, so nothing sends it later. One the server
   * says did not (or may not have) arrived: its notice is dismissed on every
   * device.
   */
  @action async discard(id: string): Promise<void> {
    if (this.disposed) return
    const bubble = this.bubble(id)
    if (!bubble) return
    if (bubble.notice !== undefined) {
      await this.hideWhile(bubble.deliveryId, async () => {
        await this.options.dismissNotice?.(bubble.deliveryId)
        this.dropTurn(bubble.deliveryId)
      })
      return
    }
    if (bubble.state !== 'failed') return
    await this.options.discard?.(bubble.deliveryId)
    this.dropTurn(bubble.deliveryId)
  }

  /**
   * "SEND AGAIN" for a message the server says did not arrive, or cannot say
   * whether it did (POD-4762 follow-up). Never a resend of that message: its
   * text goes back into the composer, and the user sends it — as a NEW message
   * under a new id — by choice. The old notice is dismissed. For an `unknown`
   * message the surface must say it may already have arrived.
   */
  @action async sendAgain(id: string): Promise<void> {
    if (this.disposed) return
    const bubble = this.bubble(id)
    if (!bubble || bubble.notice === undefined) return
    this.setDraft(bubble.text)
    await this.discard(id)
  }

  /**
   * TAKE A MESSAGE BACK (POD-4776). A send still waiting in this device's
   * outbox is discarded here — it never left, so nothing else can type it. One
   * the server holds is a request the agent's machine answers: the bubble says
   * the retract is on its way, then what came of it — `retracted`, or "too
   * late" once the machine had started typing it. A request that fails says so
   * on the bubble; it never vanishes silently.
   */
  @action async retract(id: string): Promise<void> {
    if (this.disposed) return
    const bubble = this.bubble(id)
    if (!bubble?.retractable) return
    const messageId = bubble.deliveryId
    this.retracting.set(messageId, {})
    this.patch({})
    try {
      if (bubble.record === undefined && bubble.state === 'sending' && this.options.discard) {
        if (await this.discardFromOutbox(messageId)) {
          runInAction(() => this.retracting.delete(messageId))
          this.markRetracted(bubble)
          return
        }
      }
      if (!this.options.retract) throw new Error('this conversation cannot retract messages')
      const status = await this.options.retract(messageId)
      if (status === 'cancelled') {
        runInAction(() => this.retracting.delete(messageId))
        this.markRetracted(bubble)
      }
    } catch (error) {
      if (!this.disposed)
        runInAction(() => this.retracting.set(messageId, { error: errorText(error) }))
      this.patch({})
    }
  }

  /** Drop a send this device still holds; false when it already left. */
  private async discardFromOutbox(messageId: string): Promise<boolean> {
    try {
      await this.options.discard?.(messageId)
    } catch {
      // In flight to the server right now: it is the server's to answer.
      return false
    }
    const held = this.options.outbox?.held() ?? []
    return !held.some((send) => (send.mutationId as string) === messageId)
  }

  /** The retract won: the bubble stays, as the answer, from what it showed
   *  when it was asked — the feed may already have let the record go. */
  private markRetracted(bubble: ConversationBubble): void {
    const messageId = bubble.deliveryId
    const turn = this.pending.find((candidate) => candidate.deliveryId === messageId)
    const retracted: ConversationPendingTurn = turn
      ? { ...turn, state: 'retracted', ...(bubble.files ? { files: bubble.files } : {}) }
      : {
          id: `retracted-${messageId}`,
          deliveryId: messageId,
          text: bubble.text,
          wire: bubble.wire,
          at: bubble.at,
          state: 'retracted',
          kind: bubble.kind,
          ...(bubble.files ? { files: bubble.files } : {}),
        }
    this.patch({
      pending: turn
        ? this.pending.map((candidate) => (candidate === turn ? retracted : candidate))
        : [...this.pending, retracted],
    })
  }

  @action async dismissOffer(offerCreatedAt: string): Promise<void> {
    if (this.disposed) return
    if (!this.options.dismissOffer) return
    if (this.options.optimisticDismissOffer === false) {
      await this.options.dismissOffer(offerCreatedAt)
      return
    }
    this.dismissedOfferAt = offerCreatedAt
    this.patch({ dismissedOfferAt: offerCreatedAt })
    try {
      await this.options.dismissOffer(offerCreatedAt)
    } catch (error) {
      if (this.dismissedOfferAt === offerCreatedAt) {
        this.patch({ dismissedOfferAt: null })
      }
      throw error
    }
  }

  /**
   * Stop the running turn, and the message sent last if it still waits or runs.
   * Once that worked, and with an empty draft, the last prompt comes back into
   * the composer to edit, as Esc does in the terminal, unless `restore` is
   * false. The phone passes false (POD-2423): there a Stop tapped right after a
   * send refilled the field with words that had already reached the agent, and
   * that read as "not sent", so the operator sent them again.
   *
   * A Stop that stopped nothing changes nothing here (POD-9602): the agent may
   * be working on, and a prompt back in the composer says it is not.
   */
  @action async interrupt(
    draft = this.draft,
    options: { restore?: boolean } = {},
  ): Promise<boolean> {
    if (this.disposed) return false
    if (!this.context.canInterrupt || !this.options.interrupt) return false
    const attempt = ++this.interruptAttempt
    const requestedContext = {
      agentSince: this.context.agentSince,
      agentStateName: this.context.agentStateName,
      agentActivityAt: this.context.agentActivityAt,
    }
    this.patch({ interruptError: null })
    const prompt = this.context.latestOperatorPrompt ?? this.options.transcript.latestOperatorPrompt
    try {
      // The message just sent stays the one to stop after its bubble left for
      // the transcript: the session's state may not show its turn yet.
      const messageId = this.openSend?.deliveryId ?? this.interruptMessageId ?? undefined
      if (!(await this.stopWork(messageId))) return false
      this.markInterrupted(messageId)
      if (options.restore !== false && draft === '' && this.draft === '' && prompt)
        this.setDraft(prompt)
      // The stop landed, so nothing is "just sent" any more (POD-4654). A send
      // it retracted before the agent saw it has no echo and no turn to end it,
      // and the flag would otherwise hold the Stop up until the send ceiling.
      this.endOpenSend()
      return true
    } catch (error) {
      if (attempt === this.interruptAttempt) {
        this.interruptErrorContext = requestedContext
        this.patch({ interruptError: errorText(error) })
        this.reconcileInterruptError(this.context)
      }
      return false
    }
  }

  /**
   * Ask for the stop; whether it stopped anything. A message this device has not
   * handed to the server yet is dealt with first, since a Stop overtaking it
   * would find nothing and the message would run afterwards: one waiting in the
   * outbox is taken out, and one on the wire is waited for.
   */
  private async stopWork(messageId: string | undefined): Promise<boolean> {
    const interrupt = this.options.interrupt!
    const bubble =
      messageId === undefined
        ? undefined
        : this.bubbles.find((candidate) => candidate.deliveryId === messageId)
    if (messageId !== undefined && bubble?.state === 'sending') {
      const waiting = (this.options.outbox?.held() ?? []).some(
        (send) => (send.mutationId as string) === messageId && send.state === 'sending',
      )
      if (waiting && this.options.discard && (await this.discardFromOutbox(messageId))) {
        this.markRetracted(bubble)
        // The turn before it may still run, and an earlier try may have reached
        // the server unanswered: the stop goes out as well.
        void interrupt(messageId).catch(() => {})
        return true
      }
      await this.leaving.get(messageId)
    }
    return (await interrupt(messageId)) !== false
  }

  /** Mark the named message — or the newest one still on its way before
   *  `interruptedAt` — interrupted. */
  @action markInterrupted(deliveryId?: string, interruptedAt?: number): void {
    if (this.disposed) return
    const beforeInterrupt = (at: number): boolean =>
      interruptedAt === undefined || at <= interruptedAt
    const bubble = deliveryId
      ? this.bubbles.find((candidate) => candidate.deliveryId === deliveryId)
      : this.bubbles.findLast(
          (candidate) =>
            candidate.state !== 'failed' &&
            candidate.state !== 'unknown' &&
            beforeInterrupt(candidate.at),
        )
    if (!bubble || bubble.state === 'interrupted' || bubble.state === 'retracted') return
    const turn = this.pending.find((candidate) => candidate.deliveryId === bubble.deliveryId)
    this.patch({
      pending: turn
        ? this.pending.map((candidate) =>
            candidate === turn ? { ...candidate, state: 'interrupted' } : candidate,
          )
        : [
            ...this.pending,
            {
              id: `interrupted-${bubble.deliveryId}`,
              deliveryId: bubble.deliveryId,
              text: bubble.text,
              wire: bubble.wire,
              at: bubble.at,
              state: 'interrupted',
              kind: bubble.kind,
            },
          ],
    })
  }

  /** Release live resources while keeping the controller restartable by an adapter effect. */
  @action stop(): void {
    if (!this.started) return
    this.stoppedBubbles = this.bubbles
    this.started = false
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe()
    this.clearSendTimer()
  }

  dispose(): void {
    if (this.disposed) return
    this.stop()
    this.clearSendTimer()
    this.disposed = true
  }

  private bubble(id: string): ConversationBubble | undefined {
    return this.bubbles.find((candidate) => candidate.id === id)
  }

  private dropTurn(deliveryId: string): void {
    const pending = this.pending.filter((turn) => turn.deliveryId !== deliveryId)
    if (pending.length !== this.pending.length) this.patch({ pending })
  }

  /** Hide a bubble while a request about it is in flight; it comes back if the
   *  request fails, and the synced record decides after that. */
  private async hideWhile(messageId: string, work: () => Promise<void>): Promise<void> {
    this.hidden.set(messageId, null)
    this.patch({})
    try {
      await work()
      const record = this.currentRecords().find((candidate) => candidate.id === messageId)
      runInAction(() => {
        if (record) this.hidden.set(messageId, record.status)
        else this.hidden.delete(messageId)
      })
    } catch (error) {
      runInAction(() => this.hidden.delete(messageId))
      throw error
    } finally {
      this.patch({})
    }
  }

  private createTurn(
    input: ConversationSendInput,
    kind: ConversationPendingTurn['kind'],
  ): ConversationPendingTurn | null {
    if (this.disposed) return null
    const text = input.text.trim()
    const wire = (input.wire ?? input.text).trim()
    if (!wire && !input.attachments?.length) return null
    const turn: ConversationPendingTurn = {
      id: `pending-${++this.pendingSeq}`,
      deliveryId: this.options.createDeliveryId(),
      text,
      wire,
      at: this.clock.now(),
      afterTranscriptId: this.options.transcript.ids.at(-1) ?? null,
      state: 'sending',
      kind,
      ...(input.backend ? { backend: input.backend } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
      ...(input.toolPaths && input.toolPaths.length > 0 ? { toolPaths: input.toolPaths } : {}),
      ...(input.files && input.files.length > 0
        ? { files: input.files }
        : input.attachments && input.attachments.length > 0
          ? {
              files: input.attachments.map((attachment) => ({
                path: attachment.filename,
                kind: attachment.kind,
                attachmentId: attachment.id,
              })),
            }
          : {}),
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      ...(this.options.reconcile === 'next-user-item' ? { reconcile: 'next-user-item' } : {}),
    }
    this.seenOpen.add(turn.deliveryId)
    this.patch({ pending: [...this.pending, turn] })
    return turn
  }

  private async dispatch(
    turn: ConversationPendingTurn,
    retiredOfferAt: string | null,
    rethrow: boolean,
  ): Promise<void> {
    const sendSeq = this.markSent(turn.deliveryId)
    try {
      await this.deliver(turn)
    } catch (error) {
      this.clearOpenSend(sendSeq)
      if (retiredOfferAt && this.dismissedOfferAt === retiredOfferAt) {
        this.patch({ dismissedOfferAt: null })
      }
      if (rethrow) throw error
    }
  }

  /** Wait on a seeded turn's delivery without the side effects of a new send. */
  private async follow(turn: ConversationPendingTurn): Promise<void> {
    if (this.following.has(turn.id)) return
    try {
      await this.deliver(turn)
    } catch {
      // Recorded on the turn by `deliver`; nobody is waiting on a seeded send.
    }
  }

  /**
   * One delivery attempt, and the turn's state from its outcome. The adapter's
   * `deliver` settles when the send does — the server answered, or the sender
   * gave up — so the turn says `sending` for exactly as long as that is true.
   */
  private async deliver(turn: ConversationPendingTurn): Promise<void> {
    this.following.add(turn.id)
    let left: () => void = () => {}
    this.leaving.set(turn.deliveryId, new Promise((resolve) => (left = resolve)))
    try {
      const result = await this.options.deliver(turn)
      if (result?.state) {
        this.replacePending({
          ...turn,
          state: result.state,
          ...(result.position !== undefined ? { queuePosition: result.position } : {}),
        })
      }
    } catch (error) {
      const retryable = (error as { retryable?: unknown } | null)?.retryable
      this.replacePending({
        ...turn,
        state: 'failed',
        error: errorText(error),
        ...(retryable === false ? { retryable: false } : {}),
      })
      throw error
    } finally {
      this.following.delete(turn.id)
      this.leaving.delete(turn.deliveryId)
      left()
    }
  }

  private replacePending(turn: ConversationPendingTurn): void {
    this.patch({
      pending: this.pending.map((candidate) =>
        candidate.id !== turn.id ||
        // An answer that settled it (interrupted, retracted) outlives a late
        // delivery result for the same turn.
        ((candidate.state === 'interrupted' || candidate.state === 'retracted') &&
          turn.state !== candidate.state)
          ? candidate
          : turn,
      ),
    })
  }

  private retireOffer(): string | null {
    const offer = this.context.offer
    if (!offer || this.dismissedOfferAt === offer.createdAt) return null
    this.dismissedOfferAt = offer.createdAt
    this.patch({ dismissedOfferAt: offer.createdAt })
    return offer.createdAt
  }

  /** What the feed carries for this session, and — for this device's own sends
   *  it does not carry, while a turn still shows them — what the server
   *  answered by id. */
  private currentRecords(
    pending: readonly ConversationPendingTurn[] = this.pending,
  ): readonly ConversationMessage[] {
    const shown = new Set(pending.map((turn) => turn.deliveryId))
    const ids = new Set(this.feedIds)
    for (const id of this.looked) if (shown.has(id)) ids.add(id)
    const shared = this.options.messageRecords
    if (!shared)
      return (this.options.records?.getSnapshot() ?? []).filter((record) => ids.has(record.id))
    const records: ConversationMessage[] = []
    for (const id of ids) {
      const record = shared.read(id)
      if (record) records.push(record)
    }
    return records
  }

  /**
   * CATCH UP BY ID (POD-4811). A send of this device's whose record the feed
   * does not carry, and never carried while this view watched, may be one the
   * feed let go while the device was away — confirmed, and pushed out of its
   * session's short window — or one the outbox still holds from before a
   * reload. Nothing on the feed will ever say where it stands, so ask the
   * server for all of them in one read, now and whenever the device is back
   * online. What the server answers stands in for the feed's record; an id it
   * does not know stays as the outbox says, and one the device thought had gone
   * says "not sent".
   */
  private catchUp(): void {
    const lookup = this.options.lookupRecords
    if (!lookup || !this.started || this.disposed) return
    if (this.catchingUp) {
      this.catchUpAgain = true
      return
    }
    const carried = new Set((this.options.records?.getSnapshot() ?? []).map((record) => record.id))
    const asked = new Map<string, ConversationPendingTurn['state']>()
    for (const turn of this.pending) {
      if (turn.reconcile === 'next-user-item' || turn.reconcile === 'initial-prompt') continue
      if (turn.state === 'interrupted' || turn.state === 'retracted') continue
      if (carried.has(turn.deliveryId)) continue
      asked.set(turn.deliveryId, turn.state)
    }
    if (asked.size === 0) return
    this.catchingUp = true
    const ids = [...asked.keys()]
    const reads: Promise<readonly MessageRecordWire[]>[] = []
    for (let at = 0; at < ids.length; at += CATCH_UP_BATCH) {
      const batch = ids.slice(at, at + CATCH_UP_BATCH)
      try {
        reads.push(lookup(batch))
      } catch (error) {
        // A read that throws before it starts failed like any other.
        reads.push(Promise.reject(error))
      }
    }
    void Promise.all(reads)
      .then(
        (answers) => this.settleFromLookup(asked, answers.flat()),
        // Offline, or the server refused: the next time the device is back
        // online it asks again.
        () => {},
      )
      .finally(() => {
        this.catchingUp = false
        if (!this.catchUpAgain) return
        this.catchUpAgain = false
        this.catchUp()
      })
  }

  @action private settleFromLookup(
    asked: ReadonlyMap<string, ConversationPendingTurn['state']>,
    answer: readonly MessageRecordWire[],
  ): void {
    if (this.disposed) return
    const found = new Map<string, MessageRecordWire>()
    for (const record of answer) if (asked.has(record.id)) found.set(record.id, record)
    this.options.messageRecords!.ingest([...found.values()])
    for (const id of asked.keys()) {
      const record = found.get(id)
      if (record) this.looked.add(id)
      else this.looked.delete(id)
    }
    const carried = new Set((this.options.records?.getSnapshot() ?? []).map((record) => record.id))
    const held = new Map(
      (this.options.outbox?.held() ?? []).map((send) => [send.mutationId as string, send]),
    )
    // The server has it: a copy the outbox parked as "not sent" is moot. Let it
    // go, so the recovery panel does not offer to send it again.
    for (const id of found.keys()) {
      if (held.get(id)?.state === 'failed') void this.options.discard?.(id).catch(() => {})
    }
    let changed = false
    const pending = this.pending.map((turn) => {
      const was = asked.get(turn.deliveryId)
      if (was === undefined || found.has(turn.deliveryId) || carried.has(turn.deliveryId)) {
        return turn
      }
      // The server has no record of it. One still on its way from this device
      // (`sending`), or already "not sent", is the outbox's to settle, and so
      // is a turn that moved while the read was out. One the device thought
      // had gone — the server answered it, so the outbox let it go — was never
      // stored: say so.
      if (turn.state !== was || (was !== 'queued' && was !== 'sent')) return turn
      changed = true
      return { ...turn, state: 'failed' as const, error: NOT_STORED }
    })
    this.patch(changed ? { pending } : {})
  }

  /**
   * The records moved. A local turn whose record this view saw and that has
   * since left the feed is settled — confirmed and out of the window,
   * cancelled, or dismissed — so it goes. One whose record never arrived yet
   * stays as it is: the feed may simply be behind the send's answer.
   */
  @actionBound private observeRecords(notify = true): void {
    const records = this.options.records?.getSnapshot() ?? []
    const seed = this.pending.find((turn) => turn.reconcile === 'initial-prompt')
    this.feedIds = records.map((record) => record.id)
    const present = new Map<string, ConversationMessage>()
    for (const record of records) {
      present.set(record.id, record)
      this.seenRecord.add(record.id)
      if (record.status !== 'confirmed') this.seenOpen.add(record.id)
      if (seed && record.initialPrompt) {
        this.seenOpen.delete(seed.deliveryId)
        this.seenOpen.add(record.id)
        this.pending.replace(
          this.pending.map((turn) =>
            turn === seed
              ? freezePlain({ ...turn, deliveryId: record.id, reconcile: 'record' as const })
              : turn,
          ),
        )
      }
    }
    for (const [id, status] of this.hidden) {
      if (status !== null && present.get(id)?.status !== status) this.hidden.delete(id)
    }
    // A retract's answer is on the record now (or the record left): the record
    // speaks for it from here.
    for (const [id, local] of this.retracting) {
      const record = present.get(id)
      if (local.error === undefined && record?.retractRequestedAt !== undefined) {
        this.retracting.delete(id)
      }
    }
    const completed = this.consumeConfirmedTranscript()
    this.settleCompaction(completed)
    const pending = this.pending.filter(
      (turn) =>
        (turn.state === 'retracted' || !completed.has(turn.deliveryId)) &&
        (turn.reconcile === 'next-user-item' ||
          turn.reconcile === 'initial-prompt' ||
          turn.state === 'interrupted' ||
          turn.state === 'retracted' ||
          present.has(turn.deliveryId) ||
          !this.seenRecord.has(turn.deliveryId)),
    )
    // Forget what can no longer matter: an id neither carried nor held here.
    const held = new Set(pending.map((turn) => turn.deliveryId))
    for (const id of this.seenRecord)
      if (!present.has(id) && !held.has(id)) this.seenRecord.delete(id)
    for (const id of this.seenOpen) if (!present.has(id) && !held.has(id)) this.seenOpen.delete(id)
    for (const id of this.looked.keys()) if (!held.has(id)) this.looked.delete(id)
    if (!notify) {
      this.pending.replace(pending.map(freezePlain))
      return
    }
    this.patch(pending.length === this.pending.length ? {} : { pending })
  }

  /**
   * The outbox moved under a send this device gave up on (POD-4762 follow-up):
   * the recovery panel retried it — follow it again, it is the same message —
   * or discarded it, and the bubble goes with it. Once the server stores it,
   * its record drives the bubble like any other.
   */
  @actionBound private observeOutbox(): void {
    const outbox = this.options.outbox
    if (!outbox) return
    const held = new Map(outbox.held().map((send) => [send.mutationId as string, send]))
    const records = new Set(this.currentRecords().map((record) => record.id))
    let changed = false
    const pending: ConversationPendingTurn[] = []
    const resumed: ConversationPendingTurn[] = []
    for (const turn of this.pending) {
      if (turn.state !== 'failed' || records.has(turn.deliveryId)) {
        pending.push(turn)
        continue
      }
      const send = held.get(turn.deliveryId)
      if (send === undefined) {
        changed = true
        continue
      }
      if (send.state === 'sending') {
        const next = { ...turn, state: 'sending' as const }
        delete next.error
        pending.push(next)
        resumed.push(next)
        changed = true
        continue
      }
      pending.push(turn)
    }
    if (!changed) return
    this.patch({ pending })
    for (const turn of resumed) void this.follow(turn)
  }

  /** Called by TranscriptLog inside the append/read action, never by a reaction.
   * A delta examines only its changed entries; reads/resets may establish a baseline. */
  @action reconcile(change: TranscriptChange, baseline = false): void {
    const users = change.changed
      .filter((item) => item.role === 'user')
      .sort(
        (left, right) =>
          (this.options.transcript.position(left.id) ?? -1) -
          (this.options.transcript.position(right.id) ?? -1),
      )
    const establishBaseline = baseline || !this.userBaselineReady
    if (establishBaseline) {
      this.seenUserIds.replace(users.map((item) => item.id))
    }
    const completed = this.consumeConfirmedTranscript()
    this.settleCompaction(completed)
    const retained = this.pending.filter(
      (turn) => turn.state === 'retracted' || !completed.has(turn.deliveryId),
    )
    if (establishBaseline) {
      this.seenUserTailId = this.options.transcript.latestUserId
      this.userBaselineReady = true
      this.patch(retained.length === this.pending.length ? {} : { pending: retained })
      return
    }
    const previousTail = this.seenUserTailId
    const position = previousTail === null ? -1 : this.options.transcript.position(previousTail)
    const fresh =
      position === undefined
        ? []
        : users.filter(
            (item) =>
              !this.seenUserIds.has(item.id) &&
              (this.options.transcript.position(item.id) ?? -1) > position,
          )
    for (const item of users) this.seenUserIds.add(item.id)
    this.seenUserTailId = this.options.transcript.latestUserId
    const interruptItem = fresh.findLast((item) => item.event === 'interrupt')
    if (interruptItem) {
      const at = interruptItem.ts ? Date.parse(interruptItem.ts) : NaN
      this.markInterrupted(undefined, Number.isFinite(at) ? at : undefined)
    }
    let arrivals = fresh.filter((item) => item.event !== 'interrupt').length
    const pending = retained.filter((turn) => {
      if (
        (turn.reconcile !== 'next-user-item' && turn.reconcile !== 'initial-prompt') ||
        turn.state === 'interrupted' ||
        arrivals === 0
      )
        return true
      arrivals--
      return false
    })
    this.patch(pending.length === this.pending.length ? {} : { pending })
  }

  private consumeConfirmedTranscript(): Set<string> {
    const completed = new Set<string>()
    for (const record of this.currentRecords()) {
      if (
        record.status !== 'confirmed' ||
        !record.transcriptItem ||
        (!this.options.transcript.byId.has(record.transcriptItem.id) &&
          !this.seenUserIds.has(record.transcriptItem.id))
      )
        continue
      completed.add(record.id)
      this.seenOpen.delete(record.id)
      this.looked.delete(record.id)
    }
    return completed
  }

  private receiptIsProven(record: ConversationMessage): boolean {
    const id = record.transcriptItem?.id
    if (!id) return false
    const item = this.options.transcript.byId.get(id)
    if (item?.systemKind !== 'compaction') return true
    const group = this.options.compactionFor?.(id)
    return group?.compaction?.trigger === 'manual' && Boolean(group.text.trim())
  }

  /** A compaction acknowledges only the authority's exact history receipt.
   * A later boundary, a local sent state or missing metadata proves nothing.
   * Retain proven receipt IDs in the existing history-membership set; do not
   * suppress notices, so authoritative failure/cancellation always wins. */
  private settleCompaction(completed: Set<string>): void {
    for (const record of this.currentRecords()) {
      const id = record.transcriptItem?.id
      if (
        !id ||
        !/^\/compact(?:\s|$)/.test(record.body.trim()) ||
        record.status === 'failed' ||
        record.status === 'expired' ||
        record.status === 'cancelled'
      )
        continue
      const group = this.options.compactionFor?.(id)
      if (group?.compaction?.trigger !== 'manual' || !group.text.trim()) continue
      this.seenUserIds.add(id)
      completed.add(record.id)
    }
  }

  private markSent(deliveryId: string): number {
    const seq = ++this.sendSeq
    this.openSend = {
      seq,
      since: this.context.agentSince ?? null,
      queuedBehindTurn: this.context.agentStateName === 'working',
      deliveryId,
    }
    this.patch({ justSent: true })
    this.armSendTimer()
    return seq
  }

  private reconcileOpenSend(): void {
    const open = this.openSend
    if (!open) return
    if ((this.context.agentSince ?? null) !== open.since) {
      if (open.queuedBehindTurn && this.context.agentStateName === 'idle') {
        this.openSend = {
          ...open,
          since: this.context.agentSince ?? null,
          queuedBehindTurn: false,
        }
        this.armSendTimer()
        return
      }
      this.openSend = null
      this.clearSendTimer()
      this.patch({ justSent: false })
      return
    }
    this.armSendTimer()
  }

  private clearOpenSend(seq: number): void {
    if (this.openSend?.seq !== seq) return
    this.endOpenSend()
  }

  private endOpenSend(): void {
    if (!this.openSend && !this.justSent) return
    this.openSend = null
    this.clearSendTimer()
    this.patch({ justSent: false })
  }

  /** The "just sent" activity window's ceiling — the composer's Sending row,
   *  not a bubble's delivery state. */
  private armSendTimer(): void {
    this.clearSendTimer()
    const open = this.openSend
    if (!open) return
    if (open.queuedBehindTurn && this.context.agentStateName === 'working') {
      return
    }
    const seq = open.seq
    this.sendTimer = this.clock.setTimeout(
      () => this.clearOpenSend(seq),
      this.options.optimisticSendCeilingMs ?? 30_000,
    )
  }

  private clearSendTimer(): void {
    if (this.sendTimer === null) return
    this.clock.clearTimeout(this.sendTimer)
    this.sendTimer = null
  }

  @action private patch(
    patch: Partial<{
      pending: ConversationPendingTurn[]
      dismissedOfferAt: string | null
      justSent: boolean
      interruptError: string | null
    }>,
  ): void {
    if (this.disposed) return
    if (patch.pending) this.pending.replace(patch.pending.map(freezePlain))
    const { pending: _pending, ...fields } = patch
    Object.assign(this, fields)
    if (!this.started) return
    const latest = this.bubbles.findLast(
      (bubble) => bubble.state !== 'failed' && bubble.state !== 'unknown',
    )
    this.interruptMessageId =
      !latest ||
      latest.reconcile === 'initial-prompt' ||
      latest.state === 'interrupted' ||
      latest.state === 'retracted'
        ? null
        : latest.deliveryId
  }
}

/**
 * EVERY CHAT SEND GOES THROUGH THE OUTBOX (POD-4762).
 *
 * There used to be two ways a message left the app. A live session got one
 * direct `sessions.sendText` request held only in memory: a reload lost it, a
 * dropped answer was never retried, and the web's "Retry" minted a new id — a
 * second message. A parked session went through the durable outbox. Now both go
 * through the outbox, keyed by the message id the composer minted, so ONE
 * mechanism keeps the send on the device, retries it with growing pauses under
 * the same id (the server answers a repeat with its first answer), and gives up
 * after `CHAT_SEND_MAX_AGE_MS` with "not sent". The user's retry re-issues that
 * same entry — the same id — rather than sending anything new.
 *
 * `sendChatThroughOutbox` is idempotent BY ID, which is what lets a reloaded
 * conversation simply call it again for every message the queue still holds:
 * an entry already on its way is waited on, a parked one is re-issued, and one
 * that already landed is sent again under its id and answered from the server's
 * record of the first time.
 */

import type { MutationId } from '@podium/model'
import { asMutationId } from '@podium/model'
import { ChatNotSentError, chatNotSent, type OutboxChatSend, outboxChatSends } from '../chat-values'
import { randomUUID } from '../id'

export { ChatNotSentError, type OutboxChatSend, outboxChatSends } from '../chat-values'

import type { OutboxSettlement } from '../outbox'
import type { EngineOutbox, OutboxKinds } from '../runtime-root/outbox/wiring'

export interface ChatSendInput {
  readonly sessionId: SessionId
  readonly text: string
  readonly attachments?: readonly RuntimeAttachmentRef[]
  /** The session is parked: the send wakes it first (`sessions.resumeAndSend`). */
  readonly wake: boolean
  /** What the sender has on screen (POD-7777); kept with the queued send. */
  readonly focus?: SenderFocus
}

/** What the server said it did with the message. */
export interface ChatSendOutcome {
  /** `queued` — waiting behind a turn or for a wake; `sent` — handed to the agent. */
  readonly state: 'queued' | 'sent'
  /** The server's 1-based FIFO position, when it returned one. */
  readonly position?: number
}

/**
 * Waiters keyed by entry id, released by the queue's settlement callback.
 * Registered BEFORE the enqueue or re-issue that causes the settlement: the
 * drain may resolve an entry before the call that queued it returns.
 */
export class OutboxSettlements {
  private readonly waiters = new Map<string, Set<(settlement: OutboxSettlement) => void>>()

  /** Wait for the next settlement of `mutationId`. `cancel` withdraws the wait
   *  when the call that was to cause it never happened. */
  next(mutationId: MutationId): { settled: Promise<OutboxSettlement>; cancel(): void } {
    let waiter!: (settlement: OutboxSettlement) => void
    const settled = new Promise<OutboxSettlement>((resolve) => {
      waiter = resolve
    })
    const waiting = this.waiters.get(mutationId) ?? new Set()
    waiting.add(waiter)
    this.waiters.set(mutationId, waiting)
    return {
      settled,
      cancel: () => {
        waiting.delete(waiter)
        if (waiting.size === 0 && this.waiters.get(mutationId) === waiting) {
          this.waiters.delete(mutationId)
        }
      },
    }
  }

  settle(mutationId: MutationId, settlement: OutboxSettlement): void {
    const waiting = this.waiters.get(mutationId)
    if (waiting === undefined) return
    this.waiters.delete(mutationId)
    for (const resolve of waiting) resolve(settlement)
  }
}

function outcomeOf(reply: unknown, wake: boolean): ChatSendOutcome {
  // The two refusals the queue settles as DONE rather than parking them (a Stop
  // that got there first, a session that is gone): the entry is finished, and
  // the message still did not go out.
  if (typeof reply === 'object' && reply !== null && (reply as { ok?: unknown }).ok === false) {
    const reason = (reply as { reason?: unknown }).reason
    throw new ChatNotSentError(
      typeof reason === 'string' && reason !== '' ? `not sent — ${reason}` : 'not sent',
      false,
    )
  }
  // A wake always waits: the text is typed once the process it starts is ready.
  if (wake) return { state: 'queued' }
  if (typeof reply !== 'object' || reply === null) return { state: 'sent' }
  if ((reply as { disposition?: unknown }).disposition !== 'queued') return { state: 'sent' }
  const position = (reply as { position?: unknown }).position
  return { state: 'queued', ...(typeof position === 'number' ? { position } : {}) }
}

function payloadOf(input: ChatSendInput): {
  kind: 'sendText' | 'resumeAndSend'
  payload: OutboxKinds['sendText'] | OutboxKinds['resumeAndSend']
} {
  if (input.wake) {
    // A parked agent takes files too (POD-2148): the server holds them and
    // stages them on its machine once the woken agent is handed the message.
    return {
      kind: 'resumeAndSend',
      payload: {
        sessionId: input.sessionId,
        text: input.text,
        ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
        ...(input.focus ? { focus: input.focus } : {}),
      },
    }
  }
  return {
    kind: 'sendText',
    payload: {
      sessionId: input.sessionId,
      text: input.text,
      ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
      ...(input.focus ? { focus: input.focus } : {}),
    },
  }
}

/**
 * Send one chat message by id and wait for the server's answer or the outbox's
 * give-up. Throws `ChatNotSentError` when the entry parks.
 */
export async function sendChatThroughOutbox(
  deps: { readonly outbox: EngineOutbox; readonly settlements: OutboxSettlements },
  input: ChatSendInput,
  mutationId: MutationId,
): Promise<ChatSendOutcome> {
  const { outbox, settlements } = deps
  if (outbox.awaiting().some((entry) => entry.mutationId === mutationId)) {
    // Landed already; the answer went to whoever was waiting then.
    return outcomeOf(undefined, input.wake)
  }
  // Registered BEFORE the call that causes the settlement: the drain can
  // resolve the entry before that call returns.
  const wait = settlements.next(mutationId)
  try {
    if (outbox.deadLetters().some((parked) => parked.entry.mutationId === mutationId)) {
      // The user's retry of a message that gave up: the SAME entry goes out
      // again. The queue keeps its id (see `CHAT_SEND_MAX_AGE_MS`).
      await outbox.retry(mutationId, { reissue: true })
    } else if (!outbox.pending().some((entry) => entry.mutationId === mutationId)) {
      const { kind, payload } = payloadOf(input)
      // Chat delivery is non-optimistic for pool rows: the runtime/composer
      // owns its bubble and settlement. The same durable outbox owns retries
      // and message identity; PoolTransactions never paints a chat send.
      await outbox.enqueue(kind, payload, { mutationId })
    }
    // Otherwise it is already on its way (a reloaded conversation asking
    // again): wait on it.
  } catch (error) {
    wait.cancel()
    throw error
  }
  const settlement = await wait.settled
  if (settlement.kind === 'not-sent') throw chatNotSent(settlement)
  return outcomeOf(settlement.reply, input.wake)
}

/** Let a message the outbox still holds go — parked or not yet sent — so
 *  nothing sends it later. A message the queue no longer holds is past
 *  discarding: it reached the server. */
export async function discardChatThroughOutbox(
  outbox: EngineOutbox,
  mutationId: MutationId,
): Promise<void> {
  const held =
    outbox.deadLetters().some((parked) => parked.entry.mutationId === mutationId) ||
    outbox.pending().some((entry) => entry.mutationId === mutationId)
  if (held) await outbox.discard(mutationId)
}

/** A fresh message id, in the form the server's message ledger uses. */
export function newChatMessageId(): MutationId {
  return asMutationId(`msg_${randomUUID()}`)
}

/** The unchanged outbox commands used by a conversation's sends. */
export interface ChatCommands {
  sendChat(input: ChatSendInput, mutationId?: MutationId): Promise<ChatSendOutcome>
  chatSendsFor(sessionId: SessionId): OutboxChatSend[]
  discardChat(mutationId: MutationId): Promise<void>
}

export function createChatSends(rt: {
  outbox: EngineOutbox
  outboxSettlements: OutboxSettlements
  waitForSpawnConfirmed(sessionId: SessionId): Promise<void>
}): ChatCommands {
  return {
    sendChat: async (input, mutationId) => {
      await rt.waitForSpawnConfirmed(input.sessionId)
      return await sendChatThroughOutbox(
        { outbox: rt.outbox, settlements: rt.outboxSettlements },
        input,
        mutationId ?? newChatMessageId(),
      )
    },
    chatSendsFor: (sessionId) => outboxChatSends(rt.outbox, sessionId),
    discardChat: (mutationId) => discardChatThroughOutbox(rt.outbox, mutationId),
  }
}
