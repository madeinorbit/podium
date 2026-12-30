// packages/harness/src/driver/families/claude-sdk/protocol.ts
//
// THE CLAUDE STREAM-JSON WIRE (POD-4499): the family speaks the `claude` CLI's
// stream-json control protocol directly, over a line transport someone else
// owns — a host attachment for sessions (see ./engine-host.js), a direct pipe
// for one-shot daemon turns. No SDK, no helper process, no fork: `grep
// child_process` in this directory must stay empty (spec §7), and the daemon
// never loads `@anthropic-ai/claude-agent-sdk` (claude-sdk-isolation.test.ts).
//
// WHAT THE PROTOCOL IS. The Agent SDK (0.3.201, read from its bundle —
// `spawnClaudeCodeProcess` exists precisely so the transport can be replaced)
// is a thin client: it spawns
//   claude --output-format stream-json --verbose --input-format stream-json …
// and talks JSON lines over stdio. Parent → CLI: `control_request/initialize`
// once (system prompt, hooks and MCP servers ride the payload, not argv),
// `user` message lines per turn, `control_response` answers, and
// `control_request/interrupt` for stops. CLI → parent: `control_response`
// (initialize verdict, interrupt acks), `control_request` (`can_use_tool`
// permission asks, `hook_callback`, `elicitation`, `request_user_dialog`,
// token refreshes), and the `system`/`stream_event`/`assistant`/`user`/
// `result` transcript messages the old SDK host already mapped (the mapping
// below is that mapping, moved — not rewritten).
//
// WHAT IS DELIBERATELY NOT HERE. In-process SDK callbacks (`hooks`,
// `createSdkMcpServer` instances, `sessionStore` mirroring, OAuth refresh):
// every one needs the SDK parent to exist, which is what this issue removes.
// What Podium actually sets — permission answers, MCP over `--mcp-config`,
// model/effort/permission-mode, system-prompt append — travels on the wire
// below. The rest is listed as lost in the ADR paragraph (docs/adr/0011).
//
// COMPAT RISK, STATED PLAINLY. The shapes below are recovered from the SDK
// bundle, not from a CLI contract: the initialize payload, the user line, the
// interrupt round-trip and `reinitialize()` (which the SDK documents for
// exactly the transport-gap adopt this family does) are all in-bundle facts,
// but no authenticated `claude` CLI exists in this environment to answer. The
// hermetic stub in the survival test speaks this file's shapes; real-CLI
// interop is verified by a live run, recorded in VERIFY.

import { randomUUID } from 'node:crypto'
import type { SessionPosture } from '@podium/protocol'
import { isClaudeInitializationRead } from '../../../adapters/claude-code/context-native.js'
import { type BoundCommand, harnessCommand } from '../../../bound-command.js'
import {
  type ClaudeMcpLaunch,
  claudeMcpConfigContents,
  claudeMcpConfigFile,
} from '../../../claude-mcp-config.js'
import type { ContextReadOptions } from '../../../context-types.js'
import type { HarnessContext } from '../../../harness-context-types.js'
import { type AgentTermsInput, agentLaunchTerms } from '../../../launch-terms.js'
import type { LaunchFile } from '../../../manifest.js'
import type { LaunchMode } from '../../../posture-types.js'
import type { BoundaryContextOperation } from '../../boundary-context.js'
import { markNeverSent } from '../../errors.js'
import { BOUNDARY_HOOK_EVENTS, boundaryHookAnswer } from '../boundary-hook.js'
import type { HeadlessTurnEvent } from '../headless/types.js'
import { HeadlessTurnFailure } from '../turn-error.js'
import {
  classifyClaudeSdkFailure,
  formatClaudeSdkResultFailure,
  redactClaudeSdkFailureDetail,
} from './classify.js'

export { HeadlessTurnFailure }

/**
 * How long an operator interrupt waits for the CLI's own verdict before the
 * answer degrades to `unconfirmed`. Bounds the REPORT, not the wind-down —
 * the operator is owed an answer while still looking at the stop.
 */
export const CLAUDE_STREAM_INTERRUPT_ACK_MS = 5_000

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * The person picked Claude's own `bypassPermissions` mode. The posture section
 * asks for the mode (`--permission-mode`); the CLI also needs
 * `--allow-dangerously-skip-permissions` to make it selectable, and as root
 * `IS_SANDBOX=1` ({@link claudeStreamEnvOverlay}).
 */
export function asksBypassPermissions(posture: SessionPosture): boolean {
  return typeof posture.mode === 'object' && posture.mode.native === 'bypassPermissions'
}

/**
 * THE TURN, as this family reads it: prompt facts plus supervisor facts. The
 * executable arrives resolved (inventory); argv building never resolves twice.
 */
export interface ClaudeStreamTurnSpec {
  prompt: string
  cwd: string
  model?: string
  effort?: string
  systemPrompt?: string
  contextPrompt?: string
  /** The raw MCP config JSON ({ mcpServers: { name: { url, headers } } }). */
  mcpConfig?: string
  /** Fail-closed capability request. `none` means the adapter must remove every tool. */
  toolPolicy?: 'none'
  /** Harness session id to resume; absent = first turn. */
  resumeValue?: string
  /** Mint the first-turn session with this UUID. */
  sessionUuid?: string
  /** Route permission asks through structured driver interactions, independently of the permission mode. */
  structuredPermissions?: true
  /** Instance-owned child environment (HOME + CLI/session routing). */
  env?: Record<string, string>
  /** Deadline for one turn, after which the client interrupts it and fails it
   *  as timed out. Absent = no deadline: an agent turn runs until it ends or
   *  the operator stops it. */
  timeoutMs?: number
}

/**
 * The `claude` CLI invocation for a streaming-input session.
 *
 * Mirrors what the SDK itself passes when it spawns the CLI (bundle-read):
 * `--output-format stream-json --verbose --input-format stream-json`, then
 * model/effort flags. The permission mode and the allow rules are the posture
 * section's (POD-6858): this builder adds neither. It keeps
 * `--permission-prompt-tool stdio`, because routing asks through the protocol
 * is what an engine is, and the bypass companion flag for a native
 * `bypassPermissions` pick. The system prompt is NOT argv — the SDK
 * carries it in the `initialize` control payload (see `initializePayload`),
 * and so do we. MCP servers ride `--mcp-config` as an owner-only FILE in the
 * session's runtime folder that the launch's file step writes: their header
 * values stay out of the argv (POD-7887) and out of the env the agent's
 * commands inherit (POD-7896). `toolPolicy: 'none'` removes tools
 * and setting sources rather than merely declining to mount them, and runs on
 * no-agent terms: a tool-less turn must not gain a tool flag from the
 * harness's posture section. Otherwise the invocation runs on the section's
 * terms for `terms.mode`: the long-lived engine (`engine`) or one structured
 * headless turn (`turn`).
 */
