/**
 * F1 — WHAT ONE SESSION IS DOING. The presentation vocabulary every slice
 * speaks (POD-330).
 *
 * MEMBERSHIP INVARIANT, and it is what makes this a module rather than a bag of
 * helpers: **one session in — optionally with its own issue, for the rules that
 * need to know whether the owning work is finished — and one presentation value
 * out.** No collections, no cross-entity state, no ordering, no lists. A symbol
 * that needs to see OTHER sessions, or to rank/group/filter them, does not
 * belong here; it belongs to the slice that owns that question.
 *
 * That invariant is also what makes the split safe: this module imports only
 * `@podium/model` and `../focus`, never a slice, so it cannot participate in an
 * import cycle. Every slice depends on it and it depends on none of them.
 *
 * Platform-neutral — nothing here may touch the DOM (window/document/
 * localStorage). Mobile consumes exactly these.
 */
import {
  type AgentKind,
  countsAsWorking,
  type IssueProjection,
  machinePathBasename,
  seatAttention,
  seatErrorClass,
  sessionTurnFinished,
  standingMotion,
  standingText,
  standingTone,
} from '@podium/model'
import { isFinished } from '@podium/model/browser'
import type { HarnessDescriptorWire } from '@podium/protocol'
import { type StandingSource, viewStanding } from '../focus'
import type { SessionView } from '../session-values'
import { errorPhrase } from './error-phrase'
import { harnessDescriptorFor } from './harness-labels'

// ---------------------------------------------------------------------------
// Agent identity vocabulary — which agent this is, as opposed to what it is
// doing. Static tables, no state.
// ---------------------------------------------------------------------------

/**
 * Short menu label for a harness ("New Claude"), read off its one home in the
 * harness package (POD-4737): the adapter's descriptor shortLabel, resolved
 * served-over-bundled (so a newer daemon's names win over this build's copy).
 * Unknown kinds render as their own kind. 'shell' is not a harness (no
 * descriptor) and keeps its neutral name.
 *
 * `served` is what the caller holds — raw served frames or an
 * already-resolved list (see `./harness-labels.ts`); absent renders the
 * bundled fallback.
 */
export function panelLabel(
  agentKind: AgentKind,
  served?: readonly HarnessDescriptorWire[],
): string {
  if (agentKind === 'shell') return 'Shell'
  return harnessDescriptorFor(agentKind, served)?.shortLabel ?? agentKind
}

/**
 * Harnesses that produce a structured transcript — so the chat view, the
 * chat↔live switcher are offered immediately on spawn,
 * before the first transcript frame arrives. The server's observed
 * `transcriptAvailable` flag still wins when present; this is the fallback.
 *
 * Every harness this build ships produces one; only 'shell' — which is not a
 * harness at all, just the operator at a prompt — does not. Stated as the
 * shell exclusion rather than a per-harness table so a seventh harness is
 * chat-capable without a second edit here. ('shell' is not a HarnessAgent
 * member, so this carries no vendor-boundary literal.)
 */
export function defaultChatCapable(agentKind: AgentKind): boolean {
  return agentKind !== 'shell'
}

/**
 * IS THERE A TERMINAL BEHIND THIS SESSION'S NATIVE VIEW (POD-2290)?
 *
 * The chat/native pair is not a pair for every session. `attachKinds` — the
 * bound driver's declared attach capability — is the answer: a codex, opencode
 * or grok server session's native surface is the harness's original
 * resume/attach TUI, launched on demand beside the engine, while the Claude
 * stream engine (server family too, since POD-4612) declares none. The family
 * alone cannot tell those apart, so before a bind reports `attachKinds` a
 * known family reads as a terminal — the fail-open direction argued below.
 *
 * ABSENT READS AS A TERMINAL, deliberately and in one place. `driverFamily` is
 * transient (it rides `driverId`, re-established on bind), so it is legitimately
 * missing for an older daemon, a legacy session, a row that has not bound yet,
 * and a parked row. Unknown must therefore mean "behave exactly as before driver
 * families existed", which for every session that has ever existed is: it has a
 * terminal. Failing the other way would strand a PTY session on the chat view
 * with no way back the moment a bind frame was late.
 *
 * A COUNTERPART EXISTS AND IS NOT THIS ONE. The server's reap guard
 * (`machine-reconciler.ts`, `mayBeServerDriven`) fails CLOSED, because there a
 * wrong guess spawns a second credentialed child. It prefers the bound
 * `driverId` — the bind MEASURED which driver is running the row, which is
 * strictly better evidence than any per-harness tell — and falls back to the
 * durable `resume.kind` (`isServerFamilyResumeKind`) only for a row that holds
 * no `driverId`, which is the parked-through-a-redeploy case the fallback exists
 * for. That fallback is a per-HARNESS fact — true of PTY-driven codex and grok
 * rows too — so a view that leaned on it would take the terminal away from
 * sessions that have one. Views fail open; reaps fail closed. The two questions
 * have the same subject and opposite safe directions, which is why they do not
 * share an answer.
 */
