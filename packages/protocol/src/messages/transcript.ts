import { AgentKind, ResumeRef, SessionIdField, TranscriptItem } from '@podium/model'
import { z } from 'zod'

// TranscriptItem (and TranscriptRole / TranscriptTag) live in @podium/model
// (POD-300). What stays here is the FRAMES: the delta stream, subscribe /
// unsubscribe, the cursor-based read, and the transcript-mirror pull.

// daemon -> server AND server -> client (identical shape). Streams newly-tailed
// transcript items as they arrive. `tail` is the cursor of the last item in this
// batch (the resume point for a late subscribe). `reset` replaces the client's
// buffer (the tailer switched files, e.g. resume rolled into a fresh transcript).
export const TranscriptDeltaMessage = z.object({
  type: z.literal('transcriptDelta'),
  sessionId: SessionIdField,
  items: z.array(TranscriptItem),
  tail: z.string().optional(),
  reset: z.boolean().optional(),
})
export type TranscriptDeltaMessage = z.infer<typeof TranscriptDeltaMessage>

// client -> server. `since` is the cursor of the last item the client already
// holds; the server streams only items after it (omitted = stream from the live
// tail / send what the server buffers).
export const TranscriptSubscribeMessage = z.object({
  type: z.literal('transcriptSubscribe'),
  sessionId: SessionIdField,
  since: z.string().optional(),
})
export type TranscriptSubscribeMessage = z.infer<typeof TranscriptSubscribeMessage>

export const TranscriptUnsubscribeMessage = z.object({
  type: z.literal('transcriptUnsubscribe'),
  sessionId: SessionIdField,
})
export type TranscriptUnsubscribeMessage = z.infer<typeof TranscriptUnsubscribeMessage>

// Unified, cursor-based transcript read (server -> daemon). One request shape for
// both the initial tail and scroll-back paging: the daemon resolves the items
// relative to an opaque `anchor` cursor. `anchor` omitted = read from the tail
// (newest) when direction is 'before', or from the head when 'after'. `direction`
// 'before' walks toward older items (scroll-to-top paging), 'after' toward newer.
// `limit` bounds the page. The server supplies the session metadata the daemon
// needs to RESOLVE the right TranscriptSource (the daemon is keyed by sessionId
// for live PTYs, but a transcript read off disk needs the harness + cwd, and the
// optional resume ref names the on-disk file / DB session): `agentKind` selects
// the source, `cwd` locates the per-cwd file bucket, `resume` (when known) names
// the specific transcript file / opencode session.
export const TranscriptReadRequestMessage = z.object({
  type: z.literal('transcriptRead'),
  requestId: z.string(),
  sessionId: SessionIdField,
  agentKind: AgentKind,
  cwd: z.string(),
  resume: ResumeRef.optional(),
  // Recorded segment evidence (conversation registry): the absolute transcript
  // path last observed for this conversation. Checked FIRST by the daemon's
  // locator — the cwd-derived bucket and the all-buckets sweep are fallbacks.
  pathHint: z.string().optional(),
  anchor: z.string().optional(),
  direction: z.enum(['before', 'after']),
  // Wire-level guard: the daemon reads `limit` items off disk, so bound it at the
  // boundary (positive integer, capped) — a negative/NaN/huge limit must not reach
  // the slice reader. Mirrors the bound the retired transcriptPageRequest carried.
  limit: z.number().int().positive().max(2000),
})
export type TranscriptReadRequestMessage = z.infer<typeof TranscriptReadRequestMessage>

// Reply to a TranscriptReadRequest (daemon -> server): the requested page of
// items plus the cursors that bound it. `head`/`tail` are the cursors of the
// first/last item in `items` (omitted when the page is empty), and `hasMore`
// says whether further items remain in the requested `direction` (so the client
// can stop paging at the file's head/tail).
export const TranscriptReadResultMessage = z.object({
  type: z.literal('transcriptReadResult'),
  requestId: z.string(),
  sessionId: SessionIdField,
  items: z.array(TranscriptItem),
  head: z.string().optional(),
  tail: z.string().optional(),
  hasMore: z.boolean(),
})
export type TranscriptReadResultMessage = z.infer<typeof TranscriptReadResultMessage>

