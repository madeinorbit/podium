import type { SessionId, TranscriptItem } from '@podium/model'

export {
  dedupeTranscriptItems,
  freshOlderTranscriptPage,
  keyedTranscriptItem,
  mergeTranscriptFrame,
  prependTranscriptItems,
  reconcileNewestPage,
  sameTranscriptItem,
  sameTranscriptItems,
  seqInsertionIndex,
} from './merge'

export type TranscriptFreshness = 'checking' | 'rendering' | 'saved' | null

export interface TranscriptPage {
  reset?: boolean
  items: TranscriptItem[]
  head?: string
  tail?: string
  hasMore: boolean
  /** The session's head rev when the page was read from the server's store (POD-9056). */
  rev?: number
  /** What became of the session's history from before the store (POD-9060); null while its
   *  machine has not copied it up. */
  historyState?: 'done' | 'none' | 'cannot-join' | null
  /** Transcripts are kept off the server and the older messages are on the session's machine
   *  (POD-9520): how reading them there went. Absent everywhere else. */
  onMachine?: TranscriptOnMachine
}

export type TranscriptOnMachine = 'more' | 'end' | 'offline' | 'lost' | 'unreadable' | 'failed'

export interface TranscriptReadRequest {
  sessionId: SessionId
  anchor?: string
  /** 'after' reads the messages following `anchor` — a reopened chat's delta. */
  direction: 'before' | 'after'
  limit: number
}

/**
 * One event of a followed conversation (POD-9057). `subscribing`: a follow is being sent (what
 * comes next is a catch-up). `items`: items stamped with their `seq` and `rev`. `following`:
 * the catch-up is done and everything up to `rev` was sent. `reread`: too far behind; read the
 * newest page and follow from its rev.
 */
export type TranscriptFollowEvent =
  | { kind: 'subscribing' }
  | { kind: 'items'; items: TranscriptItem[] }
  | { kind: 'following'; rev: number }
  | { kind: 'reread' }

/** A follow held open by {@link TranscriptSource.follow}. */
export interface TranscriptFollow {
  /** Follow again now, from the rev the observer holds. */
  refollow(): void
  close(): void
}

export interface TranscriptSource {
  read(request: TranscriptReadRequest): Promise<TranscriptPage>
  /** Follow the conversation from `fromRev()`, asked again on each follow (a reconnect). */
  follow(
    sessionId: SessionId,
    fromRev: () => number,
    listener: (event: TranscriptFollowEvent) => void,
  ): TranscriptFollow
}

export interface TranscriptCacheEntry {
  /** Oldest first. */
  items: TranscriptItem[]
  /** When these were written — the "as of <time>" an offline chat is shown with. */
  savedAt: number
  /** The device holds messages older than these. */
  hasOlder?: boolean
}

export interface TranscriptCacheWriteOptions {
  /** The window no longer continues what was stored (an authoritative reset). */
  replace?: boolean
}

/**
 * The chat history kept on the device (POD-5801), as a transcript sees it.
 *
 * Reads are async: a transcript paints what memory already holds while one is
 * pending, and never blocks the live stream on it. Writes are coalesced by the
 * implementation, so `write` takes the window LAZILY — the newest window is read
 * when the write actually lands, not on every streamed frame.
 */
export interface TranscriptCache {
  /** The newest stored page of a chat. */
  load(sessionId: SessionId, limit: number): Promise<TranscriptCacheEntry | undefined>
  /** Stored messages older than the held item `beforeId`. Empty when the device has none. */
  loadBefore(
    sessionId: SessionId,
    beforeId: string,
    limit: number,
  ): Promise<TranscriptCacheEntry | undefined>
  write(
    sessionId: SessionId,
    window: () => readonly TranscriptItem[],
    options?: TranscriptCacheWriteOptions,
  ): void
  /** The chat is open or warm until the returned release: no clean-up may remove it. */
  hold?(sessionId: SessionId): () => void
}

export interface TranscriptConnection {
  connected(): boolean
  subscribe(listener: (connected: boolean) => void): () => void
}

export interface TranscriptSourceOptions {
  sessionId: SessionId
  source: TranscriptSource
  cache?: TranscriptCache
  connection?: TranscriptConnection
  initialLimit?: number
  pageLimit?: number
  /** Keep the loaded prefix during newest reads while a host is reading history.
   * An explicit source reset always replaces the transcript. */
  retainHistory?: () => boolean
  /** Earliest displayed boundary item. Following-window trimming keeps this
   * item and its suffix; unrelated older history still obeys the normal cap. */
  retainFrom?: () => string | undefined
  /** Extra maintained facts declared by the host that consumes them. */
  questions?: readonly ('userEcho' | 'latestRecordedAt')[]
}

/** How long the live connection is down, with the chat open, before the chat says it is behind
 *  (POD-9057). */
export const TRANSCRIPT_BEHIND_AFTER_MS = 5_000

export interface TranscriptState {
  sessionId: SessionId
  items: TranscriptItem[]
  latestOperatorPrompt: string | null
  pendingQuestion: TranscriptItem | null
  latestRecordedAt: number | null
  head: string | undefined
  tail: string | undefined
  hasMoreOlder: boolean
  loadingOlder: boolean
  initialLoaded: boolean
  /** The server's newest page was read (POD-9195). */
  pageRead: boolean
  /** Where the messages above stand when they are only on the session's machine (POD-9520). */
  onMachine: TranscriptOnMachine | undefined
  /** A non-empty authority read established the current stream, and no reset has broken it. */
  subscriptionHealthy: boolean
  freshness: TranscriptFreshness
  offlineAsOf: number | null
  /** When the live connection went down, once it has been down {@link TRANSCRIPT_BEHIND_AFTER_MS}
   *  with the chat open; null again when the follow is caught up (POD-9057). */
  behindSince: number | null
}

export interface TranscriptRefreshOptions {
  disclose?: boolean
}
