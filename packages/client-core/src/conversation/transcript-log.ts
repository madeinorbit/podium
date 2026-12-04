import type { SessionId, TranscriptItem } from '@podium/model'
import { action, observable, observableRef } from 'mobx'
import type {
  TranscriptActivity,
  TranscriptCacheEntry,
  TranscriptCacheWriteOptions,
  TranscriptFreshness,
  TranscriptPage,
  TranscriptReadRequest,
  TranscriptRefreshOptions,
  TranscriptSourceOptions,
  TranscriptState,
} from '../transcript/contracts'
import {
  TRANSCRIPT_ACTIVITY_SETTLE_MS,
  TRANSCRIPT_LIVE_HEARTBEAT_MS,
} from '../transcript/contracts'
import {
  dedupeTranscriptItems,
  freshOlderTranscriptPage,
  LatestTranscriptId,
  mergeTranscriptFrame,
  reconcileTranscriptSnapshot,
  sameTranscriptItem,
  sameTranscriptItems,
} from '../transcript/merge'
import { isAskUserQuestion } from '../values/ask-question'
import { messageContextOf, transcriptActivityFacts } from '../values/chat'
import {
  compareCursorPositions,
  cursorInsertionIndex,
  decodeCursorPosition,
} from '../values/cursor-order'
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
  /** The conversation owns real-time scheduling; a standalone log merges immediately. */
  enqueueFrame?: (items: TranscriptItem[], meta: { reset: boolean }) => void
  onChange?: (change: TranscriptChange) => void
  /** Headless threads prepend machine-authored seed/delta blocks; those are
   *  not operator prompts. Mirrors the handoff prompt predicate. */
  collapseMachineContext?: boolean
}

