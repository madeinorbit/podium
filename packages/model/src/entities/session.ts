import { SessionDelegation } from '../identity/delegation'

/**
 * The session aggregate and its value objects — relocated verbatim from
 * `@podium/protocol`'s `messages/runtime-state.ts` and `messages/terminal.ts`
 * at POD-300. Field names, order, optionality, `.default()`s and `.catch()`es
 * are unchanged: the move is byte-identical on the wire, pinned by
 * `packages/protocol/src/messages/wire-golden.json`.
 *
 * `SessionMeta` is the wire/read projection of a session, not its durable
 * storage row — ADR 4's representation policy keeps those distinct, and this
 * move deliberately does not collapse them.
 *
 * ---------------------------------------------------------------------------
 * NOTES FOR THE ISSUES QUEUED BEHIND THIS ONE (docs/multi-user-readiness.md,
 * human decisions 2026-07-29). Recorded here, not implemented here.
 * ---------------------------------------------------------------------------
 *
 * OWNER / VISIBILITY (POD-1075 model types, POD-1071 matrix columns). Not added
 * here — adding them would break the byte-identical contract that makes this
 * move safe. `SessionMeta` is a flat aggregate with no positional encoding, so
 * `owner` / `visibility` / a grants reference are all PURELY ADDITIVE later:
 * append optional fields and the golden fixtures still pass unchanged, which is
 * exactly how §3.2's "minimum shape" is meant to be proven additive.
 *
 * PER-USER STATE lives in `sessionUserState`, keyed by (userId, sessionId).
 * Clients derive unread from that row and lastActiveAt. The shared session
 * carries no reader's markers (POD-4974 S6).
 *
 * ATTRIBUTION (§3.1.3 A3, and see `entities/issue.ts`). `controllerId` and
 * `spawnedBy` are actor-shaped fields carrying at most one value. A3 makes
 * attribution a PAIR — actor (which agent) and on-behalf-of (which human).
 * `createdBy` below is that pair, LANDED (POD-1516): the note this paragraph
 * used to carry — "the on-behalf-of half is POD-1075's" — expired when POD-1075
 * shipped `UserId` and the `users` table, so the pair now has a production value
 * on both halves and is projected rather than deferred.
 *
 * Machine names, login conditions and reference labels are client joins from
 * the replicated machine and repo rows. Only their ids and ref inputs ride
 * this record; a name change never republishes sessions.
 */

import { z } from 'zod'
import { CredentialMismatch, EffectiveAuth } from '../credentials/effective-auth'
import { Attribution } from '../fields/attribution'
import {
  AccountIdField,
  ConversationIdField,
  CredentialIdField,
  IssueIdField,
  MachineIdField,
  RepoIdField,
  SessionIdField,
} from '../ids'
import { SESSION_FLAT_PROVENANCE_SHAPE } from '../provenance/envelope'
import { boundedArray, WIRE_FRAME_LIST_MAX, WIRE_SHORT_LIST_MAX } from '../wire-bounds'
import { AgentKind, DriverFamilyWire } from './agent'

// ---------------------------------------------------------------------------
// Terminal value objects
// ---------------------------------------------------------------------------

/** Bound the buffer every viewer allocates for a peer-reported terminal grid. */
export const TERMINAL_MAX_COLS = 1000
export const TERMINAL_MAX_ROWS = 500

export const Geometry = z.object({
  cols: z.number().int().positive().max(TERMINAL_MAX_COLS),
  rows: z.number().int().positive().max(TERMINAL_MAX_ROWS),
})
export type Geometry = z.infer<typeof Geometry>

/**
 * What is KNOWN about a session's one authoritative grid W (MODEL rule 6).
 *
 * `current`  — a daemon report set it, so W is the pty's real size.
 * `unknown`  — W is the last thing we were told, and nothing has confirmed it
 *              since: before the first report, after daemon loss, and after a
 *              server-restart rehydration. It still RENDERS, because inside the
 *              system W can only change through the daemon.
 * `absent`   — there is no pty: hibernated, exited, in transit, or a spawn /
 *              reattach that failed. The panel shows the transcript instead.
 *
 * Optional on every wire that carries it: an older peer omits the field and a
 * reader treats that as `unknown`, which is exactly what it is.
 */
export const GeometryState = z.enum(['current', 'unknown', 'absent'])
export type GeometryState = z.infer<typeof GeometryState>

export const ResumeRef = z.object({ kind: z.string().max(4096), value: z.string().max(256 * 1024) })
export type ResumeRef = z.infer<typeof ResumeRef>

/**
 * What the daemon last observed of the session's process. `reconnecting` is not
 * one of them (ADR 12 D1, POD-6646): a dropped daemon link is a condition of the
 * machine, derived on each reader by `isSessionReconnecting`.
 */
export const SessionStatus = z.enum(['starting', 'live', 'hibernated', 'exited'])
export type SessionStatus = z.infer<typeof SessionStatus>

/**
 * WHAT A SESSION SHOULD BE: the spec half of its lifecycle (ADR 12 D5 E1,
 * POD-6356). People and agents write it; `status` is what the daemon observes.
 * The server's lifecycle controller acts until they agree.
 *
 *  - `running`: the agent process runs (resume or resurrect it).
 *  - `hibernated`: parked; process gone, row, transcript and worktree kept.
 *  - `stopped`: a clean end; process gone and the worktree freed, branch kept.
 *
 * Absent on a row means no intent was ever recorded (a session from before
 * this field, or one nobody has edited since): `status` alone describes it.
 */
export const SessionDesired = z.enum(['running', 'hibernated', 'stopped'])
export type SessionDesired = z.infer<typeof SessionDesired>

/**
 * The controller's definitive refusal of the action for one revision: a dirty
 * worktree stopped without `force`, no resume ref to wake from, a machine the
 * session may no longer use. Cleared by the next edit of the desired state.
 */
