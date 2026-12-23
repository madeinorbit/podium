// Chat scroll code: a change here needs `bun run test:chat-scroll` on an agents VM (docs/agents/testing.md).
import {
  type TranscriptChange,
  TranscriptGraph,
  type TranscriptGraphInsertion,
  type TranscriptLog,
} from '@podium/client-core/conversation'
import {
  type ChatBlock,
  type ChatRow,
  type RenderableRow,
  type TranscriptSearchState,
  transcriptActivityFacts,
} from '@podium/client-core/values'
import { companion, lazy } from '@podium/mobx-helpers'
import {
  action,
  actionBound,
  compareShallow,
  compareStructural,
  observable,
  observableRef,
  runInAction,
} from 'mobx'
import {
  type TranscriptGraphSource,
  transcriptComputeClient,
  type WebTranscriptGraphResult,
} from './transcript-compute-client'
import {
  foldLayout,
  isProcessRow,
  NO_FOLDS,
  TurnFoldState,
  type TurnFolds,
  turnFolds,
} from './turn-fold'
import { PresentedTurn } from './turn-line-model'
import { rowIdentity } from './use-feed-arrivals'

export const RENDER_WINDOW = 300
export const INITIAL_LIMIT = 200
/** Items per older page. A page is applied to the transcript graph in one task
 * whose cost grows with its size; small pages keep that task short, and the
 * history preparer fetches them well ahead of the reader (POD-9018). */
export const PAGE_LIMIT = 160
const EMPTY_SEARCH: TranscriptSearchState = {
  matches: [],
  activeMatch: undefined,
  activeRow: undefined,
  position: 0,
  total: 0,
  filtering: false,
}
const EMPTY_BLOCKS: ChatBlock[] = []
const EMPTY_ROWS: ChatRow[] = []
/** Paging reveals older history through a preparer (the web feed's
 * HistoryReveal): it measures rows off-screen and enters them as shells.
 * Without one (tests, other hosts) a page is revealed in one step. */
export interface HistoryPreparer {
  /** More history is wanted now: reveal a prepared batch, prepare one, or fetch. */
  request(): void
}
const isUserPrompt = (row: ChatRow) =>
  row.kind === 'block' &&
  row.block.item.role === 'user' &&
  !row.block.item.event &&
  transcriptActivityFacts(row.block.item).envelopes === null

/** A source-owned transport journal survives coalesced and cancelled requests. */
class PresentationSource implements TranscriptGraphSource {
  version = 0
  needsReset = true
  private readonly changed = new Map<string, TranscriptLog['items'][number]>()
  private readonly insertions = new Map<string, TranscriptGraphInsertion>()
  private readonly removed = new Set<string>()
  constructor(
    readonly graph: TranscriptGraph,
    private readonly log: TranscriptLog,
  ) {}
  snapshot(): TranscriptLog['items'] {
    return this.log.items
  }
  record(change: TranscriptChange): void {
    if (
      !change.rebuild &&
      !change.changed.length &&
      !change.insertions?.length &&
      !change.removed?.length
    )
      return
    this.version++
    if (change.rebuild) {
      this.clear()
      this.needsReset = true
      return
    }
    if (this.needsReset) return
    for (const item of change.changed) {
      this.changed.set(item.id, item)
      this.removed.delete(item.id)
    }
    for (const insertion of change.insertions ?? []) this.insertions.set(insertion.id, insertion)
    for (const id of change.removed ?? []) {
      this.changed.delete(id)
      this.insertions.delete(id)
      this.removed.add(id)
    }
  }
  pending() {
    return {
      changed: [...this.changed.values()],
      insertions: [...this.insertions.values()],
      removed: [...this.removed],
    }
  }
  sent(): void {
    this.clear()
    this.needsReset = false
  }
  private clear(): void {
    this.changed.clear()
    this.insertions.clear()
    this.removed.clear()
  }
}

/** A mounted reader owns its worker demand, search and reading window. */
/** The window's first row and whether a jump revealed it. */
export interface WindowMark {
  readonly head: string | undefined
  readonly explicit: boolean
}

