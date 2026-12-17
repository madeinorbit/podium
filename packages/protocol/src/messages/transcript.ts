import { boundedArray, SessionIdField, TranscriptItem, WIRE_FRAME_LIST_MAX } from '@podium/model'
import { z } from 'zod'

// TranscriptItem (and TranscriptRole / TranscriptTag) live in @podium/model
// (POD-300). What stays here is the FRAMES: the delta stream and subscribe /
// unsubscribe. The cursor-based read, the transcript-mirror pull and the context
// read of a transcript on disk are machine queries (POD-8163, `machine-queries.ts`).

// daemon -> server AND server -> client (identical shape). Streams newly-tailed
// transcript items as they arrive. `tail` is the cursor of the last item in this
// batch (the resume point for a late subscribe). `reset` replaces the client's
// buffer (the tailer switched files, e.g. resume rolled into a fresh transcript).
export const TranscriptDeltaMessage = z.object({
  type: z.literal('transcriptDelta'),
  sessionId: SessionIdField,
  // A late subscription can replay the entire server window in one frame.
  items: boundedArray(TranscriptItem, 12_000),
  tail: z.string().max(4096).optional(),
  reset: z.boolean().optional(),
})
export type TranscriptDeltaMessage = z.infer<typeof TranscriptDeltaMessage>

// client -> server. `since` is the cursor of the last item the client already
// holds; the server streams only items after it (omitted = stream from the live
// tail / send what the server buffers).
export const TranscriptSubscribeMessage = z.object({
  type: z.literal('transcriptSubscribe'),
  sessionId: SessionIdField,
  since: z.string().max(4096).optional(),
})
export type TranscriptSubscribeMessage = z.infer<typeof TranscriptSubscribeMessage>

export const TranscriptUnsubscribeMessage = z.object({
  type: z.literal('transcriptUnsubscribe'),
  sessionId: SessionIdField,
})
export type TranscriptUnsubscribeMessage = z.infer<typeof TranscriptUnsubscribeMessage>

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