export type TerminalOutlook = 'terminal' | 'none' | 'unknown'

export function sessionTerminalOutlook(
  session: Pick<SessionView, 'driverFamily' | 'attachKinds'> | undefined,
): TerminalOutlook {
  if (session?.attachKinds !== undefined)
    return session.attachKinds.length > 0 ? 'terminal' : 'none'
  if (session?.driverFamily === undefined) return 'unknown'
  return 'terminal'
}

/**
 * The two-valued reading, for the callers that must commit either way.
 *
 * `unknown` resolves to TRUE here, and that is the fail-open direction argued
 * above: a legacy session, an older daemon and a row whose daemon has not
 * reconnected all land on it, and every one of them has a terminal. The callers
 * that must NOT commit during the unknown window — which is the whole of
 * POD-2290's second round — ask {@link sessionTerminalOutlook} instead and wait.
 */
export function sessionHasTerminal(
  session: Pick<SessionView, 'driverFamily' | 'attachKinds'> | undefined,
): boolean {
  return sessionTerminalOutlook(session) !== 'none'
}

// The agent's `/color` identity accent (Claude's named colours) → a vivid,
// theme-independent hex, shown as the tab/sidebar accent line. This is *identity*
// (which agent), distinct from the status dot (what it's doing). Unknown/absent
// → undefined (no accent).
const AGENT_COLOR_HEX: Record<string, string> = {
  red: '#ef4444',
  blue: '#3b82f6',
  green: '#22c55e',
  yellow: '#eab308',
  purple: '#a855f7',
  orange: '#f97316',
  pink: '#ec4899',
  cyan: '#06b6d4',
}

export function agentColorHex(name: string | undefined): string | undefined {
  return name ? AGENT_COLOR_HEX[name.toLowerCase()] : undefined
}

// ---------------------------------------------------------------------------
// Runtime state → badge / dot / activity row.
// ---------------------------------------------------------------------------

export interface AgentBadge {
  label: string
  tone: 'working' | 'idle' | 'attention' | 'error' | 'muted'
  showContinue: boolean
}

const badgeTones = {
  working: 'working',
  attention: 'attention',
  error: 'error',
  ready: 'idle',
  neutral: 'muted',
} as const

/** The badge and chat use their existing palette for the standing's dot tone. */
export function agentBadge(
  meta: StandingSource & Pick<SessionView, 'agentState' | 'offer' | 'concertmasterAskedAt'>,
  issue?: Pick<IssueProjection, 'stage' | 'closedReason'>,
): AgentBadge {
  const standing = viewStanding(meta, issue !== undefined && isFinished(issue))
  const error = standing.word === 'error' ? meta.agentState?.error : undefined
  return {
    label: standing.stale
      ? (meta.standingLabel ?? standingText(standing, meta.machineLastSeenAt))
      : standingText(standing),
    tone: badgeTones[standingTone(standing)],
    showContinue: error?.retryable === true,
  }
}

/**
 * How long an optimistic "Sending" claim may stand with NO word from the daemon
 * about the turn it belongs to.
 *
 * It lives beside {@link chatActivity} because it is half of that function's
 * contract, not a detail of either client. `chatActivity` ranks `justSent` above
 * every verdict the previous turn left behind, and that is only honest while the
 * claim is still the newest thing anyone knows — so each caller must end its own
 * window as soon as `agentState.since` moves, and use this purely as a backstop
 * for a session that reports nothing at all. Web and mobile both got that wrong
 * independently before it was written down here (POD-1595).
 */
export const OPTIMISTIC_SEND_CEILING_MS = 30_000

export interface ChatActivity {
  label: string
  tone: AgentBadge['tone']
  /** A hand-off before the runtime reports real computation. */
  transient?: 'just-sent' | 'waking'
}

