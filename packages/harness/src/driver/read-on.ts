/**
 * READ ON FROM WHERE THE MACHINE STOPPED (POD-9055).
 *
 * The daemon keeps, per session, the last finished item it put in its outbox. After a daemon
 * restart, or when it adopts a session again, the session's driver reads its native source on
 * from that item and puts what it finds on its event stream as live finished items. Items the
 * harness wrote while no daemon was watching reach the server that way, once and in source order.
 *
 * WHY PAGE BACK FROM THE NEWEST ITEM, NOT FORWARD FROM THE STORED ONE. `transcript.history`
 * with `direction: 'after'` cannot say that it lost its anchor: a cursor whose record is gone
 * silently reads from the default window instead (`store/slice.ts`), which would re-send old
 * items as new. Paging back from the newest item until the stored item's key shows up says
 * plainly whether it was found, and reads only what was written since (the turn-end reconcile
 * of the terminal driver reads back the same way, POD-7429).
 *
 * A SOURCE THAT NAMES AN ITEM DIFFERENTLY. Codex's rollout records no id for a message or a
 * thought, so its history names them by cursor while the live stream named them by the
 * app-server's id; and its live tool item carries the output that the rollout records apart,
 * as `<callId>:out`. When the stored key is not in the source, the stored fingerprint finds the
 * item ({@link itemFingerprint}): a tool by its call id, at the call's record; any other item by
 * its role and text, at the match nearest the stored item's time and no further than
 * {@link READ_ON_MATCH_WINDOW_MS} from it. A stored tool item that carried its result is not
 * followed by that call's output record, whether found by key or by fingerprint.
 *
 * WHEN THE STORED ITEM IS NOT FOUND either way, nothing is guessed. If the source still holds
 * items of the file the stored item was in (the file was replaced), the read goes on from the
 * next file of the chain, when there is one. Otherwise the session continues from the end of its
 * source and the outcome says there is a gap, which the daemon logs with the session id.
 *
 * LIVE ITEMS WAIT. While a read-on runs, the driver holds the live finished items it would emit
 * ({@link ReadOnGate}); they follow the read-on's items, without an item the read-on already
 * emitted with the same key and content. So the event stream carries the source's order even
 * though the live items arrived first.
 *
 * THE FIRST WINDOW OF A SESSION THAT CAME BACK is a second read of the same source, by the
 * session's transcript tail. What the read-on saw of it is history, already sent or not to be
 * sent. What the harness wrote between the two reads is in the window alone, so it is sent
 * ({@link ReadOnGate.firstWindow}, POD-9259).
 */
import type { TranscriptItem } from '@podium/model'
import type { RuntimeHistoryPage, RuntimeHistoryRange } from '@podium/protocol/daemon'
import { decodeCursor } from '../transcript-types'

/** Where a session's read-on starts. */
export type ReadOnStart =
  /** A session this daemon started: everything in its source. */
  | { readonly kind: 'start' }
  /** A session adopted with no stored position: nothing before now. */
  | { readonly kind: 'end' }
  /**
   * The last finished item the daemon put in its outbox: its key, and its cursor, fingerprint
   * and time when known.
   */
  | {
      readonly kind: 'after'
      readonly key: string
      readonly cursor?: string
      readonly fingerprint?: string
      readonly ts?: string
    }

/** What a read-on did. `newest` is the source's newest item when the read saw it. */
export type ReadOnOutcome =
  | {
      readonly kind: 'read'
      /** `start`: the whole source; `item`: after the stored item; `match`: after the item its
       *  fingerprint found; `next-file`: the stored item's file no longer holds it, so from the
       *  next file of the chain. */
      readonly from: 'start' | 'item' | 'match' | 'next-file'
      readonly items: number
      /** From the start only: the source held more than {@link READ_ON_SCAN_LIMIT} items, and
       *  the oldest of them were not sent. */
      readonly truncated?: boolean
      readonly newest?: TranscriptItem
    }
  /** Nothing was read: the session continues from the end of its source. */
  | { readonly kind: 'end'; readonly newest?: TranscriptItem }
  /**
   * The stored item was not found and no later file of its chain was: the session continues
   * from the end of its source, and the items written since the stored one are not sent.
   * `too-far` when the read stopped at {@link READ_ON_SCAN_LIMIT} items without finding it.
   */
  | {
      readonly kind: 'gap'
      readonly reason: 'not-found' | 'too-far'
      readonly scanned: number
      readonly newest?: TranscriptItem
    }
  /** The session was replaced or ended while reading: nothing more was emitted. */
  | { readonly kind: 'stale' }