export function buildClaudeStreamInvocation(
  spec: ClaudeStreamTurnSpec,
  context: Pick<HarnessContext, 'installation'>,
  terms: AgentTermsInput & { readonly mode: LaunchMode },
): BoundCommand {
  const toolless = spec.toolPolicy === 'none'
  const mcp =
    spec.mcpConfig && !toolless
      ? claudeStreamMcpConfig(
          spec.mcpConfig,
          terms.posture.runtimeDir,
          terms.mode === 'turn' ? 'turn' : 'engine',
        )
      : undefined
  const args = [
    '--output-format',
    'stream-json',
    '--verbose',
    '--input-format',
    'stream-json',
    '--include-partial-messages',
    // Each user line comes back as an `isReplay` echo carrying its uuid. It is
    // the only sign that the session already held a line and skipped it
    // (POD-4836); see `ClaudeStreamTurnAcceptance`.
    '--replay-user-messages',
    ...(!toolless && asksBypassPermissions(terms.posture.posture)
      ? ['--allow-dangerously-skip-permissions']
      : []),
    ...(spec.model && spec.model !== 'auto' ? ['--model', spec.model] : []),
    ...(spec.effort && EFFORT_LEVELS.has(spec.effort) ? ['--effort', spec.effort] : []),
    ...(spec.structuredPermissions ? ['--permission-prompt-tool', 'stdio'] : []),
    ...(toolless ? ['--tools', ''] : []),
    ...(mcp ? ['--mcp-config', mcp.path] : []),
    // An empty settings-source list prevents user/project/local hooks, plugins,
    // and permissions from being inherited by a bounded repair turn.
    ...(spec.toolPolicy === 'none' ? ['--setting-sources', ''] : []),
    ...(spec.resumeValue
      ? ['--resume', spec.resumeValue]
      : spec.sessionUuid
        ? ['--session-id', spec.sessionUuid]
        : []),
  ]
  return harnessCommand(
    context,
    {
      args,
      // Claude's environment setting takes precedence over --effort. Explicit
      // picks must override an inherited default; Auto leaves that default intact.
      ...(mcp ? { files: [mcp.file] } : {}),
      env: {
        ...(spec.effort && EFFORT_LEVELS.has(spec.effort)
          ? { CLAUDE_CODE_EFFORT_LEVEL: spec.effort }
          : {}),
      },
    },
    agentLaunchTerms(terms.manifest, terms.mode, terms.posture, spec.toolPolicy),
  )
}

/**
 * The `--mcp-config` file of one streaming launch, in the session's runtime
 * folder: the servers the CLI actually mounts, with their real header values,
 * written owner-only before the process starts (see `claude-mcp-config.ts`).
 * Throws on malformed JSON — refusing a tool-less turn fail-closed, exactly as
 * the old SDK host did.
 */
export function claudeStreamMcpConfig(
  mcpConfig: string,
  runtimeDir: string,
  launch: ClaudeMcpLaunch,
): { path: string; file: LaunchFile } {
  return claudeMcpConfigFile(
    runtimeDir,
    launch,
    claudeMcpConfigContents(mcpConfig, 'malformed MCP config — refusing a tool-less headless turn'),
  )
}

/**
 * The environment overlay the streaming child needs beyond the composed
 * child env. The CLI refuses `--allow-dangerously-skip-permissions` as root
 * unless IS_SANDBOX=1; without it every headless bypass turn on a root-run
 * daemon dies. Pure so both transports share it; `isRoot` arrives as a value.
 */
export function claudeStreamEnvOverlay(input: {
  permissionMode?: string
  isRoot: boolean
  /** Ask the CLI for `tool_use_summary` messages (POD-6258). Each costs the
   *  account a small-model call, so only a session whose transcript shows
   *  them asks; one-shot headless turns do not. */
  toolSummaries?: boolean
  /** Ask the CLI to say when it runs, waits for a person or rests (`session_state_changed`), which
   *  `status.ts` reads. Only a session shows a state. */
  stateEvents?: boolean
}): Record<string, string> {
  return {
    ...(input.stateEvents ? { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' } : {}),
    // RUN, not read: claude-code 2.1.317 emits one summary per model step in
    // stream-json and writes none of them to its session JSONL.
    ...(input.toolSummaries ? { CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES: '1' } : {}),
    ...(input.permissionMode === 'bypassPermissions' && input.isRoot ? { IS_SANDBOX: '1' } : {}),
  }
}

/**
 * The `initialize` control payload. The SDK sends hooks, in-process MCP
 * servers, JSON schema and full init config here; this family sends what it
 * owns: the appended system prompt (the orchestrator prompt APPENDS to the
 * claude_code preset — same posture as harness-exec's --append-system-prompt)
 * and, for a session with a boundary context, the boundary hooks. Every key is
 * optional on the CLI side.
 *
 * THE BOUNDARY HOOKS ARE IN BAND (POD-5814). Registered here, they come back as
 * `hook_callback` control requests on this same stdio channel — no settings
 * file, no HTTP listener. RUN, not read (claude-code 2.1.294 against a fake
 * model server): UserPromptSubmit fires on every user line, and `/compact`
 * fires PreCompact then SessionStart(source `compact`); additionalContext from
 * each lands in the next model request. The startup SessionStart never calls
 * back in stream-json — it fires before `initialize` registers anything — so the
 * first prompt is what primes.
 */
export function initializePayload(
  spec: Pick<ClaudeStreamTurnSpec, 'systemPrompt' | 'contextPrompt'> & { boundaryHooks?: boolean },
): {
  subtype: 'initialize'
  appendSystemPrompt?: string
  hooks?: Record<string, Array<{ matcher: null; hookCallbackIds: string[] }>>
} {
  const append = [spec.systemPrompt, spec.contextPrompt].filter(Boolean).join('\n\n').trim()
  return {
    subtype: 'initialize',
    ...(append ? { appendSystemPrompt: append } : {}),
    ...(spec.boundaryHooks
      ? {
          hooks: Object.fromEntries(
            BOUNDARY_HOOK_EVENTS.map((event) => [
              event,
              [{ matcher: null, hookCallbackIds: [boundaryHookCallbackId(event)] }],
            ]),
          ),
        }
      : {}),
  }
}

/** The callback id a boundary hook is registered under; the CLI echoes it. */
function boundaryHookCallbackId(event: (typeof BOUNDARY_HOOK_EVENTS)[number]): string {
  return `podium_boundary_${event}`
}

const BOUNDARY_HOOK_CALLBACK_IDS = new Set<string>(BOUNDARY_HOOK_EVENTS.map(boundaryHookCallbackId))

/** How long a boundary callback may wait on its context before answering
 *  without it. The operation stays armed, so the next boundary tries again. */
const BOUNDARY_HOOK_DEADLINE_MS = 10_000

/** One user turn, as the CLI reads it in streaming-input mode. Byte-identical
 *  in shape to what the SDK writes for a string prompt (`session_id: ""`,
 *  `parent_tool_use_id: null`): the conversation rides the one long-lived
 *  child, not the line.
 *
 *  `uuid` NAMES THE HISTORY ENTRY (POD-4774), as the SDK's own
 *  `SDKUserMessage.uuid` does: the CLI records the user turn under it.
 *  Measured on claude 2.1.284 — a line carrying a uuid lands in the session
 *  JSONL as the `type:'user'` record with exactly that `uuid`, which is the
 *  id the transcript mapper gives the item. So the id the driver reports on
 *  delivery is the id history shows, not one it made up.
 *
 *  A string is the one text block; blocks go out as given (POD-6093). */
export function userMessageLine(prompt: ClaudeUserContent, uuid?: string): string {
  return JSON.stringify({
    type: 'user',
    session_id: '',
    ...(uuid ? { uuid } : {}),
    message: {
      role: 'user',
      content: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
    },
    parent_tool_use_id: null,
  })
}

/**
 * WHAT ONE USER LINE CARRIES (POD-6093): text, and images as base64 blocks.
 *
 * The base64 image block is the Messages API's own, and the CLI passes it to
 * the model as an image. Measured on claude 2.1.299 against a fake model: the
 * request held an `image/png` block beside the text, the `isReplay` echo kept
 * the line's uuid, and a 3000x3000 PNG reached the model re-encoded as a
 * smaller JPEG — the CLI normalizes the pixels itself, so no size gate sits
 * here. Files are not blocks: they ride as paths inside the text.
 */
export type ClaudeUserContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
export type ClaudeUserContent = string | readonly ClaudeUserContentBlock[]

/** The content blocks of a `user` message, whatever shape it arrived in. */
function userContentBlocks(
  content: unknown,
): readonly { type?: string; tool_use_id?: unknown; content?: unknown; is_error?: unknown }[] {
  if (!Array.isArray(content)) return []
  return content.filter(
    (
      block,
    ): block is { type?: string; tool_use_id?: unknown; content?: unknown; is_error?: unknown } =>
      typeof block === 'object' && block !== null,
  )
}

/**
 * Flatten a tool_result's content to text. Absent and empty both become `''`
 * on purpose (see the old host): the provider spells "printed nothing"
 * several ways and none of them mean the call did not return.
 */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (typeof part !== 'object' || part === null) continue
    const text = (part as { text?: unknown }).text
    if (typeof text === 'string' && text) parts.push(text)
  }
  return parts.join('\n')
}

