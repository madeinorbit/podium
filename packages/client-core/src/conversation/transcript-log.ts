import type { SessionId, TranscriptItem } from '@podium/model'
import { action, observable, observableRef } from 'mobx'
import type {
  TranscriptCacheEntry,
  TranscriptCacheWriteOptions,
  TranscriptFollow,
  TranscriptFollowEvent,
  TranscriptFreshness,
  TranscriptOnMachine,
  TranscriptPage,
  TranscriptRefreshOptions,
  TranscriptSourceOptions,
  TranscriptState,
} from '../transcript/contracts'
import { TRANSCRIPT_BEHIND_AFTER_MS } from '../transcript/contracts'
import {
  freshOlderTranscriptPage,
  keyedTranscriptItem,
  LatestTranscriptId,
  mergeTranscriptFrame,
  reconcileNewestPage,
  sameTranscriptItem,
  sameTranscriptItems,
  seqInsertionIndex,
} from '../transcript/merge'
import { isAskUserQuestion } from '../values/ask-question'
import { messageContextOf, transcriptActivityFacts } from '../values/chat'
import type { HandoffTranscriptPair } from '../values/handoff'
import { freezePlain } from './frozen'
import type { TranscriptGraphChange, TranscriptGraphInsertion } from './transcript-graph'

export interface TranscriptChange extends TranscriptGraphChange {
  readonly changed: readonly TranscriptItem[]
  readonly added: readonly TranscriptItem[]
  readonly rebuild: boolean
  readonly orderChanged?: boolean
}

export interface TranscriptLogOptions extends TranscriptSourceOptions {
  /** The conversation owns real-time scheduling: each event of the follow runs as one queued
   *  piece of work. A standalone log applies them at once. */
  enqueueFrame?: (work: () => void) => void
  onChange?: (change: TranscriptChange) => void
  /** Machine-authored context blocks are not operator prompts. */
  collapseMachineContext?: boolean
}

/** How long to defer a placeholder or offline result while waiting for saved items. */
export const STORED_TRANSCRIPT_WAIT_MS = 300

export class TranscriptLog {
  readonly ids = observable.array<string>([], { deep: false })
  readonly byId = observable.map<string, TranscriptItem>(undefined, { deep: false })
  private orderedItems: TranscriptItem[] = []
  private snapshotItems: TranscriptItem[] | undefined
  /** Prefix pages shift ranks without re-indexing every retained item. */
  private positionOffset = 0
  @observable accessor latestOperatorPrompt: string | null = null
  @observableRef accessor pendingQuestion: TranscriptItem | null = null
  /** Latest operator prompt with its final answer, maintained per ingested
   *  item (POD-5652). Readers observe this fact; nothing re-scans held rows. */
  @observableRef accessor latestHandoffPair: HandoffTranscriptPair | null = null
  @observable accessor latestRecordedAt: number | null = null
  latestUserId: string | null = null
  @observable accessor head: string | undefined = undefined
  @observable accessor tail: string | undefined = undefined
  @observable accessor hasMoreOlder = true
  @observable accessor loadingOlder = false
  @observable accessor initialLoaded = false
  @observable accessor subscriptionHealthy = false
  @observable accessor freshness: TranscriptFreshness = null
  /** False while this device's stored page is still being read: a host may
   *  hold back a loading placeholder that stored history would replace. */
  @observable accessor storedSettled = true
  @observable accessor offlineAsOf: number | null = null
  /** When the live connection went down, once it has been down for
   *  {@link TRANSCRIPT_BEHIND_AFTER_MS} with the chat open; null once the follow caught up. */
  @observable accessor behindSince: number | null = null
  /** The live connection is up; null for a host that names none. */
  @observable accessor connected: boolean | null = null
  /** The server's newest page was read. Until then nothing is known about what it holds. */
  @observable accessor pageRead = false
  /** The older messages are only on the session's machine (POD-9520): how the last page that
   *  reached them went. */
  @observable accessor onMachine: TranscriptOnMachine | undefined = undefined
  /** The session's record says its history from before the item store is stored (POD-9195). */
  private historyDone = false
  /** The end was reached by a page read while that history was not stored. */
  private endedBeforeHistory = false
  private readonly initialLimit: number
  private readonly pageLimit: number
  private started = false
  private disposed = false
  private generation = 0
  private readSerial = 0
  private windowEpoch = 0
  /**
   * THE FOLLOW (POD-9057). `heldRev` is the one position this log holds: the session's rev in
   * the server's item store, set by a newest page and by `transcriptFollowing`, and moved by each
   * push that takes the next rev. Undefined before the first page.
   */
  private followHandle: TranscriptFollow | null = null
  private heldRev: number | undefined
  /** A catch-up is running: its items come in rev order with gaps, so no gap is looked for. */
  private catchingUp = true
  private unsubscribeConnection: (() => void) | null = null
  /** When the live connection went down; null while it is up. */
  private downAt: number | null = null
  private behindTimer: ReturnType<typeof setTimeout> | null = null
  /** Older pages are loaded; a newest-window read would drop them. */
  private pagedBack = false
  /** The device's stored page (POD-5801): requested at construction, painted when
   *  it lands if nothing newer is held, and the offline fallback after that. */
  private storedRead: Promise<void> | undefined
  private stored: TranscriptCacheEntry | undefined
  private pendingStoredWrite: TranscriptCacheWriteOptions | undefined
  private releaseStored: (() => void) | undefined
  private readonly itemPositions = new Map<string, number>()
  private readonly userItems = new LatestTranscriptId((id) => this.position(id) ?? -1)
  private readonly userPrompts = new LatestTranscriptId((id) => this.position(id) ?? -1)
  private readonly questions = new LatestTranscriptId((id) => this.position(id) ?? -1)
  private readonly recordedAt = new Map<string, number>()
  private readonly recordedItems = new LatestTranscriptId(
    (id) => this.recordedAt.get(id) ?? -Infinity,
  )
  private readonly userEchoes = new Map<string, { text: string; paths: string }>()
  private readonly userTexts = observable.map<string, number>(undefined, { deep: false })
  private readonly userPaths = observable.map<string, number>(undefined, { deep: false })
  private readonly handoffPrompts = new LatestTranscriptId((id) => this.position(id) ?? -1)
  private readonly handoffAnswers = new LatestTranscriptId((id) => this.position(id) ?? -1)
  private readonly handoffAssistants = new LatestTranscriptId((id) => this.position(id) ?? -1)
  /** Operator text per prompt item, parsed once at ingest and never re-parsed on read. */
  private readonly handoffOperatorText = new Map<string, string | undefined>()
  private readonly handoffMarkedAnswers = new Set<string>()
  /** Identity of the published pair. Compared by reference: a re-filed item
   *  version swaps its frozen reference, so the pair reforms exactly when
   *  its content can have changed — and unrelated frames keep it quiet. */
  private handoffPairIds:
    | {
        prompt: TranscriptItem
        answer: TranscriptItem | undefined
        legacy: boolean
        operatorText: string | undefined
      }
    | undefined
  private readonly trackEchoes: boolean
  private readonly trackRecordedTime: boolean