/** Items one history page asks for. */
export const READ_ON_PAGE = 256
/**
 * The most items a read-on looks at. A stored item further back than this is treated as not
 * found: the read-on never holds a whole long conversation in memory.
 */
export const READ_ON_SCAN_LIMIT = 20_000
/** How far from the stored item's time a fingerprint match of a message or thought may be. */
export const READ_ON_MATCH_WINDOW_MS = 60_000
/** Items emitted between two yields to the event loop. */
const READ_ON_SLICE = 64

/** The key the server's item store keys an item by: its id, else its cursor (POD-9053). */
export function itemKey(item: Pick<TranscriptItem, 'id' | 'cursor'>): string {
  return item.id !== '' ? item.id : (item.cursor ?? '')
}

/**
 * AN ITEM'S CONTENT FINGERPRINT, for a source that keys it differently from the live stream: a
 * tool item by its call id, `done` when it carries the call's result (a codex live item carries
 * the output the rollout records apart), `open` when not; any other item by its role and text.
 */
export function itemFingerprint(
  item: Pick<TranscriptItem, 'role' | 'text' | 'toolUseId' | 'toolResult'>,
): string {
  if (item.toolUseId)
    return `tool:${item.toolResult !== undefined ? 'done' : 'open'}:${item.toolUseId}`
  return `${item.role}:${item.text.length}:${fnv1a(item.text)}`
}

/** The call a tool fingerprint names, and whether the stored item carried its result. */
function toolOf(fingerprint: string | undefined): { callId: string; done: boolean } | undefined {
  if (!fingerprint?.startsWith('tool:')) return undefined
  // `tool:done:` and `tool:open:` are both ten characters.
  return { callId: fingerprint.slice(10), done: fingerprint.startsWith('tool:done:') }
}

/**
 * The items after the stored one that the read sends. A stored tool item that carried its result
 * already sent the call's output, which a source may keep as a record of its own: that record is
 * left out, and nothing else is (a parallel call's records may sit between the two).
 */
function after(read: readonly TranscriptItem[], at: number, start: ReadOnStart): TranscriptItem[] {
  const tool = start.kind === 'after' ? toolOf(start.fingerprint) : undefined
  const rest = read.slice(at + 1)
  return tool?.done ? rest.filter((item) => item.toolUseId !== tool.callId) : rest
}

/** FNV-1a over UTF-16 units, 32 bits, as hex. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let at = 0; at < text.length; at++) {
    hash ^= text.charCodeAt(at)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

/** The stored item a fingerprint match looks for: its fingerprint and time, when known. */
export interface FingerprintPoint {
  readonly fingerprint?: string | undefined
  readonly ts?: string | undefined
}

/**
 * Where a fingerprint finds the stored item in `read` (oldest first), the one rule both read-on
 * and the history backfill (`apps/daemon/src/chat-history/history-packs.ts`) follow:
 * - a tool by its call id: the newest record of the call itself, else the newest record of the
 *   call at all;
 * - any other item by its role and text: the match nearest the stored time, no further than
 *   {@link READ_ON_MATCH_WINDOW_MS} from it. No stored time, or a candidate with none: no match.
 *
 * `ambiguous` when another item qualifies as well (two records of the call of the same kind, or
 * a second same text within the window): read-on still takes the nearest, the backfill does not
 * join on a guess. `read` may hold only the items {@link mayMatchFingerprint} keeps: the answer
 * does not change, its index is then into that list.
 */