/** How long start() waits for the device's stored page before reading the network
 *  anyway. The read is usually done long before; a slow disk must not hold the chat. */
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
  @observable accessor offlineMachineName: string | null = null
  private readonly initialLimit: number
  private readonly pageLimit: number
  private started = false
  private disposed = false
  private generation = 0
  private readSerial = 0
  private windowEpoch = 0
  private unsubscribeTranscript: (() => void) | null = null
  private unsubscribeConnection: (() => void) | null = null
  private lastConnected: boolean | null = null
  private activity: TranscriptActivity | null = null
  /** The row signal as of the last read that made this window current. */
  private reconciledSignal: string | null = null
  /** Older pages are loaded; a newest-window read would drop them. */
  private pagedBack = false
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private probing: Promise<boolean> | null = null
  /** The device's stored page (POD-5801): requested at construction, painted when
   *  it lands if nothing newer is held, and the offline fallback after that. */
  private storedRead: Promise<void> | undefined
  private stored: TranscriptCacheEntry | undefined
  private seededFromStore = false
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

    // Read the stored page at once, so it is usually painted before start()
    // and always before any network reply (start() waits for it, briefly).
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
      // A stalled store gets the same brief wait the first read gives it; past
      // that the host may show its loading placeholder.
      const stall = setTimeout(() => this.markStoredSettled(), STORED_TRANSCRIPT_WAIT_MS)
      void this.storedRead.finally(() => clearTimeout(stall))
    }
  }

  @action private markStoredSettled(): void {
    this.storedSettled = true
  }

  @action private seedFromStore(entry: TranscriptCacheEntry | undefined): void {
    if (this.disposed || !entry?.items.length) return
    this.stored = entry
    // Memory or the server got here first; the stored page is only the fallback.
    if (this.initialLoaded || this.orderedItems.length > 0) return
    this.seededFromStore = true
    // Paging back is offered from the seed only when the device holds older
    // messages; otherwise the server's read supplies the anchor, as before.
    this.patch({
      items: entry.items,
      freshness: 'checking',
      ...(entry.hasOlder
        ? { head: entry.items.find((item) => item.cursor)?.cursor, hasMoreOlder: true }
        : {}),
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
      const folded =
        split !== null && (this.options.collapseMachineContext === true || !split.legacy)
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
      this.lastConnected = connection.connected()
      this.unsubscribeConnection = connection.subscribe((connected) => {
        const reconnected = connected && this.lastConnected === false
        this.lastConnected = connected
        if (reconnected) void this.refresh({ disclose: true }).catch(() => {})
      })
    }
    this.syncHeartbeat()
    const generation = this.generation
    if (this.storedRead) {
      await this.awaitStored()
      if (this.disposed || !this.started || generation !== this.generation) return
    }
    // Reopened from the device: ask only for what came after it.
    const anchor = this.seededFromStore ? this.storedAnchor() : undefined
    const serial = ++this.readSerial
    const initialRefresh = anchor
      ? this.readAfterStored(anchor, serial)
      : this.readNewest({}, serial)
    try {
      await initialRefresh
    } catch {
      if (!this.accepts(generation, serial)) return
      const fallback = this.stored
      this.patch({
        ...(this.orderedItems.length === 0 && fallback ? { items: fallback.items } : {}),
        hasMoreOlder: false,
        initialLoaded: true,
        subscriptionHealthy: false,
        freshness: this.orderedItems.length > 0 || fallback ? 'saved' : null,
        offlineAsOf: fallback?.savedAt ?? null,
      })
      this.attachSubscription(undefined)
    }
  }

  async refresh(options: TranscriptRefreshOptions = {}): Promise<boolean> {
    if (this.disposed) return false
    return this.readNewest(options, ++this.readSerial)
  }

  /**
   * Where a reopened chat's delta starts: the stored message BEFORE the newest
   * one. The newest may have been saved mid-stream (it is written on a throttle
   * and again when it freezes), so it is read again rather than trusted.
   */
  private storedAnchor(): { index: number; cursor: string } | undefined {
    for (let index = this.orderedItems.length - 2; index >= 0; index--) {
      const cursor = this.orderedItems[index]!.cursor
      if (cursor) return { index, cursor }
    }
    return undefined
  }

  /**
   * THE REOPEN DELTA (POD-5801): the messages after the stored ones, through the
   * same authority read with `direction: 'after'`.
   *
   * Only a page that provably continues the stored run is merged. A reader that
   * cannot find the anchor answers with the transcript's OLDEST page, and
   * appending that would put ancient messages under the stored ones — so the
   * page must start with the stored message after the anchor, or with an item
   * the cursor order places after the anchor in the same file. Anything else (a
   * reset, more than one page of news, a different file) falls back to the
   * newest-window read every chat used before, which reconciles from scratch.
   */
  private async readAfterStored(
    anchor: { index: number; cursor: string },
    serial: number,
  ): Promise<boolean> {
    const generation = this.generation
    const signal = this.activity?.signal
    const page = await this.readOrSaved(generation, serial, {
      sessionId: this.options.sessionId,
      anchor: anchor.cursor,
      direction: 'after',
      limit: this.initialLimit,
    })
    if (!this.accepts(generation, serial)) return false
    const kept = this.orderedItems.slice(0, anchor.index + 1)
    if (
      page.reset ||
      page.hasMore ||
      !continuesStored(kept[anchor.index]!, this.orderedItems[anchor.index + 1], page.items)
    ) {
      return this.readNewest({}, serial)
    }
    this.reconciledSignal = signal ?? this.activity?.signal ?? null
    const merged = dedupeTranscriptItems([...kept, ...page.items])
    const bounded = this.boundFollowingWindow(merged)
    const items = sameTranscriptItems(this.orderedItems, bounded.items)
      ? this.orderedItems
      : bounded.items
    this.patch({
      items,
      tail: items.at(-1)?.cursor ?? this.tail,
      // The delta says nothing about older history: one page back asks.
      head: this.head ?? items.find((item) => item.cursor)?.cursor,
      hasMoreOlder: true,
      initialLoaded: true,
      subscriptionHealthy: true,
      freshness: this.freshness === null ? null : 'rendering',
      offlineAsOf: null,
      offlineMachineName: page.offline?.machineName ?? null,
      ...bounded.paging,
    })
    this.writeCache()
    this.attachSubscription(items.at(-1)?.cursor ?? anchor.cursor)
    this.scheduleSettle()
    return true
  }

  private async readOrSaved(
    generation: number,
    serial: number,
    request: TranscriptReadRequest,
  ): Promise<TranscriptPage> {
    try {
      return await this.options.source.read(request)
    } catch (error) {
      if (this.accepts(generation, serial) && this.orderedItems.length > 0) {
        this.patch({ freshness: 'saved' })
      }
      throw error
    }
  }

  private async readNewest(options: TranscriptRefreshOptions, serial: number): Promise<boolean> {
    if (this.disposed) return false
    const generation = this.generation
    // Stamped as of the read's START: activity that lands while it is in
    // flight may not be in it, and must still earn its own reconcile. A read
    // that began before any row was observed (a host that starts the
    // controller first) takes the row as of its completion instead, rather
    // than paying a second read on every mount.
    const signal = this.activity?.signal
    if (options.disclose && this.orderedItems.length > 0) this.patch({ freshness: 'checking' })
    try {
      const page = await this.options.source.read({
        sessionId: this.options.sessionId,
        direction: 'before',
        limit: this.initialLimit,
      })
      if (!this.accepts(generation, serial)) return false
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
      this.reconciledSignal = signal ?? this.activity?.signal ?? null
      if (!retainHistory) this.pagedBack = false
      const status: Partial<TranscriptState> = {
        head: retainHistory ? (this.head ?? page.head) : page.head,
        tail: page.tail,
        hasMoreOlder: retainHistory ? this.hasMoreOlder : page.hasMore,
        loadingOlder: retainHistory ? this.loadingOlder : false,
        initialLoaded: true,
        subscriptionHealthy: page.items.length > 0,
        freshness: this.freshness === null ? null : page.items.length > 0 ? 'rendering' : 'saved',
        offlineAsOf: null,
        offlineMachineName: page.offline?.machineName ?? null,
      }
      if (retainHistory) {
        this.applyFrame(page.items, status)
      } else {
        const reconciled = page.reset
          ? mergeTranscriptFrame([], page.items)
          : reconcileTranscriptSnapshot(this.orderedItems, page.items, page.items.at(-1)?.cursor)
        const bounded = this.boundFollowingWindow(reconciled)
        const items = sameTranscriptItems(this.orderedItems, bounded.items)
          ? this.orderedItems
          : bounded.items
        this.patch({ items, ...status, ...bounded.paging })
        if (items.length > 0 || page.reset) this.writeCache({ replace: page.reset === true })
      }
      // Stream catch-up anchors on the newest NATIVE item cursor (POD-4300:
      // page head/tail live in history-cursor space and never match the
      // server's replay buffer). An empty page has no native cursor, so fall
      // back to the read's tail — the live edge the authority reported — or
      // the subscription joins silently and misses the read→subscribe gap.
      this.attachSubscription(page.items.at(-1)?.cursor ?? page.tail)
      this.scheduleSettle()
      return true
    } catch (error) {
      if (this.accepts(generation, serial) && this.orderedItems.length > 0) {
        this.patch({ freshness: 'saved' })
      }
      throw error
    }
  }

  async probe(options: TranscriptRefreshOptions = {}): Promise<boolean> {
    if (this.disposed) return false
    const generation = this.generation
    const serial = ++this.readSerial
    if (options.disclose && this.orderedItems.length > 0) this.patch({ freshness: 'checking' })
    let page: TranscriptPage
    try {
      page = await this.options.source.read({
        sessionId: this.options.sessionId,
        direction: 'before',
        limit: 1,
      })
    } catch (error) {
      if (this.accepts(generation, serial) && this.orderedItems.length > 0) {
        this.patch({ freshness: 'saved' })
      }
      throw error
    }
    if (!this.accepts(generation, serial)) return false
    const offlineMachineName = page.offline?.machineName ?? null
    if (offlineMachineName !== this.offlineMachineName) {
      this.patch({ offlineMachineName })
    }
    const remote = page.items.at(-1)
    if (!remote) {
      if (this.orderedItems.length > 0) this.patch({ freshness: 'saved' })
      return true
    }
    const held = this.byId.get(remote.id)
    if (held && sameTranscriptItem(held, remote)) {
      if (this.freshness !== null) this.patch({ freshness: null })
      return true
    }
    return this.refresh({ disclose: true })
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
            head: fresh.find((item) => item.cursor)?.cursor ?? this.head,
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
        this.patch({ items, head: page.head, tail: page.tail, hasMoreOlder: page.hasMore })
        this.writeCache({ replace: true })
        return true
      }
      const fresh = freshOlderTranscriptPage(page.items, this.orderedItems, this.itemPositions)
      if (fresh.length > 0) this.pagedBack = true
      const head = page.head ?? fresh[0]?.cursor ?? anchor
      const status = {
        head,
        hasMoreOlder: page.items.length > 0 && fresh.length === 0 ? false : page.hasMore,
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
    this.unsubscribeTranscript?.()
    this.unsubscribeConnection?.()
    this.unsubscribeTranscript = null
    this.unsubscribeConnection = null
    this.clearSettle()
    this.syncHeartbeat()
  }

  dispose(): void {
    if (this.disposed) return
    this.stop()
    this.disposed = true
    this.releaseStored?.()
    this.releaseStored = undefined
  }

  /**
   * THE FEED MUST NOT GO QUIET [POD-701, POD-4643].
   *
   * The live stream is lossy by contract: a frame dropped on a reconnect, a
   * tailer that re-seeded without announcing it, or a server that never
   * forwarded an item (the acceptance run's gate rejected grok's final answer
   * after a daemon restart) leaves the window showing nothing new while the
   * session row visibly moves. The desktop chat has always reconciled against
   * the row and a heartbeat; the phone relied on the stream alone and sat on
   * "waiting its turn" until a reload. Both read through here now.
   *
   *   the ROW       when `signal` moves and settles, re-read the newest window.
   *   a HEARTBEAT   while `live`, probe the newest item every few seconds, for
   *                 activity that moves nothing on the row (a row stuck on
   *                 Working is exactly that).
   *
   * Both reconcile rather than replace, so a read that finds nothing new costs
   * one query and no render. Hosts with an explicit retention policy can keep
   * reconciling after paging: reading preserves history, following permits
   * trimming. Legacy hosts stand down while paged back. An unchanged signal
   * costs nothing.
   */
  observeActivity(activity: TranscriptActivity): void {
    this.activity = activity
    this.syncHeartbeat()
    this.scheduleSettle()
  }

  private scheduleSettle(): void {
    const signal = this.activity?.signal
    if (
      signal === undefined ||
      !this.started ||
      this.disposed ||
      !this.initialLoaded ||
      (this.pagedBack && !this.options.retainHistory) ||
      signal === this.reconciledSignal
    ) {
      this.clearSettle()
      return
    }
    this.clearSettle()
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      if (
        (this.pagedBack && !this.options.retainHistory) ||
        this.activity?.signal === this.reconciledSignal
      )
        return
      void this.refresh().catch(() => {})
    }, TRANSCRIPT_ACTIVITY_SETTLE_MS)
  }

  private clearSettle(): void {
    if (this.settleTimer === null) return
    clearTimeout(this.settleTimer)
    this.settleTimer = null
  }

  private syncHeartbeat(): void {
    const wanted = this.started && !this.disposed && this.activity?.live === true
    if (wanted && this.heartbeat === null) {
      this.heartbeat = setInterval(() => this.beat(), TRANSCRIPT_LIVE_HEARTBEAT_MS)
    } else if (!wanted && this.heartbeat !== null) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
  }

  private beat(): void {
    if (!this.initialLoaded || (this.pagedBack && !this.options.retainHistory) || this.probing)
      return
    if (this.options.visible && !this.options.visible()) return
    const probing = this.probe().catch(() => false)
    this.probing = probing
    void probing.finally(() => {
      if (this.probing === probing) this.probing = null
    })
  }

  private accepts(generation: number, serial: number): boolean {
    return !this.disposed && generation === this.generation && serial === this.readSerial
  }

  private attachSubscription(since: string | undefined): void {
    if (this.disposed) return
    // A refresh reconciles the held window but does not replace an intact live
    // stream. Keeping one subscription avoids duplicate listeners on warm
    // activation; stop/reset ownership still invalidates reads independently.
    if (this.unsubscribeTranscript) return
    this.unsubscribeTranscript = this.options.source.subscribe(
      this.options.sessionId,
      since,
      (frame, meta) => {
        if (this.options.enqueueFrame) this.options.enqueueFrame(frame, meta)
        else this.merge(frame, meta)
      },
    )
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
    for (const item of new Map(frame.map((item) => [item.id, item])).values()) {
      const position = this.position(item.id)
      if (position !== undefined) {
        if (sameTranscriptItem(this.orderedItems[position]!, item)) continue
        this.orderedItems[position] = item
      } else {
        const insertion = cursorInsertionIndex(this.orderedItems, item)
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
      const head = this.orderedItems[drop]?.cursor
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
    // Store readers accept the native item cursor as their opaque anchor. Keep
    // the authority's original page head until an actual trim, then page from
    // the first retained item so the omitted prefix remains recoverable.
    if (!tail[0]?.cursor) return { items }
    return { items: tail, paging: { head: tail[0].cursor, hasMoreOlder: true } }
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

/** The page continues the stored run after `anchor` (see `readAfterStored`). */
function continuesStored(
  anchor: TranscriptItem,
  storedNext: TranscriptItem | undefined,
  page: readonly TranscriptItem[],
): boolean {
  const first = page[0]
  if (!first || page.some((item) => item.id === anchor.id)) return false
  if (storedNext && first.id === storedNext.id) return true
  const from = decodeCursorPosition(anchor.cursor)
  const to = decodeCursorPosition(first.cursor)
  return (
    from !== null &&
    to !== null &&
    from.fileId === to.fileId &&
    compareCursorPositions(to, from) > 0
  )
}
