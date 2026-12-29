import type {
  AgentInterview,
  AgentPermissionAsk,
  AgentRuntimeState,
  SessionId,
} from '@podium/model'
import type { HarnessAccountScope } from '../manifest.js'

/**
 * THE AGENT STATE AS THE MACHINE OBSERVES IT (POD-8052): the state that leaves the machine
 * (`AgentRuntimeState`) plus how sure and when the machine last observed it. The reducer folds the
 * next event from it (its confidence rule compares both), the daemon stores it, and the observers
 * and the terminal driver read it. The two fields never cross the wire: the daemon reports the
 * state without them, so a poll that sees the same state again changes nothing off the machine.
 */
export type ObservedAgentState = AgentRuntimeState & {
  /** The confidence of the channel that last observed the state (`STATE_CHANNEL_CONFIDENCE`). */
  stateConfidence?: number | undefined
  /** When the state was last observed, ISO 8601. */
  stateObservedAt?: string | undefined
}

/** State-channel provenance. Confidence orders competing observations; source never names a person. */
export type AgentStateEventSource = 'hook' | 'poll' | 'classifier'

export interface AgentStateEventProvenance {
  source: AgentStateEventSource
  confidence: number
  observedAt?: string
}

/**
 * Normalized cross-agent lifecycle events. Providers translate harness-native
 * payloads (e.g. a Claude Code hook POST body) into these; one shared reducer
 * folds them into AgentRuntimeState. A provider that can only emit a subset
 * degrades to coarser states instead of breaking the model.
 */
export type AgentStateEvent =
  /** Already folded driver state. Admission/fencing belongs to the runtime stream. */
  (
    | { kind: 'state_snapshot'; state: ObservedAgentState }
    | { kind: 'session_started' }
    /** The harness explicitly disabled a channel Podium normally observes. */
    | {
        kind: 'observation_gap'
        reason: 'transcript_disabled'
      }
    | { kind: 'prompt_submitted' }
    /** Liveness heartbeat (tool use etc.) — anything that proves the agent is computing. */
    | { kind: 'activity' }
    /** `ask` is the permission subject (tool + what it would do), carried only by a
     *  provider whose permission channel reports it — Claude Code's
     *  `PermissionRequest` hook does; its `Notification` fallback does not.
     *
     *  `subjectless` marks an event that proves the agent is waiting but names
     *  nothing it is waiting ON — Claude Code's dialog-host Notification fires for
     *  every modal kind under one boilerplate title. The reducer lets such an event
     *  OPEN a wait (some dialogs announce themselves nowhere else) but never
     *  REPLACE one a better-informed channel already described. */
    | {
        kind: 'needs_user'
        need: 'question' | 'permission'
        summary?: string
        ask?: AgentPermissionAsk
        /** The interview subject (every question and option), carried only by a
         *  provider whose channel reports the tool input. Present for
         *  `need: 'question'`; it is what the chat draws a live card from while
         *  the transcript still has nothing to show. */
        interview?: AgentInterview
        subjectless?: true
      }
    /** Turn ended cleanly. The verdict is the PROVIDER's — only an adapter that
     *  actually observed the agent's task list may report 'open_todos' (Claude
     *  Code's classifier does, off TaskCreate/TaskUpdate and legacy TodoWrite;
     *  POD-415). The reducer never invents it: nativeSubagentCount is live
     *  subagents, not todos. */
    | {
        kind: 'turn_completed'
        verdict?: {
          kind: 'done' | 'question' | 'approval' | 'interrupted' | 'open_todos'
          summary?: string
        }
      }
    | { kind: 'turn_failed'; errorClass: string; retryable: boolean; detail?: string }
    | { kind: 'compaction'; phase: 'start' | 'end' }
    /** Live native-subagent count change. Optional agentId/agentType carry the
     *  harness identity (Claude SubagentStart/Stop `agent_id`/`agent_type`) so
     *  the reducer can name active subagents, not only count them. */
    | { kind: 'task_delta'; delta: 1 | -1; agentId?: string; agentType?: string }
    | { kind: 'session_ended' }
  ) & {
    /** Event-time (ISO 8601) of the source record/hook, when the provider can supply
     *  it (a transcript record's `timestamp`, a rollout file's mtime). The reducer
     *  uses it as the phase `since`, so recency tracks when the agent actually acted —
     *  not when the daemon observed it. This is what keeps a reattach (which replays
     *  the recent transcript tail) from restamping every session to "now". Absent →
     *  the reducer falls back to wall-clock `now` (fine for real-time hooks). */
    at?: string
    /** Required at provider boundaries; optional only for bare reducer-unit inputs. */
    source?: AgentStateEventSource
    confidence?: number
    observedAt?: string
  }

export type ProviderAgentStateEvent = AgentStateEvent & AgentStateEventProvenance

export const STATE_CHANNEL_CONFIDENCE = {
  hook: 1,
  poll: 0.7,
  classifier: 0.3,
} as const satisfies Record<AgentStateEventSource, number>