export function findByFingerprint(
  read: readonly TranscriptItem[],
  point: FingerprintPoint,
): { readonly index: number; readonly ambiguous: boolean } | undefined {
  const { fingerprint } = point
  if (!fingerprint) return undefined
  const tool = toolOf(fingerprint)
  if (tool) {
    const records = (open: boolean) =>
      read.flatMap((item, index) =>
        item.toolUseId === tool.callId && (!open || item.toolResult === undefined) ? [index] : [],
      )
    // The call's own record, else any record of the call.
    const calls = records(true)
    const any = calls.length > 0 ? calls : records(false)
    const index = any.at(-1)
    return index === undefined ? undefined : { index, ambiguous: any.length > 1 }
  }
  const at = point.ts ? Date.parse(point.ts) : Number.NaN
  if (!Number.isFinite(at)) return undefined
  let best = -1
  let bestDistance = Number.POSITIVE_INFINITY
  let within = 0
  for (let index = read.length - 1; index >= 0; index--) {
    const item = read[index]!
    if (itemFingerprint(item) !== fingerprint || !item.ts) continue
    const distance = Math.abs(Date.parse(item.ts) - at)
    if (!(distance <= READ_ON_MATCH_WINDOW_MS)) continue
    within += 1
    if (distance >= bestDistance) continue
    best = index
    bestDistance = distance
  }
  return best < 0 ? undefined : { index: best, ambiguous: within > 1 }
}

/**
 * Whether {@link findByFingerprint} can find the stored item at `item`: a record of the stored
 * tool call, or an item of the stored role and text. A reader that cannot hold every item keeps
 * these.
 */
export function mayMatchFingerprint(item: TranscriptItem, fingerprint: string): boolean {
  const tool = toolOf(fingerprint)
  return tool ? item.toolUseId === tool.callId : itemFingerprint(item) === fingerprint
}

/**
 * Whether paging further back can no longer change the answer: the page is older than the match
 * window before the stored item's time. Never earlier: the stored key itself, an older record of
 * the same tool call included, is still looked for up to there.
 */
export function fingerprintSettled(
  page: readonly TranscriptItem[],
  point: FingerprintPoint,
): boolean {
  if (!point.fingerprint || page.length === 0) return false
  const at = point.ts ? Date.parse(point.ts) : Number.NaN
  const oldest = page[0]!.ts ? Date.parse(page[0]!.ts) : Number.NaN
  return Number.isFinite(at) && Number.isFinite(oldest) && oldest < at - READ_ON_MATCH_WINDOW_MS
}

/**
 * THE LIVE ITEMS A READ-ON HOLDS. A driver asks {@link ReadOnGate.hold} before it emits a live
 * finished item; while a read-on runs, the item is kept here instead, and the read-on emits it
 * when it is done.
 */
export class ReadOnGate {
  private held: TranscriptItem[] | undefined
  private window: readonly TranscriptItem[] = []
  private outcome: ReadOnOutcome | undefined
  private passing = false

  /** Whether a read-on is running. */
  get holding(): boolean {
    return this.held !== undefined
  }

  /** Start holding. Opened before the first await of a read-on, so no live item slips past. */
  open(): void {
    this.held ??= []
  }

  /** True when the item was held: the caller emits nothing now. */
  hold(item: TranscriptItem): boolean {
    if (!this.held || this.passing) return false
    this.held.push(item)
    return true
  }

  /**
   * The first re-read window of a session that came back: answers its items that the read-on did
   * not see, which the caller emits; the rest is history. While a read-on runs the window waits
   * and nothing is answered: the read-on emits those items when it is done.
   */
  firstWindow(items: readonly TranscriptItem[]): readonly TranscriptItem[] {
    if (!this.held) return unseenInWindow(items, this.outcome)
    this.window = items
    return []
  }