/** A line transport someone else owns: a host attachment's WRITE + ring for
 *  sessions, a direct pipe pair for one-shot daemon turns. */
export interface ClaudeStreamTransport {
  writeLine(line: string): void
  /** One JSON object per line; returns an unsubscribe. */
  onLine(cb: (line: string) => void): () => void
  onExit(cb: (code: number | null, signal: string | null) => void): () => void
  /** The channel is gone while the CLI may still run (POD-9253). */
  onLost?(cb: (detail: string) => void): () => void
  close(): void
}

export interface ClaudeStreamPermissionRequest {
  id: string
  toolName: string
  input?: unknown
  suggestions?: readonly unknown[]
}

export interface ClaudeStreamToolCall {
  toolUseId: string
  toolName: string
  input?: unknown
}

export interface ClaudeStreamToolResult {
  toolUseId: string
  output: string
  isError?: boolean
}

/** The CLI's summary of the tool calls one model step made (`tool_use_summary`). */
export interface ClaudeStreamToolSummary {
  /** The message's own uuid: stable, so a replay names the same summary. */
  id: string
  summary: string
  /** `preceding_tool_use_ids`, in call order. */
  toolUseIds: string[]
}

export interface ClaudeStreamTurnOutcome {
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  harnessSessionId: string
  output: string
  /**
   * The uuid of the turn's last assistant text record (POD-6280). The stream's
   * `assistant` line carries the uuid the CLI records the message under in its
   * session file (measured on 2.1.317), so this names the file record that
   * ends the turn: the driver waits for it before closing the turn.
   */
  textRecordUuid?: string
  observedModel?: string
  observedEffort?: string
}

export type ClaudeStreamEmit = (event: HeadlessTurnEvent) => void

/**
 * What the CLI did with one interrupt request. `unconfirmed` is not a
 * failure to model the world; it IS the world — a host killed while winding
 * down never reports back, so a verdict never received must stay
 * distinguishable from one that was.
 */
export type ClaudeStreamInterruptAck =
  | { outcome: 'accepted' }
  | { outcome: 'rejected'; detail: string }
  | { outcome: 'unconfirmed'; detail: string }

/**
 * ONE STEP OF A THINKING BLOCK AS THE CLI STREAMS IT (POD-9068): its
 * `content_block_start`, each `thinking_delta` (with the block's text so far)
 * and its `content_block_stop`. `messageId` is the API message the block is
 * in: the record of the block carries it too, so the finished thought joins
 * its stream.
 */
export type ClaudeStreamThinking =
  | { phase: 'start'; messageId: string }
  | { phase: 'text'; messageId: string; text: string }
  | { phase: 'end'; messageId: string }

export interface ClaudeStreamTurnCallbacks {
  onPartialText(text: string, itemHint?: string): void
  /** The model's thinking as it streams (POD-9068). */
  onThinking?(step: ClaudeStreamThinking): void
  onPermission(request: ClaudeStreamPermissionRequest): void
  onToolCall?(call: ClaudeStreamToolCall): void
  onToolResult?(result: ClaudeStreamToolResult): void
  onToolSummary?(summary: ClaudeStreamToolSummary): void
  /** The permission mode the CLI says it is in: `system/init`'s
   *  `permissionMode` (POD-6858 §4.8), `default` when auto mode was asked for
   *  and is not available. */
  onMode?(mode: string): void
  emit(event: HeadlessTurnEvent): void
}

/**
 * THE CLI TOOK THE USER LINE (POD-4836), by its own word about the line's
 * uuid — never inferred from the write.
 *
 * Measured on claude 2.1.282 and 2.1.284 (`__fixtures__/user-message-ack.json`):
 *  - a new line is answered by `command_lifecycle` `queued` then `started`,
 *    `command_uuid` = the line's uuid, ~60 ms after the write, and recorded in
 *    the session under that uuid. That ack accepts it.
 *  - the `isReplay` echo of the line also carries the uuid, but the CLI holds
 *    it back until the model's first output — 3.7 s behind a 3 s first token,
 *    and not at all through 40 s of API retries while the entry was already on
 *    disk. It accepts a line only when no lifecycle ack came.
 *  - a line whose uuid the session already holds is SKIPPED: not recorded, no
 *    model call, no `result`. The same process says so only with the echo, and
 *    that echo has no `timestamp` (the CLI copies the input line's, and ours
 *    carry none; a recorded line's echo carries the record's). A process on
 *    `--resume` adds a lone `completed`. Either one, before any `queued` or
 *    `started`, is `duplicate: true`, and the turn ends there, empty.
 */
export interface ClaudeStreamTurnAcceptance {
  /** The line's uuid: the id of the session's history entry for it. */
  uuid: string
  /** The session already held this uuid; this line was skipped, nothing ran. */
  duplicate: boolean
}

/**
 * Podium's reply to one `can_use_tool` ask. `updatedInput` replaces the tool's
 * input on an allow: `AskUserQuestion` takes its answers there (POD-9028).
 */
export interface ClaudePermissionAnswer {
  decision: 'allow-once' | 'allow-always' | 'deny'
  feedback?: string
  updatedInput?: Record<string, unknown>
}

export interface ClaudeStreamTurn {
  done: Promise<ClaudeStreamTurnOutcome>
  /** Settles once: the CLI's ack of the user line, or the failure that ended
   *  the turn before any. See `ClaudeStreamTurnAcceptance`. */
  accepted: Promise<ClaudeStreamTurnAcceptance>
  /** Teardown's poke: fire and forget, deliberately unacknowledged. */
  interrupt(): void
  /**
   * A FURTHER USER LINE INTO THIS OPEN TURN (POD-7707). Measured on claude
   * 2.1.334: a line written while a turn runs is answered `queued` at once and
   * `started` (with its echo) after the running tool call returns, and the
   * same turn's reply follows it — one `result` for both lines. A line that
   * finds no tool boundary left (the model is writing its final reply), or
   * that is queued under a stop, runs as the CLI's NEXT turn right after the
   * `result`; this turn stays open through it, so the session is busy until
   * the CLI is. Resolves on the CLI's ack like `accepted`; rejects as never
   * sent when the turn is not open to steer.
   */
  steer(
    prompt: ClaudeUserContent,
    options: { userMessageUuid: string; onTypingStarted?: () => void },
  ): Promise<ClaudeStreamTurnAcceptance>
  /** The operator's interrupt, which owes an answer. Absent verdict → unconfirmed, never success. */
  requestInterrupt(): Promise<ClaudeStreamInterruptAck>
  answerPermission(interactionId: string, answer: ClaudePermissionAnswer): void
  /**
   * THE CLI PROCESS THIS TURN RODE EXITED (POD-4887): the transport's own exit,
   * never a dead-pipe guess, and never `close()` — Podium letting go of the
   * child is not the child ending. Resolves once, at most.
   */
  exited: Promise<void>
}

