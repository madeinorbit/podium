/**
 * A CONVERSATION'S HISTORY FROM BEFORE THE ITEM STORE, COPIED UP FROM ITS MACHINE (POD-9060;
 * design POD-9047, "transcript proposal by role").
 *
 * Every finished item since the store exists is a `chat_items` row. What a harness wrote before
 * is only in its own files on the machine. The daemon uploads it once per session, in the
 * background, as pack files (the format of `@podium/runtime/chat-pack`), numbered downward from
 * just below the session's lowest stored seq, all with rev 0.
 *
 * THE FRAMES, each a server call the daemon makes (never a command row):
 *
 * - `machineUploadTokenRequest` → `machineUploadToken`: a token for the upload route, signed
 *   with the workspace's key, naming the workspace and the machine, good for at most
 *   {@link MACHINE_UPLOAD_TOKEN_TTL_MS}. It is a secret: the answer is logged by type only.
 * - `chatHistoryListRequest` → `chatHistoryList`: the daemon asks after its link is established
 *   (an old daemon never asks, so nothing reaches it that it cannot read). The server answers
 *   {@link CHAT_HISTORY_LIST_PAGE} sessions of this machine whose history is not handled yet,
 *   newest first, each with where its source is and the key and seq of its lowest stored item.
 *   `next` asks for the following page. With `newestOf` the same question asks for the other
 *   end of one chat (POD-9567): the newest item the server stored, from which a daemon that
 *   cannot know what the server took reads the agent's file on. A server from before that field
 *   answers without `newest`, which says that it does not know the question.
 * - `chatHistoryResult` → `chatHistoryResultSaved`: what the daemon found, which the machine
 *   role writes to the session row (`sessions.history_state`), or why it keeps failing
 *   (`sessions.history_problem`; only on a link with {@link CAP_CHAT_HISTORY_PROBLEM_V1}).
 *
 * THE UPLOAD is `PUT /machine-upload/history/<session>/<firstSeq>/<lastSeq>` on the api role,
 * the pack file as the body, the token as the bearer, the file's SHA-256 and the seq it was
 * numbered below ({@link CHAT_HISTORY_BELOW_HEADER}) in headers.
 */
import { AgentKind, ResumeRef, SessionIdField } from '@podium/model'
import { z } from 'zod'

/** What became of a session's history: null on the row until the daemon reports. */
export const CHAT_HISTORY_STATES = ['done', 'none', 'cannot-join'] as const
export const ChatHistoryState = z.enum(CHAT_HISTORY_STATES)
export type ChatHistoryState = z.infer<typeof ChatHistoryState>

/**
 * Why a session's history keeps failing to come up (POD-9195): its machine cannot read it, or
 * cannot upload it. The session stays not handled (`sessions.history_problem`): the machine goes
 * on trying, and a later state takes the problem away.
 */
export const CHAT_HISTORY_PROBLEMS = ['unreadable', 'not-sent'] as const
export const ChatHistoryProblem = z.enum(CHAT_HISTORY_PROBLEMS)
export type ChatHistoryProblem = z.infer<typeof ChatHistoryProblem>
/** Link capability (POD-9195): this server reads a {@link ChatHistoryProblem} in
 *  `chatHistoryResult`. An older one cannot parse that frame and would never answer it, and a
 *  fleet update moves the server last: the daemon keeps a problem to itself until accepted. */
export const CAP_CHAT_HISTORY_PROBLEM_V1 = 'chat-history.problem.v1' as const

/** Sessions one list page names. */
export const CHAT_HISTORY_LIST_PAGE = 50
/** The longest a machine upload token is good for. */
export const MACHINE_UPLOAD_TOKEN_TTL_MS = 15 * 60 * 1000
/** The route prefix of every machine upload. */
export const MACHINE_UPLOAD_PREFIX = '/machine-upload/'
/** The largest body one machine upload carries: one pack file. */
export const MACHINE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024
/** The header naming the hex SHA-256 of an upload's body. */
export const MACHINE_UPLOAD_SHA256_HEADER = 'x-podium-sha256'
/**
 * The header naming the seq the history was numbered below: the session's lowest stored seq
 * when the list was read, or `none` when it had no stored item. An upload whose session no
 * longer stands there is refused, so it never doubles an item the live path stored since.
 */
export const CHAT_HISTORY_BELOW_HEADER = 'x-podium-history-below'

/** The path of one history pack's upload. Seqs are integers, the first not above the last. */
export function chatHistoryUploadPath(
  sessionId: string,
  firstSeq: number,
  lastSeq: number,
): string {
  return `${MACHINE_UPLOAD_PREFIX}history/${encodeURIComponent(sessionId)}/${firstSeq}/${lastSeq}`
}

const RequestId = z.string().min(1).max(128)

/** daemon → server: a token for the upload route. */
export const MachineUploadTokenRequestMessage = z.object({
  type: z.literal('machineUploadTokenRequest'),
  requestId: RequestId,
})
export type MachineUploadTokenRequestMessage = z.infer<typeof MachineUploadTokenRequestMessage>