export const SessionLifecycleFailure = z.object({
  revision: z.number().int().positive(),
  reason: z.string().max(256 * 1024),
})
export type SessionLifecycleFailure = z.infer<typeof SessionLifecycleFailure>

/** A known harness condition that should be visible on the started session. */
export const SessionCondition = z.enum(['logged-out'])
export type SessionCondition = z.infer<typeof SessionCondition>

// ---------------------------------------------------------------------------
// Agent runtime state (harness-observed, distinct from SessionStatus)
// ---------------------------------------------------------------------------
// SessionStatus says whether the PTY/process is alive (starting/live/hibernated/…).
// AgentRuntimeState says what the agent inside it is doing, derived from harness
// side-channels (hooks). `unknown` = uninstrumented agent kind or no events yet.
export const AgentPhase = z.enum([
  'unknown',
  'working',
  'idle',
  'needs_user',
  'errored',
  'compacting',
  'ended',
])
export type AgentPhase = z.infer<typeof AgentPhase>

// Why did the agent go idle? `open_todos` = stopped with unfinished task list;
// `question` = last message reads like it wants an answer; `approval` = stopped
// while in plan mode; `interrupted` = user explicitly aborted the running turn.
// Tier-3 (LLM classification) will refine this later.
export const IdleVerdict = z.object({
  kind: z.enum(['done', 'question', 'approval', 'open_todos', 'interrupted']),
  summary: z.string().optional(),
})
export type IdleVerdict = z.infer<typeof IdleVerdict>

/**
 * WHAT A PERMISSION ASK IS ABOUT — the half of the ask Podium used to throw away.
 *
 * Claude Code's `PermissionRequest` hook carries `tool_name`, the full
 * `tool_input`, and a `permission_suggestions` list of rule mutations; the
 * translator kept only the tool name, as {@link AgentNeed.summary}. A card that
 * says "Bash wants permission" and nothing else is not something a person can
 * decide on, so the ask now carries its subject too.
 *
 * `detail` is DERIVED AND BOUNDED, not the raw input: tool inputs are unbounded
 * and routinely carry whole file contents, so shipping `tool_input` verbatim
 * would put arbitrary payload on the wire — and into every client's memory — to
 * fill one line of a card. The harness renders the single field that identifies
 * the act (the command, the path, the URL) and truncates it.
 *
 * `canAlwaysAllow` records only WHETHER the harness offered "don't ask again"
 * rules, never which one. The native menu's always-allow rows are conditional
 * and ordered differently per tool, so their KEY POSITION cannot be predicted;
 * this flag exists so the UI can say that option lives in the terminal — not so
 * it can press it. See `docs/agents/evidence/pod-707-permission-menu.md`.
 */
export const AgentPermissionAsk = z.object({
  toolName: z.string(),
  detail: z.string().optional(),
  canAlwaysAllow: z.boolean().optional(),
})
export type AgentPermissionAsk = z.infer<typeof AgentPermissionAsk>

/**
 * WHAT AN INTERVIEW IS ASKING — the question a card can be answered from.
 *
 * An AskUserQuestion that has not been answered yet is NOT in the transcript:
 * Claude Code writes a tool call down only once it resolves, so the chat's
 * transcript-derived card had nothing to render for exactly the state it exists
 * for — the question was announced on the hook channel and then dropped here,
 * leaving {@link AgentNeed.summary}'s one line as the only trace of it. The need
 * carries the whole ask so the chat can draw the live card off state and hand
 * back to the transcript item once it lands.
 *
 * BOUNDED, like {@link AgentPermissionAsk.detail} and for the same reason: an
 * option's `preview` is free-form and routinely a whole mockup. Text is
 * truncated and the lists are capped at the harness boundary — enough to render
 * and answer, never an unbounded payload on the wire.
 *
 * `preview` survives truncation rather than being dropped because its mere
 * PRESENCE picks the native dialog's side-by-side layout, and the layout decides
 * which keystrokes answer the question (POD-770). A card that guessed wrong here
 * would type an answer the operator did not give.
 */
export const AgentInterviewOption = z.object({
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional(),
})
export type AgentInterviewOption = z.infer<typeof AgentInterviewOption>

export const AgentInterviewQuestion = z.object({
  question: z.string(),
  /** The tool's own ≤12-character chip; the card's tab name. */
  header: z.string().optional(),
  multiSelect: z.boolean().optional(),
  options: boundedArray(AgentInterviewOption, WIRE_SHORT_LIST_MAX),
})
export type AgentInterviewQuestion = z.infer<typeof AgentInterviewQuestion>

export const AgentInterview = z.object({
  questions: boundedArray(AgentInterviewQuestion, WIRE_SHORT_LIST_MAX),
})
export type AgentInterview = z.infer<typeof AgentInterview>

export const AgentNeed = z.object({
  kind: z.enum(['question', 'permission']),
  summary: z.string().optional(),
  /** Present only for `kind: 'permission'`, and only from a harness that reports
   *  the subject. Optional: an older daemon emits the bare kind + summary. */
  ask: AgentPermissionAsk.optional(),
  /** Present only for `kind: 'question'`, and only from a harness whose channel
   *  carries the tool input. Optional: an older daemon emits kind + summary. */
  interview: AgentInterview.optional(),
})
export type AgentNeed = z.infer<typeof AgentNeed>

export const AgentError = z.object({
  class: z.string(), // harness error class, e.g. rate_limit / server_error / billing_error
  retryable: z.boolean(), // true → a blind "continue" is worth offering
  /** Provider wording that explains the class, bounded before it reaches the wire. */
  detail: z.string().trim().min(1).max(1000).optional(),
})
export type AgentError = z.infer<typeof AgentError>

/**
 * HOW A STOPPED SESSION'S AGENT STOOD, when a person has something to do about it: blocked on a
 * request, or stopped by an error. Written once, when the session stops (POD-9451); any other
 * state reads as idle afterwards and leaves none. The fields are {@link AgentState}'s.
 */
