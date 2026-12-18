import { boundedArray, SessionIdField, TranscriptItem, WIRE_FRAME_LIST_MAX } from '@podium/model'
import { z } from 'zod'

// TranscriptItem (and TranscriptRole / TranscriptTag) live in @podium/model
// (POD-300). What stays here is the FRAMES: the daemon's delta stream, and a
// client app's follow of a conversation from a position in the server's item
// store (POD-9057). The cursor-based read, the transcript-mirror pull and the
// context read of a transcript on disk are machine queries (POD-8163,
// `machine-queries.ts`).

// daemon -> server. Streams newly-tailed transcript items as they arrive. `tail`
// is the cursor of the last item in this batch. `reset` replaces the buffer (the
// tailer switched files, e.g. resume rolled into a fresh transcript). A client app
// never receives it: it follows the server's item store (POD-9057).
export const TranscriptDeltaMessage = z.object({
  type: z.literal('transcriptDelta'),
  sessionId: SessionIdField,
  items: boundedArray(TranscriptItem, 12_000),
  tail: z.string().max(4096).optional(),
  reset: z.boolean().optional(),
})
export type TranscriptDeltaMessage = z.infer<typeof TranscriptDeltaMessage>

/**
 * The most items one {@link TranscriptItemsMessage} carries, and how far behind a follow may
 * start before the server asks the client app to read again ({@link TranscriptRereadMessage}).
 */
export const TRANSCRIPT_FOLLOW_MAX_ITEMS = 500
/** The most bytes one {@link TranscriptItemsMessage} is, JSON-encoded. */
export const TRANSCRIPT_FOLLOW_FRAME_BYTES = 1024 * 1024

/**
 * client -> server: FOLLOW A CONVERSATION FROM A POSITION (POD-9057).
 *
 * `fromRev` is the session's rev the client app holds: the `rev` of the newest page it read,
 * or the last `transcriptFollowing` it received. The server sends every item new or changed
 * since (`transcriptItems`), then `transcriptFollowing`, then the in-progress turn
 * (`turnPreview`), then each item as it is stored. Sent again for a session already followed,
 * it starts over from the new `fromRev`.
 */
export const TranscriptSubscribeMessage = z.object({
  type: z.literal('transcriptSubscribe'),
  sessionId: SessionIdField,
  fromRev: z.number().int().nonnegative(),
})
export type TranscriptSubscribeMessage = z.infer<typeof TranscriptSubscribeMessage>

export const TranscriptUnsubscribeMessage = z.object({
  type: z.literal('transcriptUnsubscribe'),
  sessionId: SessionIdField,
})
export type TranscriptUnsubscribeMessage = z.infer<typeof TranscriptUnsubscribeMessage>

/**
 * server -> client: items of a followed conversation, each stamped with its `seq` (its place
 * on screen) and `rev` (when it was last stored). A catch-up after `transcriptSubscribe` is in
 * rev order and may skip revs (a changed item keeps only its newest rev); a push after
 * `transcriptFollowing` takes the revs that follow the last one sent. At most
 * {@link TRANSCRIPT_FOLLOW_MAX_ITEMS} items and {@link TRANSCRIPT_FOLLOW_FRAME_BYTES} bytes.
 */
export const TranscriptItemsMessage = z.object({
  type: z.literal('transcriptItems'),
  sessionId: SessionIdField,
  items: boundedArray(TranscriptItem, TRANSCRIPT_FOLLOW_MAX_ITEMS),
})
export type TranscriptItemsMessage = z.infer<typeof TranscriptItemsMessage>

/** server -> client: the catch-up is complete; the client app holds everything up to `rev`,
 *  and what follows is pushed as it is stored. */
export const TranscriptFollowingMessage = z.object({
  type: z.literal('transcriptFollowing'),
  sessionId: SessionIdField,
  rev: z.number().int().nonnegative(),
})
export type TranscriptFollowingMessage = z.infer<typeof TranscriptFollowingMessage>

/** server -> client: the follow is too far behind to catch up item by item (more than
 *  {@link TRANSCRIPT_FOLLOW_MAX_ITEMS} items, or items moved into packs). The client app reads
 *  the newest page and follows from its `rev`. */
export const TranscriptRereadMessage = z.object({
  type: z.literal('transcriptReread'),
  sessionId: SessionIdField,
})
export type TranscriptRereadMessage = z.infer<typeof TranscriptRereadMessage>

// ---------------------------------------------------------------------------
// The turn preview — the in-progress half of a turn (POD-2293)
// ---------------------------------------------------------------------------

/**
 * One row of the preview: content the agent is producing RIGHT NOW.
 *
 * Three arms, because the drivers produce three shapes and folding them into
 * one would lose what a viewer needs to render. `thinking` is text like
 * `text`, but the agent's reasoning, never its answer (POD-9068). `text` is an assistant message being
 * written, accumulated from token fragments — there is no item yet, only the
 * characters. `running` is a whole item that exists and has not finished, which
 * for every family in the fleet means a tool call between its start and its
 * result.
 *
 * `itemId` is the CONTRACT'S STREAM IDENTITY (`streamItemIdOf`), not a provider
 * id and not the item's own `id`. It is what lets the row disappear at the right
 * moment: when the durable item carrying that identity lands on the transcript
 * plane, the preview row for it is retired rather than rendered beside it.
 */
export const TurnPreviewItem = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), itemId: z.string().min(1), text: z.string() }),
  z.object({ kind: z.literal('running'), itemId: z.string().min(1), item: TranscriptItem }),
  /** The agent's thought still being written (POD-9068): its text so far,
   *  which may be empty, and when it began. Never answer text: a client app
   *  draws it as the thought line its finished `thinking` item will be. */
  z.object({
    kind: z.literal('thinking'),
    itemId: z.string().min(1),
    text: z.string(),
    startedAt: z.string().min(1).max(128),
  }),
])
export type TurnPreviewItem = z.infer<typeof TurnPreviewItem>

/**
 * server → client: the whole in-progress turn, as a SNAPSHOT.
 *
 * ---------------------------------------------------------------------------
 * WHY A SNAPSHOT AND NOT A DELTA, ON THIS HOP
 * ---------------------------------------------------------------------------
 *
 * Every frame carries the complete preview, so the plane is self-healing: a
 * dropped or reordered frame costs nothing (apply-if-newer on
 * `(turnEpoch, seq)`), a client that subscribes mid-turn needs no replay
 * protocol beyond the single retained frame, and fanning out to five viewers
 * needs no per-viewer cursor. The volume is a reply in progress, not a terminal,
 * and the server coalesces before it sends — so the retransmission this costs is
 * bounded by the coalescing rate rather than by the token rate.
 *
 * `seq` is the contract cursor ordinal of the last event folded in. It orders
 * frames within an epoch; `turnEpoch` orders across them, and a frame for an
 * epoch older than the one a client is showing is dropped rather than applied.
 *
 * `done` is the terminal: the turn fenced, and every preview row for that epoch
 * must go. It is not an error signal — how the turn ENDED is the transcript's
 * business, and the tail's.
 */
export const TurnPreviewMessage = z.object({
  type: z.literal('turnPreview'),
  sessionId: SessionIdField,
  turnEpoch: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  items: boundedArray(TurnPreviewItem, WIRE_FRAME_LIST_MAX),
  done: z.boolean().optional(),
})
export type TurnPreviewMessage = z.infer<typeof TurnPreviewMessage>
