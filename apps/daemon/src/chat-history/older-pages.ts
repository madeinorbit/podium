/**
 * A SESSION'S OLDER MESSAGES, A PAGE AT A TIME, FROM THIS MACHINE (POD-9520): the machine query
 * `transcript.older`. While the person keeps transcripts off the server, what a harness wrote
 * before the item store existed is read here when someone opens the chat, and is stored nowhere
 * else.
 *
 * SAME MESSAGES, SAME NUMBERS as the backfill would upload (`history-packs.ts`): both read below
 * the same join and number with `HistoryNumbers`. So a page may continue one the server served
 * from its store, and the other way round.
 *
 * A CHAT WHOSE FILE IS GONE IS NOT AN EMPTY ONE. A harness deletes its own files (Claude Code after
 * 30 days). A session that names a conversation, has nothing stored and nothing in its source is
 * answered `unreadable`, so its chat says so instead of looking as if nothing was ever written.
 *
 * A READ GOES ON WHERE THE LAST PAGE ENDED. A page needs everything above it read first (the
 * numbers count down from the join), so the open read is kept between two pages of one chat:
 * at most {@link OPEN_READS_MAX}, each for {@link OPEN_READ_MS} after its last page. It holds the
 * keys seen, never the messages. A page asked from anywhere else reads from the join again.
 */
import type { TranscriptSource } from '@podium/harness/store'
import { createLogger } from '@podium/logger'
import type { SessionId, TranscriptItem } from '@podium/model'
import type { MACHINE_QUERY_KINDS, QueryAnswer, QueryParsedRequest } from '@podium/protocol'
import { HistoryNumbers } from '@podium/runtime/chat-history-cut'
import type { ChatPackRow } from '@podium/runtime/chat-pack'
import { type HistoryBelowJoinEnd, historyBelowJoin } from './history-packs'

const log = createLogger('daemon:chat-history')

export type OlderRequest = QueryParsedRequest<typeof MACHINE_QUERY_KINDS.transcriptOlder>
export type OlderAnswer = QueryAnswer<typeof MACHINE_QUERY_KINDS.transcriptOlder>

/** The most item text one page holds, under the query's 4 MiB answer. */
export const OLDER_PAGE_MAX_BYTES = 3 * 1024 * 1024
/** Chats whose read is kept open between two pages. */
export const OPEN_READS_MAX = 8
/** How long an open read waits for its next page. */
export const OPEN_READ_MS = 5 * 60_000

export interface OlderPagesDeps {
  /** The session's native source, as the transcript read builds it. */
  readSource(request: OlderRequest): Promise<TranscriptSource>
}

/** A read of one source on its way down. */
interface OpenRead {
  /** What it reads: another source or join is another read. */
  readonly of: string
  readonly items: AsyncGenerator<TranscriptItem, HistoryBelowJoinEnd>
  numbers: HistoryNumbers
  /** Read past the last page, for the next one. */
  ahead: ChatPackRow | undefined
  /** The lowest seq given out or passed by; undefined at the start. */
  lowest: number | undefined
  /** The query being answered: a cancelled one stops the read. */
  signal: AbortSignal
  timer?: ReturnType<typeof setTimeout>
}

export class OlderPages {
  private readonly open = new Map<SessionId, OpenRead>()

  constructor(private readonly deps: OlderPagesDeps) {}

  /** Open reads (tests). */
  get openReads(): number {
    return this.open.size
  }

  async page(request: OlderRequest, signal: AbortSignal): Promise<OlderAnswer> {
    const { sessionId } = request
    try {
      // Taken out while it is used: two pages asked at once never share a read.
      const read = this.take(request, signal) ?? (await this.start(request, signal))
      const { answer, ended } = await this.next(read, request)
      if (!ended) this.keep(sessionId, read)
      return answer
    } catch (err) {
      signal.throwIfAborted()
      log.warn('older messages could not be read', { sessionId, err })
      return { state: 'unreadable', items: [], hasMore: false }
    }
  }

  close(): void {
    for (const read of this.open.values()) clearTimeout(read.timer)
    this.open.clear()
  }