export interface ClaudeStreamClient {
  /** Resolves once initialize is answered, with the harness session id: the
   *  CLI-reported one, else the one the invocation named — or, with neither,
   *  once the CLI reports one. Never a gate on the first user line. */
  readonly ready: Promise<string>
  /** Opaque adapter operation over this already-owned child. */
  request(operation: unknown, options: ContextReadOptions): Promise<unknown>
  /** Run one turn over the long-lived child. Strictly serial: one open turn.
   *  `userMessageUuid` names the user line and so its history entry (POD-4774);
   *  absent, the client mints one — a line always has a uuid to be acked by. */
  turn(
    prompt: ClaudeUserContent,
    callbacks: ClaudeStreamTurnCallbacks,
    options?: { userMessageUuid?: string; onTypingStarted?: () => void },
  ): ClaudeStreamTurn
  /**
   * Take up the turn the CLI is already running (POD-9262): its user line went
   * out from an earlier daemon, so nothing is written and it counts as acked.
   * `queued` names the lines the CLI holds and has not started.
   */
  rejoin(
    callbacks: ClaudeStreamTurnCallbacks,
    options: { userMessageUuid: string; queued: readonly string[] },
  ): ClaudeStreamTurn
  answerPermission(interactionId: string, answer: ClaudePermissionAnswer): void
  /** Stop whatever the CLI runs, a turn of ours or not. */
  requestInterrupt(): Promise<ClaudeStreamInterruptAck>
  close(): void
}

interface PendingPermission {
  /** The CLI's own `request_id`: what the `control_response` must echo. Kept
   *  apart from the interaction id Podium answers with — the SDK keeps the
   *  same two identities, and conflating them answers a question nobody asked. */
  cliRequestId: string
  input: Record<string, unknown>
  suggestions?: readonly unknown[]
  toolUseId: string
}

/** A user line steered into an open turn (POD-7707). */
interface SteeredLine {
  /** `written` until the CLI queues it; `started` once the model reads it. */
  state: 'written' | 'queued' | 'started'
  /** First call wins; `duplicate` = the session already held the uuid. */
  accept(duplicate: boolean): void
  refuse(error: Error): void
}

interface PendingControl {
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
}

/**
 * One streaming-input conversation over a line transport.
 *
 * The client sends `initialize` first and the first turn's user line once it
 * is answered; later turns arrive via `turn()` on the same child, so context
 * persists with no resume dance and no new process. A turn ends on the CLI's
 * `result` message (success → done, error → fail); the child dying mid-turn
 * fails the turn with a true statement about what happened instead of hanging.
 * Control requests the client did not ask for (`can_use_tool` asks,
 * `hook_callback`, `elicitation`, dialogs, token refreshes) are answered the
 * way the SDK answers them — allow/deny shapes verbatim, unanswerable ones as
 * errors or silence — so the CLI never parks on a question nobody owns.
 */