export class ConversationPresentation {
  @observableRef accessor result: WebTranscriptGraphResult | null = null
  @observable accessor query = ''
  @observable accessor cursor = 0
  @observable accessor renderCount = RENDER_WINDOW
  @observable accessor followTail = true
  @observable accessor deepeningSearch = false
  /** A far jump to a Find match is still on its way (POD-9198): the Find bar
   *  shows it with the mark it has for history still loading. */
  @observable accessor findJumping = false
  private log: TranscriptLog | undefined
  private graph: TranscriptGraph | undefined
  private ownsGraph = false
  private source: PresentationSource | undefined
  readonly renderedRow = companion((row: ChatRow) => new RenderedTranscriptRow(row, this))
  readonly folds = new TurnFoldState()
  readonly turn = companion((row: ChatRow) => new PresentedTurn(row, this))
  private readonly rowFacts = companion((row: ChatRow) => new TurnRowFacts(row, this))
  private readonly emptyMarkdown = new Map<string, string>()
  private request: AbortController | undefined
  private disposed = false
  private deepened = false
  @observable accessor heldHead: string | null = null
  /** Rows from this row to the render start are being prepared off-screen.
   * A row id, so a prepended page does not move it. */
  @observable accessor prepareHead: string | null = null
  /** An explicit jump (search, deep link) widened the window past the floor. */
  @observable accessor explicitReveal = false
  /** Source version the latest accepted worker result was computed from. */
  @observable accessor computedVersion = 0
  /** Source version once the last older page was applied. */
  @observable accessor olderVersion = 0
  preparer: HistoryPreparer | undefined

  constructor(
    private readonly client = transcriptComputeClient(),
    private readonly isPrompt: (row: ChatRow) => boolean = isUserPrompt,
  ) {}