  private async next(
    read: OpenRead,
    request: OlderRequest,
  ): Promise<{ answer: OlderAnswer; ended: boolean }> {
    const before = request.before ?? Number.POSITIVE_INFINITY
    // Newest first, as the source is read.
    const rows: ChatPackRow[] = []
    let bytes = 0
    for (;;) {
      let row = read.ahead
      read.ahead = undefined
      while (!row) {
        const item = await read.items.next()
        if (item.done) {
          const { taken, skipped } = read.numbers
          const gone = !request.join && request.resume !== undefined && taken + skipped === 0
          if (item.value.kind === 'end' && gone)
            return { answer: { state: 'unreadable', items: [], hasMore: false }, ended: true }
          return { answer: ending(item.value, rows), ended: true }
        }
        row = read.numbers.take(item.value)
      }
      if (row.seq >= before) {
        read.lowest = row.seq
        continue
      }
      const size = Buffer.byteLength(row.body, 'utf8')
      if (
        rows.length > 0 &&
        (rows.length >= request.limit || bytes + size > OLDER_PAGE_MAX_BYTES)
      ) {
        read.ahead = row
        return { answer: { state: 'read', items: page(rows), hasMore: true }, ended: false }
      }
      rows.push(row)
      bytes += size
      read.lowest = row.seq
    }
  }

  private async start(request: OlderRequest, signal: AbortSignal): Promise<OpenRead> {
    const source = await this.deps.readSource(request)
    const first = request.join === undefined ? 0 : request.join.seq - 1
    const read: OpenRead = {
      of: sourceOf(request),
      items: historyBelowJoin({
        source,
        join: request.join,
        begin: () => {
          read.numbers = new HistoryNumbers(first)
        },
        stored: (key) => read.numbers.stored(key),
        pause: async () => {
          // A long read gives the event loop back between pages.
          await new Promise((resolve) => setImmediate(resolve))
          read.signal.throwIfAborted()
        },
      }),
      numbers: new HistoryNumbers(first),
      ahead: undefined,
      lowest: undefined,
      signal,
    }
    return read
  }

  /** The open read this page goes on from, if it does. */
  private take(request: OlderRequest, signal: AbortSignal): OpenRead | undefined {
    const read = this.open.get(request.sessionId)
    if (!read) return undefined
    clearTimeout(read.timer)
    this.open.delete(request.sessionId)
    const follows =
      request.before !== undefined && read.lowest !== undefined && request.before <= read.lowest
    if (!follows || read.of !== sourceOf(request)) return undefined
    read.signal = signal
    return read
  }

  private keep(sessionId: SessionId, read: OpenRead): void {
    const other = this.open.get(sessionId)
    if (other) clearTimeout(other.timer)
    this.open.delete(sessionId)
    for (const [id, oldest] of this.open) {
      if (this.open.size < OPEN_READS_MAX) break
      clearTimeout(oldest.timer)
      this.open.delete(id)
    }
    read.timer = setTimeout(() => {
      if (this.open.get(sessionId) === read) this.open.delete(sessionId)
    }, OPEN_READ_MS)
    read.timer.unref?.()
    this.open.set(sessionId, read)
  }
}

function sourceOf(request: OlderRequest): string {
  const { agentKind, cwd, resume, pathHint, join } = request
  return JSON.stringify([agentKind, cwd, resume?.value, pathHint, join?.key, join?.seq])
}

/** The rows, oldest first, as the answer carries them. */
function page(rows: readonly ChatPackRow[]): OlderAnswer['items'] {
  return rows
    .map((row) => ({ seq: row.seq, item: JSON.parse(row.body) as TranscriptItem }))
    .reverse()
}

function ending(end: HistoryBelowJoinEnd, rows: readonly ChatPackRow[]): OlderAnswer {
  // Nothing was read before a join that cannot be found.
  if (end.kind === 'cannot-join') return { state: 'lost', items: [], hasMore: false }
  if (end.kind === 'too-long' && rows.length === 0)
    return { state: 'unreadable', items: [], hasMore: false }
  return { state: 'read', items: page(rows), hasMore: end.kind === 'too-long' }
}
