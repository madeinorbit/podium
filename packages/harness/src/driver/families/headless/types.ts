// packages/harness/src/driver/families/headless/types.ts
//
// THE ONE-SHOT HEADLESS TURN, AS EVERY CALLER NAMES IT (POD-4614).
//
// Moved from apps/daemon/src/headless-drivers.ts when one-shot turns moved
// under podium-host: the daemon stops owning the turn's shape, and keeps only
// the facts it composes (the child environment, the durable label, the
// session layer's process owner).

import type { AccountId, HarnessAgent, SessionId } from '@podium/model'
import type { HarnessContext } from '../../../harness-context-types.js'
import type { LaunchPosture } from '../../../launch-terms.js'
import { HeadlessTurnFailure } from '../turn-error.js'

/** Local progress from a one-shot driver; runtime events carry activity to clients. */
export type HeadlessTurnEvent =
  | { kind: 'partial-text'; text: string; itemHint?: string }
  | {
      kind: 'status'
      status: 'starting' | 'running' | 'tool'
      label?: string
      harnessSessionId?: string
    }

export interface HeadlessTurnSpec {
  agent: HarnessAgent
  accountId: AccountId
  requestDigest: string
  model?: string
  effort?: string
  /** Non-secret selectors for native provider flags; credential values stay
   * in the child-environment closure, outside this replayable spec. */
  credentialVariables?: readonly string[]
  cwd: string
  prompt: string
  contextPrompt?: string
  systemPrompt?: string
  /** MCP config JSON ({ mcpServers: { name: { url, headers } } }). */
  mcpConfig?: string
  toolPolicy?: 'none'
  /** Harness session id to resume; absent = first turn. */
  resumeValue?: string
  /** Server pre-minted first-turn session id (pre-mintable harnesses). */
  sessionUuid?: string
  /** Deadline for the turn, kept across a daemon restart. Absent = no
   *  deadline: the turn runs until it ends or is interrupted. */
  timeoutMs?: number
  /** Instance-owned child environment (HOME + CLI/session routing). */
  env?: Record<string, string>
  /** Exact durable host label for the owning session: the turn's host runs
   *  under it, and a restarted daemon finds the turn by it. */
  durableLabel?: string
  /** Absolute executable captured from the current generation. */
  executablePath?: string
  /** The actual invocation's pinned installation/account, when available. */
  harnessContext?: HarnessContext
  /**
   * Route tool authorization through structured RuntimeDriver interactions:
   * the turn's asks reach chat. Set by the runtime, never by a caller, for a
   * `supervised` turn on a harness with an SDK permission callback.
   */
  structuredPermissions?: true
  /**
   * What the turn's launch terms are stated from (POD-6858): the session's
   * posture, Podium's grants, the turn's account context and folders, built
   * by the daemon on this machine. A tool-less turn ignores it and runs on
   * no-agent terms.
   */
  launchPosture: LaunchPosture
}

export interface HeadlessTurnOutcome {
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  harnessSessionId: string
  output: string
  observedModel?: string
  observedEffort?: string
}

/**
 * A turn that failed AFTER the harness minted its session. The conversation
 * exists on disk, so the caller must still learn its id — otherwise one
 * interrupted/errored turn orphans the whole thread: no resume ref, no
 * transcript binding, and the next turn silently starts a new conversation.
 */
export class HeadlessTurnError extends HeadlessTurnFailure {
  constructor(
    message: string,
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    harnessSessionId?: string,
  ) {
    super(message, harnessSessionId)
    this.name = 'HeadlessTurnError'
  }
}

export type HeadlessEmit = (event: HeadlessTurnEvent) => void

/** The durable identity of one hosted turn: all four must match for a
 *  restarted daemon to adopt (or replay) the host it finds under the label. */
export interface HostedTurnIdentity {
  sessionId: SessionId
  turnId: string
  requestDigest: string
  accountId: AccountId
}

export interface HeadlessTurnHandle {
  /** Stable durable turn id when the control layer assigned one. */
  turnId?: string
  done: Promise<HeadlessTurnOutcome>
  interrupt(): void
  /** Detach local resources without killing the host. */
  dispose?(): void
  /** Structured claude turns only: answer the exact permission ask. */
  answerPermission?(
    interactionId: string,
    answer: {
      decision: 'allow-once' | 'allow-always' | 'deny'
      feedback?: string
    },
  ): void
}

/** Live callbacks a structured-permission turn routes into interactions. Only
 *  the stream-json claude turn honours them; every other turn is a
 *  non-interactive CLI surface with no permission channel. */
export interface HeadlessTurnHooks {
  /** Fresh native starts only. Resume/adoption hints are not writer witnesses. */
  onInvocationStart?(input: {
    harnessContext?: HarnessContext
    startedAtMs: number
    nativeSessionId?: string
  }): void
  onNativePayload?(payload: unknown): void
  onPermission?: (request: {
    id: string
    toolName: string
    input?: unknown
    suggestions?: readonly unknown[]
  }) => void
  onToolCall?: (call: { toolUseId: string; toolName: string; input?: unknown }) => void
  onToolResult?: (result: { toolUseId: string; output: string; isError?: boolean }) => void
}