  bind(log: TranscriptLog, graph?: TranscriptGraph): void {
    this.disposed = false
    this.log = log
    this.graph = graph ?? new TranscriptGraph(log.items)
    this.ownsGraph = graph === undefined
    this.source = new PresentationSource(this.graph, log)
    this.refresh()
  }
  /** Cold structural readers retained for explicit snapshot demands. */
  @lazy({ equals: compareShallow }) get blocks(): ChatBlock[] {
    return this.computeReady ? this.graph!.structuralBlocks : EMPTY_BLOCKS
  }
  @lazy({ equals: compareShallow }) get rows(): ChatRow[] {
    return this.computeReady ? this.graph!.structuralRows : EMPTY_ROWS
  }
  @lazy get blockCount(): number {
    return this.computeReady ? this.graph!.blockIds.length : 0
  }
  @lazy get rowCount(): number {
    return this.computeReady ? this.graph!.rowIds.length : 0
  }
  @lazy get rowVersion(): number {
    return this.graph?.version ?? 0
  }
  @lazy get lastAnswer() {
    return this.computeReady ? this.graph!.lastAnswer : { blockIndex: -1 }
  }
  @lazy get headKey(): string {
    const id = this.log?.ids[0]
    return id === undefined ? '' : (this.log?.byId.get(id)?.cursor ?? id)
  }
  @lazy get pendingAskIndex(): number {
    if (!this.computeReady) return -1
    const id = this.graph?.pendingQuestionId
    return id === undefined ? -1 : (this.graph!.blockPosition(id) ?? -1)
  }
  isPendingAsk(id: string): boolean {
    return this.computeReady && this.graph?.pendingQuestionId === id
  }
  @lazy({ equals: compareShallow }) get matches(): readonly string[] {
    return this.computeReady ? this.graph!.matches(this.query) : []
  }
  @lazy get search(): TranscriptSearchState {
    return this.computeReady
      ? this.graph!.positionSearch(this.matches, this.cursor, this.query.trim() !== '')
      : EMPTY_SEARCH
  }
  @lazy get activeMatchKey(): string | undefined {
    return this.matches[this.search.position - 1]
  }
  @lazy private get windowStart(): number {
    const tail = Math.max(0, this.rowCount - this.renderCount)
    const held =
      !this.followTail && this.heldHead ? this.graph?.rowPosition(this.heldHead) : undefined
    const start = held === undefined ? tail : Math.min(tail, held)
    // Paging never shows the turn cut by the loaded edge: its line's key would
    // change when its prompt arrives. An explicit jump may still reach it.
    return this.explicitReveal ? start : Math.max(start, this.historyFloor)
  }
  /** While older history exists, the first loaded prompt: rows above it belong
   * to a turn cut by the log's edge. 0 when everything is loaded, or when no
   * prompt is loaded at all. */
  @lazy get historyFloor(): number {
    const log = this.log
    if (!this.computeReady || !log?.hasMoreOlder || log.head === undefined) return 0
    const ids = this.graph!.rowIds
    for (let at = 0; at < ids.length; at++) {
      const row = this.graph!.structuralRow(ids[at]!)
      if (row && this.isPrompt(row)) return at
    }
    return 0
  }
  /** The prompt row at or before `index` (0 when there is none): a reveal
   * starts there so it never splits a turn. */
  turnStartAt(index: number): number {
    const ids = this.graph?.rowIds
    if (!ids) return 0
    for (let at = Math.min(index, ids.length - 1); at > 0; at--) {
      const row = this.graph!.structuralRow(ids[at]!)
      if (row && this.isPrompt(row)) return at
    }
    return 0
  }
  isPromptRow(row: ChatRow): boolean {
    return this.isPrompt(row)
  }
  /** The loaded row above `index`, rendered: the context a list's first row
   * is laid out against, so it keeps one height in and out of the window. */
  rowBefore(index: number | undefined): ChatRow | undefined {
    if (!this.computeReady || index === undefined || index <= 0) return undefined
    const row = this.graph!.structuralRow(this.graph!.rowIds[index - 1]!)
    return row ? this.renderedRow(row).value?.row : undefined
  }
  /** The log holds older items not loaded yet. */
  get olderExists(): boolean {
    const log = this.log
    return !!log && log.hasMoreOlder && log.head !== undefined
  }
  /** Indexed boundary lookup also works for a search result outside the window. */
  turnBoundaryAt(index: number): number {
    const prompt = this.graph?.operatorBefore(index, false)
    const row = prompt === undefined ? undefined : this.graph?.rowIdForBlock(prompt)
    return row === undefined ? 0 : (this.graph?.rowPosition(row) ?? 0)
  }
  @lazy get renderStart(): number {
    const start = this.windowStart
    // The source window may start inside one turn. Its complete boundary
    // segment owns the line, membership and disclosure identity.
    const fold = this.turnFolds.byMember.get(start)
    return fold === undefined ? start : Math.min(start, fold.boundary ?? fold.start)
  }
  @lazy get retainFrom(): string | undefined {
    // During the first streamed frame the log has filed items before the
    // graph has seen them. Keep that frame's first item through this commit.
    return this.graph?.rowIds[this.renderStart] ?? this.log?.ids[0]
  }
  @lazy({ equals: compareShallow }) get visibleRows(): ChatRow[] {
    if (!this.computeReady) return EMPTY_ROWS
    return this.graph!.rowIds.slice(this.renderStart).map((id) => this.graph!.structuralRow(id)!)
  }
  @lazy get prepareFrom(): number | null {
    const id = this.prepareHead
    return id === null ? null : (this.graph?.rowPosition(id) ?? null)
  }
  /** Rows being prepared above the window, in feed order. */
  @lazy({ equals: compareShallow }) get preparingRows(): RenderableRow[] {
    const from = this.prepareFrom
    if (!this.computeReady || from === null || from >= this.renderStart) return []
    return this.graph!.rowIds.slice(Math.max(0, from), this.renderStart).map(
      (id) => this.renderedRow(this.graph!.structuralRow(id)!).value!,
    )
  }
  /** The worker's markdown covers the last older page. */
  @lazy get olderMarkdownReady(): boolean {
    return this.computedVersion >= this.olderVersion
  }
  @lazy get retainHistory(): boolean {
    return !this.followTail || this.query.trim() !== ''
  }
  @lazy get computeReady(): boolean {
    return this.result !== null
  }
  @lazy get markdownHtml(): ReadonlyMap<string, string> {
    return this.result?.markdownHtml ?? this.emptyMarkdown
  }