export function createClaudeStreamClient(
  transport: ClaudeStreamTransport,
  spec: Pick<ClaudeStreamTurnSpec, 'systemPrompt' | 'contextPrompt' | 'timeoutMs'> & {
    /** The harness session id the invocation named (`--session-id` or
     *  `--resume`), which the CLI keeps. What `ready` answers with until the
     *  CLI reports one itself. */
    sessionId?: string
    /** The session's hidden startup/compaction context. Present = the
     *  boundary hooks are registered and answered in band. */
    boundaryContext?: BoundaryContextOperation
    /** Every raw payload, before family translation. Native selection stays
     * in the adapter; observing cannot block the transport pump. */
    onNativePayload?(raw: unknown): void
    /** A request of a run Claude started itself: it came with no turn open (POD-9465). */
    onOwnRequest?(request: ClaudeStreamPermissionRequest): void
  },
): ClaudeStreamClient {
  const namedSessionId = spec.sessionId ?? ''
  let sessionId = ''
  let handshaken = false
  let closed = false
  /** The CLI exited, or the channel to it is gone. */
  let transportGone = false
  let initializationResponse: unknown
  let resolveReady!: (id: string) => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<string>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })
  // A ready that never settles must not become an unhandled rejection when the
  // transport dies first: the turn's own failure carries the news.
  ready.catch(() => {})

  const pendingControls = new Map<string, PendingControl>()
  const pendingPermissions = new Map<string, PendingPermission>()
  let openTurn:
    | {
        callbacks: ClaudeStreamTurnCallbacks
        /** The user line's uuid, lower-case: what the CLI's acks name. */
        uuid: string
        acceptance?: ClaudeStreamTurnAcceptance
        /** First of the two wins; the other is then a no-op. */
        accept(acceptance: ClaudeStreamTurnAcceptance): void
        refuse(error: Error): void
        /** The user line went to the CLI's stdin: from here a refusal may
         *  follow a line the CLI recorded (POD-4839). */
        lineWritten: boolean
        output: string
        partial: string
        partialMessageId: string
        /** The thinking block streaming now (POD-9068): its content-block
         *  index and its text so far. */
        thinking?: { index: number; text: string }
        /** See {@link ClaudeStreamTurnOutcome.textRecordUuid}. */
        textRecordUuid: string
        observedModel?: string
        observedEffort?: string
        timedOut: boolean
        /** An operator stop went to the CLI for this turn and was not refused.
         *  The CLI closes a turn stopped mid tool call with an
         *  `error_during_execution` result; with this set, that result is the
         *  stop's own end rather than a failure. */
        interruptRequested: boolean
        settled: boolean
        resolve(value: ClaudeStreamTurnOutcome): void
        reject(error: Error): void
        timer?: ReturnType<typeof setTimeout>
        /** Lines steered into this turn (POD-7707), by lower-case uuid, until
         *  the CLI has started or dropped them. */
        steers: Map<string, SteeredLine>
        /** Taken up in the middle of a message: its deltas have no beginning
         *  and no name, so nothing streams until the next message starts. */
        midMessage: boolean
        /** A `result` arrived while a steered line still waited to start: the
         *  CLI runs it as its next turn, so this one stays open. Holds the
         *  outcome that result would have settled with. */
        awaiting?: { failure: string | undefined }
      }
    | undefined

  /** A steered line pending in the open turn (true while not started). */
  const steerPending = (turn: NonNullable<typeof openTurn>): boolean =>
    [...turn.steers.values()].some((line) => line.state !== 'started')

  const denyPendingPermissions = (): void => {
    for (const [id, pending] of pendingPermissions) {
      pendingPermissions.delete(id)
      writeControlResponse(pending.cliRequestId, {
        behavior: 'deny',
        message: 'client stopped before permission was answered',
        interrupt: true,
        toolUseID: pending.toolUseId,
      })
    }
  }

  const clearOpenTurn = (turn: NonNullable<typeof openTurn>): void => {
    if (openTurn === turn) openTurn = undefined
  }

  const failOpenTurn = (message: string): void => {
    const turn = openTurn
    if (!turn || turn.settled) return
    turn.settled = true
    clearOpenTurn(turn)
    clearTimeout(turn.timer)
    const failure = new HeadlessTurnFailure(message, sessionId || undefined)
    turn.refuse(failure)
    for (const line of turn.steers.values()) line.refuse(failure)
    turn.reject(failure)
  }

  const succeedOpenTurn = (): void => {
    const turn = openTurn
    if (!turn || turn.settled) return
    turn.settled = true
    clearOpenTurn(turn)
    clearTimeout(turn.timer)
    // A turn that ran to its end without the CLI ever acking the line proved
    // nothing about the line: unaccepted, whatever the turn produced.
    turn.refuse(
      new HeadlessTurnFailure(
        'the Claude CLI never acknowledged the user line',
        sessionId || undefined,
      ),
    )
    for (const line of turn.steers.values()) {
      line.refuse(
        new HeadlessTurnFailure(
          'the Claude CLI never acknowledged the steered line',
          sessionId || undefined,
        ),
      )
    }
    // The CLI keeps the id the invocation named; a skipped line may end the
    // turn before the CLI has reported it.
    const harnessSessionId = sessionId || namedSessionId
    if (!harnessSessionId) {
      turn.reject(new HeadlessTurnFailure('claude turn ended without reporting a session id'))
      return
    }
    turn.resolve({
      harnessSessionId,
      output: turn.output,
      ...(turn.textRecordUuid ? { textRecordUuid: turn.textRecordUuid } : {}),
      ...(turn.observedModel ? { observedModel: turn.observedModel } : {}),
      ...(turn.observedEffort ? { observedEffort: turn.observedEffort } : {}),
    })
  }

  /**
   * THE CLI'S WORD ABOUT THE OPEN TURN'S LINE (POD-4836). `queued`/`started`
   * accept it; `completed`, or the timestamp-less echo, before either means
   * the session already held the uuid and skipped the line — accepted as a
   * duplicate, and the turn ends now, since no `result` will come for it. The
   * recorded line's echo accepts only when no lifecycle ack came first.
   */
  function noteLineAck(
    uuid: string,
    signal: 'queued' | 'started' | 'completed' | 'cancelled' | 'echo' | 'skip-echo',
  ): void {
    const turn = openTurn
    if (!turn || turn.settled) return
    const id = uuid.toLowerCase()
    const steered = turn.steers.get(id)
    if (steered) {
      noteSteerAck(turn, id, steered, signal)
      return
    }
    if (id !== turn.uuid || signal === 'cancelled') return
    if (signal === 'completed' || signal === 'skip-echo') {
      if (turn.acceptance) return
      turn.accept({ uuid: turn.uuid, duplicate: true })
      succeedOpenTurn()
      return
    }
    turn.accept({ uuid: turn.uuid, duplicate: false })
  }

  /** Settle the open turn the way a `result` says. */
  function settleFromResult(failure: string | undefined): void {
    if (failure !== undefined) {
      failOpenTurn(failure)
      return
    }
    openTurn?.callbacks.emit({ kind: 'status', status: 'running' })
    succeedOpenTurn()
  }

  /**
   * THE CLI'S WORD ABOUT A STEERED LINE (POD-7707). `queued` accepts it;
   * `started` or its recorded echo means the model is about to read it — and,
   * when the turn was held open for it after a `result`, that the CLI's next
   * turn has begun, so the reply so far is not this turn's answer any more.
   * `completed` or the timestamp-less echo before any start is a line the
   * session already held (skipped); `cancelled` before any start is a line
   * the CLI dropped. Either way it no longer holds the turn open.
   */
  function noteSteerAck(
    turn: NonNullable<typeof openTurn>,
    id: string,
    line: SteeredLine,
    signal: 'queued' | 'started' | 'completed' | 'cancelled' | 'echo' | 'skip-echo',
  ): void {
    if (signal === 'queued') {
      line.accept(false)
      if (line.state === 'written') line.state = 'queued'
      return
    }
    if (signal === 'started' || signal === 'echo') {
      line.accept(false)
      line.state = 'started'
      if (turn.awaiting) {
        turn.awaiting = undefined
        turn.output = ''
        turn.partial = ''
        turn.textRecordUuid = ''
      }
      return
    }
    if (signal === 'cancelled' && line.state !== 'started') {
      line.refuse(new HeadlessTurnFailure('the Claude CLI cancelled the steered line'))
    } else {
      line.accept(line.state === 'written')
    }
    turn.steers.delete(id)
    if (turn.awaiting && !steerPending(turn)) {
      const { failure } = turn.awaiting
      turn.awaiting = undefined
      settleFromResult(failure)
    }
  }

  function writeLine(line: string): void {
    if (closed) return
    try {
      transport.writeLine(line)
    } catch {
      // A dead transport is not an error path of its own — the exit handler
      // reports the death, once, with the real reason.
    }
  }

  function writeControlResponse(requestId: string, response: Record<string, unknown>): void {
    writeLine(
      JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      }),
    )
  }

  /**
   * Answer one boundary hook off the pump: the context fetch is a relay round
   * trip, and the CLI waits on this callback, not on the stream. A fetch that
   * fails or outlives its deadline answers with nothing; the operation stays
   * armed for the next boundary.
   */
  function answerBoundaryHook(
    requestId: string,
    boundary: BoundaryContextOperation,
    input: unknown,
  ): void {
    const deadline = AbortSignal.timeout(BOUNDARY_HOOK_DEADLINE_MS)
    void boundaryHookAnswer(boundary, input, deadline)
      .catch(() => null)
      .then((answer) => {
        if (!closed) writeControlResponse(requestId, answer ? { ...answer } : {})
      })
  }

  function writeControlError(requestId: string, error: Error | string): void {
    const message = error instanceof Error ? error.message : error
    writeLine(
      JSON.stringify({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: message },
      }),
    )
  }

  /** Interrupt requests waiting on the CLI's verdict, by request id. Each
   *  resolves EXACTLY ONCE — from the CLI's answer, the transport dying, or
   *  the ack deadline — so a CLI that answers twice cannot produce two
   *  receipts for one stop. */
  const pendingAcks = new Map<string, (ack: ClaudeStreamInterruptAck) => void>()
  function pendingAcksReceive(requestId: string | undefined, ack: ClaudeStreamInterruptAck): void {
    const key = requestId ?? ''
    const resolve = pendingAcks.get(key)
    if (!resolve) return
    pendingAcks.delete(key)
    resolve(ack)
  }
  function settleAllAcks(ack: ClaudeStreamInterruptAck): void {
    for (const key of [...pendingAcks.keys()]) {
      const resolve = pendingAcks.get(key)
      if (resolve) {
        pendingAcks.delete(key)
        resolve(ack)
      }
    }
  }

  const sendInterrupt = (requestId?: string): void => {
    writeLine(
      JSON.stringify({
        type: 'control_request',
        ...(requestId ? { request_id: requestId } : {}),
        request: { subtype: 'interrupt' },
      }),
    )
  }

  function requestInterrupt(): Promise<ClaudeStreamInterruptAck> {
    const requestId = randomUUID()
    const answered = new Promise<ClaudeStreamInterruptAck>((res) => {
      pendingAcks.set(requestId, res)
    })
    const deadline = setTimeout(() => {
      pendingAcksReceive(requestId, {
        outcome: 'unconfirmed',
        detail: 'the Claude model host did not confirm the interrupt in time',
      })
    }, CLAUDE_STREAM_INTERRUPT_ACK_MS)
    deadline.unref?.()
    sendInterrupt(requestId)
    return answered.finally(() => clearTimeout(deadline))
  }

  function onLine(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      // Stray non-protocol output is ignored rather than fatal: a dependency
      // that logs must not be able to fail a live turn.
      return
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
    try {
      spec.onNativePayload?.(msg)
    } catch {
      /* Observation never controls the turn. */
    }
    const type = msg.type
    if (type === 'control_response') {
      const response = msg.response as
        | {
            request_id?: string
            subtype?: string
            response?: Record<string, unknown>
            error?: string
          }
        | undefined
      const id = response?.request_id ?? ''
      const pending = pendingControls.get(id)
      if (pending) {
        pendingControls.delete(id)
        if (response?.subtype === 'error')
          pending.reject(new Error(response.error || 'control request failed'))
        else pending.resolve(response?.response ?? {})
        return
      }
      // The CLI declined the stop: a verdict, not silence, so it must not wait
      // out the ack deadline and arrive as "unconfirmed".
      if (response?.subtype === 'error') {
        pendingAcksReceive(id, {
          outcome: 'rejected',
          detail: redactClaudeSdkFailureDetail(response.error ?? '') || 'interrupt refused',
        })
        return
      }
      // An interrupt ack for a request the turn layer already gave up on —
      // still an answer, routed by request id when one is waiting.
      if (typeof response?.response === 'object' && response?.response !== null) {
        pendingAcksReceive(id, { outcome: 'accepted' })
      }
      return
    }
    if (type === 'control_request') {
      const requestId = msg.request_id as string | undefined
      const request = msg.request as { subtype?: string } | undefined
      const subtype = request?.subtype
      if (subtype === 'can_use_tool') {
        const req = request as {
          tool_name?: string
          input?: Record<string, unknown>
          permission_suggestions?: readonly unknown[]
          tool_use_id?: string
        }
        // Named after the CLI's request, so a daemon that takes the turn over
        // asks the same question: the person keeps one card, and it still
        // answers (POD-9262).
        const interactionId = requestId ? `claude-ask-${requestId}` : randomUUID()
        pendingPermissions.set(interactionId, {
          cliRequestId: typeof requestId === 'string' ? requestId : '',
          input: req.input ?? {},
          ...(req.permission_suggestions ? { suggestions: req.permission_suggestions } : {}),
          toolUseId: typeof req.tool_use_id === 'string' ? req.tool_use_id : '',
        })
        const ask = openTurn ? openTurn.callbacks.onPermission : spec.onOwnRequest
        ask?.({
          id: interactionId,
          toolName: req.tool_name ?? 'unknown',
          ...(req.input !== undefined ? { input: req.input } : {}),
          ...(req.permission_suggestions?.length
            ? { suggestions: req.permission_suggestions }
            : {}),
        })
        return
      }
      if (subtype === 'hook_callback') {
        const callback = request as { callback_id?: string; input?: unknown }
        const boundary = spec.boundaryContext
        if (
          !boundary ||
          !callback.callback_id ||
          !BOUNDARY_HOOK_CALLBACK_IDS.has(callback.callback_id)
        ) {
          // Only the boundary hooks are ever registered — answer anything else
          // as an error rather than parking the turn on a callback that does
          // not exist.
          if (requestId) writeControlError(requestId, new Error('no hook callback is registered'))
          return
        }
        if (requestId) answerBoundaryHook(requestId, boundary, callback.input)
        return
      }
      if (subtype === 'elicitation') {
        // The SDK's default with no handler: decline.
        if (requestId) writeControlResponse(requestId, { action: 'decline' })
        return
      }
      if (subtype === 'request_user_dialog') {
        // The SDK's default with no dialog handler is SILENCE: no
        // control_response at all, so a capable client (or the worker's park
        // deadline) settles it. Answering "cancelled" here would be a verdict
        // nobody gave.
        return
      }
      if (subtype === 'mcp_message' || subtype === 'mcp_connect') {
        // In-process SDK MCP servers do not exist on this client.
        if (requestId)
          writeControlError(requestId, new Error('no in-process MCP server is registered'))
        return
      }
      if (subtype === 'oauth_token_refresh' || subtype === 'host_auth_token_refresh') {
        if (requestId)
          writeControlError(requestId, new Error('no token refresh handler is registered'))
        return
      }
      if (requestId)
        writeControlError(
          requestId,
          new Error(`unsupported control request: ${subtype ?? 'unknown'}`),
        )
      return
    }
    if (type === 'control_cancel_request') {
      // The CLI withdrawing a question it already asked: drop the matching
      // pending permission so a late answer cannot act on it.
      return
    }
    if (type === 'keep_alive' || type === 'transcript_mirror') return
    if (type === 'command_lifecycle') {
      const lifecycle = msg as { command_uuid?: unknown; state?: unknown }
      const state = lifecycle.state
      if (
        typeof lifecycle.command_uuid === 'string' &&
        (state === 'queued' ||
          state === 'started' ||
          state === 'completed' ||
          state === 'cancelled')
      ) {
        noteLineAck(lifecycle.command_uuid, state)
      }
      return
    }
    const turn = openTurn
    switch (type) {
      case 'system': {
        const init = msg as { subtype?: string; session_id?: string; permissionMode?: unknown }
        if (init.subtype === 'init' && typeof init.session_id === 'string') {
          sessionId = init.session_id
          if (handshaken) resolveReady(sessionId)
          turn?.callbacks.emit({ kind: 'status', status: 'running' })
          const mode = typeof init.permissionMode === 'string' ? init.permissionMode.trim() : ''
          if (mode) turn?.callbacks.onMode?.(mode)
        }
        return
      }
      case 'stream_event': {
        const ev = (msg as { event?: { type?: string; delta?: { type?: string; text?: string } } })
          .event
        if (turn?.midMessage && ev?.type !== 'message_start') return
        if (ev?.type === 'message_start') {
          if (turn) {
            turn.midMessage = false
            turn.partial = ''
            turn.thinking = undefined
            // The API message id, not this stream line's own uuid: the file
            // record of the message carries it too (measured on 2.1.317), so
            // the preview built from these deltas joins the record (POD-6280).
            const messageId = (ev as { message?: { id?: unknown } }).message?.id
            turn.partialMessageId = typeof messageId === 'string' ? messageId : ''
          }
        } else if (ev?.type === 'content_block_start') {
          // A thinking block began (POD-9068). A redacted one streams no
          // text, but the chat still shows that the model is thinking.
          const block = ev as { index?: unknown; content_block?: { type?: unknown } }
          const kind = block.content_block?.type
          if (turn && (kind === 'thinking' || kind === 'redacted_thinking')) {
            turn.thinking = { index: typeof block.index === 'number' ? block.index : -1, text: '' }
            turn.callbacks.onThinking?.({ phase: 'start', messageId: turn.partialMessageId })
          }
        } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta') {
          const thinking = (ev.delta as { thinking?: unknown }).thinking
          if (turn?.thinking && typeof thinking === 'string' && thinking) {
            turn.thinking.text += thinking
            turn.callbacks.onThinking?.({
              phase: 'text',
              messageId: turn.partialMessageId,
              text: turn.thinking.text,
            })
          }
        } else if (ev?.type === 'content_block_stop') {
          const index = (ev as { index?: unknown }).index
          if (turn?.thinking && (turn.thinking.index < 0 || index === turn.thinking.index)) {
            turn.thinking = undefined
            turn.callbacks.onThinking?.({ phase: 'end', messageId: turn.partialMessageId })
          }
        } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          if (turn) {
            turn.partial += ev.delta.text ?? ''
            turn.callbacks.onPartialText(turn.partial, turn.partialMessageId || undefined)
            turn.callbacks.emit({
              kind: 'partial-text',
              text: turn.partial,
              ...(turn.partialMessageId ? { itemHint: turn.partialMessageId } : {}),
            })
          }
        }
        return
      }
      case 'assistant': {
        const message = (
          msg as { message?: { content?: unknown[]; model?: unknown; effort?: unknown } }
        ).message
        if (typeof message?.model === 'string' && turn) turn.observedModel = message.model
        if (typeof message?.effort === 'string' && turn) turn.observedEffort = message.effort
        const recordUuid = (msg as { uuid?: unknown }).uuid
        if (
          turn &&
          typeof recordUuid === 'string' &&
          (message?.content ?? []).some(
            (block) =>
              (block as { type?: string; text?: unknown }).type === 'text' &&
              typeof (block as { text?: unknown }).text === 'string' &&
              (block as { text: string }).text.trim() !== '',
          )
        ) {
          turn.textRecordUuid = recordUuid
        }
        for (const block of message?.content ?? []) {
          const use = block as { type?: string; id?: unknown; name?: string; input?: unknown }
          if (use.type !== 'tool_use') continue
          turn?.callbacks.emit({ kind: 'status', status: 'tool', label: use.name ?? 'tool' })
          if (typeof use.id === 'string' && use.id && turn) {
            turn.callbacks.onToolCall?.({
              toolUseId: use.id,
              toolName: use.name ?? 'unknown',
              ...(use.input !== undefined ? { input: use.input } : {}),
            })
          }
        }
        return
      }
      case 'user': {
        const echo = msg as { isReplay?: unknown; uuid?: unknown; timestamp?: unknown }
        if (
          echo.isReplay === true &&
          typeof echo.uuid === 'string' &&
          turn &&
          (echo.uuid.toLowerCase() === turn.uuid || turn.steers.has(echo.uuid.toLowerCase()))
        ) {
          noteLineAck(echo.uuid, typeof echo.timestamp === 'string' ? 'echo' : 'skip-echo')
          return
        }
        // The CLI reports every tool's return as a user message holding
        // tool_result blocks — the same shape Claude Code writes to its own
        // JSONL. A result is ALWAYS emitted, even empty: a tool that printed
        // nothing ran, and dropping the frame would leave the call looking
        // like it never returned.
        const content = (msg as { message?: { content?: unknown } }).message?.content
        for (const block of userContentBlocks(content)) {
          if (block.type !== 'tool_result') continue
          const toolUseId = block.tool_use_id
          if (typeof toolUseId !== 'string' || !toolUseId || !turn) continue
          turn.callbacks.onToolResult?.({
            toolUseId,
            output: toolResultText(block.content),
            ...(block.is_error === true ? { isError: true } : {}),
          })
        }
        return
      }
      case 'tool_use_summary': {
        const summary = msg as {
          uuid?: unknown
          summary?: unknown
          preceding_tool_use_ids?: unknown
        }
        const ids = Array.isArray(summary.preceding_tool_use_ids)
          ? summary.preceding_tool_use_ids.filter(
              (id): id is string => typeof id === 'string' && id !== '',
            )
          : []
        if (
          turn &&
          typeof summary.uuid === 'string' &&
          typeof summary.summary === 'string' &&
          ids.length
        ) {
          turn.callbacks.onToolSummary?.({
            id: summary.uuid,
            summary: summary.summary,
            toolUseIds: ids,
          })
        }
        return
      }
      case 'result': {
        if (!turn) return
        const result = msg as { subtype?: string; result?: unknown; errors?: unknown }
        let failure: string | undefined
        if (result.subtype === 'success') {
          turn.output = typeof result.result === 'string' ? result.result : turn.partial
          // A TIMED-OUT TURN IS NEVER A SUCCESS, however gracefully it ended:
          // the wound-down stream reports `done` with whatever text it had,
          // so without this a turn cut off at its deadline would arrive as
          // the assistant's complete reply.
          if (turn.timedOut) failure = 'turn timed out'
        } else {
          const text = turn.timedOut
            ? 'turn timed out'
            : formatClaudeSdkResultFailure({
                subtype: result.subtype,
                errors: result.errors,
              })
          // THE STOP'S OWN END. Interrupted mid tool call, the CLI closes the
          // turn with `error_during_execution` (its `[ede_diagnostic]` line
          // reads `stop_reason=tool_use`). That is what the operator asked for,
          // so the turn ends with what it had, like a stop between tool calls.
          // A recognised real failure riding on the same result still fails.
          if (
            turn.interruptRequested &&
            !turn.timedOut &&
            result.subtype === 'error_during_execution' &&
            classifyClaudeSdkFailure(text).errorClass === 'provider-error'
          ) {
            turn.output = turn.partial
          } else failure = text
        }
        // A STEERED LINE THE CLI HAS NOT STARTED (POD-7707) runs as its next
        // turn, right after this result — measured on 2.1.334 both for a line
        // that came during the final reply and for one queued under a stop.
        // So the turn stays open for it: settling here would call the session
        // idle while the CLI works on, and leave that run with no turn.
        if (steerPending(turn)) {
          turn.awaiting = { failure }
          turn.interruptRequested = false
          return
        }
        settleFromResult(failure)
        return
      }
      default:
        return
    }
  }

  function answerPermission(interactionId: string, answer: ClaudePermissionAnswer): void {
    const pending = pendingPermissions.get(interactionId)
    if (!pending) return
    pendingPermissions.delete(interactionId)
    if (answer.decision === 'deny') {
      writeControlResponse(pending.cliRequestId, {
        behavior: 'deny',
        message: answer.feedback?.trim() || 'Denied by the Podium operator',
        interrupt: false,
        toolUseID: pending.toolUseId,
      })
    } else {
      writeControlResponse(pending.cliRequestId, {
        behavior: 'allow',
        updatedInput: answer.updatedInput ?? pending.input,
        ...(answer.decision === 'allow-always' && pending.suggestions
          ? { updatedPermissions: pending.suggestions }
          : {}),
        toolUseID: pending.toolUseId,
      })
    }
  }
  let markExited!: () => void
  const exited = new Promise<void>((resolve) => {
    markExited = resolve
  })
  const offLine = transport.onLine(onLine)
  /** Nothing more arrives: settle everything that waits on the channel. */
  const endTransport = (why: {
    control: string
    interrupt: string
    ready: string
    turn: string
  }) => {
    if (transportGone) return
    transportGone = true
    for (const pending of pendingControls.values()) pending.reject(new Error(why.control))
    pendingControls.clear()
    offLine()
    settleAllAcks({ outcome: 'unconfirmed', detail: why.interrupt })
    denyPendingPermissions()
    if (!openTurn) {
      // A no-op once ready has settled.
      rejectReady(new HeadlessTurnFailure(why.ready))
      return
    }
    failOpenTurn(why.turn)
  }
  const offExit = transport.onExit((code, signal) => {
    markExited()
    const how = signal ? `on ${signal}` : `with code ${code}`
    endTransport({
      control: 'Claude control transport exited',
      interrupt: 'the Claude model host exited before it confirmed the interrupt',
      ready: handshaken
        ? 'the Claude model host process exited before it reported a session id'
        : 'the Claude model host process exited before it initialized',
      turn: `the Claude model host process exited ${how} before the turn finished`,
    })
  })
  const offLost = transport.onLost?.((detail) => {
    endTransport({
      control: 'Claude control transport lost',
      interrupt: 'Podium lost its connection to Claude before the interrupt was confirmed',
      ready: `Podium lost its connection to Claude before it was ready: ${detail}`,
      turn: `Podium lost its connection to Claude before the turn finished: ${detail}`,
    })
  })

  // The handshake goes out before any turn: the CLI answers with a
  // control_response whose pending_* fields redeliver the questions a
  // transport gap orphaned — which is exactly the adopt case.
  const initializeId = randomUUID()
  const initializing = new Promise<Record<string, unknown>>((resolve, reject) => {
    pendingControls.set(initializeId, { resolve, reject })
  })
  writeLine(
    JSON.stringify({
      type: 'control_request',
      request_id: initializeId,
      request: initializePayload({ ...spec, boundaryHooks: spec.boundaryContext !== undefined }),
    }),
  )
  /**
   * THE HANDSHAKE IS THE ONLY GATE ON THE FIRST USER LINE (POD-4636). The CLI
   * writes `system/init` in reply to a user line — never to `initialize`
   * (claude-code 2.1.280) — so a line held for `system/init` is held forever.
   * The id `ready` answers with is the CLI's if it already reported one, else
   * the one the invocation named, which the CLI keeps; with neither, `ready`
   * waits for the `system/init` the first turn draws out.
   */
  const handshake = initializing.then(
    (response) => {
      initializationResponse = response
      handshaken = true
      const pending = response.pending_permission_requests as
        | Array<{ request_id?: string; request?: { subtype?: string } }>
        | undefined
      for (const redelivered of pending ?? []) {
        if (redelivered.request?.subtype === 'can_use_tool' && redelivered.request_id) {
          onLine(
            JSON.stringify({
              type: 'control_request',
              request_id: redelivered.request_id,
              request: redelivered.request,
            }),
          )
        }
      }
      const known = sessionId || namedSessionId
      if (known) resolveReady(known)
    },
    (error) => {
      const failure =
        error instanceof HeadlessTurnFailure
          ? error
          : new HeadlessTurnFailure(
              redactClaudeSdkFailureDetail(
                error instanceof Error ? error.message : String(error),
              ) || 'claude turn failed',
              undefined,
            )
      rejectReady(failure)
      throw failure
    },
  )
  // Like ready: a handshake the transport killed must not surface unhandled.
  handshake.catch(() => {})

  /** Open the one turn. `prompt` absent: the CLI runs it already. */
  function openStreamTurn(
    prompt: ClaudeUserContent | undefined,
    callbacks: ClaudeStreamTurnCallbacks,
    options?: {
      userMessageUuid?: string
      onTypingStarted?: () => void
      queued?: readonly string[]
    },
  ): ClaudeStreamTurn {
    if (closed) throw new Error('the Claude stream client is closed')
    if (transportGone) throw new Error('the connection to Claude is gone')
    if (openTurn && !openTurn.settled) throw new Error('a Claude stream turn is already open')
    let resolve!: (value: ClaudeStreamTurnOutcome) => void
    let reject!: (error: Error) => void
    const done = new Promise<ClaudeStreamTurnOutcome>((res, rej) => {
      resolve = res
      reject = rej
    })
    // A turn that never settles must not become an unhandled rejection when
    // the transport dies first: the exit handler above rejects it, and the
    // owner always awaits `done` — but an owner that only interrupts still
    // needs the silence.
    done.catch(() => {})
    let accept!: (value: ClaudeStreamTurnAcceptance) => void
    let refuse!: (error: Error) => void
    const accepted = new Promise<ClaudeStreamTurnAcceptance>((res, rej) => {
      accept = res
      refuse = rej
    })
    // Like done: an owner that never asks must not see it unhandled.
    accepted.catch(() => {})
    const turn: NonNullable<typeof openTurn> = {
      callbacks,
      uuid: (options?.userMessageUuid ?? randomUUID()).toLowerCase(),
      accept(acceptance) {
        if (turn.acceptance) return
        turn.acceptance = acceptance
        accept(acceptance)
      },
      refuse(error) {
        if (turn.acceptance) return
        // Settled for good: a late ack for a turn already over is no receipt.
        turn.acceptance = { uuid: turn.uuid, duplicate: false }
        // A line never written is a proven "no"; one written may be in the
        // transcript whatever ended the turn, and stays unproven (POD-4839).
        refuse(turn.lineWritten ? error : markNeverSent(error))
      },
      lineWritten: false,
      output: '',
      partial: '',
      partialMessageId: '',
      textRecordUuid: '',
      timedOut: false,
      interruptRequested: false,
      settled: false,
      resolve,
      reject,
      steers: new Map(),
      midMessage: prompt === undefined,
    }
    if (spec.timeoutMs !== undefined) {
      turn.timer = setTimeout(() => {
        const current = openTurn
        if (!current || current.settled) return
        current.timedOut = true
        sendInterrupt()
      }, spec.timeoutMs)
      turn.timer.unref?.()
    }
    openTurn = turn
    if (prompt === undefined) {
      turn.lineWritten = true
      turn.accept({ uuid: turn.uuid, duplicate: false })
      for (const id of options?.queued ?? []) {
        // Their senders went with the earlier daemon: nobody waits for an ack.
        if (id !== turn.uuid)
          turn.steers.set(id, { state: 'queued', accept: () => {}, refuse: () => {} })
      }
      callbacks.emit({ kind: 'status', status: 'running' })
    } else {
      callbacks.emit({ kind: 'status', status: 'starting' })
      // The first turn waits for the handshake: a user line before the
      // initialize answer would race the CLI's setup.
      void handshake
        .then(() => {
          if (turn.settled || closed) return
          options?.onTypingStarted?.()
          turn.lineWritten = true
          writeLine(userMessageLine(prompt, turn.uuid))
        })
        .catch((error: unknown) => {
          if (!turn.settled) {
            turn.settled = true
            clearTimeout(turn.timer)
            const failure =
              error instanceof Error ? error : new HeadlessTurnFailure(String(error), undefined)
            turn.refuse(failure)
            reject(failure)
          }
        })
    }
    return {
      done,
      accepted,
      interrupt: () => {
        turn.interruptRequested = true
        sendInterrupt()
      },
      steer(steerPrompt, steerOptions) {
        const id = steerOptions.userMessageUuid.toLowerCase()
        if (
          closed ||
          turn.settled ||
          openTurn !== turn ||
          !turn.lineWritten ||
          turn.acceptance === undefined ||
          turn.acceptance.duplicate ||
          id === turn.uuid ||
          turn.steers.has(id)
        ) {
          return Promise.reject(
            markNeverSent(new HeadlessTurnFailure('no open Claude turn to steer')),
          )
        }
        return new Promise<ClaudeStreamTurnAcceptance>((resolveSteer, rejectSteer) => {
          let acceptance: ClaudeStreamTurnAcceptance | undefined
          turn.steers.set(id, {
            state: 'written',
            accept(duplicate) {
              if (acceptance) return
              acceptance = { uuid: id, duplicate }
              resolveSteer(acceptance)
            },
            refuse(error) {
              if (acceptance) return
              acceptance = { uuid: id, duplicate: false }
              // Written, so never a proven "no" (POD-4839).
              rejectSteer(error)
            },
          })
          steerOptions.onTypingStarted?.()
          writeLine(userMessageLine(steerPrompt, id))
        })
      },
      requestInterrupt: async () => {
        turn.interruptRequested = true
        const ack = await requestInterrupt()
        if (ack.outcome === 'rejected') turn.interruptRequested = false
        return ack
      },
      answerPermission,
      exited,
    }
  }

  return {
    ready,
    turn: (prompt, callbacks, options) => openStreamTurn(prompt, callbacks, options),
    rejoin: (callbacks, options) => openStreamTurn(undefined, callbacks, options),
    async request(operation, options) {
      if (
        !Number.isInteger(options.timeoutMs) ||
        options.timeoutMs < 1 ||
        options.timeoutMs > 60_000
      )
        throw new Error('Control read requires a bounded positive timeout')
      if (closed || transportGone || options.signal?.aborted)
        throw new Error('Control read cancelled or transport closed')
      const requestId = randomUUID()
      let timer: ReturnType<typeof setTimeout> | undefined
      let cancel: (() => void) | undefined
      let active = true
      try {
        return await new Promise<unknown>((resolve, reject) => {
          cancel = () => {
            active = false
            pendingControls.delete(requestId)
            reject(new Error('Control read cancelled'))
          }
          options.signal?.addEventListener('abort', cancel, { once: true })
          timer = setTimeout(() => {
            active = false
            pendingControls.delete(requestId)
            reject(new Error('Control read timed out'))
          }, options.timeoutMs)
          void handshake.then(() => {
            if (!active) return
            if (closed || transportGone || options.signal?.aborted) {
              reject(new Error('Control read cancelled or transport closed'))
              return
            }
            if (isClaudeInitializationRead(operation)) {
              resolve(initializationResponse)
              return
            }
            try {
              const line = JSON.stringify({
                type: 'control_request',
                request_id: requestId,
                request: operation,
              })
              pendingControls.set(requestId, { resolve, reject })
              writeLine(line)
            } catch (error) {
              pendingControls.delete(requestId)
              reject(error)
            }
          }, reject)
        })
      } finally {
        active = false
        if (timer) clearTimeout(timer)
        if (cancel) options.signal?.removeEventListener('abort', cancel)
        pendingControls.delete(requestId)
      }
    },
    answerPermission,
    requestInterrupt,
    close() {
      if (closed) return
      closed = true
      for (const pending of pendingControls.values())
        pending.reject(new Error('Claude control transport closed'))
      pendingControls.clear()
      offLine()
      offExit()
      offLost?.()
      denyPendingPermissions()
      settleAllAcks({
        outcome: 'unconfirmed',
        detail: 'the Claude stream client closed before the interrupt was confirmed',
      })
      failOpenTurn('the Claude stream client closed before the turn finished')
      try {
        transport.close()
      } catch {
        // Closing is best-effort teardown.
      }
    },
  }
}