/** Attach only channel provenance. Provider payload fields, including identity-shaped ones, stay inert. */
export function withStateChannelEvent(
  event: AgentStateEvent,
  source: AgentStateEventSource,
  observedAt?: string,
): ProviderAgentStateEvent {
  return {
    ...event,
    source,
    confidence: STATE_CHANNEL_CONFIDENCE[source],
    ...(observedAt ? { observedAt } : {}),
  }
}

export function withStateChannel(
  events: readonly AgentStateEvent[],
  source: AgentStateEventSource,
  observedAt?: string,
): ProviderAgentStateEvent[] {
  return events.map((event) => withStateChannelEvent(event, source, observedAt))
}

/** What a provider injects at spawn so the harness reports events. */
export interface AgentInstrumentation {
  /** Extra argv appended to the agent CLI. */
  args: string[]
  /** Per-session environment for globally-installed, env-gated hooks. */
  env?: Record<string, string>
  /** File the daemon must write before spawning (hook/settings config). */
  file?: { path: string; contents: string }
}

/**
 * A provider's interpretation of the visible native terminal. The daemon owns
 * the VT buffer and calls this only after a PTY frame changes it; providers own
 * the copy-sensitive recognition rules. `interactionVisible` lets the daemon
 * close a previously reported wait when the prompt has disappeared without
 * inventing a second state channel. `auth` is a provider-owned success signal,
 * not credential material.
 */
export interface AgentScreenObservation {
  events: ProviderAgentStateEvent[]
  interactionVisible?: boolean
  auth?: 'logged-in'
  /**
   * Whether the harness's own "a turn is running" marks are on screen. Read
   * only to confirm a Stop Podium sent: a harness that fires no hook when
   * interrupted before any output leaves this as the one sign it stopped
   * (POD-4633). Absent = the provider does not say.
   */
  turnRunning?: boolean
  /**
   * What the harness's input box holds, one line per screen row: '' when empty,
   * absent when no box is drawn (a menu over it) or the provider does not say.
   * A harness that takes an early-stopped prompt back puts it here, where the
   * next message would be typed after it (POD-4651).
   */
  inputDraft?: string
  /**
   * Whether a dialog stands where the input box would be, whatever it asks: a
   * message typed now would answer it (POD-9245). Unlike `interactionVisible`
   * it needs no known wording. Absent = the provider does not say.
   */
  dialogOpen?: boolean
}

export interface AgentStateProvider {
  /** Spawn-time injection wiring the harness event bus to the endpoint URL.
   * seedTheme uses official CLI flags to follow terminal colors;
   * false preserves native CLI theme behaviour. */
  instrumentation(opts: {
    endpointUrl: string
    settingsPath: string
    seedTheme?: boolean
    /** Instance-scoped stable socket for hook commands that support it. */
    socketPath?: string
  }): AgentInstrumentation
  /** Translate one harness-native payload into zero or more normalized events.
   *  Async because some translations read the transcript (idle classification). */
  /** `account`: the session's account (POD-6536), for a payload that names
   *  a session file by id only (Grok's Stop hook). */
  translate(payload: unknown, account: HarnessAccountScope): Promise<ProviderAgentStateEvent[]>
  /**
   * Classify one rendered terminal screen. This is event-driven: the daemon
   * invokes it after changed PTY output, never on a timer. A provider may omit
   * it when its state is fully represented by hooks or another observer.
   *
   * `dimless` reads the same screen with dim cells blanked, row for row: a
   * provider that must tell drawn hints (Claude's prompt suggestions) from
   * typed text asks for it (POD-9033).
   */
  screen?(lines: readonly string[], dimless?: () => readonly string[]): AgentScreenObservation
  /** `screen` reports the harness's input box as `inputDraft` whenever it is drawn. */
  drawsInputBox?: true
  /**
   * Events to seed state at spawn, once the CLI is up. Needed because some
   * harnesses emit nothing at interactive boot (Claude Code fires no SessionStart
   * until the first prompt) — but a freshly booted CLI is definitionally sitting
   * at its prompt: idle. A resume can do better and classify the resumed
   * conversation's transcript, restoring a rich verdict before any hook fires.
   */
  bootEvents?(opts: {
    cwd: string
    /** Stable Podium row identity used to select a provider-owned store. */
    podiumSessionId?: SessionId
    resumeValue?: string
    /** Recorded segment evidence: absolute transcript path, tried before any
     *  cwd-derived location (conversation registry §3.3). */
    pathHint?: string
    /** The account the session runs under (POD-6536): its home, env and
     *  folders. Never `homedir()`. */
    account: HarnessAccountScope
    /** When this process was spawned (epoch ms); absent for a reattach to a running one. A
     *  resumed turn left open before it died with the previous process (POD-9031). */
    processStartedAtMs?: number
  }): Promise<ProviderAgentStateEvent[]>
}

export type { AgentRuntimeState }