  block(id: string): ChatBlock | undefined {
    return this.computeReady ? this.graph?.block(id) : undefined
  }
  blockIndex(id: string): number | undefined {
    return this.computeReady ? this.graph?.blockPosition(id) : undefined
  }
  run(id: string) {
    return this.computeReady ? this.graph?.run(id) : undefined
  }
  @lazy get matchingRows(): ReadonlySet<string> {
    return new Set(
      this.computeReady
        ? this.matches.map((id) => this.graph!.rowIdForBlock(id)!).filter(Boolean)
        : [],
    )
  }
  rowMatches(id: string): boolean {
    return this.matchingRows.has(id)
  }
  revealRow = (key: string): number | undefined =>
    this.computeReady ? this.graph?.revealRow(key) : undefined
  anchorRow = (key: string): number | undefined => {
    const id = this.graph?.rowIdForBlock(key)
    if (id === undefined && key.startsWith('turn:')) {
      const foldKey = key.slice(5)
      const held = this.turnFolds.byKey.get(foldKey)
      if (held) return held.start
      // Off-window folds are not materialized. Their stable key names the
      // preceding prompt (or the first work row of an unanchored turn).
      const boundary = foldKey.endsWith(':work') ? foldKey.slice(0, -5) : foldKey
      const row = this.graph?.rowIdForBlock(boundary)
      return row === undefined ? undefined : this.graph?.rowPosition(row)
    }
    return id === undefined ? this.revealRow(key) : this.graph?.rowPosition(id)
  }
  tailRow(row: ChatRow | undefined): ChatRow | undefined {
    if (row?.kind !== 'tools') return row
    const run = this.run(row.blocks[0]!.item.id)
    const last = run?.lastBlock
    return last ? { kind: 'tools', blocks: [last], blockIndices: [], title: run.title } : row
  }

  /** Folds cover the render start's complete turn boundary plus the drawn
   * window. Retained history before that boundary owns no row companions. */
  @lazy({ equals: compareShallow }) private get foldRows(): RenderableRow[] {
    if (!this.computeReady) return []
    const from =
      this.prepareFrom === null ? this.windowStart : Math.min(this.windowStart, this.prepareFrom)
    const start = this.turnBoundaryAt(from)
    return this.graph!.rowIds.slice(start).map(
      (id) => this.renderedRow(this.graph!.structuralRow(id)!).value!,
    )
  }
  @lazy get turnFolds(): TurnFolds {
    return this.computeReady
      ? turnFolds(
          this.foldRows,
          this.isPrompt,
          (row) => this.rowFacts(row).hasText,
          (row) => this.rowFacts(row).hasWork,
          (row) => this.rowFacts(row).pending,
          (row) => this.rowFacts(row).startedAt,
        )
      : NO_FOLDS
  }
  @lazy({ equals: compareStructural }) get closedFolds(): { first: number; anchor: number }[] {
    return [...foldLayout(this.turnFolds, this.folds, [this.search.activeRow]).lines.values()]
      .filter((line) => !line.open)
      .map(({ fold }) => ({ first: fold.start, anchor: fold.anchor }))
  }
  @actionBound openFoldAt(index: number): string | undefined {
    const fold = this.turnFolds.byMember.get(index)
    if (!fold || this.folds.isOpen(fold.key)) return undefined
    this.folds.open(fold.key)
    return fold.memberKeys[fold.members.indexOf(index)]
  }

  renderRows(sticky: boolean, collapseContext: boolean): RenderableRow[] {
    return sticky ? (collapseContext ? this.stickyContextRows : this.stickyRows) : this.plainRows
  }
  @lazy({ equals: compareShallow }) private get plainRows(): RenderableRow[] {
    return this.buildRenderRows(false, false)
  }
  @lazy({ equals: compareShallow }) private get stickyRows(): RenderableRow[] {
    return this.buildRenderRows(true, false)
  }
  @lazy({ equals: compareShallow }) private get stickyContextRows(): RenderableRow[] {
    return this.buildRenderRows(true, true)
  }
  private buildRenderRows(sticky: boolean, collapseContext: boolean): RenderableRow[] {
    const rows: RenderableRow[] = []
    const start = this.renderStart
    const prompt =
      sticky && start > 0 ? this.graph?.operatorBefore(start, collapseContext) : undefined
    const rowId = prompt === undefined ? undefined : this.graph?.rowIdForBlock(prompt)
    if (rowId !== undefined) {
      const row = this.graph!.structuralRow(rowId)
      const index = this.graph!.rowPosition(rowId)
      if (row && index !== undefined) rows.push(this.renderedRow(row).value!)
    }
    this.visibleRows.forEach((row) => {
      rows.push(this.renderedRow(row).value!)
    })
    return rows
  }