export const SessionFinalState = z.object({
  state: z.enum(['blocked', 'error']),
  since: z.string(),
  need: AgentNeed.extend({ kind: z.enum(['permission', 'question', 'plan', 'auth']) }).optional(),
  error: AgentError.optional(),
})
export type SessionFinalState = z.infer<typeof SessionFinalState>

const AGENT_ERROR_LABELS: Record<string, string> = {
  usage_limit: 'Usage limit reached',
  billing_error: 'Billing problem',
  authentication: 'Provider authentication failed',
  rate_limit: 'Provider rate limit reached',
  overloaded: 'Provider is temporarily overloaded',
  server_error: 'Provider server error',
  transcript_identity_unavailable: 'Transcript identity unavailable',
  network_error: 'Provider connection failed',
  context_overflow: 'Context window exceeded',
  host_death: 'Model host process died',
}

/** Human-facing failure copy shared by chat, status badges and send refusals. */
export function formatAgentError(error: AgentError): string {
  const normalized = error.class.trim()
  const fallback = normalized.replace(/[_-]+/g, ' ').trim()
  const label = AGENT_ERROR_LABELS[normalized] ?? (fallback || 'Provider error')
  return error.detail ? label + ': ' + error.detail : label
}

/** Whether the provider error needs a credential refresh rather than a blind retry. */
export function isAgentAuthenticationError(error: Pick<AgentError, 'class'>): boolean {
  return /auth|login|credential|unauthor|forbidden|api[_-]?key/i.test(error.class)
}

/** The action sentence for a blocked send, shared by server and client surfaces. */
export function agentErrorRecoveryInstruction(error: Pick<AgentError, 'class'>): string {
  return isAgentAuthenticationError(error)
    ? 'Re-authenticate with the provider, then choose “I signed in, retry”.'
    : 'Fix the provider issue, then choose “Resume the session”.'
}

/** One live native harness subagent (Claude Task/Agent tool, etc.).
 *  Identity rides on the hook channel (`agent_id` / `agent_type` on SubagentStart
 *  / SubagentStop); optional so older daemons omit it. */
export const NativeSubagent = z.object({
  /** UNBRANDED: a HARNESS-minted `agent_id` off the hook channel. Deliberately
   *  NOT a {@link SessionId} and NOT an {@link AgentIdentityId} — those two
   *  brands share the Podium agent-session mint (POD-1164); this value is
   *  harness-native evidence about a run, in the same class as transcript item
   *  ids (see `ids/brands.ts` "NOT BRANDED"). */
  id: z.string(),
  type: z.string().optional(),
})
export type NativeSubagent = z.infer<typeof NativeSubagent>

/**
 * The state a compaction interrupted, restored when it ends. Claude Code
 * compacts between turns too (idle auto-compaction, manual /compact), and no
 * Stop follows those, so an end that always resumed `working` read working
 * forever. Absent means a turn was running: the end resumes plain `working`.
 */
export const AgentCompactingFrom = z.object({
  phase: z.enum(['working', 'idle', 'needs_user', 'errored']),
  awaitingSubagents: z.boolean().optional(),
  idle: IdleVerdict.optional(),
  need: AgentNeed.optional(),
  error: AgentError.optional(),
})
export type AgentCompactingFrom = z.infer<typeof AgentCompactingFrom>

export const AgentRuntimeState = z.object({
  phase: AgentPhase,
  since: z.string(), // ISO 8601 of the last phase change
  /** Completed working/compacting stretches before `since`, in milliseconds.
   *  Optional for compatibility with daemons and persisted rows from before the
   *  cumulative motion timer existed. While actively working, clients add the
   *  live `now - since` stretch; in a stopped phase this is the final total. */
  workingMsTotal: z.number().int().nonnegative().optional(),
  nativeSubagentCount: z.number().int().nonnegative(),
  /** Active native subagents with harness identity (agent_id + optional type).
   *  Additive/optional for back-compat; when present, length matches
   *  nativeSubagentCount for identity-tracked spawns. M6 consumes for naming. */
  nativeSubagents: boundedArray(NativeSubagent, WIRE_FRAME_LIST_MAX).optional(),
  /** True when turn_completed already fired but idle was deferred because
   *  native subagents were still running. Cleared on genuine work / settle /
   *  terminal phases. Optional for back-compat with older daemons/rows. */
  awaitingSubagents: z.boolean().optional(),
  idle: IdleVerdict.optional(), // present when phase === 'idle'
  need: AgentNeed.optional(), // present when phase === 'needs_user'
  error: AgentError.optional(), // present when phase === 'errored'
  compactingFrom: AgentCompactingFrom.optional(), // present when phase === 'compacting'
  /** A harness explicitly reported that its normal state channel is unavailable.
   *  Present only with phase=unknown; this is observed uncertainty, not idle. */
  observationGap: z.object({ reason: z.enum(['transcript_disabled']) }).optional(),
  /**
   * The observation channel of the last real change of this state (POD-8052); never a user or
   * provider-account identity. A later observation of the same state by another channel does not
   * change it. How sure the machine is of the state and when it last observed it stay on the
   * machine (`ObservedAgentState` of the harness package).
   */
  stateSource: z.enum(['hook', 'poll', 'classifier']).optional(),
  /**
   * THE TURN MARKER (POD-6397, ADR 12 D5 E2): which turn this state belongs
   * to, so a client can NAME the turn it asks to interrupt. It is the time the
   * turn opened (the `since` of the first state of the turn, from the daemon's
   * report) and stays after the turn ends, until the next one opens. Whoever
   * reduces stamps it ({@link withTurnMarker}): since POD-7682 that is the
   * daemon, which owns the state and sends it whole. Absent on rows from before
   * it, and on states no turn ever opened in.
   */
  turnStartedAt: z.string().optional(),
})
export type AgentRuntimeState = z.infer<typeof AgentRuntimeState>

