/**
 * CUTTING A CONVERSATION'S HISTORY INTO PACK FILES (POD-9060; POD-9204 moved it here, so the daemon,
 * which cuts a harness's file, and the server, which cuts its own raw copy of one, make the same
 * files).
 *
 * The caller hands over the items NEWEST FIRST. The first one takes the seq `next`, each older one
 * the seq below, every item with rev 0. An item whose key was already seen (newer in the source,
 * or stored) is left out, so each key is there once, at its newest place.
 *
 * THE CUT IS FIXED BY THE ITEMS. A file is closed when the next item would take it past
 * {@link HISTORY_PACK_RAW_BYTES} of item text or past {@link HISTORY_PACK_MAX_ITEMS} items. The
 * same items and `next` give the same files, byte for byte (zstd at a fixed level is
 * deterministic): a cut that starts again makes the same files again.
 *
 * MEMORY: the items of the open file, and every key seen.
 */
import { TranscriptItem, withoutLocalSources } from '@podium/model'
import { type ChatPackRow, type EncodedChatPack, encodeChatPack } from './chat-pack'

/** Item text one file takes at most: below the upload limit even if nothing compresses. */
export const HISTORY_PACK_RAW_BYTES = 3.5 * 1024 * 1024
/** The most items one file takes, whatever their size. */
export const HISTORY_PACK_MAX_ITEMS = 20_000
/**
 * The most items a source is read for. A longer source is left (logged): its keys alone would
 * hold too much memory.
 */
export const HISTORY_SCAN_LIMIT = 500_000

/** The key the server stores an item under: its id, else its cursor. */
export function historyItemKey(item: { id: string; cursor?: string | undefined }): string {
  return item.id !== '' ? item.id : (item.cursor ?? '')
}

/**
 * THE NUMBERS OF A HISTORY, one item at a time, newest first: which items count, and the seq and
 * text each takes. Shared by the files that go up ({@link HistoryCut}) and the pages a machine
 * answers while its chats stay with it (POD-9520), so both name the same message the same way.
 */
export class HistoryNumbers {
  /** Items left out: no key, a key seen before, or not a conversation item. */
  skipped = 0
  /** Items taken. */
  taken = 0
  private readonly seen = new Set<string>()

  /** `next`: the seq of the newest item. */
  constructor(private next: number) {}

  /** A key that is stored already: an older item under it is left out. */
  stored(key: string): void {
    if (key !== '') this.seen.add(key)
  }

  /** The next older item as its row; undefined when it is left out. */
  take(item: TranscriptItem): ChatPackRow | undefined {
    const key = historyItemKey(item)
    if (key === '' || this.seen.has(key)) {
      this.skipped += 1
      return undefined
    }
    this.seen.add(key)
    // An item the server would refuse is left out rather than failing the whole file.
    if (!TranscriptItem.safeParse(item).success) {
      this.skipped += 1
      return undefined
    }
    // A long output's source (POD-9059) never leaves the reader: history keeps the preview.
    const body = JSON.stringify(withoutLocalSources(item))
    const row = { seq: this.next, rev: 0, key, body }
    this.next -= 1
    this.taken += 1
    return row
  }
}

export interface HistoryCutOptions {
  /** The seq of the newest item. */
  readonly next: number
  /** Takes each file as it is closed, newest file first. */
  readonly write: (pack: EncodedChatPack) => Promise<void>
  readonly rawBytes?: number | undefined
  readonly maxItems?: number | undefined
}

export class HistoryCut {
  private readonly numbers: HistoryNumbers
  private readonly rawBytes: number
  private readonly maxItems: number
  /** The open file's rows, newest first. */
  private batch: ChatPackRow[] = []
  private batchBytes = 0

  constructor(private readonly options: HistoryCutOptions) {
    this.numbers = new HistoryNumbers(options.next)
    this.rawBytes = options.rawBytes ?? HISTORY_PACK_RAW_BYTES
    this.maxItems = options.maxItems ?? HISTORY_PACK_MAX_ITEMS
  }

  /** Items left out: no key, a key seen before, or not a conversation item. */
  get skipped(): number {
    return this.numbers.skipped
  }

  /** Items taken. */
  get taken(): number {
    return this.numbers.taken
  }

  /** A key that is stored already: an older item under it is left out. */
  stored(key: string): void {
    this.numbers.stored(key)
  }

  /** The next older item. */
  async add(item: TranscriptItem): Promise<void> {
    const row = this.numbers.take(item)
    if (!row) return
    const size = Buffer.byteLength(row.body, 'utf8')
    if (
      this.batch.length > 0 &&
      (this.batchBytes + size > this.rawBytes || this.batch.length >= this.maxItems)
    )
      await this.flush()
    this.batch.push(row)
    this.batchBytes += size
  }

  /** The source is read to its start: close the oldest file. */
  async end(): Promise<void> {
    await this.flush()
  }

  private async flush(): Promise<void> {
    if (this.batch.length === 0) return
    const rows = this.batch.reverse()
    this.batch = []
    this.batchBytes = 0
    await this.options.write(await encodeChatPack(rows))
  }
}