  @action changed(change: TranscriptChange): void {
    if (!this.source || !this.graph || !this.log || this.disposed) return
    if (this.ownsGraph) {
      if (change.rebuild) this.graph.reset(this.log.items)
      else this.graph.apply(change)
    }
    this.source.record(change)
    this.refresh()
  }
  @actionBound setQuery(query: string): void {
    this.query = query
    this.cursor = 0
    if (query.trim()) void this.ensureSearchDepth()
    this.refresh()
  }
  @actionBound moveCursor(delta: number): void {
    const total = Math.max(1, this.search.total)
    this.cursor = (this.cursor + delta + total) % total
    this.refresh()
  }
  /** An explicit jump: search, a deep link. It may reveal any loaded row. */
  @actionBound setRenderCount(value: number | ((count: number) => number)): void {
    this.renderCount = typeof value === 'function' ? value(this.renderCount) : value
    this.explicitReveal = true
  }
  /** Where the window starts now: a far jump that does not land puts it back
   *  with `restoreWindow`, so no unmeasured rows stay behind (POD-9198). */
  windowMark(): WindowMark {
    return { head: this.graph?.rowIds[this.renderStart], explicit: this.explicitReveal }
  }
  @actionBound restoreWindow(mark: WindowMark): void {
    const at = mark.head === undefined ? undefined : this.graph?.rowPosition(mark.head)
    if (at === undefined) return
    this.renderCount = Math.max(1, this.rowCount - at)
    this.explicitReveal = mark.explicit
  }
  @actionBound setFindJumping(on: boolean): void {
    this.findJumping = on
  }
  @actionBound setFollowTail(follow: boolean): void {
    if (follow === this.followTail) return
    this.heldHead = follow ? null : this.visibleRows[0] ? rowIdentity(this.visibleRows[0]) : null
    this.followTail = follow
    if (follow) {
      this.renderCount = RENDER_WINDOW
      this.explicitReveal = false
      this.prepareHead = null
    }
  }
  @actionBound setPrepareFrom(from: number | null): void {
    this.prepareHead = from === null ? null : (this.graph?.rowIds[from] ?? null)
  }
  /** Reveal loaded rows down to `start`, a turn's first row. */
  @actionBound revealTo(start: number): void {
    if (start >= this.renderStart) return
    const id = this.graph?.rowIds[start]
    if (id === undefined) return
    this.renderCount = this.rowCount - start
    if (!this.followTail) this.heldHead = id
    if (this.prepareFrom !== null && this.prepareFrom >= start) this.prepareHead = null
  }
  async loadOlder(): Promise<void> {
    if (this.preparer) {
      this.preparer.request()
      return
    }
    if (this.renderStart > 0) {
      this.setRenderCount((count) => count + RENDER_WINDOW)
      return
    }
    const log = this.log
    if (!log || log.loadingOlder || !log.hasMoreOlder || log.head === undefined) return
    const before = log.ids.length
    if (await log.loadOlder())
      this.setRenderCount((count) => count + Math.max(1, log.ids.length - before))
  }
  /**
   * Older messages arrived at the server while this feed is open (POD-9195). A reader up in the
   * history gets them through the preparer, which holds the place; at the tail, where it rests,
   * the page goes above the window the feed keeps at its end.
   */
  showArrivedOlder(): void {
    const log = this.log
    if (this.followTail) void log?.loadOlder().catch(() => {})
    else void this.loadOlder().catch(() => {})
  }
  /** The log can page older items in now. */
  get olderAvailable(): boolean {
    const log = this.log
    return !!log && !log.loadingOlder && log.hasMoreOlder && log.head !== undefined
  }
  /** Page older items in from the log without revealing them: the window
   * keeps its head row, and the new rows wait above it to be prepared. */
  async fetchOlder(): Promise<boolean> {
    const log = this.log
    if (!log || log.loadingOlder || !log.hasMoreOlder || log.head === undefined) return false
    runInAction(() => {
      // The count of revealed rows, so a prepend leaves the window where it is.
      const head = this.graph?.rowIds[this.renderStart]
      this.renderCount = Math.max(1, this.rowCount - this.renderStart)
      if (!this.followTail && head !== undefined) this.heldHead = head
    })
    const loaded = await log.loadOlder()
    runInAction(() => {
      this.olderVersion = this.source?.version ?? 0
    })
    return loaded
  }
  private async ensureSearchDepth(): Promise<void> {
    if (this.deepened || !this.log) return
    this.deepened = true
    runInAction(() => {
      this.deepeningSearch = true
    })
    try {
      const log = this.log
      while (
        !this.disposed &&
        log.ids.length < 1000 &&
        log.hasMoreOlder &&
        !log.loadingOlder &&
        log.head !== undefined
      )
        if (!(await log.loadOlder())) break
    } catch {
      this.deepened = false
    } finally {
      runInAction(() => {
        this.deepeningSearch = false
      })
    }
  }