/** server → daemon: the token, or why not. Carries a secret: logged by type only. */
export const MachineUploadTokenMessage = z.object({
  type: z.literal('machineUploadToken'),
  requestId: RequestId,
  ok: z.boolean(),
  token: z.string().min(1).max(1024).optional(),
  /** When the token stops being accepted, epoch ms. */
  expiresAt: z.number().int().nonnegative().optional(),
  reason: z.string().max(2000).optional(),
})
export type MachineUploadTokenMessage = z.infer<typeof MachineUploadTokenMessage>

/** daemon → server: the next page of sessions whose history is not handled. */
export const ChatHistoryListRequestMessage = z.object({
  type: z.literal('chatHistoryListRequest'),
  requestId: RequestId,
  /** The previous page's `next`; absent for the first page. */
  after: z.string().min(1).max(512).optional(),
  /** Only say which item of this session is the newest stored; no page is wanted. */
  newestOf: SessionIdField.optional(),
})
export type ChatHistoryListRequestMessage = z.infer<typeof ChatHistoryListRequestMessage>

/**
 * The session's lowest stored item: the history ends just before it. Found in the source by its
 * key; when the source names it differently (a codex rollout records no id for a message or a
 * thought), by its content fingerprint (`itemFingerprint` of the harness's read-on) and time.
 */
export const ChatHistoryJoin = z.object({
  key: z.string().min(1).max(512),
  seq: z.number().int(),
  fingerprint: z.string().min(1).max(512).optional(),
  /** The item's own time (ISO 8601), when it has one. */
  ts: z.string().min(1).max(64).optional(),
})
export type ChatHistoryJoin = z.infer<typeof ChatHistoryJoin>

/** The place of a stored item in its source: what the daemon's read-on starts after. */
export const ChatItemPlace = z.object({
  key: z.string().min(1).max(512),
  cursor: z.string().min(1).max(2048).optional(),
  /** Finds it in a source that names it differently (`itemFingerprint` of the read-on). */
  fingerprint: z.string().min(1).max(512),
  /** The item's own time (ISO 8601), when it has one. */
  ts: z.string().min(1).max(64).optional(),
})
export type ChatItemPlace = z.infer<typeof ChatItemPlace>

/** The `after` of a question that wants no page: behind the oldest session there can be, so a
 *  server that does not know `newestOf` reads none either. */
export const CHAT_HISTORY_NO_PAGE = 'WyIwMDAxLTAxLTAxVDAwOjAwOjAwLjAwMFoiLCIiXQ' as const

/** One session of a list page, with what the daemon needs to find its source. */
export const ChatHistorySession = z.object({
  sessionId: SessionIdField,
  agentKind: AgentKind,
  cwd: z.string().min(1).max(4096),
  resume: ResumeRef.optional(),
  pathHint: z.string().max(4096).optional(),
  /** Absent: nothing is stored, and the whole source is history. */
  join: ChatHistoryJoin.optional(),
})
export type ChatHistorySession = z.infer<typeof ChatHistorySession>

/** server → daemon: one page of sessions. No `next`: this was the last page. */
export const ChatHistoryListMessage = z.object({
  type: z.literal('chatHistoryList'),
  requestId: RequestId,
  ok: z.boolean(),
  sessions: z.array(ChatHistorySession).max(CHAT_HISTORY_LIST_PAGE),
  next: z.string().min(1).max(512).optional(),
  /**
   * The server cannot list yet (the copy of the event log's items into the store still runs):
   * ask for the first page again after this many ms.
   */
  waitMs: z
    .number()
    .int()
    .nonnegative()
    .max(24 * 60 * 60 * 1000)
    .optional(),
  /** The answer to `newestOf`; without a place nothing of the session is stored. */
  newest: z.object({ place: ChatItemPlace.optional() }).optional(),
  reason: z.string().max(2000).optional(),
})
export type ChatHistoryListMessage = z.infer<typeof ChatHistoryListMessage>

/** daemon → server: what became of one session's history. */
export const ChatHistoryResultMessage = z.object({
  type: z.literal('chatHistoryResult'),
  requestId: RequestId,
  sessionId: SessionIdField,
  /** A problem leaves the session not handled: the machine tries again later. */
  state: z.union([ChatHistoryState, ChatHistoryProblem]),
})
export type ChatHistoryResultMessage = z.infer<typeof ChatHistoryResultMessage>

/** server → daemon: the result is saved (`ok`), or why not. */
export const ChatHistoryResultSavedMessage = z.object({
  type: z.literal('chatHistoryResultSaved'),
  requestId: RequestId,
  ok: z.boolean(),
  reason: z.string().max(2000).optional(),
})
export type ChatHistoryResultSavedMessage = z.infer<typeof ChatHistoryResultSavedMessage>