const wakingActivity: ChatActivity = {
  label: 'Waking the agent…',
  tone: 'working',
  transient: 'waking',
}

/**
 * A parked session with a message waiting on it — the window between "you sent
 * into a hibernated agent" and "the resumed CLI typed it".
 *
 * DERIVED FROM THE SERVER'S OWN FIELDS, deliberately. `queuedMessageCount` is
 * the durable inbox depth and `status` is the lifecycle, so this answer is the
 * same on every client, survives a reload, and — the thing POD-762 is actually
 * about — is still true when you come back from three issues away. A flag set
 * by the composer that just sent would be none of those.
 *
 * `justSent` only covers the optimistic gap before the send's own meta update
 * lands, and only while the session is still parked.
 */
type SessionWakeFields = Pick<
  SessionView,
  'status' | 'queuedMessageCount' | 'desired' | 'revision' | 'lifecycleFailure' | 'spawnFailure'
>

export function sessionWaking(meta: SessionWakeFields | undefined, justSent = false): boolean {
  if (!meta) return false
  if (meta.desired === 'running' && meta.lifecycleFailure?.revision === (meta.revision ?? 1)) {
    return false
  }
  if (meta.status === 'exited' && meta.spawnFailure && !justSent) return false
  const queued = (meta.queuedMessageCount ?? 0) > 0
  if (meta.status === 'hibernated' || meta.status === 'exited') return queued || justSent
  // Resurrection has begun: the process is coming up and the queue drains once
  // the PTY binds. Nothing local is needed to know that.
  if (meta.status === 'starting') return queued
  return false
}

/**
 * PHONE ONLY (POD-2471): when "Waking the agent…" ends on the phone. Web keeps
 * {@link sessionWaking}. `justSent` covers the optimistic gap while hibernated.
 * For an exited session, only a server-stamped request newer than its stop
 * proves another wake is pending; a leftover queue cannot turn an exit back
 * into waking. A non-retryable error or a failed wake (`null`) ends it.
 */
export function phoneSessionWaking(
  meta: Pick<SessionView, 'status' | 'queuedMessageCount' | 'stoppedAt' | 'agentState'> | undefined,
  justSent = false,
  wakeRequestedAt?: number | null,
): boolean {
  if (!meta) return false
  if (wakeRequestedAt === null) return false
  if (meta.agentState?.error?.retryable === false) return false
  const queued = (meta.queuedMessageCount ?? 0) > 0
  if (meta.status === 'hibernated') return queued || justSent
  if (meta.status === 'exited') {
    const stoppedAt = Date.parse(meta.stoppedAt ?? '')
    return (
      wakeRequestedAt !== undefined && Number.isFinite(stoppedAt) && wakeRequestedAt > stoppedAt
    )
  }
  // Resurrection has begun: the process is coming up and the queue drains once
  // the PTY binds. Nothing local is needed to know that.
  if (meta.status === 'starting') return queued
  return false
}

type ChatSession = StandingSource & Pick<SessionView, 'agentState' | 'offer' | 'busy'>

/** The two temporary hand-offs take precedence until a live turn answers.
 * Idle and Done leave the transcript at its last message as before. */
function activityLine(meta: ChatSession, justSent: boolean): ChatActivity | null {
  const { label, tone } = agentBadge(meta)
  if (justSent && tone !== 'working')
    return { label: 'Sending', tone: 'idle', transient: 'just-sent' }
  const { word } = viewStanding(meta)
  if (word === 'idle' || word === 'done') return null
  return { label, tone }
}

export function chatActivity(
  meta: (SessionWakeFields & ChatSession) | undefined,
  justSent: boolean,
): ChatActivity | null {
  if (!meta) return null
  return sessionWaking(meta, justSent) ? wakingActivity : activityLine(meta, justSent)
}

/** The phone has its own wake token. The standing and optimistic send are shared. */
export function phoneChatActivity(
  meta:
    | (Pick<SessionView, 'status' | 'queuedMessageCount' | 'stoppedAt'> & ChatSession)
    | undefined,
  justSent: boolean,
  wakeRequestedAt?: number | null,
): ChatActivity | null {
  if (!meta) return null
  if (phoneSessionWaking(meta, justSent, wakeRequestedAt)) return wakingActivity
  return activityLine(meta, justSent && meta.status !== 'hibernated' && meta.status !== 'exited')
}