/** The effect kind of a Stop that names its turn (POD-6397). */
export const SESSION_INTERRUPT_KIND = 'session.interrupt'

/**
 * IS A TURN OPEN in this state (POD-6397)? Working, waiting on the user inside
 * a turn (a permission prompt, a question), or compacting in the middle of one.
 * `unknown` is not an answer either way and reads as open, so a lost channel
 * never ends a turn nobody saw end.
 */
export function isTurnOpen(state: AgentRuntimeState | null | undefined): boolean {
  if (!state) return false
  switch (state.phase) {
    case 'working':
    case 'needs_user':
    case 'unknown':
      return true
    case 'compacting':
      return (
        state.compactingFrom === undefined ||
        state.compactingFrom.phase === 'working' ||
        state.compactingFrom.phase === 'needs_user'
      )
    case 'idle':
    case 'errored':
    case 'ended':
      return false
  }
}

/**
 * A turn starts on the edge from no open turn into working or a wait. From
 * `unknown` it starts only when no turn was ever seen (a fresh session): after
 * a lost channel nobody can say whether a new turn began, so the marker stays.
 */
function opensTurn(prev: AgentRuntimeState | undefined, next: AgentRuntimeState): boolean {
  if (next.phase === 'unknown' || !isTurnOpen(next)) return false
  if (prev === undefined || !isTurnOpen(prev)) return true
  return prev.phase === 'unknown' && prev.turnStartedAt === undefined
}

/**
 * STAMP THE TURN MARKER on a state the daemon reported (POD-6397). A state
 * that opens a turn gets its own `since`; every other state keeps the marker of
 * the turn before it, so "turn T, now idle" stays nameable. Returns `next`
 * itself when the marker is already right.
 */
export function withTurnMarker<S extends AgentRuntimeState>(prev: S | undefined, next: S): S {
  const marker = opensTurn(prev, next) ? next.since : prev?.turnStartedAt
  if (marker === next.turnStartedAt) return next
  if (marker === undefined) {
    const { turnStartedAt: _dropped, ...rest } = next
    return rest as S
  }
  return { ...next, turnStartedAt: marker }
}

/**
 * HAS THE NAMED TURN ENDED (POD-6397)? Yes when a later turn has opened since,
 * or when no turn is open now. `turn` absent names whatever turn runs now. A turn
 * is named by a moment: a client reads it from the activity feed, whose times have
 * one spelling, so the moments are compared and not the texts (POD-9450).
 */
export function hasTurnEnded(
  state: AgentRuntimeState | null | undefined,
  turn: string | undefined,
): boolean {
  if (!isTurnOpen(state)) return true
  const now = state?.turnStartedAt
  return (
    turn !== undefined && now !== undefined && now !== turn && Date.parse(now) !== Date.parse(turn)
  )
}

/**
 * IS A LIVE NATIVE MENU ON SCREEN, right now, for this session?
 *
 * The one predicate that decides whether typed digits may touch a PTY, stated
 * once because two callers already ask it and a third was about to
 * (POD-2414). `needs_user` + `need.kind === 'question'` is the ONLY shape a
 * drawn menu produces: `idle` with an `idle.kind` of `question` is a textual
 * question with no menu behind it, where digits would land as message text,
 * and a `working` agent must never receive a stray digit from a menu that has
 * already closed.
 *
 * Deliberately says nothing about session STATUS. A session can be `starting`
 * with a menu up — Claude's onboarding and trust dialogs are exactly that —
 * and refusing those is what left a startup-blocked session visible but
 * unanswerable.
 */
export function isNativeMenuLive(state: AgentRuntimeState | null | undefined): boolean {
  return state?.phase === 'needs_user' && state.need?.kind === 'question'
}

// ---------------------------------------------------------------------------
// Session aggregate
// ---------------------------------------------------------------------------

export const SessionOrigin = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('spawn') }),
  /** NOT a branded `ConversationId`, and this is evidence-based rather than an
   *  oversight: this field holds the HARNESS-NATIVE conversation id, not the
   *  Podium-stable `podiumId`. `apps/server/src/modules/sessions/lifecycle.ts`
   *  fills it from `session.resume.value` — the native resume ref — on the
   *  handoff path, and elsewhere from `r.conversationId ?? ''`. A native id has
   *  no brand by decision (see `ids/brands.ts`), and the empty-string default is
   *  why a `.min(1)` schema could not go here either.
   *
   *  UNBRANDED BY DECISION — the token is what `scripts/entity-id-audit.ts`
   *  reads, so this long-standing carve-out is counted as an excuse rather than
   *  as unmeasured debt. */
  z.object({ kind: z.literal('resume'), conversationId: z.string() }),
])
export type SessionOrigin = z.infer<typeof SessionOrigin>

// The state of the WORK a session carries (kanban column on the home board) —
// user-sorted, unlike AgentPhase which is harness-observed.
export const WorkState = z.enum(['planning', 'implementing', 'testing', 'done', 'icebox'])
export type WorkState = z.infer<typeof WorkState>

/** Agent action offer — a freeform message plus zero..N action
 *  buttons an agent offers the user as suggested next actions. */
export const SessionOffer = z.object({
  message: z.string(),
  actions: z.array(
    z.object({
      label: z.string(),
      prompt: z.string(),
      /** True when clicking must first collect freeform user feedback (e.g. a
       *  "Send back" button); the UI appends the text to `prompt`. */
      input: z.boolean().optional(),
    }),
  ),
  /** Issue-artifact references [POD-120] — paths (as published via `podium
   *  issue artifact --add`) of the session's issue's artifacts offered as
   *  evidence. Ordered, ≤6; clients resolve them against the issue panel's
   *  artifact list and silently drop paths that no longer resolve. */
  artifacts: z.array(z.string()).optional(),
  createdAt: z.string(), // ISO 8601
})
export type SessionOffer = z.infer<typeof SessionOffer>