  /** The read-on is done: the items of a waiting window it did not see. */
  settle(outcome: ReadOnOutcome): readonly TranscriptItem[] {
    this.outcome = outcome
    return unseenInWindow(this.window, outcome)
  }

  /** Run the read-on's own emit: what it emits passes the open gate. */
  through(emit: () => void): void {
    this.passing = true
    try {
      emit()
    } finally {
      this.passing = false
    }
  }

  /** Stop holding; the held items, in the order they arrived. */
  release(): TranscriptItem[] {
    const held = this.held ?? []
    this.held = undefined
    this.window = []
    return held
  }
}

/**
 * The items of a window that were written after the read-on read the source: those behind the
 * newest item it saw. A source that was read from the start held nothing else, so there the whole
 * window is unseen when that item is not in it (an empty source has none). In any other case the
 * window's place is not known, and none of it is taken for new.
 */
function unseenInWindow(
  window: readonly TranscriptItem[],
  outcome: ReadOnOutcome | undefined,
): readonly TranscriptItem[] {
  if (!outcome || outcome.kind === 'stale') return []
  const newest = outcome.newest ? itemKey(outcome.newest) : undefined
  const at =
    newest === undefined ? -1 : window.findLastIndex((candidate) => itemKey(candidate) === newest)
  if (at >= 0) return window.slice(at + 1)
  return outcome.kind === 'read' && outcome.from === 'start' ? window : []
}

export interface ReadOnInput {
  readonly start: ReadOnStart
  /** The driver's own `transcript.history`. */
  history(
    range: Omit<RuntimeHistoryRange, 'direction'> & {
      direction?: RuntimeHistoryRange['direction']
    },
  ): Promise<RuntimeHistoryPage>
  /**
   * Emit one finished item on the driver's event stream as live. It may pass the driver's own
   * `gate.hold` check: the read-on's emits go through the open gate.
   */
  emit(item: TranscriptItem): void
  /** False once the session was replaced or ended. */
  current(): boolean
  /** The driver's gate, OPEN when this is called. Closed when this returns. */
  readonly gate: ReadOnGate
  /** Yield to the event loop between slices of emits. */
  yieldTurn?: () => Promise<void>
  readonly scanLimit?: number
  readonly pageLimit?: number
}

const defaultYield = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** The file of a cursor, when it is a file-chain cursor. */
function fileOf(cursor: string | undefined): string | undefined {
  return cursor ? (decodeCursor(cursor)?.fileId ?? undefined) : undefined
}

/** Run one read-on: see the module comment. The gate is released whatever happens. */
export async function runReadOn(input: ReadOnInput): Promise<ReadOnOutcome> {
  const { gate } = input
  const emitted = new Set<string>()
  const yieldTurn = input.yieldTurn ?? defaultYield
  const through: ReadOnInput = {
    ...input,
    emit: (item) => gate.through(() => input.emit(item)),
  }
  let unseen: readonly TranscriptItem[] = []
  try {
    const outcome = await readAndEmit(through, emitted, yieldTurn)
    unseen = gate.settle(outcome)
    return outcome
  } finally {
    // The held live items follow, without one the read-on emitted with the same content. A
    // read that failed still lets them go: only a replaced or ended session drops them.
    const held = gate.release()
    if (input.current()) {
      for (const item of [...unseen, ...held]) {
        const version = versionOf(item)
        if (emitted.has(version)) continue
        emitted.add(version)
        input.emit(item)
      }
    }
  }
}

function versionOf(item: TranscriptItem): string {
  return `${itemKey(item)}\u0000${JSON.stringify(item)}`
}