  constructor(private readonly options: TranscriptLogOptions) {
    this.initialLimit = options.initialLimit ?? 200
    this.pageLimit = options.pageLimit ?? 400
    this.trackEchoes = options.questions?.includes('userEcho') ?? true
    this.trackRecordedTime = options.questions?.includes('latestRecordedAt') ?? true

    // Race the network. A saved page can paint first, but never replaces a server page.
    const cache = options.cache
    if (cache) {
      this.releaseStored = cache.hold?.(options.sessionId)
      this.storedSettled = false
      this.storedRead = cache
        .load(options.sessionId, this.initialLimit)
        .then(
          (entry) => this.seedFromStore(entry),
          () => {},
        )
        .finally(() => this.markStoredSettled())
      const stall = setTimeout(() => this.markStoredSettled(), STORED_TRANSCRIPT_WAIT_MS)
      void this.storedRead.finally(() => clearTimeout(stall))
    }
  }

  @action private markStoredSettled(): void {
    this.storedSettled = true
    if (this.pendingStoredWrite) {
      const options = this.pendingStoredWrite
      this.pendingStoredWrite = undefined
      this.writeCache(options)
    }
  }

  @action private seedFromStore(entry: TranscriptCacheEntry | undefined): void {
    if (this.disposed || !entry?.items.length) return
    this.stored = entry
    // Memory or the server got here first; the stored page is only the fallback.
    if (this.initialLoaded || this.orderedItems.length > 0) return
    // Paging back is offered from the seed only when the device holds older
    // messages; otherwise the server's read supplies the anchor, as before.
    this.patch({
      items: entry.items,
      freshness: 'checking',
      ...(entry.hasOlder ? { head: firstAnchor(entry.items), hasMoreOlder: true } : {}),
    })
  }