/**
 * WHAT "SET UP RIGHT" MEANS, BY NAME (POD-6858, harness-session-posture.md §3).
 * The one list: the harness contract, the wire and the session row read it.
 */
export const POSTURE_REQUIREMENTS = [
  'workspace-trust',
  'podium-cli',
  'autonomy',
  'quiet-start',
  'podium-material',
] as const
export const PostureRequirementSchema = z.enum(POSTURE_REQUIREMENTS)

/**
 * WHAT A LAUNCH COULD NOT MEET, AS THE DAEMON REPORTED IT (POD-6858 Task 11,
 * §4.6 and §5). Decided before the process started, from the adapter's
 * posture section and the home edits the daemon made; nothing here was read
 * off a screen.
 *
 * - `requestedMode`: the harness mode Podium asked for. Not proof of the mode
 *   in force; `null` where the harness takes no mode at launch.
 * - `unmet`: one entry per requirement this launch cannot meet, with the
 *   reason in words.
 */
export const LaunchPostureReport = z.object({
  requestedMode: z.string().nullable(),
  unmet: boundedArray(
    z.object({ requirement: PostureRequirementSchema, reason: z.string() }),
    WIRE_SHORT_LIST_MAX,
  ),
})
export type LaunchPostureReport = z.infer<typeof LaunchPostureReport>

/**
 * A SESSION BEING STOPPED FOR ACCESS (POD-7880): its owner left the workspace, or the credential
 * it runs on was taken away, and the stop has not ended its process yet. `now`: as its machine
 * takes the stop. `at-turn-end`: after its current turn, by `by` (ISO) at the latest. Meanwhile
 * it takes no input.
 */
export const SessionStopping = z.object({
  when: z.enum(['now', 'at-turn-end']),
  by: z.string().optional(),
  for: z.enum(['member', 'credential']),
})
export type SessionStopping = z.infer<typeof SessionStopping>

/**
 * The session entity — PROVENANCE-FREE (POD-304 / ADR 4 D3.8). `viaHub` and
 * `upstreamStale` are not fields of a session: they describe how a row reached
 * a replica, and they live on the envelope. See `SessionMeta` below for the
 * wire projection that still carries them flat until POD-308.
 */