// Transcript mirror (docs/spec/transcript-mirror.md): server-driven ranged pull of
// a native transcript file into the server's lake. `path` MUST come from recorded
// discovery evidence — the daemon refuses anything outside its discovery roots, so
// this can never act as an arbitrary file reader.
export const TranscriptMirrorReadMessage = z.object({
  type: z.literal('transcriptMirrorRead'),
  requestId: z.string(),
  path: z.string(),
  offset: z.number().int().nonnegative(),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024),
})
export type TranscriptMirrorReadMessage = z.infer<typeof TranscriptMirrorReadMessage>

export const TranscriptMirrorResultMessage = z.object({
  type: z.literal('transcriptMirrorResult'),
  requestId: z.string(),
  /** Base64 chunk read at `offset` (empty when offset >= fileSize). */
  data: z.string(),
  /** Total file size at read time — lets the server detect rewrites (shrinks). */
  fileSize: z.number().int().nonnegative(),
  /** True when offset + chunk reaches fileSize (nothing further to pull now). */
  eof: z.boolean(),
  /** Stable identity of the opened file. A provider can reuse a native session id
   *  for a replacement file; device+inode distinguishes that new incarnation
   *  from an in-place rewrite of the file we were already mirroring. Optional
   *  during rolling upgrades from daemons that predate incarnation tracking. */
  device: z.string().optional(),
  inode: z.string().optional(),
  /** Refused (outside roots) or unreadable — the server backs off, cursor untouched. */
  error: z.string().optional(),
})
export type TranscriptMirrorResultMessage = z.infer<typeof TranscriptMirrorResultMessage>

/** Batched metadata check for registry paths on the machine that owns them.
 * An older or unavailable daemon leaves the server crediting them as recorded. */
export const CAP_TRANSCRIPT_PATHS = 'transcript.paths.v1'

export const TranscriptPathsRequestMessage = z.object({
  type: z.literal('transcriptPathsRequest'),
  requestId: z.string(),
  /** Server-asserted paths from conversation registry evidence; no file bytes are read. */
  paths: z.array(z.string()),
})
export type TranscriptPathsRequestMessage = z.infer<typeof TranscriptPathsRequestMessage>

export const TranscriptPathsResultMessage = z.object({
  type: z.literal('transcriptPathsResult'),
  requestId: z.string(),
  /** Only paths confirmed absent. Unreadable paths remain conservatively recorded. */
  missingPaths: z.array(z.string()),
})
export type TranscriptPathsResultMessage = z.infer<typeof TranscriptPathsResultMessage>

// ---------------------------------------------------------------------------
// The turn preview — the in-progress half of a turn (POD-2293)
// ---------------------------------------------------------------------------

/**
 * One row of the preview: content the agent is producing RIGHT NOW.
 *
 * Two arms, because the drivers produce two shapes and folding them into one
 * would lose what a viewer needs to render. `text` is an assistant message being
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
  items: z.array(TurnPreviewItem),
  done: z.boolean().optional(),
})
export type TurnPreviewMessage = z.infer<typeof TurnPreviewMessage>

/**
 * THE LAST CONTEXT MEASUREMENT IN A TRANSCRIPT ON DISK (POD-7657). For a
 * session nothing runs, the server asks the machine that holds its transcript
 * how full its context was when it last answered. The daemon reads the file
 * through the harness's own context strategy; nothing is started. Sent only to
 * a daemon that accepted {@link CAP_TRANSCRIPT_CONTEXT}.
 *
 * Answered by the existing `runtimeContextReadResult` with a `summary` result:
 * an `observation` (always `stale`), or `refused` when the transcript holds no
 * measurement this harness can read. No new reply frame: the daemon frame
 * union is at the compiler's serialization limit.
 */
export const CAP_TRANSCRIPT_CONTEXT = 'transcript.context.v1'

/** Same session addressing as {@link TranscriptReadRequestMessage}. */
export const TranscriptContextRequestMessage = z.object({
  type: z.literal('transcriptContextRequest'),
  requestId: z.string(),
  sessionId: SessionIdField,
  agentKind: AgentKind,
  cwd: z.string(),
  resume: ResumeRef.optional(),
  pathHint: z.string().optional(),
})
export type TranscriptContextRequestMessage = z.infer<typeof TranscriptContextRequestMessage>
