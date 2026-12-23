import type { TranscriptItem } from '@podium/model'
import type { TranscriptRecordMapper } from '../transcript-types'
import type { ByteSource } from './byte-source'
import type { ChainEntry } from './file-chain'
import { asBuffer, stampRecordLine } from './slice'
import { placeAnswer, type TurnEndStamper, turnEndStamper } from './turn-end'

/**
 * A WHOLE CHAIN, NEWEST FIRST, IN BOUNDED MEMORY (POD-9204).
 *
 * For a reader that wants every item of a session once (the fill of a chat from the server's raw
 * copy). `readSlice` pages the same items, but parses around every page's edge again, and its
 * window grows to the whole file where many records in a row make no item.
 *
 * Each file is read back from its end in windows cut at record boundaries, and every record is
 * parsed once, with the line grammar every file reader uses (`stampRecordLine`). The windows'
 * items, put in file order, are the items `readFileItems` returns for the whole file, whatever
 * the window size: what a record needs from its neighbours is carried over the window's edge
 * (a window of blank lines alone would lose the record before it; no harness writes those).
 *
 * - The record before the window (a mapper's `previousRecord`) is the last line of the next older
 *   window, which is read ahead of it.
 * - A turn end near the window's start may make the answer of a reply in an older window
 *   (`turn-end.ts`): it is kept until a window holds the last item before it.
 *
 * MEMORY: two windows of bytes and one window's items. A record longer than the window widens
 * that one window to the record's start.
 */

/** Bytes one window reads: one part of the server's transcript lake. */
export const READ_BACK_WINDOW_BYTES = 1024 * 1024

/** A source answered fewer bytes than its size promised: part of it is missing. */
export class SourceShort extends Error {
  override readonly name = 'SourceShort'
  constructor(readonly sourceId: string) {
    super('a transcript source is shorter than its size: part of it is missing')
  }
}

export interface ReadBackWindow {
  /** The place in the chain of the file these items are in. */
  readonly entry: number
  /** The window's items, in file order; empty where its records make none. */
  readonly items: TranscriptItem[]
}

/** Every item of `chain` (oldest file first), a window at a time, the newest window first. */
export async function* readChainNewestFirst(
  chain: readonly ChainEntry[],
  recordToItems: TranscriptRecordMapper,
  windowBytes = READ_BACK_WINDOW_BYTES,
): AsyncGenerator<ReadBackWindow> {
  for (let entry = chain.length - 1; entry >= 0; entry--) {
    const file = chain[entry] as ChainEntry
    for await (const items of readFileBack(file, recordToItems, Math.max(1, windowBytes)))
      yield { entry, items }
  }
}

/** Whole lines of a file: its bytes `[start, start + bytes.length)`. */
interface Block {
  readonly start: number
  readonly bytes: Buffer
}

async function* readFileBack(
  { source, fileId }: ChainEntry,
  recordToItems: TranscriptRecordMapper,
  windowBytes: number,
): AsyncGenerator<TranscriptItem[]> {
  let block = await blockBefore(source, await source.size(), windowBytes)
  // A turn end of a newer window whose reply was not in that window.
  let openEnd: unknown
  while (block) {
    const older = await blockBefore(source, block.start, windowBytes)
    const items: TranscriptItem[] = []
    const edge = new EdgeWatch(recordToItems)
    const previous: { record?: unknown } = older ? { record: lastRecord(older.bytes) } : {}
    for (let from = 0; from < block.bytes.length; ) {
      const newline = block.bytes.indexOf(0x0a, from)
      const to = newline < 0 ? block.bytes.length : newline
      stampRecordLine(
        items,
        block.bytes.subarray(from, to),
        block.start + from,
        fileId,
        recordToItems,
        edge.stamper,
        previous,
      )
      from = to + 1
    }
    openEnd = edge.settle(items, openEnd)
    yield items
    block = older
  }
}

/** Follows a window's turn ends (`TurnEndStamper`), and what they leave open at its two edges. */
class EdgeWatch {
  readonly stamper: TurnEndStamper | undefined
  private readonly inner: TurnEndStamper | undefined
  /** The window's first turn end, when no item that a turn end looks for came before it. */
  private leading: unknown
  private decided = false

  constructor(recordToItems: TranscriptRecordMapper) {
    const inner = turnEndStamper(recordToItems)
    this.inner = inner
    if (!inner) return
    this.stamper = {
      observe: (record, items) => {
        if (!this.decided) {
          if (recordToItems.endsTurn?.(record) !== undefined) {
            this.leading = record
            this.decided = true
          } else if (items.some((item) => item.role !== 'thinking')) this.decided = true
        }
        return inner.observe(record, items)
      },
    }
  }

  /**
   * The window is parsed: `openEnd`, a newer window's turn end, ends the turn of this window's
   * last reply. Answers the turn end that is still open for the next older window.
   */
  settle(items: TranscriptItem[], openEnd: unknown): unknown {
    if (openEnd !== undefined) {
      const answer = this.inner?.observe(openEnd, [])
      if (answer) placeAnswer(items, answer)
    }
    return this.decided ? this.leading : openEnd
  }
}

/** The whole lines that end at `end` (a record boundary, or the file's end), about a window of them. */
async function blockBefore(
  source: ByteSource,
  end: number,
  windowBytes: number,
): Promise<Block | undefined> {
  if (end <= 0) return undefined
  const parts: Buffer[] = []
  let from = end
  for (let step = windowBytes; ; step *= 2) {
    const start = Math.max(0, from - step)
    const bytes = asBuffer(await source.read(start, from - start))
    if (bytes.length < from - start) throw new SourceShort(source.id)
    // The newline that ends the last line is not a line's start: leave the final byte out.
    const last = from === end ? bytes.length - 1 : bytes.length
    const newline = start === 0 ? -1 : bytes.subarray(0, last).indexOf(0x0a)
    from = start
    if (start === 0 || newline >= 0) {
      parts.unshift(bytes.subarray(newline + 1))
      return {
        start: start + newline + 1,
        bytes: parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts),
      }
    }
    parts.unshift(bytes)
  }
}

/** The last record of whole lines, as the next line's reader knows it: undefined when torn. */
function lastRecord(bytes: Buffer): unknown {
  let to = bytes.length
  while (to > 0) {
    const newline = bytes.subarray(0, to).lastIndexOf(0x0a)
    const line = bytes
      .subarray(newline + 1, to)
      .toString('utf8')
      .trim()
    if (line) {
      try {
        return JSON.parse(line)
      } catch {
        return undefined
      }
    }
    to = newline
  }
  return undefined
}