  private async awaitStored(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.storedRead,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STORED_TRANSCRIPT_WAIT_MS)
      }),
    ])
    clearTimeout(timer)
  }

  get sessionId(): SessionId {
    return this.options.sessionId
  }

  /** Materialization seam for the existing transcript worker. Rows observe byId. */
  get items(): TranscriptItem[] {
    this.snapshotItems ??= this.orderedItems.slice()
    return this.snapshotItems
  }

  getItem(id: string | undefined): TranscriptItem | undefined {
    return id === undefined ? undefined : this.byId.get(id)
  }

  position(id: string): number | undefined {
    const rank = this.itemPositions.get(id)
    return rank === undefined ? undefined : rank + this.positionOffset
  }

  hasUserEcho(text: string, paths: readonly string[] = []): boolean {
    if (!this.trackEchoes) throw new Error('The host must declare the userEcho transcript question')
    return paths.length > 0
      ? this.userPaths.has(JSON.stringify(paths))
      : this.userTexts.has(text.trim())
  }

  private moveEchoCount(
    counts: Pick<Map<string, number>, 'get' | 'set' | 'delete'>,
    before: string | undefined,
    after: string | undefined,
  ): void {
    if (before === after) return
    if (before !== undefined) {
      const count = counts.get(before) ?? 0
      if (count <= 1) counts.delete(before)
      else counts.set(before, count - 1)
    }
    if (after !== undefined) counts.set(after, (counts.get(after) ?? 0) + 1)
  }

  private fileFacts(item: TranscriptItem): void {
    this.userItems.set(item.id, item.role === 'user')
    this.userPrompts.set(item.id, item.role === 'user' && item.text.trim().length > 0)
    this.questions.set(item.id, isAskUserQuestion(item))
    if (this.trackRecordedTime) {
      const at = item.ts === undefined ? NaN : Date.parse(item.ts)
      if (Number.isFinite(at)) this.recordedAt.set(item.id, at)
      else this.recordedAt.delete(item.id)
      this.recordedItems.set(item.id, Number.isFinite(at))
    }
    if (this.trackEchoes) {
      const previous = this.userEchoes.get(item.id)
      const next =
        item.role === 'user'
          ? { text: item.text.trim(), paths: JSON.stringify(item.toolPaths ?? []) }
          : undefined
      this.moveEchoCount(this.userTexts, previous?.text, next?.text)
      this.moveEchoCount(this.userPaths, previous?.paths, next?.paths)
      if (next) this.userEchoes.set(item.id, next)
      else this.userEchoes.delete(item.id)
    }
    this.fileHandoffFacts(item)
  }

  /** Handoff prompt/answer predicates per ingested item version (POD-5652).
   *
   *  The prompt predicate mirrors `isOperatorPrompt`: user role, no
   *  interrupt, non-blank operator text after one envelope parse. The parse
   *  runs once here per ingested item and its result is retained; pair reads
   *  never re-parse. Answer tracking mirrors `pairLatestPromptAndAnswer`: a
   *  marked final answer wins, else the trailing non-blank assistant turn
   *  when no marker is held anywhere.
   */
  private fileHandoffFacts(item: TranscriptItem): void {
    let prompt = false
    if (item.role === 'user' && item.event !== 'interrupt' && item.text.trim().length > 0) {
      // A message context block is the server's (POD-7777): the prompt is the
      // person's message after it (the same rule as `isOperatorPrompt`).
      const split = messageContextOf(item)
      const folded = split !== null
      const machineSeed = folded && split !== null && !split.body.trim()
      if (!machineSeed) {
        const operatorText =
          transcriptActivityFacts(item).envelopes?.operatorText ??
          (folded && split !== null ? split.body : undefined)
        prompt = operatorText === undefined || operatorText !== ''
        if (prompt) this.handoffOperatorText.set(item.id, operatorText)
        else this.handoffOperatorText.delete(item.id)
      } else {
        this.handoffOperatorText.delete(item.id)
      }
    } else {
      this.handoffOperatorText.delete(item.id)
    }
    this.handoffPrompts.set(item.id, prompt)
    const marked = item.answer === true
    if (marked) this.handoffMarkedAnswers.add(item.id)
    else this.handoffMarkedAnswers.delete(item.id)
    this.handoffAnswers.set(item.id, marked)
    this.handoffAssistants.set(item.id, item.role === 'assistant' && item.text.trim().length > 0)
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    const connection = this.options.connection
    if (connection) {
      this.setConnected(connection.connected())
      if (!this.connected) this.connectionDown()
      this.unsubscribeConnection = connection.subscribe((connected) => {
        const reconnected = connected && this.connected === false
        this.setConnected(connected)
        if (!connected) {
          this.connectionDown()
          return
        }
        this.connectionUp()
        // The hub follows again from the held rev on its own; only a log that never read its
        // first page reads it now.
        if (reconnected && this.heldRev === undefined) void this.refresh().catch(() => {})
      })
    }
    const generation = this.generation
    const serial = ++this.readSerial
    try {
      await this.readNewest({}, serial)
    } catch {
      if (!this.accepts(generation, serial)) return
      // Only a failed read needs to wait for the offline fallback.
      if (!this.storedSettled) {
        await this.awaitStored()
        if (!this.accepts(generation, serial)) return
      }
      const fallback = this.stored
      this.patch({
        ...(this.orderedItems.length === 0 && fallback ? { items: fallback.items } : {}),
        hasMoreOlder: false,
        initialLoaded: true,
        subscriptionHealthy: false,
        freshness: this.orderedItems.length > 0 || fallback ? 'saved' : null,
        offlineAsOf: fallback?.savedAt ?? null,
      })
    }
  }

  async refresh(options: TranscriptRefreshOptions = {}): Promise<boolean> {
    if (this.disposed) return false
    return this.readNewest(options, ++this.readSerial)
  }

  /**
   * Follow again from the held rev (a view that becomes active again): what changed while it
   * was away arrives as a catch-up. Before the first page, that page is read again, superseding
   * one still in flight.
   */
  refollow(): void {
    if (this.disposed || !this.started) return
    if (this.heldRev === undefined || !this.followHandle) {
      void this.refresh().catch(() => {})
      return
    }
    this.catchingUp = true
    this.followHandle.refollow()
  }

  /**
   * The session's history from before the item store is now stored on the server (POD-9195). The
   * follow does not send it (its rev is 0), and a chat that reached the end before asks no
   * further: this makes it page back again, from its oldest message. An empty chat reads its
   * newest page. Answers whether older messages can be paged in that could not before.
   */
  @action historyStored(): boolean {
    this.historyDone = true
    return this.askOlderAgain()
  }

  /** The machine that holds the older messages is back (POD-9520): a chat that could not read them
   *  while it was away asks once more, as {@link historyStored} does. */
  @action machineBack(): boolean {
    return this.onMachine === 'offline' && this.askOlderAgain()
  }

  private askOlderAgain(): boolean {
    if (this.disposed || !this.endedBeforeHistory) return false
    this.endedBeforeHistory = false
    const head = this.head ?? firstAnchor(this.orderedItems)
    if (head === undefined) {
      void this.refresh().catch(() => {})
      return false
    }
    this.patch({ head, hasMoreOlder: true })
    return true
  }

  /** Whether a page leaves older messages to page in. One read before the history was stored
   *  cannot say that there are none; nor can an empty one whose machine had no history, which the
   *  server may still fill from its own copy (POD-9204). */
  private moreThan(page: TranscriptPage): boolean {
    const early =
      !page.hasMore &&
      (page.historyState === null || (page.historyState === 'none' && page.items.length === 0))
    this.endedBeforeHistory = early && !this.historyDone
    return page.hasMore || (early && this.historyDone)
  }

  @action private setConnected(connected: boolean): void {
    this.connected = connected
  }

  /** The live connection went down: the chat says it is behind once it stays down. */
  private connectionDown(): void {
    this.downAt ??= Date.now()
    if (this.behindTimer !== null) return
    this.behindTimer = setTimeout(() => {
      this.behindTimer = null
      if (this.disposed || !this.started || this.downAt === null) return
      this.patch({ behindSince: this.downAt })
    }, TRANSCRIPT_BEHIND_AFTER_MS)
  }

  /** The live connection is back: "behind" stays until the follow has caught up. */
  private connectionUp(): void {
    this.downAt = null
    this.clearBehindTimer()
  }

  private clearBehindTimer(): void {
    if (this.behindTimer === null) return
    clearTimeout(this.behindTimer)
    this.behindTimer = null
  }

  private async readNewest(options: TranscriptRefreshOptions, serial: number): Promise<boolean> {
    if (this.disposed) return false
    const generation = this.generation
    if (options.disclose && this.orderedItems.length > 0) this.patch({ freshness: 'checking' })
    try {
      const read = await this.options.source.read({
        sessionId: this.options.sessionId,
        direction: 'before',
        limit: this.initialLimit,
      })
      if (!this.accepts(generation, serial)) return false
      // Send the page revision before indexing items and notifying the graph.
      // Socket replies run in a later task, after this synchronous page install.
      this.heldRev = read.rev ?? 0
      this.startFollow()
      const page: TranscriptPage = { ...read, items: read.items.map(keyedTranscriptItem) }
      const boundary = this.options.retainFrom?.()
      const retainsBoundary =
        boundary !== undefined &&
        this.byId.has(boundary) &&
        (this.initialLoaded || page.items.some((item) => this.byId.has(item.id)))
      const retainHistory =
        !page.reset &&
        this.orderedItems.length > 0 &&
        ((this.initialLoaded && this.options.retainHistory?.() === true) || retainsBoundary)
      if (!retainHistory) this.windowEpoch += 1
      if (!retainHistory) this.pagedBack = false
      // A cached chat can already be on screen when the first server page arrives.
      // If they start at the same item, that page also tells us whether anything
      // precedes it. Keep the old paging position only for a different prefix.
      const retainPaging = retainHistory && this.orderedItems[0]?.id !== page.items[0]?.id
      const savedOnly = retainPaging && !this.pageRead
      const status: Partial<TranscriptState> = {
        head: retainPaging
          ? (this.head ?? (savedOnly ? firstAnchor(this.orderedItems) : undefined) ?? page.head)
          : page.head,
        tail: page.tail,
        hasMoreOlder: savedOnly || (retainPaging ? this.hasMoreOlder : this.moreThan(page)),
        loadingOlder: retainHistory ? this.loadingOlder : false,
        initialLoaded: true,
        pageRead: true,
        onMachine: retainPaging ? this.onMachine : page.onMachine,
        subscriptionHealthy: page.items.length > 0,
        freshness: this.freshness === null ? null : page.items.length > 0 ? 'rendering' : 'saved',
        offlineAsOf: null,
      }
      if (retainHistory) {
        this.applyFrame(page.items, status)
      } else {
        const reconciled = page.reset
          ? mergeTranscriptFrame([], page.items)
          : reconcileNewestPage(this.orderedItems, page.items)
        const bounded = this.boundFollowingWindow(reconciled)
        const items = sameTranscriptItems(this.orderedItems, bounded.items)
          ? this.orderedItems
          : bounded.items
        this.patch({ items, ...status, ...bounded.paging })
        if (items.length > 0 || page.reset) this.writeCache({ replace: page.reset === true })
      }
      return true
    } catch (error) {
      if (this.accepts(generation, serial) && this.orderedItems.length > 0) {
        this.patch({ freshness: 'saved' })
      }
      throw error
    }
  }

  async loadOlder(): Promise<boolean> {
    if (this.disposed || this.loadingOlder || !this.hasMoreOlder) return false
    const generation = this.generation
    const epoch = this.windowEpoch
    const cache = this.options.cache
    const oldest = this.ids[0]
    if (!cache && this.head === undefined) return false
    this.patch({ loadingOlder: true })
    try {
      // The device first; the server only past the oldest stored message.
      if (cache && oldest !== undefined) {
        // loadBefore flushes pending writes and needs the stored anchor's sequence.
        if (!this.storedSettled) {
          await this.awaitStored()
          if (this.disposed || generation !== this.generation || epoch !== this.windowEpoch)
            return false
        }
        const stored = await cache
          .loadBefore(this.options.sessionId, oldest, this.pageLimit)
          .catch(() => undefined)
        if (this.disposed || generation !== this.generation || epoch !== this.windowEpoch)
          return false
        const fresh = stored
          ? freshOlderTranscriptPage(stored.items, this.orderedItems, this.itemPositions)
          : []
        if (fresh.length > 0) {
          this.pagedBack = true
          this.prepend(fresh, {
            head: firstAnchor(fresh) ?? this.head,
            hasMoreOlder: true,
          })
          return true
        }
      }
      const anchor = this.head
      if (anchor === undefined) return false
      const page = await this.options.source.read({
        sessionId: this.options.sessionId,
        anchor,
        direction: 'before',
        limit: this.pageLimit,
      })
      if (this.disposed || generation !== this.generation || epoch !== this.windowEpoch)
        return false
      if (page.reset) {
        this.windowEpoch += 1
        this.pagedBack = true
        const items = mergeTranscriptFrame([], page.items)
        this.patch({
          items,
          head: page.head,
          tail: page.tail,
          hasMoreOlder: this.moreThan(page),
          onMachine: page.onMachine,
        })
        this.writeCache({ replace: true })
        return true
      }
      const fresh = freshOlderTranscriptPage(page.items, this.orderedItems, this.itemPositions)
      if (fresh.length > 0) this.pagedBack = true
      const head = page.head ?? firstAnchor(fresh) ?? anchor
      const status = {
        head,
        hasMoreOlder: page.items.length > 0 && fresh.length === 0 ? false : this.moreThan(page),
        onMachine: page.onMachine,
      }
      if (fresh.length > 0) this.prepend(fresh, status)
      else this.patch(status)
      return fresh.length > 0
    } finally {
      if (!this.disposed && generation === this.generation) this.patch({ loadingOlder: false })
    }
  }

  @action markRendered(): void {
    if (this.freshness === 'rendering') this.patch({ freshness: null })
  }

  /** Release live resources while keeping the controller restartable by an adapter effect. */
  stop(): void {
    if (!this.started) return
    this.started = false
    this.generation += 1
    this.readSerial += 1
    this.followHandle?.close()
    this.unsubscribeConnection?.()
    this.followHandle = null
    this.unsubscribeConnection = null
    this.catchingUp = true
    this.downAt = null
    this.clearBehindTimer()
  }

  dispose(): void {
    if (this.disposed) return
    this.stop()
    this.disposed = true
    if (this.pendingStoredWrite) this.markStoredSettled()
    this.releaseStored?.()
    this.releaseStored = undefined
  }

  private accepts(generation: number, serial: number): boolean {
    return !this.disposed && generation === this.generation && serial === this.readSerial
  }

  /** Follow from the held rev: a first follow, or again from a new page's rev. */
  private startFollow(): void {
    if (this.disposed || !this.started) return
    this.catchingUp = true
    if (this.followHandle) {
      this.followHandle.refollow()
      return
    }
    this.followHandle = this.options.source.follow(
      this.options.sessionId,
      () => this.heldRev ?? 0,
      (event) => {
        if (this.options.enqueueFrame) this.options.enqueueFrame(() => this.onFollow(event))
        else this.onFollow(event)
      },
    )
  }

  /**
   * ONE EVENT OF THE FOLLOW (POD-9057). Items are placed by seq and replace by key; a held item
   * never goes back to an older rev. After `following`, a pushed item takes the rev after the
   * held one; one further on means something was missed, and the log follows again from the rev
   * it holds.
   */
  @action private onFollow(event: TranscriptFollowEvent): void {
    if (this.disposed || !this.started) return
    switch (event.kind) {
      case 'subscribing':
        this.catchingUp = true
        return
      case 'following':
        this.heldRev = event.rev
        this.catchingUp = false
        this.patch({
          subscriptionHealthy: true,
          behindSince: null,
          ...(this.freshness === 'checking' ? { freshness: 'rendering' as const } : {}),
        })
        return
      case 'reread':
        void this.refresh().catch(() => {})
        return
      case 'items': {
        const items = event.items.map(keyedTranscriptItem)
        if (!this.catchingUp && this.heldRev !== undefined) {
          let gap = false
          for (const item of items) {
            const rev = item.rev
            if (rev === undefined || rev <= this.heldRev) continue
            if (rev === this.heldRev + 1 && !gap) this.heldRev = rev
            else gap = true
          }
          if (gap) {
            this.catchingUp = true
            this.followHandle?.refollow()
          }
        }
        this.applyFrame(items)
        return
      }
    }
  }

  @action merge(frame: TranscriptItem[], meta: { reset: boolean } = { reset: false }): void {
    if (this.disposed) return
    if (meta.reset) {
      this.windowEpoch += 1
      // A reset is authoritative even when the replacement is empty and
      // the follow-up paging read fails. It must remove held/cache rows now.
      const bounded = this.boundFollowingWindow(mergeTranscriptFrame([], frame))
      const items = bounded.items
      this.patch({
        items,
        head: undefined,
        tail: items.at(-1)?.cursor,
        hasMoreOlder: false,
        loadingOlder: false,
        subscriptionHealthy: false,
        ...bounded.paging,
      })
      this.writeCache({ replace: true })
      void this.refresh({ disclose: true }).catch(() => {})
      return
    }
    this.applyFrame(frame)
  }

  @action private applyFrame(
    frame: readonly TranscriptItem[],
    status?: Partial<TranscriptState>,
  ): void {
    const changed: TranscriptItem[] = []
    const added: TranscriptItem[] = []
    const insertions: TranscriptGraphInsertion[] = []
    // The source action owns mutable order; immutable array snapshots are
    // materialized only by a reader that actually requests the whole window.
    // The lowest seq held: an item placed below it while older items are not loaded is outside
    // the window, and the page that loads them reads it from the store.
    let lowest: number | undefined | null = null
    const lowestHeld = () => {
      lowest ??= this.hasMoreOlder
        ? this.orderedItems.find((held) => held.seq !== undefined)?.seq
        : undefined
      return lowest
    }
    for (const item of new Map(frame.map((item) => [item.id, item])).values()) {
      const position = this.position(item.id)
      if (position !== undefined) {
        const held = this.orderedItems[position]!
        if (sameTranscriptItem(held, item)) continue
        // Never back to an older version: a push read before a newer page arrives after it.
        if (held.rev !== undefined && item.rev !== undefined && item.rev < held.rev) continue
        this.orderedItems[position] = item
      } else {
        if (item.seq !== undefined) {
          const below = lowestHeld()
          if (below !== undefined && item.seq < below) continue
        }
        const insertion = seqInsertionIndex(this.orderedItems, item)
        const at = insertion < 0 ? this.orderedItems.length : insertion
        insertions.push({ id: item.id, before: this.ids[at] })
        this.orderedItems.splice(at, 0, item)
        this.ids.splice(at, 0, item.id)
        for (let index = at; index < this.orderedItems.length; index++)
          this.itemPositions.set(this.orderedItems[index]!.id, index - this.positionOffset)
        added.push(item)
      }
      const frozen = freezePlain(item)
      this.byId.set(item.id, frozen)
      this.fileFacts(frozen)
      changed.push(frozen)
    }
    if (changed.length === 0) {
      if (status) {
        this.patch(status)
        if (status.freshness === 'rendering') this.publishChanges([], [], false, false)
        if (this.orderedItems.length > 0) this.writeCache()
      }
      return
    }
    this.snapshotItems = undefined
    const retainHistory = this.options.retainHistory ? this.options.retainHistory() : this.pagedBack
    const limit = this.initialLimit * 2
    let trimmed = false
    const removed: string[] = []
    if (!retainHistory && !this.loadingOlder && this.orderedItems.length > limit) {
      const keep = this.options.retainFrom?.()
      const boundary = keep === undefined ? undefined : this.position(keep)
      const drop = Math.min(this.orderedItems.length - limit, boundary ?? Infinity)
      const first = this.orderedItems[drop]
      const head = first ? pageAnchor(first) : undefined
      if (drop > 0 && head) {
        for (const item of this.orderedItems.splice(0, drop)) {
          removed.push(item.id)
          this.removeFacts(item.id)
        }
        this.positionOffset -= drop
        this.ids.splice(0, drop)
        this.head = head
        this.hasMoreOlder = true
        trimmed = true
      }
    }
    this.tail = this.orderedItems.at(-1)?.cursor ?? this.tail
    this.freshness = this.freshness === null ? null : 'rendering'
    if (status) this.patch(status)
    this.publishChanges(
      changed.filter((item) => this.byId.has(item.id)),
      added.filter((item) => this.byId.has(item.id)),
      false,
      added.length > 0 || trimmed,
      insertions.filter((insertion) => this.byId.has(insertion.id)),
      removed,
    )
    this.writeCache()
  }

  /** Hand the device store the window. It is read lazily, when the coalesced write lands. */
  private writeCache(options?: TranscriptCacheWriteOptions): void {
    // A fast server can win before the cache knows any stored sequence numbers.
    // Diffing against an empty mirror would clear even overlapping older history.
    // Defer only persistence until the initial read settles or its stall timer fires.
    if (!this.storedSettled) {
      if (!this.pendingStoredWrite?.replace) this.pendingStoredWrite = options ?? {}
      return
    }
    this.options.cache?.write(this.sessionId, () => this.items, options)
  }

  private removeFacts(id: string): void {
    this.userItems.set(id, false)
    this.userPrompts.set(id, false)
    this.questions.set(id, false)
    this.handoffPrompts.set(id, false)
    this.handoffAnswers.set(id, false)
    this.handoffAssistants.set(id, false)
    this.handoffOperatorText.delete(id)
    this.handoffMarkedAnswers.delete(id)
    this.recordedItems.set(id, false)
    this.recordedAt.delete(id)
    const echo = this.userEchoes.get(id)
    this.moveEchoCount(this.userTexts, echo?.text, undefined)
    this.moveEchoCount(this.userPaths, echo?.paths, undefined)
    this.userEchoes.delete(id)
    this.byId.delete(id)
    this.itemPositions.delete(id)
  }

  private publishChanges(
    changed: readonly TranscriptItem[],
    added: readonly TranscriptItem[],
    rebuild: boolean,
    orderChanged = rebuild,
    insertions?: readonly TranscriptGraphInsertion[],
    removed?: readonly string[],
  ): void {
    this.latestOperatorPrompt = this.getItem(this.userPrompts.latest())?.text ?? null
    const question = this.getItem(this.questions.latest())
    this.pendingQuestion = question && !question.toolResult ? question : null
    this.maintainHandoffPair()
    const recorded = this.recordedItems.latest()
    this.latestRecordedAt = recorded === undefined ? null : (this.recordedAt.get(recorded) ?? null)
    this.latestUserId = this.userItems.latest() ?? null
    this.options.onChange?.({ changed, added, rebuild, orderChanged, insertions, removed })
  }

  /** Recompute the handoff pair from retained per-item facts (POD-5652).
   *
   *  Tracker heads plus point lookups only: no scan of held rows, no
   *  re-parse. The published reference is replaced only when the pair's
   *  identity changes, so frames that cannot move the pair cost a key
   *  compare and keep every observer quiet.
   */
  private maintainHandoffPair(): void {
    const promptId = this.handoffPrompts.latest()
    const prompt = promptId === undefined ? undefined : this.getItem(promptId)
    if (prompt === undefined || promptId === undefined) {
      this.handoffPairIds = undefined
      if (this.latestHandoffPair !== null) this.latestHandoffPair = null
      return
    }
    const promptPos = this.position(promptId)
    let answer: TranscriptItem | undefined
    let legacy = false
    if (promptPos !== undefined) {
      const markedId = this.handoffAnswers.latest()
      if (markedId !== undefined) {
        const markedPos = this.position(markedId)
        if (markedPos !== undefined && markedPos > promptPos) {
          answer = this.getItem(markedId)
        }
      }
      if (answer === undefined && this.handoffMarkedAnswers.size === 0) {
        const assistantId = this.handoffAssistants.latest()
        if (assistantId !== undefined) {
          const assistantPos = this.position(assistantId)
          if (assistantPos !== undefined && assistantPos > promptPos) {
            answer = this.getItem(assistantId)
            legacy = answer !== undefined
          }
        }
      }
    }
    const operatorText = this.handoffOperatorText.get(promptId)
    const prev = this.handoffPairIds
    if (
      prev &&
      prev.prompt === prompt &&
      prev.answer === answer &&
      prev.legacy === legacy &&
      prev.operatorText === operatorText
    ) {
      return
    }
    this.handoffPairIds = { prompt, answer, legacy, operatorText }
    const itemKey = (item: TranscriptItem): string => item.cursor ?? item.id
    this.latestHandoffPair = {
      sessionId: this.sessionId,
      prompt: {
        item: operatorText === undefined ? prompt : { ...prompt, text: operatorText },
        anchor: { sessionId: this.sessionId, itemKey: itemKey(prompt) },
      },
      ...(answer
        ? {
            answer: {
              item: answer,
              anchor: { sessionId: this.sessionId, itemKey: itemKey(answer) },
              legacy,
            },
          }
        : {}),
    }
  }

  @action private prepend(fresh: TranscriptItem[], status: Partial<TranscriptState>): void {
    const before = this.ids[0]
    this.positionOffset += fresh.length
    this.orderedItems.unshift(...fresh)
    this.snapshotItems = undefined
    fresh.forEach((item, index) => {
      this.itemPositions.set(item.id, index - this.positionOffset)
      this.byId.set(item.id, freezePlain(item))
      this.fileFacts(item)
    })
    this.ids.splice(0, 0, ...fresh.map((item) => item.id))
    this.patch(status)
    this.publishChanges(
      fresh,
      fresh,
      false,
      true,
      fresh.map((item) => ({ id: item.id, before })),
    )
  }

  private boundFollowingWindow(items: TranscriptItem[]): {
    items: TranscriptItem[]
    paging?: Pick<TranscriptState, 'head' | 'hasMoreOlder'>
  } {
    const retainHistory = this.options.retainHistory ? this.options.retainHistory() : this.pagedBack
    const limit = this.initialLimit * 2
    if (retainHistory || this.loadingOlder || items.length <= limit) return { items }
    const keep = this.options.retainFrom?.()
    const boundary = keep === undefined ? -1 : items.findIndex((item) => item.id === keep)
    const drop = Math.min(items.length - limit, boundary < 0 ? Infinity : boundary)
    if (drop === 0) return { items }
    const tail = items.slice(drop)
    // Keep the authority's original page head until an actual trim, then page
    // from the first retained item so the omitted prefix remains recoverable.
    const head = tail[0] ? pageAnchor(tail[0]) : undefined
    if (!head) return { items }
    return { items: tail, paging: { head, hasMoreOlder: true } }
  }

  @action private patch(patch: Partial<TranscriptState>): void {
    const next = patch.items
    let change: TranscriptChange | undefined
    if (next && next !== this.orderedItems) {
      const changed = next
      const added = changed.filter((item) => !this.byId.has(item.id))
      this.itemPositions.clear()
      this.positionOffset = 0
      this.userPrompts.clear()
      this.userItems.clear()
      this.questions.clear()
      this.handoffPrompts.clear()
      this.handoffAnswers.clear()
      this.handoffAssistants.clear()
      this.handoffOperatorText.clear()
      this.handoffMarkedAnswers.clear()
      this.recordedAt.clear()
      this.recordedItems.clear()
      this.userEchoes.clear()
      this.userTexts.clear()
      this.userPaths.clear()
      const retained = new Set(next.map((item) => item.id))
      for (const id of this.byId.keys()) if (!retained.has(id)) this.byId.delete(id)
      next.forEach((item, index) => {
        this.itemPositions.set(item.id, index)
        this.fileFacts(item)
      })
      for (const item of changed) {
        freezePlain(item)
        const held = this.byId.get(item.id)
        if (!held || !sameTranscriptItem(held, item)) this.byId.set(item.id, freezePlain(item))
      }
      const ids = next.map((item) => item.id)
      if (ids.length !== this.ids.length || ids.some((id, index) => this.ids[index] !== id))
        this.ids.replace(ids)
      this.orderedItems = next.slice()
      this.snapshotItems = next
      this.latestOperatorPrompt = this.getItem(this.userPrompts.latest())?.text ?? null
      const question = this.getItem(this.questions.latest())
      this.pendingQuestion = question && !question.toolResult ? question : null
      this.maintainHandoffPair()
      const recorded = this.recordedItems.latest()
      this.latestRecordedAt =
        recorded === undefined ? null : (this.recordedAt.get(recorded) ?? null)
      this.latestUserId = this.userItems.latest() ?? null
      // The owning conversation retires sends inside this same action.
      change = { changed, added, rebuild: true, orderChanged: true }
    }
    const { items: _items, sessionId: _sessionId, ...status } = patch
    Object.assign(this, status)
    // A same-content refresh still completes presentation of a seeded window.
    if (!change && next && patch.freshness === 'rendering')
      change = { changed: [], added: [], rebuild: false }
    if (change) this.options.onChange?.(change)
  }
}

/**
 * Where a page read before `item` starts: the server's anchor of its seq (`s:<seq>`, the form a
 * page's `head` takes, POD-9056), or, for an item saved on the device before items carried a
 * seq, its cursor, which the server answers with the newest page.
 */
function pageAnchor(item: TranscriptItem): string | undefined {
  return item.seq !== undefined ? `s:${item.seq}` : item.cursor
}

/** The anchor of the first item that has one. */
function firstAnchor(items: readonly TranscriptItem[]): string | undefined {
  for (const item of items) {
    const anchor = pageAnchor(item)
    if (anchor !== undefined) return anchor
  }
  return undefined
}