async function readAndEmit(
  input: ReadOnInput,
  emitted: Set<string>,
  yieldTurn: () => Promise<void>,
): Promise<ReadOnOutcome> {
  const { start } = input
  const scanLimit = input.scanLimit ?? READ_ON_SCAN_LIMIT
  const pageLimit = input.pageLimit ?? READ_ON_PAGE
  if (start.kind === 'end') {
    const page = await input.history({ direction: 'before', limit: 1 })
    if (!input.current()) return { kind: 'stale' }
    const newest = page.items.at(-1)
    return { kind: 'end', ...(newest ? { newest } : {}) }
  }
  const storedFile = start.kind === 'after' ? fileOf(start.cursor) : undefined
  // Oldest first, as the source holds them.
  let read: TranscriptItem[] = []
  let from: RuntimeHistoryPage['head']
  let found = -1
  let exhausted = false
  let settled = false
  for (;;) {
    const page = await input.history({
      direction: 'before',
      limit: pageLimit,
      ...(from ? { from } : {}),
    })
    if (!input.current()) return { kind: 'stale' }
    read = [...page.items, ...read]
    if (start.kind === 'after') {
      for (let at = page.items.length - 1; at >= 0; at--) {
        if (itemKey(page.items[at]!) === start.key) {
          found = at
          break
        }
      }
      if (found >= 0) break
      // Every item of the stored item's file has been read once an older file shows up.
      if (
        storedFile !== undefined &&
        read.some((item) => fileOf(item.cursor) === storedFile) &&
        page.items.length > 0 &&
        fileOf(page.items[0]!.cursor) !== storedFile
      )
        break
      // Everything the fingerprint can match has been read.
      if (fingerprintSettled(page.items, start)) {
        settled = true
        break
      }
    }
    if (!page.hasMore || !page.head) {
      exhausted = true
      break
    }
    if (read.length >= scanLimit) break
    from = page.head
  }
  const newest = read.at(-1)
  const withNewest = newest ? { newest } : {}
  let pending: TranscriptItem[]
  let fromWhere: 'start' | 'item' | 'match' | 'next-file'
  const matched =
    start.kind === 'after' && found < 0 ? (findByFingerprint(read, start)?.index ?? -1) : -1
  if (start.kind === 'start') {
    pending = read
    fromWhere = 'start'
  } else if (found >= 0) {
    pending = after(read, found, start)
    fromWhere = 'item'
  } else if (matched >= 0) {
    pending = after(read, matched, start)
    fromWhere = 'match'
  } else {
    const lastOfFile =
      storedFile === undefined
        ? -1
        : read.findLastIndex((item) => fileOf(item.cursor) === storedFile)
    if (lastOfFile < 0 || lastOfFile === read.length - 1) {
      return {
        kind: 'gap',
        reason: exhausted || settled || lastOfFile >= 0 ? 'not-found' : 'too-far',
        scanned: read.length,
        ...withNewest,
      }
    }
    pending = read.slice(lastOfFile + 1)
    fromWhere = 'next-file'
  }
  for (let at = 0; at < pending.length; at += READ_ON_SLICE) {
    if (at > 0) {
      await yieldTurn()
      if (!input.current()) return { kind: 'stale' }
    }
    for (const item of pending.slice(at, at + READ_ON_SLICE)) {
      emitted.add(versionOf(item))
      input.emit(item)
    }
  }
  return {
    kind: 'read',
    from: fromWhere,
    items: pending.length,
    ...(start.kind === 'start' && !exhausted ? { truncated: true } : {}),
    ...withNewest,
  }
}

/** What a driver keeps per session for its read-on. */
export interface ReadOnHolder {
  readonly readOnGate: ReadOnGate
  readingOn?: Promise<ReadOnOutcome>
}

/**
 * A driver's `readOn`: opens the holder's gate at once, runs one read-on, and answers a running
 * one to a second call.
 */
export function readOnOnce(
  holder: ReadOnHolder,
  input: Omit<ReadOnInput, 'gate'>,
): Promise<ReadOnOutcome> {
  if (holder.readingOn) return holder.readingOn
  holder.readOnGate.open()
  const run = runReadOn({ ...input, gate: holder.readOnGate }).finally(() => {
    holder.readingOn = undefined
  })
  holder.readingOn = run
  return run
}