// Four semantic status colours, identical across every surface (sidebar, tabs,
// work lists and chat) so a colour means the same thing everywhere:
//   working   → green   (agent running / shell command running)
//   attention → yellow  (needs you: question / approval / permission)
//   error     → red
//   ready     → blue    (idle-and-waiting, a fresh agent, or a shell at its prompt)
//   neutral   → grey    (exited carries no live colour)
export type DotTone = 'working' | 'attention' | 'error' | 'ready' | 'neutral'

export function sessionDotTone(s: StandingSource): DotTone {
  return standingTone(viewStanding(s))
}

export function sessionErrored(s: StandingSource): boolean {
  return viewStanding(s).word === 'error'
}

export function sessionErrorLabel(s: StandingSource): string | null {
  return sessionErrored(s) ? errorPhrase(seatErrorClass(s) ?? undefined, 'sentence') : null
}

export function sessionErrorLine(s: StandingSource): string | null {
  return sessionErrored(s) ? errorPhrase(seatErrorClass(s) ?? undefined, 'lower') : null
}

/**
 * Transcript wording for a request or a stop. The standing owns the tone.
 * A plain idle verdict cannot ask for approval. An interrupted Idle can
 * still explain how the turn ended without turning into a request.
 */
export function chatTailText(
  activity: ChatActivity | null,
  session: (StandingSource & Pick<SessionView, 'agentState'>) | undefined,
): {
  mode: 'waiting' | 'interrupted' | 'error'
  label: string
  shortLabel: string
  detail?: string
} | null {
  if (activity?.tone === 'attention') {
    const need = session?.agentState?.need
    const kind: string | undefined = need?.kind
    if (
      kind === 'plan' ||
      need?.ask?.toolName === 'ExitPlanMode' ||
      (!need && session?.agentState?.idle?.kind === 'approval')
    )
      return { mode: 'waiting', label: 'Plan ready for your approval', shortLabel: 'plan ready' }
    if (kind === 'question')
      return { mode: 'waiting', label: 'Waiting for your answer', shortLabel: 'needs answer' }
    if (kind === 'permission')
      return { mode: 'waiting', label: 'Waiting for your approval', shortLabel: 'needs permission' }
    return { mode: 'waiting', label: activity.label, shortLabel: activity.label }
  }
  if (activity?.tone === 'error') {
    const reason = session && sessionErrorLine(session)
    const detail = session?.agentState?.error?.detail
    const message = reason && detail ? `${reason}: ${detail}` : reason
    return {
      mode: 'error',
      label: 'Agent stopped with an error',
      shortLabel: message ?? activity.label,
      detail: message ?? undefined,
    }
  }
  if (
    !activity &&
    session &&
    viewStanding(session).word === 'idle' &&
    session.agentState?.idle?.kind === 'interrupted'
  )
    return { mode: 'interrupted', label: 'Interrupted by you', shortLabel: 'interrupted' }
  return null
}

export function isSessionWorking(s: StandingSource): boolean {
  return countsAsWorking(viewStanding(s))
}

// ---------------------------------------------------------------------------
// Motion grammar.
// ---------------------------------------------------------------------------

/**
 * The four phases of the redesign's motion grammar (.design/specs/motion.md):
 * only `working` moves (braille spinner + counting timer); `waiting` is amber
 * stillness after a one-shot flash ("needs you"); `done` is a still ✓; `queued`
 * is dimmed stillness for everything not yet (or no longer) in play.
 */
export type MotionPhase = 'queued' | 'working' | 'waiting' | 'done'

export function motionPhase(
  s: StandingSource,
  issue?: boolean | Pick<IssueProjection, 'stage' | 'closedReason'>,
): MotionPhase {
  return standingMotion(
    viewStanding(s, typeof issue === 'boolean' ? issue : issue !== undefined && isFinished(issue)),
    sessionTurnFinished(s),
  )
}

/** Suppress a second count of an offer when the row already counts the same decision. */
export function isOfferOnlyAttention(
  s: StandingSource & { readonly openInteractions?: { count: number } },
): boolean {
  return (
    Boolean(s.offer) &&
    viewStanding(s).word === 'needs-you' &&
    !seatAttention(s, s.openInteractions?.count).humanOnly
  )
}

