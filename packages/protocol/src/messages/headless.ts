import {
  AccountIdField,
  AgentKind,
  Attribution,
  HarnessAgent,
  IssueIdField,
  SessionIdField,
  ThreadIdField,
  UserIdField,
} from '@podium/model'
import { z } from 'zod'
import { SessionPostureSchema } from './posture'

// ---- Headless harness sessions (concierge unification, Phase A) ----
// A headless session is a persistent harness session driven turn-by-turn by the
// daemon (Claude Agent SDK / `codex exec resume` / session-pinned one-shots)
// with NO PTY — the harness owns context via its resume id, and its transcript
// file feeds the normal tail → transcriptDelta pipeline. The request/result
// frames live below; the event schemas are defined first because the
// server→web activity frame joins the ServerMessage union.

const HeadlessHarnessSessionFields = z.object({
  /** The harness's own session id (resume value for the next turn).
   *  UNBRANDED BY DECISION: harness-minted, so it names the harness's id space
   *  and not Podium's `SessionId` — see `ids/brands.ts`, which lists a resume
   *  ref among the ids that must stay raw. */
  harnessSessionId: z.string().optional(),
})

/** Mid-turn progress from the daemon driver: cumulative partial assistant text
 *  (claude/codex only) or a coarse status change. Small on purpose — the real
 *  transcript items arrive via the transcript tail; these only animate the turn. */
export const HeadlessTurnEvent = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('partial-text'),
    /** Cumulative text of the CURRENT assistant message (not a delta). */
    text: z.string(),
    /** Driver-specific hint identifying the in-progress item (message uuid/item id). */
    itemHint: z.string().optional(),
  }),
  z.object({
    kind: z.literal('status'),
    status: z.enum(['starting', 'running', 'tool']),
    /** Human label (e.g. the tool name) for status 'tool'. */
    label: z.string().optional(),
    ...HeadlessHarnessSessionFields.shape,
  }),
])
export type HeadlessTurnEvent = z.infer<typeof HeadlessTurnEvent>

// server -> web: live turn activity for a headless session (Phase B emits it;
// schema defined now). Extends the turn event with turn boundary markers.
export const HeadlessActivityEvent = z.discriminatedUnion('kind', [
  ...HeadlessTurnEvent.options,
  z.object({ kind: z.literal('turn-start') }),
  z.object({ kind: z.literal('turn-end'), error: z.string().optional() }),
])
export type HeadlessActivityEvent = z.infer<typeof HeadlessActivityEvent>
export const HeadlessActivityMessage = z.object({
  type: z.literal('headlessActivity'),
  sessionId: SessionIdField,
  event: HeadlessActivityEvent,
})
export type HeadlessActivityMessage = z.infer<typeof HeadlessActivityMessage>

// server -> daemon: run one turn of a headless harness session.
export const HeadlessTurnRequestMessage = z.object({
  type: z.literal('headlessTurnRequest'),
  requestId: z.string(),
  /** Stable across server/daemon restarts. The daemon uses this to reattach to
   *  (or return the completed result of) the same durable podium-host turn. */
  turnId: z.string(),
  sessionId: SessionIdField,
  /** Exact native-login fingerprint selected by the server. Tool-less turns
   *  fail closed if the daemon's live login no longer matches it. */
  accountId: AccountIdField,
  /** SHA-256 of the canonical immutable turn facts (everything except the
   *  transport request id and this digest). */
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /** Immutable requester/visibility facts. Repair turns require all three and
   * bind them into requestDigest; legacy generic turns may omit them. */
  ownerUserId: UserIdField.optional(),
  createdBy: Attribution.optional(),
  issueId: IssueIdField.optional(),
  /** Opaque turn grouping identifier, also used for shipping repairs. */
  threadId: ThreadIdField,
  agent: HarnessAgent,
  model: z.string().optional(),
  effort: z.string().optional(),
  cwd: z.string(),
  /** The human-authored text only. Machine context is carried separately so
   *  harnesses with a native hidden instruction channel need not fold it into
   *  the transcript's visible user message. */
  prompt: z.string(),
  contextPrompt: z.string().optional(),
  systemPrompt: z.string().optional(),
  /** MCP config JSON ({ mcpServers: … }), same shape harnessExec takes. */
  mcpConfig: z.string().optional(),
  // LEGACY(remove-after: 2027-02): pre-posture servers and daemons speak this; removing it drops them
  allowedTools: z.array(z.string()).optional(),
  // LEGACY(remove-after: 2027-02): pre-posture servers and daemons speak this; removing it drops them
  permissionMode: z.string().optional(),
  /** Requests the adapter's tested all-tools-off mode. */
  toolPolicy: z.literal('none').optional(),
  /** Harness session id to resume; absent = first turn (mint a new session). */
  resumeValue: z.string().optional(),
  /** Claude only: mint the session with this UUID on the first turn so the
   *  thread ↔ transcript binding is deterministic. */
  sessionUuid: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  /** The turn's launch terms in Podium's words (POD-6858). Appended at the
   *  END: an older peer neither sends nor reads it. */
  posture: SessionPostureSchema.optional(),
})
export type HeadlessTurnRequestMessage = z.infer<typeof HeadlessTurnRequestMessage>

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

/** Canonical bytes shared by the server mint and daemon replay fence. Transport
 * request ids deliberately do not affect durable turn identity. */
export function canonicalHeadlessTurnFacts(input: HeadlessTurnRequestMessage): string {
  const { requestId: _requestId, requestDigest: _requestDigest, type: _type, ...facts } = input
  return canonicalJson(facts)
}
export const HeadlessInterruptMessage = z.object({
  type: z.literal('headlessInterrupt'),
  requestId: z.string(),
  sessionId: SessionIdField,
})
export const HeadlessTurnAckMessage = z.object({
  type: z.literal('headlessTurnAck'),
  turnId: z.string(),
  sessionId: SessionIdField,
  accountId: AccountIdField,
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
})
// server -> daemon: (re)establish the per-kind transcript observers/tails for a
// headless session — exactly what reattach does for a PTY session, minus the PTY.
export const HeadlessBindMessage = z.object({
  type: z.literal('headlessBind'),
  requestId: z.string(),
  sessionId: SessionIdField,
  agentKind: AgentKind,
  cwd: z.string(),
  resumeValue: z.string(),
})

// daemon -> server
export const HeadlessTurnEventMessage = z.object({
  type: z.literal('headlessTurnEvent'),
  requestId: z.string(),
  sessionId: SessionIdField,
  event: HeadlessTurnEvent,
})
export const HeadlessTurnResultMessage = z.object({
  type: z.literal('headlessTurnResult'),
  requestId: z.string(),
  ok: z.boolean(),
  error: z.string().optional(),
  ...HeadlessHarnessSessionFields.shape,
  /** Final assistant text — durability/fallback; the transcript tail is canonical. */
  output: z.string().optional(),
  accountId: AccountIdField,
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
})
export const HeadlessBindResultMessage = z.object({
  type: z.literal('headlessBindResult'),
  requestId: z.string(),
  ok: z.boolean(),
  error: z.string().optional(),
})