export const SessionMetaEntity = z.object({
  sessionId: SessionIdField,
  agentKind: AgentKind,
  title: z.string(),
  /** Curated name. Wins over `title` (the live terminal title) wherever shown. */
  name: z.string().optional(),
  /** Resolved launch configuration captured at spawn. */
  model: z.string().optional(),
  effort: z.string().optional(),
  // LEGACY(remove-after: 2027-02): reads account ids written before credentials existed; removing it stops old spellings from resolving
  accountId: AccountIdField.optional(),
  /** The credential the session runs on (credential management §4); absent: none. */
  credentialId: CredentialIdField.optional(),
  /** What the harness reported it authenticated with after its last start
   *  (credential management §9 "Launching"); absent until it reports. */
  effectiveAuth: EffectiveAuth.optional(),
  /** The harness answered on another identity than `credentialId` names. */
  credentialMismatch: CredentialMismatch.optional(),
  /** The agent profile this session started from (POD-6107). */
  agentProfileId: z.string().optional(),
  /** WHO set `name` (#490): 'user' = a human named it, and no agent may overwrite it;
   *  'agent' = the session named itself (it may re-title itself). Absent = unnamed. */
  nameSource: z.enum(['user', 'agent']).optional(),
  cwd: z.string(),
  status: SessionStatus,
  exitCode: z.number().int().optional(), // present only when status === 'exited'
  /** Daemon diagnosis for exitCode=-1 (spawn never started). */
  spawnFailure: z.string().optional(),
  /** Being stopped for access (POD-7880); absent: not. */
  stopping: SessionStopping.optional(),
  /** What a `starting` session's start waits on before its run exists: `cloning`, its
   *  repository's clone onto its machine (POD-8115); `branch-tips`, `branch-export`,
   *  `branch-import`, a leg of its issue's branch transfer (POD-8071); in a cloud sandbox
   *  (POD-9336) `signing-in`, the owner's login on its way there, and `sign-in`: nobody is signed
   *  in to its harness there, and the owner's sign-in on its machine starts it; `sandbox`: its sandbox was deleted,
   *  and a new one is made with the saved work (POD-9333). Absent: nothing. */
  startWait: z
    .enum([
      'cloning',
      'branch-tips',
      'branch-export',
      'branch-import',
      'worktree',
      'setup',
      'signing-in',
      'sign-in',
      'sandbox',
    ])
    .optional(),
  /** While cloning, the exact effect to follow even when several tasks share the sandbox. */
  startCloneId: z.string().optional(),
  // NOT HERE (POD-6764): who controls the terminal and its size, how many
  // clients watch, whether it is busy, its gated requests, last input time and
  // context use. A saved copy of any of them would be wrong tomorrow, so they
  // are live readings, never record fields: `session.terminalState` and
  // `session.condition` (`@podium/protocol` topics) and the presence room.
  /** Never sent since POD-4771: whether the pty exists is `status` (`live`).
   *  Optional so an older server's row still parses. */
  geometryState: GeometryState.optional(),
  /** Never sent since POD-4771 (no seq watermark). Optional for older servers. */
  requestsDuplicate: z.number().int().nonnegative().optional(),
  /** Never sent since POD-4771 (no report watchdog). Optional for older servers. */
  requestsUnanswered: z.number().int().nonnegative().optional(),
  createdAt: z.string(), // ISO 8601
  lastActiveAt: z.string(), // ISO 8601 — recency signal for the home board
  /** THE FINAL VALUES (POD-9451): what the session's activity was when it last stopped. While it
   *  runs they say nothing about now; the activity feed does. Its last activity; the creation
   *  time before the first stop. */
  finalActivityAt: z.string().optional(),
  /** The last turn that ended by itself or failed. Absent: none. */
  finalTurnFinishedAt: z.string().optional(),
  /** What the agent still asks for or failed with. Absent: neither. */
  finalState: SessionFinalState.optional(),
  /** Its last start carried a prompt inside the run command, so it starts for a turn although no
   *  message is queued. */
  startsWithPrompt: z.boolean().optional(),
  origin: SessionOrigin,
  agentState: AgentRuntimeState.optional(),
  archived: z.boolean(),
  /** Durable terminal-transition metadata for completion decay. */
  stoppedAt: z.string().optional(),
  stopReason: z.enum(['self', 'parent', 'forced', 'exited', 'oom']).optional(),
  /**
   * THE LIFECYCLE AS DESIRED STATE (ADR 12 D5 E1, POD-6356).
   *
   * `desired` and `force` are spec (written by people and agents through
   * `records.session.edit`); `force` qualifies a `stopped` edit: discard unsaved
   * work in the worktree. `revision` is the SPEC revision (Kubernetes'
   * `generation`): only spec edits move it, never a daemon report, so an edit is
   * stale only against another edit. `observedRevision` is the controller's
   * acknowledgement; the session is still changing while `revision` is ahead of
   * it. Both are 1 when absent.
   */
  desired: SessionDesired.optional(),
  force: z.boolean().optional(),
  revision: z.number().int().positive().optional(),
  observedRevision: z.number().int().positive().optional(),
  lifecycleFailure: SessionLifecycleFailure.optional(),
  workState: WorkState.optional(),
  /** True when a resume ref is known — hibernate→resume is possible. */
  resumable: z.boolean().optional(),
  /** The native CLI resume ref (kind + value) when known — the conversation id
   *  the harness reattaches to. Lets the client surface the literal
   *  `claude --resume <id>` / `codex resume <id>` command without a round-trip.
   *  Present only when `resumable`; omitted for shells / not-yet-known sessions. */
  resume: ResumeRef.optional(),
  /**
   * SERVER PROOF that this launch never opened a conversation, so starting the
   * agent again discards nothing (POD-2392).
   *
   * The complement of `resumable` only looks like the same fact. "No resume ref"
   * covers both an agent that died before its harness opened a thread and one
   * that ran and whose id we never learned; the first can be started over and
   * the second cannot, and the recovery surface has to tell them apart before it
   * offers anything. Sent ONLY when the server holds the durable proof — absence
   * means "no claim", never "it had one".
   */
  neverBound: z.literal(true).optional(),
  /** True once a structured transcript has been observed for this session — the
   *  capability that powers chat view. Set by the layer that owns the tail, so a
   *  new transcript provider lights up chat with no client-side kind checks. */
  transcriptAvailable: z.boolean().optional(),
  /** What became of the conversation's history from before the item store (POD-9060), copied
   *  up from the session's machine: absent while not handled (the chat says why, POD-9195);
   *  `done` (older pages are there to read), `none` (nothing older; a session started fresh is
   *  born so) or `cannot-join` (the machine's files do not hold the stored conversation's start). */
  historyState: z.enum(['done', 'none', 'cannot-join']).optional(),
  /** Why that history keeps failing to come up, while not handled (POD-9195). */
  historyProblem: z.enum(['unreadable', 'not-sent']).optional(),
  /** Static harness affordances projected from the server's AgentManifest. They
   *  are session-personal projection facts, not machine availability inventory;
   *  absent on old peers, shell sessions, and unknown harnesses. */
  harnessHandoff: z.boolean().optional(),
  harnessPromptModeHints: z.boolean().optional(),
  /** The agent's self-chosen identity colour (Claude's `/color`): a named colour
   *  — red|blue|green|yellow|purple|orange|pink|cyan — used to tell agents apart,
   *  shown as the tab/sidebar accent line. Absent / 'default' = no colour. This is
   *  identity, distinct from the runtime *status* dot. */
  agentColor: z.string().optional(),
  /** The model OBSERVED producing this session's assistant turns (transcript
   *  `message.model`, e.g. "claude-fable-5") — resolves a spawn-time `auto` and
   *  follows mid-session `/model` switches. Distinct from `model` above, which is
   *  the spawn-time *selection*. Absent until the first assistant turn is seen. */
  observedModel: z.string().optional(),
  /** The reasoning-effort tier OBSERVED on assistant turns (transcript top-level
   *  `effort`) — the observed counterpart of the spawn-time `effort` request. */
  observedEffort: z.string().optional(),
  /** The permission mode the HARNESS reports it is in (POD-6858 Task 11), e.g.
   *  Claude Code's `permission-mode` transcript record. Absent until the
   *  harness reports one; the chip then falls back to
   *  `launchPosture.requestedMode`. */
  observedMode: z.string().optional(),
  /** What this session's last launch asked for and could not meet, as the
   *  daemon reported it before the process started (POD-6858 Task 11). One
   *  notice per `unmet` entry. Replaced by the next launch's report. */
  launchPosture: LaunchPostureReport.optional(),
  /** The model/effort this session was last ASKED for at RUNTIME, through
   *  `sessions.configure` (POD-3081). Absent until someone changes it, and then
   *  `model`/`effort` above still record how the session was LAUNCHED — three
   *  distinct facts a reader can follow in order: launched as, asked for,
   *  answering as. See `SessionLiveOverlay` for why none of them is a column. */
  requestedModel: z.string().optional(),
  requestedEffort: z.string().optional(),
  /** The machine this session runs on; the client joins its replicated row. */
  machineId: MachineIdField.optional(),
  /** Last-edit time (ISO 8601) of a non-empty unsent composer draft, when one
   *  exists. Drives the "DRAFT" tag and lifts the session in NEEDS YOUR ATTENTION
   *  by when its prompt was last edited (a draft edit is recent user intent on
   *  that session). Absent = no draft (or an empty one). */
  draftUpdatedAt: z.string().optional(),
  /** Stored composer document. Clients join Draft Sync v2's versioned channel;
   * the meta feed does not repeat its text on every activity frame. */
  messageDraft: z.string().optional(),
  /** Runtime driver the daemon actually bound. Transient live fact; absent for
   * older daemons and legacy sessions that have no agent-runtime handle. Never
   * infer this from the requested runtime contract. */
  driverId: z.string().min(1).optional(),
  /** Manifest-default or machine-wide server preference that degraded to
   * driverId. Transient and daemon-reported; absent when selection was honoured. */
  requestedDriverId: z.string().min(1).optional(),
  /**
   * The FAMILY of the driver in `driverId` (POD-2290) — the fact a client needs
   * to pick a surface, projected so no client has to learn driver ids.
   *
   * `terminal` sessions have a PTY behind the native view. `server` ones do
   * NOT: their agent runs as an engine child under podium-host, and whether a
   * client terminal can be produced beside it is `attachKinds`, not this.
   * An older peer's `embedded` arrives as `server` ({@link DriverFamilyWire}).
   *
   * TRANSIENT, EXACTLY LIKE `driverId`, which it is derived from — absent for an
   * older daemon, a legacy session with no runtime handle, a row that has not
   * bound yet, and a parked row whose binding did not survive. **Absent means
   * UNKNOWN, and every client must read unknown as "assume a terminal"**: that
   * is what keeps a PTY session's behaviour identical to before this field
   * existed, and it is the safe direction — a wrongly-hidden terminal strands a
   * session the operator can drive, while a wrongly-offered one costs a pane
   * they can switch away from.
   *
   * DELIBERATELY NOT DERIVED FROM `resume.kind`. That is the DURABLE
   * server-family tell (`isServerFamilyResumeKind`) and it is a per-HARNESS
   * fact, so it is equally true of PTY-driven codex, grok and opencode rows.
   * The server's reap guard reaches for it only as a FALLBACK — it prefers the
   * bound `driverId`, and takes the per-harness tell just for rows that hold
   * none — and it can afford that fallback because there failing closed is
   * cheap. For a VIEW the same guess takes the terminal away from a session
   * that has one, so this side fails open instead.
   */
  driverFamily: DriverFamilyWire.optional(),
  /**
   * WHAT THIS SESSION'S LIVE DRIVER CAN CHANGE WHILE IT RUNS (POD-3087) — the
   * `configure.fields` its capabilities declare, reported by the daemon on bind.
   *
   * It exists because `driverFamily` above CANNOT answer this, and the gap is
   * not academic: `grok-acp` is family `server` and declares `configure` for
   * `permissionMode` alone — it sends no model on `session/new` or
   * `session/prompt` — so a model picker gated on the family is offered on a
   * session that can only refuse it.
   *
   * TRANSIENT, exactly like `driverId` and `driverFamily`, which it travels
   * with: it describes a live handle, and one that outlived its process would
   * offer a control for a driver that is gone.
   *
   * ABSENT vs EMPTY, and every consumer must branch on the difference. **Absent
   * means UNKNOWN** — an older daemon, or a row that has not bound yet — and a
   * client must keep its previous behaviour rather than read it as "cannot".
   * **Empty means NOTHING** — the daemon answered, and this driver changes no
   * setting on a running session. Only the second licenses hiding a control;
   * reading absent as empty hides it on every session during a rolling upgrade,
   * which is the failure this comment exists to prevent.
   */
  configureFields: boundedArray(z.string().min(1), WIRE_SHORT_LIST_MAX).optional(),
  attachKinds: boundedArray(z.enum(['engine', 'client']), WIRE_SHORT_LIST_MAX).optional(),
  /** Number of durable server-held messages waiting to be typed into this agent
   *  once it is back (docs/spec/outbox-write-path.md §2.2). Absent = none. Like
   *  draftUpdatedAt this is pending USER intent, orthogonal to the
   *  agent's phase; it drives the chat "queued" state on every client. */
  queuedMessageCount: z.number().int().positive().optional(),
  /** When this Concertmaster's oldest still-open ask was opened (POD-7536):
   *  while present, the session waits for its person, as a standing offer
   *  does, and this is the waiting-age anchor. Derived from the curated
   *  conversation's asks; absent = no open ask, or not a Concertmaster. A
   *  client reads it only while the `concertmaster` feature is on. */
  concertmasterAskedAt: z.string().optional(),
  /** How many asks of this Concertmaster are open (POD-7705): what its
   *  sidebar row counts ("2 things need you"). Derived from the same open
   *  asks as `concertmasterAskedAt`, present exactly when it is. */
  concertmasterAskCount: z.number().int().positive().optional(),
  /** Agent action offer. Session-scoped channel for an agent to
   *  suggest next actions the user can pick — a freeform message plus zero..N
   *  buttons, each carrying an agent-authored prompt injected as a normal turn
   *  on click. Like draftUpdatedAt it is a derived overlay merged
   *  onto SessionMeta, orthogonal to the agent's phase. Ephemeral: cleared on
   *  the next user-submitted turn (a button click counts). Absent/null = none. */
  offer: SessionOffer.nullable().optional(),
  /** Live move target identity; its label comes from the replicated machine. */
  handoffTargetMachineId: MachineIdField.optional(),
  /** The stable Podium conversation identity this session is working in
   *  (docs/spec/conversation-registry.md) — survives resume-rolls and worktree
   *  moves, unlike the native resume ref. Absent until first known.
   *
   *  THE branded `ConversationId` on this schema — `origin.conversationId` above
   *  is the native id and is deliberately unbranded. */
  conversationPodiumId: ConversationIdField.optional(),
  /** WHO created this session (provenance, issue #60). Absent = created before
   *  this field existed (unknown), which stays distinct from `'user'`.
   *
   *  STILL A RAW STRING ON THE WIRE, and still not because it is not identity.
   *  A brand would not have fixed it: POD-360 found SIX produced arms, exactly
   *  ONE consumer that parsed this string, and SEVEN that rebuilt the template
   *  literal to compare, FIVE of them gating parent-session authorization — a
   *  brand permits all seven unchanged.
   *
   *  WHAT FIXED IT (POD-1133) is `SpawnedByRef` in `../fields/session.ts`: a
   *  closed discriminated union with `spawnedByTag` as the ONLY writer of this
   *  string, `parseSpawnedBy` as the only reader, and `spawnedByParentSessionId`
   *  / `isSpawnedBy` as the only ways to ask it a question. The tag format is
   *  unchanged and `wire-golden.json` still pins it byte-for-byte; what changed
   *  is that no site outside those four functions spells it. Do not add a
   *  ninth producer here — add an arm there.
   *
   *  It is also the attribution site that gains an on-behalf-of value in
   *  POD-1075 (`docs/rearch-branded-id-flip.md` §4); that value is a member on
   *  the union's arms, not a second value appended to this string. */
  spawnedBy: z.string().optional(),
  /** OPTIONAL workflow-coordination pass-through metadata (#285 via #237
   * ). Stamped at spawn/assignment by an external
   *  coordinator; the substrate never interprets them. Parent linkage rides
   *  spawnedBy ('session:<id>'), deliberately not duplicated.
   *
   *  UNBRANDED BY DECISION: "the substrate never interprets them" is exactly the
   *  correlation-id class — these name rows in an EXTERNAL coordinator's id
   *  space, and a brand would assert a namespace we do not own or mint. */
  workflowRunId: z.string().optional(),
  workflowStepId: z.string().optional(),
  /** Explicit issue attachment (issue-as-workspace): the issue this session is
   *  working on. Wins over cwd-derived worktree grouping. Structured successor
   *  of the freeform `spawnedBy: 'issue:<id>'`. Absent = unattached (legacy /
   *  shells) — cwd fallback applies. */
  issueId: IssueIdField.optional(),
  /** Human-facing nice-name fields (#474). refIssueId/refLetter identify a
   *  birth issue (`POD-13-A`); refDraft is the issueless DRAFT ordinal
   *  (`POD-DRAFT-3`). The birth name is PERMANENT — re-attaching to another
   *  issue never renames (the current issue shows as secondary context). */
  refIssueId: IssueIdField.optional(),
  refLetter: z.string().optional(),
  refDraft: z.number().int().optional(),
  /** Reference inputs independent of birth-issue visibility. Prefix joins by id. */
  refRepoId: RepoIdField.optional(),
  refSeq: z.number().int().optional(),
  /** This session is a CONCERTMASTER (POD-7211): its person talks to it through
   *  a curated chat, which shows what the agent sends with `podium concertmaster
   *  say`, the person's own messages and the agent's asks, and never the
   *  transcript or the terminal. Set and cleared by the session's own person;
   *  a client reads it only while the `concertmaster` feature is on. Additive:
   *  absent = an ordinary session. */
  concertmaster: z.boolean().optional(),
  /**
   * WHO CREATED THIS SESSION, AND FOR WHOM — the ADR 9 D5 A3 attribution PAIR,
   * projected onto the wire (POD-1516, readiness §3.1.3 A3).
   *
   * COMPOSED, NOT RESTATED. This is `fields/attribution.ts`'s `Attribution` —
   * the one field schema for the pair, already `SessionAggregate.createdBy` —
   * so the wire cannot drift from the aggregate and no consumer meets a second
   * spelling. `spawnedBy` above is its ancestor and carries at most the ACTOR
   * half; it stays — now as a parsed union behind one writer and one reader
   * (POD-1133) — and is not the pair.
   *
   * SERVER-STAMPED AND READ-ONLY TO CLIENTS. Both halves come from the
   * authenticated transport principal (ADR 3 D7) via the session's binding
   * principal, which the protocol declares as "server-authored identity input …
   * no command payload has this shape". No spawn or rename payload carries an
   * actor, an owner or an origin, and nothing a client sends reaches this field.
   *
   * OPTIONAL, AND ABSENT MEANS EXACTLY ONE THING: **no attribution was ever
   * recorded** for this session — a row written before the columns existed, or a
   * payload from a peer that predates this field. It NEVER means "not
   * evaluated". That distinction is enforceable rather than aspirational because
   * the server stamps the pair UNCONDITIONALLY for every session it creates, so
   * within this version there is no unevaluated state to confuse it with — which
   * is `annotations/matrix.ts`'s conditional-attribution defect closed for
   * sessions rather than projected around. A consumer renders absent AS ABSENT;
   * falling back to "probably the current user" is correct on a single-user
   * instance and silently wrong the moment a second principal exists.
   *
   * THE PAIR MUST NOT COLLAPSE. `actor` answers WHO ACTED and `onBehalfOf`
   * answers FOR WHOM, and an agent acting for a human is representable only as
   * both: dropping `actor` hides which agent ran, dropping `onBehalfOf` loses
   * the delegation. `onBehalfOf` stays nullable — `null` is the representable
   * "no human behind this" for the machine and system arms (ADR 9 D8 S5), never
   * a failure to record one.
   */
  delegation: SessionDelegation.optional(),
  createdBy: Attribution.optional(),
})
export type SessionMetaEntity = z.infer<typeof SessionMetaEntity>

/**
 * The wire/read projection: the provenance-free entity plus the FLAT provenance
 * encoding today's wire carries (POD-304). The flags are spread at their
 * historical key position — LAST — so the encoding stays byte-identical and
 * `wire-golden.json` proves it rather than a comment claiming it.
 */
export const SessionMeta = SessionMetaEntity.extend(SESSION_FLAT_PROVENANCE_SHAPE)
export type SessionMeta = z.infer<typeof SessionMeta>