/** Canonical timer inputs derived from one session's persisted runtime state.
 *  `baseMs` feeds a live working counter; `totalMs` feeds the stopped ∑ stamp.
 *  Both stay absent for legacy sessions that do not carry cumulative timing data. */
export interface MotionTiming {
  phase: MotionPhase
  sinceMs: number
  baseMs?: number
  totalMs?: number
}

export function motionTiming(s: SessionView): MotionTiming {
  const phase = motionPhase(s)
  const sinceMs = Date.parse(s.agentState?.since ?? s.lastActiveAt)
  const total = s.agentState?.workingMsTotal
  if (total === undefined) return { phase, sinceMs }
  if (phase === 'working') return { phase, sinceMs, baseMs: total }
  if (phase === 'done') return { phase, sinceMs, totalMs: total }
  return { phase, sinceMs }
}

/**
 * Compact clock for the motion timer/∑ stamps: `6:30`, `0:07`, `72:15` —
 * minutes never roll into hours (matches the handoff's `m:ss` format).
 * `formatElapsed` remains the format for non-motion surfaces.
 */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const HOUR_MS = 3_600_000
/** Days take over once hours stop reading at a glance; 29h 58m stays in hours. */
const COMPACT_DAYS_FROM_MS = 48 * HOUR_MS

/** A long-running timer in a narrow column: {@link formatClock} under an hour,
 *  then `29h 58m`, then `3d 4h` from two days. */