  private refresh(): void {
    if (!this.source || this.disposed) return
    this.request?.abort()
    const request = new AbortController()
    this.request = request
    const source = this.source
    const version = source.version
    const accept = (result: WebTranscriptGraphResult) => {
      if (this.disposed || request.signal.aborted || this.request !== request) return
      runInAction(() => {
        this.result = result
        if (version > this.computedVersion) this.computedVersion = version
        this.log?.markRendered()
      })
    }
    if (!this.client.usesWorker) {
      accept(this.client.computeGraphOnMain(source, this.query, this.cursor))
      return
    }
    void this.client
      .computeGraph(source, this.query, this.cursor, { owner: this, signal: request.signal })
      .then(accept, () => {
        if (!request.signal.aborted)
          accept(this.client.computeGraphOnMain(source, this.query, this.cursor))
      })
  }
  dispose(): void {
    this.disposed = true
    this.request?.abort()
    if (this.source) this.client.forgetGraph(this.source)
    if (this.ownsGraph) this.graph?.dispose()
  }
}

class TurnRowFacts {
  constructor(
    private readonly row: ChatRow,
    private readonly presentation: ConversationPresentation,
  ) {}
  @lazy get hasText(): boolean {
    return (
      this.row.kind === 'block' &&
      (this.presentation.block(this.row.block.item.id) ?? this.row.block).item.text.trim() !== ''
    )
  }
  @lazy get hasWork(): boolean {
    return this.row.kind === 'tools'
      ? (this.presentation.run(rowIdentity(this.row))?.toolCount ??
          (isProcessRow(this.row) ? 1 : 0)) > 0
      : isProcessRow(this.row)
  }
  @lazy get pending(): boolean {
    if (this.row.kind !== 'block') return false
    const block = this.presentation.block(this.row.block.item.id) ?? this.row.block
    return block.result === undefined && block.item.toolResult === undefined
  }
  @lazy get startedAt(): string | undefined {
    if (this.row.kind !== 'tools') return this.row.block.item.ts
    return (
      this.presentation.run(rowIdentity(this.row))?.firstTool?.item.ts ??
      this.row.blocks.find((block) => block.item.role === 'tool')?.item.ts ??
      this.row.blocks[0]?.item.ts
    )
  }
}

class RenderedTranscriptRow {
  constructor(
    readonly row: ChatRow,
    private readonly presentation: ConversationPresentation,
  ) {}
  @lazy({
    equals: (a: RenderableRow | undefined, b: RenderableRow | undefined) =>
      a?.row === b?.row && a?.index === b?.index,
  })
  get value(): RenderableRow | undefined {
    const index = this.presentation.anchorRow(rowIdentity(this.row))
    return index === undefined ? undefined : { row: this.row, index }
  }
}