export function formatCompactDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s * 1000 < HOUR_MS) return formatClock(ms)
  const hours = Math.floor(s / 3600)
  if (s * 1000 < COMPACT_DAYS_FROM_MS) return `${hours}h ${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

// ---------------------------------------------------------------------------
// Per-session labels and lifecycle facts.
// ---------------------------------------------------------------------------

/** True while a session is still a blank vessel: no user-set name, and its
 *  terminal title is only boot noise — empty, the harness's own name ("Claude
 *  Code", "codex"), or the cwd basename (codex seeds the title with the
 *  directory). Nothing has been asked of it yet, so surfaces label it as a new
 *  session instead of parroting the harness name. */
export function isUnstartedSession(
  s: Pick<SessionView, 'name' | 'title' | 'agentKind' | 'cwd'>,
): boolean {
  if (s.name?.trim()) return false
  const title = s.title
    .replace(/^[\p{So}\p{Sk}·•\s]+/u, '')
    .trim()
    .toLowerCase()
  if (!title) return true
  const boot = [panelLabel(s.agentKind).toLowerCase(), s.agentKind, 'claude code']
  const cwdBase = machinePathBasename(s.cwd)?.toLowerCase()
  return boot.includes(title) || title === cwdBase
}

/** A consumed child: its work is done (exited) — nothing left to watch. */
export function isConsumedChild(s: SessionView): boolean {
  return s.status === 'exited'
}

/** Live native (in-process Task) subagent count on a session, or 0 if absent. */
export function nativeSubagentCountOf(s: SessionView): number {
  return s.agentState?.nativeSubagentCount ?? 0
}

/** True when the session currently has one or more native subagents running. */
export function sessionHasNativeSubagents(s: SessionView): boolean {
  return nativeSubagentCountOf(s) > 0
}

/**
 * Sidebar label for a nested native-subagent indicator under a parent session
 * (count-only — named per-subagent identity is a separate deferred stream).
 */
export function nativeSubagentLabel(count: number): string {
  if (count <= 0) return ''
  return count === 1 ? '1 subagent' : `${count} subagents`
}

/**
 * Human-facing issue linkage for a session row: prefer the permanent birth
 * `displayRef` (e.g. `POD-13-A`), then the attached issue's human display ref.
 * Internal issue IDs are never suitable for display, so return null when
 * neither human-facing ref is available.
 */
export function sessionIssueLinkage(
  s: SessionView,
  attachedIssueDisplayRef?: string,
): string | null {
  const ref = s.displayRef?.trim()
  if (ref) return ref
  const issueRef = s.issueId ? attachedIssueDisplayRef?.trim() : undefined
  return issueRef || null
}

/** The recovery action offered for a session whose process has exited. */
export type ExitedAction = 'restart' | 'resume' | 'relaunch' | 'remove'

/** Copy + recovery action for an exited session, shared by the inline
 *  `ExitedBanner` and the full-pane `ExitedPane` so the two never drift.
 *
 *  THE WORKTREE IS A CACHE; THE BRANCH IS THE TRUTH (POD-1704). This used to take
 *  a `worktreeMissing` flag and force `remove` on it, which was wrong twice over.
 *  Wrong in fact: the flag was a CLIENT-SIDE guess — "absent from the last repo
 *  scan" — and a scan that merely timed out came back with the repo root present
 *  and its worktrees empty, so every worktree-backed session got told its
 *  directory was gone while it sat there on disk. Wrong in principle even when
 *  the directory really IS gone: `ensureWorktree` rebuilds it from the preserved
 *  branch before the spawn, which is why `issue stop` is documented as
 *  reversible. A recoverable state was being rendered as a dead end whose only
 *  offered action destroyed the session row.
 *
 *  So existence is not consulted here at all. Resume is always offered to an
 *  agent that left a ref, and a genuine failure to rebuild the workspace is
 *  reported by the daemon that tried it — at the moment of the attempt, with a
 *  real reason, rather than predicted from stale state at render time.
 *
 *  `remove` survives for its one honest case, and POD-2392 made that case much
 *  smaller. "No resume ref" used to be read as "nothing to resume", which
 *  collapsed two opposite situations: an agent that ran and whose ref we never
 *  learned, and an agent that DIED BEFORE IT EVER OPENED A CONVERSATION —
 *  Codex exiting into its own updater, the update failing, the row left with no
 *  way back. The second lost nothing by being started again, and was being
 *  offered deletion as its only exit. `neverBound` is the server's proof of
 *  that second case, so it now gets `relaunch`; `remove` keeps only the first,
 *  where a fresh start really would discard something. */
export function exitedRecovery(opts: {
  exitCode: number | undefined
  spawnFailure?: string
  isShell: boolean
  resumable: boolean
  /** Server PROOF that this launch never opened a conversation
   *  ({@link SessionView.neverBound}). Absence is not the opposite claim — it
   *  covers "we cannot vouch for this row" too, which is why it is only ever
   *  read as a reason to offer MORE than removal, never less. */
  neverBound?: boolean
}): { detail: string; action: ExitedAction } {
  const what = opts.isShell ? 'shell' : 'agent process'
  // Exit code 0 can still be an external kill of the durable host (the PTY
  // reports the attach client's exit, not the agent's) — stay neutral about why.
  const cause =
    opts.exitCode === undefined || opts.exitCode === 0
      ? `The ${what} is no longer running.`
      : opts.exitCode === -1
        ? opts.spawnFailure
          ? `The ${what} failed to start: ${opts.spawnFailure}`
          : `The ${what} failed to start.`
        : `The ${what} exited with code ${opts.exitCode}.`
  const action: ExitedAction = opts.isShell
    ? 'restart'
    : opts.resumable
      ? 'resume'
      : opts.neverBound
        ? 'relaunch'
        : 'remove'
  return { detail: cause, action }
}

/**
 * The native CLI command that resumes this session's conversation, for #119
 * (show + copy). Mirrors the canonical builder in
 * `@podium/harness`'s `agentLaunchCommand` (the single place the daemon
 * actually spawns resumes) — the web app doesn't depend on agent-bridge, so the
 * per-CLI resume flag is replicated here. Keyed off the harness-supplied
 * `ResumeRef.kind` (set by each discovery provider) rather than `agentKind`, so
 * the command always matches the ref the daemon would replay. Null when no
 * resume ref is known (shells, not-yet-resumable sessions).
 */
export function resumeCommand(s: SessionView): string | null {
  const ref = s.resume
  if (!ref) return null
  const id = shellQuote(ref.value)
  switch (ref.kind) {
    case 'claude-session':
      return ['claude', '--resume', id].join(' ')
    case 'codex-thread':
      return `codex resume ${id}`
    case 'grok-session':
      return `grok --resume ${id}`
    case 'opencode-session':
      return `opencode --session ${id}`
    case 'cursor-chat':
      // Cursor's CLI binary is `agent` (Cursor Agent) — see resolveCursorBin.
      return `agent --resume ${id}`
    default:
      // Unknown ref kind — fall back to the agent kind's flag so a future
      // provider still produces a usable command rather than nothing.
      return `${s.agentKind} --resume ${id}`
  }
}

/** Single-quote a resume id for shell safety only when it isn't a bare token
 *  (uuids / thread ids are bare; quote anything with a shell metacharacter). */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9._/-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}
