import { stat } from 'node:fs/promises'
import type { TranscriptItem, TranscriptToolExecution } from '@podium/model'
import { fileTranscript, supported, type TranscriptSourceInput } from '../../manifest.js'
import type { HarnessRuntimeObservation } from '../../transcript-types.js'
import { SYNTHESIZED_ITEM_ID_PREFIX } from '../../transcript-types.js'
// One authoritative definition (spec rule 2): the interview-preview helpers
// live with the claude grammar and are reused here, never duplicated.
import {
  askQuestionPreview,
  safeAskQuestionInputJson,
  toolInputPreview,
} from '../claude-code/transcript.js'
import { commandExecution, executionInputs } from '../shared/execution.js'
import { ImageTags, isImageBlock } from '../shared/images.js'
import { contentToText, isRecord, stringField } from '../shared/json-util.js'
import { safeToolEditJsonFromInput } from '../shared/tool-edit.js'
import {
  CODEX_ASYNC_QUESTION_TOOL,
  codexAsyncQuestionInput,
  parseCodexQuestionReplies,
} from './interview.js'
import { codexReasoningText } from './reasoning.js'
import { findCodexRolloutPath } from './state-provider.js'
import { codexToolOutput } from './tool-output.js'

/**
 * Normalize one Codex rollout JSONL record (envelope `{ timestamp, type, payload }`)
 * into Podium chat items.
 *
 * User text: taken from Codex's canonical typed events. Current rollouts emit
 * `event_msg.item_completed` with a `UserMessage` item; older rollouts used
 * `event_msg.user_message` directly. `response_item` role=user records are ALWAYS
 * duplicates of one of those typed events (Codex injects them into the model
 * context) or system preamble; either way, skip.
 * `response_item` role=developer is always a permissions/AGENTS preamble; skip.
 * `response_item` role=assistant → assistant message. Codex marks the public
 * conclusion with `phase: final_answer`; preserve that boundary for the view.
 *
 * `function_call` / `custom_tool_call` → tool call (keyed by call_id || id).
 * `function_call_output` / `custom_tool_call_output` → tool result.  Even empty-
 * output records are emitted so callers always see a result paired with each call.
 *
 * `reasoning` → a thinking item: its summary, else its content; never the
 * encrypted blob (POD-9052).
 * All other event_msg subtypes (task_started, token_count, agent_message …) → skip.
 */
export function codexRecordToItems(record: unknown): TranscriptItem[] {
  if (!isRecord(record)) return []
  const payload = isRecord(record.payload) ? record.payload : undefined
  if (!payload) return []
  const type = stringField(record, 'type')
  const ptype = stringField(payload, 'type')
  const ts = stringField(record, 'timestamp') ?? stringField(payload, 'timestamp')

  if (type === 'event_msg') {
    // Codex writes an aborted turn as an event rather than as a user message.
    // It is still a user action, and carrying the shared interrupt marker lets
    // chat and delivery agree that a prompt cancelled at the CLI must not be
    // retried behind the operator's back.
    if (ptype === 'turn_aborted') {
      return [
        {
          id: stringField(payload, 'id') ?? SYNTHESIZED_ITEM_ID_PREFIX,
          role: 'user',
          ...(ts ? { ts } : {}),
          text: 'Conversation interrupted',
          event: 'interrupt',
          promptEntry: false,
        },
      ]
    }
    const completedItem = isRecord(payload.item) ? payload.item : undefined
    const currentUserMessage =
      ptype === 'item_completed' && stringField(completedItem ?? {}, 'type') === 'UserMessage'
        ? completedItem
        : undefined
    const text =
      ptype === 'user_message'
        ? userMessageText(payload)
        : currentUserMessage
          ? contentToText(currentUserMessage.content).trim()
          : ''
    const images = codexUserImages(ptype === 'user_message' ? payload : currentUserMessage)
    return text || images.tags.length > 0
      ? [
          ...questionReplyResults(
            text,
            stringField(currentUserMessage ?? {}, 'id') ?? SYNTHESIZED_ITEM_ID_PREFIX,
            ts,
          ),
          {
            id:
              stringField(currentUserMessage ?? {}, 'id') ??
              stringField(payload, 'id') ??
              SYNTHESIZED_ITEM_ID_PREFIX,
            role: 'user',
            // Receipt proof in 0.155.0 comes from UserMessage completion only.
            // Preserve the older user_message display without asserting that
            // its legacy event satisfies the measured receipt contract.
            promptEntry: currentUserMessage !== undefined,
            ...(currentUserMessage && stringField(payload, 'turn_id')
              ? {
                  harnessRef: [{ kind: 'codex-turn', id: stringField(payload, 'turn_id')! }],
                }
              : {}),
            ...(ts ? { ts } : {}),
            text,
            ...images.carrier(),
          },
        ]
      : []
  }

  // Show only the summary. replacement_history replays older prompts; expanding
  // it would put an old identical prompt after a new send's history floor.
  if (type === 'compacted') {
    const text = stringField(payload, 'message')?.trim()
    return text
      ? [
          {
            id: stringField(payload, 'id') ?? SYNTHESIZED_ITEM_ID_PREFIX,
            role: 'system',
            systemKind: 'compaction',
            promptEntry: false,
            ...(ts ? { ts } : {}),
            text,
            ...images.carrier(),
          },
        ]
      : []
  }
  if (type !== 'response_item') return []

  switch (ptype) {
    case 'message': {
      const role = stringField(payload, 'role')
      // developer = permissions/AGENTS preamble; user = typed-event duplicate or env preamble.
      // Both are always covered by a canonical event_msg or are internal-only, so skip.
      if (role !== 'assistant') return []
      const text = contentToText(payload.content).trim()
      const answer = stringField(payload, 'phase') === 'final_answer'
      return text
        ? [
            {
              id: stringField(payload, 'id') ?? SYNTHESIZED_ITEM_ID_PREFIX,
              role: 'assistant',
              ...(ts ? { ts } : {}),
              text,
              ...(answer ? { answer: true } : {}),
            },
          ]
        : []
    }
    case 'function_call':
    case 'custom_tool_call':
      return [toolCallItem(payload, ts)]
    case 'function_call_output':
    case 'custom_tool_call_output':
      // Always emit the result even when output is empty — callers expect a result
      // for every call and should not silently lose tool turns.
      return [toolResultItem(payload, ts)]
    case 'reasoning':
      return [codexReasoningItem(payload, ts)]
    default:
      return []
  }
}

/**
 * ONE RECORDED REASONING ITEM → one thinking item (POD-9052).
 *
 * Read from `response_item` only: an older rollout also mirrors the summary as
 * `event_msg.agent_reasoning`, which the event branch never maps, so the same
 * reasoning never becomes two items. The summary is shown when Codex recorded
 * one, else the raw content; with neither, only `encrypted_content` remains,
 * which is never copied, and the item has no text. The app-server live map
 * makes the same choice ({@link codexReasoningText}).
 */
export function codexReasoningItem(
  payload: Record<string, unknown>,
  ts: string | undefined,
): TranscriptItem {
  const { text, visibility } = codexReasoningText(payload.summary, payload.content)
  return {
    id: stringField(payload, 'id') ?? SYNTHESIZED_ITEM_ID_PREFIX,
    role: 'thinking',
    ...(ts ? { ts } : {}),
    text,
    thinking: { visibility },
  }
}

/** Codex terminal measurements: 0.155.0 trims outer whitespace; 0.159.0
 *  also records CRLF as LF or two LFs, or removes all tabs in key chunks
 *  (POD-4984). These are separate alternatives applied to submitted text;
 *  all other internal bytes remain exact. An empty prompt cannot prove a send. */
export function codexPromptTextMatches(submitted: string, recorded: string): boolean {
  const text = submitted.trim()
  const stored = recorded.trim()
  return (
    text.length > 0 &&
    (text === stored ||
      text.replaceAll('\r\n', '\n') === stored ||
      text.replaceAll('\r\n', '\n\n') === stored ||
      text.replaceAll('\t', '') === stored)
  )
}

function userMessageText(payload: Record<string, unknown>): string {
  return (stringField(payload, 'message') ?? contentToText(payload.text_elements)).trim()
}

function toolCallItem(payload: Record<string, unknown>, ts: string | undefined): TranscriptItem {
  const wireToolName = stringField(payload, 'name') ?? 'tool'
  const rawInput = payload.arguments ?? payload.input
  const display = codexToolDisplay(wireToolName, rawInput)
  const callId = stringField(payload, 'call_id') ?? stringField(payload, 'id')
  return {
    id: callId ?? SYNTHESIZED_ITEM_ID_PREFIX,
    role: 'tool',
    ...(ts ? { ts } : {}),
    text: '',
    toolName: display.toolName,
    ...(display.toolInput ? { toolInput: display.toolInput } : {}),
    ...(display.toolTitle ? { toolTitle: display.toolTitle } : {}),
    ...(display.toolInputJson ? { toolInputJson: display.toolInputJson } : {}),
    ...(display.toolExecution ? { toolExecution: display.toolExecution } : {}),
    ...(display.toolPaths?.length ? { toolPaths: display.toolPaths } : {}),
    ...(callId ? { toolUseId: callId } : {}),
  }
}

interface CodexToolDisplay {
  toolExecution?: TranscriptToolExecution
  toolName: string
  toolInput?: string
  toolInputJson?: string
  toolTitle?: string
  toolPaths?: string[]
}

interface WrappedToolCall {
  name: string
  input: unknown
}

/**
 * Codex's unified tool protocol exposes one outer custom tool named `exec`.
 * Its input is JavaScript which calls the real tool (`tools.exec_command`,
 * `tools.apply_patch`, ...). Showing the transport wrapper in chat regressed
 * the work line from "Running bun test" to "Running exec" (POD-514).
 *
 * Recover only the small, generated call shape we can recognize without
 * evaluating JavaScript; transcript parsing must never execute agent-authored
 * input. A lone call is shown as that call. Several stay one "Script" row,
 * which keeps the script's own output, and list their calls in
 * `toolInputJson` (`kind: 'script-calls'`) for the expanded row. Unknown
 * scripts get a quiet "automation" summary. Not "Workflow": that is Podium's
 * own orchestration tool.
 */
function codexToolDisplay(wireName: string, rawInput: unknown): CodexToolDisplay {
  if (wireName === 'exec' && typeof rawInput === 'string') {
    const calls = wrappedToolCalls(rawInput)
    const onlyCall = calls.length === 1 ? calls[0] : undefined
    if (onlyCall) return codexToolDisplay(onlyCall.name, onlyCall.input)
    if (calls.length > 1) {
      const commands = calls.every((call) => call.name === 'exec_command')
      const lines = calls.map((call) => {
        const display = codexToolDisplay(call.name, call.input)
        return {
          tool: display.toolName,
          input: (display.toolInput ?? display.toolTitle ?? '').slice(0, 160),
        }
      })
      const inputs = calls.flatMap((call) => {
        const display = codexToolDisplay(call.name, call.input)
        return (
          display.toolExecution?.inputs ?? [
            {
              kind: 'tool' as const,
              toolName: display.toolName,
              capture: 'complete' as const,
              text:
                typeof call.input === 'string' ? call.input : (JSON.stringify(call.input) ?? ''),
            },
          ]
        )
      })
      return {
        toolName: 'Script',
        toolExecution: executionInputs(inputs),
        toolTitle: `${calls.length} ${commands ? 'commands' : 'actions'}`,
        // LEGACY(remove-after: 2027-02): input previews for clients predating typed executions.
        toolInputJson: JSON.stringify({ kind: 'script-calls', calls: lines.slice(0, 64) }),
      }
    }
    return {
      toolName: 'Script',
      toolTitle: 'automation',
      toolExecution: executionInputs([{ kind: 'tool', toolName: 'Script', text: rawInput }]),
    }
  }

  const input = parseArgs(rawInput)
  // Codex calls this request_user_input; normalize it to the same render-facing
  // shape as Claude's AskUserQuestion so chat gets the full decision card and
  // its existing answer route instead of a generic interactive-tool row.
  if (wireName === 'request_user_input') {
    const toolInputJson = safeAskQuestionInputJson(input)
    return {
      toolName: 'AskUserQuestion',
      toolInput: askQuestionPreview(input),
      ...(toolInputJson ? { toolInputJson } : {}),
    }
  }
  if (wireName === CODEX_ASYNC_QUESTION_TOOL) {
    const questions = codexAsyncQuestionInput(input)
    const toolInputJson = safeAskQuestionInputJson(questions)
    if (toolInputJson)
      return {
        toolName: wireName,
        toolInput: askQuestionPreview(questions),
        toolInputJson,
      }
  }
  if (wireName === 'exec_command') {
    const command = recordString(input, 'cmd')
    return {
      ...(command !== undefined ? { toolExecution: commandExecution(command) } : {}),
      toolName: 'Bash',
      toolInput: (command ?? toolInputPreview(input)).slice(0, 160) || undefined,
    }
  }
  if (wireName === 'apply_patch') {
    const patch = typeof input === 'string' ? input : recordString(input, 'patch')
    const toolPaths = patch ? patchPaths(patch) : []
    const createsOnly =
      patch !== undefined &&
      /\*\*\* Add File:/.test(patch) &&
      !/\*\*\* (?:Update|Delete) File:/.test(patch)
    const json = safeToolEditJsonFromInput('apply_patch', patch ?? input)
    return {
      toolName: createsOnly ? 'Write' : 'Edit',
      ...(toolPaths[0] ? { toolInput: toolPaths[0], toolPaths } : { toolTitle: 'patch' }),
      ...(json ? { toolInputJson: json } : {}),
    }
  }
  if (wireName === 'write_stdin') {
    const sessionId = recordScalar(input, 'session_id')
    return {
      toolExecution: executionInputs([
        {
          kind: 'continuation',
          toolName: 'Bash',
          text: sessionId === undefined ? 'running command' : `command session ${sessionId}`,
        },
      ]),
      toolName: 'Bash',
      toolInput: sessionId === undefined ? 'running command' : `command session ${sessionId}`,
    }
  }
  if (wireName === 'view_image') {
    const path = recordString(input, 'path')
    return {
      toolName: 'Read',
      ...(path ? { toolInput: path, toolPaths: [path] } : { toolTitle: 'image' }),
    }
  }

  return {
    toolName: wireName,
    ...(toolInputPreview(input) ? { toolInput: toolInputPreview(input) } : {}),
  }
}

/**
 * THE IMAGES OF A PROMPT (POD-9064). A `UserMessage` lists each as `{ type: 'local_image', path }`
 * (the file the person attached) or `{ type: 'image', url }`; the older `user_message` event
 * carries `local_images` (paths) and `images` (data URLs). The daemon reads the files.
 */
function codexUserImages(message: Record<string, unknown> | undefined): ImageTags {
  const images = new ImageTags()
  if (!message) return images
  if (Array.isArray(message.content))
    for (const block of message.content) if (isImageBlock(block)) images.image(block)
  if (Array.isArray(message.local_images))
    for (const path of message.local_images)
      if (typeof path === 'string' && path) images.image({ type: 'local_image', path })
  if (Array.isArray(message.images))
    for (const url of message.images)
      if (typeof url === 'string' && url) images.image({ type: 'image', url })
  return images
}

function recordString(input: unknown, key: string): string | undefined {
  if (isRecord(input)) return typeof input[key] === 'string' ? input[key] : undefined
  if (typeof input !== 'string') return undefined
  const value = jsObjectScalar(input, key)
  return typeof value === 'string' ? value : undefined
}

function recordScalar(input: unknown, key: string): string | number | undefined {
  if (isRecord(input)) {
    const value = input[key]
    return typeof value === 'string' || typeof value === 'number' ? value : undefined
  }
  return typeof input === 'string' ? jsObjectScalar(input, key) : undefined
}

/**
 * Read one scalar from the generated JavaScript object literal used by Codex's
 * unified `exec` transport. Current rollouts use `{cmd:"..."}` rather than
 * JSON's `{"cmd":"..."}`, so JSON.parse cannot recover the command even
 * though the shape is otherwise just data.
 *
 * This recognizes only quoted strings and finite numbers. It never evaluates
 * the expression, and ignores matching words inside strings and comments.
 */
function jsObjectScalar(source: string, key: string): string | number | undefined {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const field = new RegExp(`\\b${escapedKey}\\s*:\\s*`, 'g')
  for (const match of source.matchAll(field)) {
    if (match.index === undefined || !isCodePosition(source, match.index)) continue
    const previous = source.slice(0, match.index).trimEnd().at(-1)
    if (previous !== '{' && previous !== ',') continue
    const start = match.index + match[0].length
    if (source[start] === '"' || source[start] === "'") {
      const literal = quotedJsonString(source, start)
      if (literal !== undefined) return literal
      continue
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(start))?.[0]
    if (number !== undefined) {
      const value = Number(number)
      if (Number.isFinite(value)) return value
    }
  }
  return undefined
}

/** Decode a JSON-compatible quoted literal without evaluating code. A
 *  single-quoted one is rewritten to its double-quoted spelling first. */
function quotedJsonString(source: string, start: number): string | undefined {
  const quote = source[start]
  let escaped = false
  for (let i = start + 1; i < source.length; i += 1) {
    const char = source[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char !== quote) continue
    const literal =
      quote === '"' ? source.slice(start, i + 1) : doubleQuoted(source.slice(start + 1, i))
    try {
      const value: unknown = JSON.parse(literal)
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/** `it\'s "x"` (a single-quoted body) → `"it's \"x\""`. Other escapes carry over. */
function doubleQuoted(body: string): string {
  let out = '"'
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]
    if (char === '\\') {
      const next = body[i + 1] ?? ''
      out += next === "'" ? "'" : `\\${next}`
      i += 1
    } else {
      out += char === '"' ? '\\"' : char
    }
  }
  return `${out}"`
}

function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].flatMap((match) =>
    match[1] ? [match[1].trim()] : [],
  )
}

/** Find generated `tools.name(firstArgument)` calls without running the script. */
function wrappedToolCalls(source: string): WrappedToolCall[] {
  const calls: WrappedToolCall[] = []
  const toolCall = /\btools\.([A-Za-z_$][\w$]*)\s*\(/g
  for (const match of source.matchAll(toolCall)) {
    const name = match[1]
    if (!name || match.index === undefined || !isCodePosition(source, match.index)) continue
    const openParen = match.index + match[0].length - 1
    const expression = firstArgument(source, openParen + 1)
    if (expression === undefined) continue
    calls.push({ name, input: parseWrappedExpression(expression, source) })
  }
  return calls
}

/** The command itself can mention `tools.foo(`. Ignore matches inside strings
 *  and comments so those words do not turn one command into a fake workflow. */
function isCodePosition(source: string, target: number): boolean {
  let quote: '"' | "'" | '`' | undefined
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < target; i += 1) {
    const char = source[i]
    const next = source[i + 1]
    if (char === undefined) break
    if (lineComment) {
      if (char === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        i += 1
      }
      continue
    }
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '/' && next === '/') {
      lineComment = true
      i += 1
    } else if (char === '/' && next === '*') {
      blockComment = true
      i += 1
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char
    }
  }
  return quote === undefined && !lineComment && !blockComment
}

/** Read up to the first top-level comma or the call's closing parenthesis. */
function firstArgument(source: string, start: number): string | undefined {
  const stack: string[] = []
  let quote: '"' | "'" | '`' | undefined
  let escaped = false
  for (let i = start; i < source.length; i += 1) {
    const char = source[i]
    if (char === undefined) break
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (char === '(' || char === '{' || char === '[') stack.push(char)
    else if (char === ')' && stack.length === 0) return source.slice(start, i).trim()
    else if (char === ',' && stack.length === 0) return source.slice(start, i).trim()
    else if (char === ')' || char === '}' || char === ']') stack.pop()
  }
  return undefined
}

function parseWrappedExpression(expression: string, source: string): unknown {
  const direct = parseJsonExpression(expression)
  if (direct !== undefined) return direct
  if (!/^[A-Za-z_$][\w$]*$/.test(expression)) return expression

  const escapedName = expression.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const assignment = new RegExp(`\\b(?:const|let|var)\\s+${escapedName}\\s*=\\s*`).exec(source)
  if (!assignment || assignment.index >= source.indexOf(`tools.`)) return expression
  const valueStart = assignment.index + assignment[0].length
  const value = assignedExpression(source, valueStart)
  return value === undefined ? expression : (parseJsonExpression(value) ?? expression)
}

/** Read a generated variable initializer up to its top-level semicolon. */
function assignedExpression(source: string, start: number): string | undefined {
  const stack: string[] = []
  let quote: '"' | "'" | '`' | undefined
  let escaped = false
  for (let i = start; i < source.length; i += 1) {
    const char = source[i]
    if (char === undefined) break
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'" || char === '`') quote = char
    else if (char === '(' || char === '{' || char === '[') stack.push(char)
    else if (char === ')' || char === '}' || char === ']') stack.pop()
    else if (char === ';' && stack.length === 0) return source.slice(start, i).trim()
  }
  return undefined
}

function parseJsonExpression(expression: string): unknown {
  try {
    return JSON.parse(expression)
  } catch {
    return undefined
  }
}

/** The async tool result only acknowledges registration. A later user message
 * carries the answer; pair that onto its call while retaining the exact prompt. */
function questionReplyResults(
  text: string,
  userId: string,
  ts: string | undefined,
): TranscriptItem[] {
  const replies = parseCodexQuestionReplies(text)
  if (!replies) return []
  const calls = new Map<string, typeof replies>()
  for (const reply of replies) {
    const group = calls.get(reply.callId) ?? []
    group.push(reply)
    calls.set(reply.callId, group)
  }
  return [...calls].map(([callId, answers]) => ({
    id: `${userId}:question-reply:${callId}`,
    role: 'tool',
    text: '',
    toolUseId: callId,
    toolResult: JSON.stringify(answers),
    ...(ts ? { ts } : {}),
  }))
}

function toolResultItem(payload: Record<string, unknown>, ts: string | undefined): TranscriptItem {
  const callId = stringField(payload, 'call_id') ?? stringField(payload, 'id')
  return {
    id: callId ? `${callId}:out` : SYNTHESIZED_ITEM_ID_PREFIX,
    role: 'tool',
    ...(ts ? { ts } : {}),
    text: '',
    // Always set toolResult, even when empty — callers rely on the item being present.
    ...codexToolOutput(payload.output),
    ...(callId ? { toolUseId: callId } : {}),
  }
}

function parseArgs(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/**
 * General model/effort observation stays stateless. Context requires the
 * adapter's stateful strategy to classify ordinary/helper/replayed usage;
 * legacy percentages project that same normalized snapshot at delivery.
 */
export function codexRuntime(record: unknown): HarnessRuntimeObservation {
  if (!isRecord(record)) return {}
  const payload = isRecord(record.payload) ? record.payload : undefined
  if (!payload) return {}

  if (record.type === 'turn_context') {
    const model = stringField(payload, 'model')
    const effort = stringField(payload, 'effort') ?? stringField(payload, 'reasoning_effort')
    return {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
  }

  return {}
}

// ---------------------------------------------------------------------------
// Transcript section: file-store grammar + layout (POD-4471), the ONE
// authoritative transcript definition for this harness (spec §4).
// ---------------------------------------------------------------------------

// Codex stores no derivable per-cwd path; resolve the rollout from the resume
// value (state DB, then filename fallback). null/undefined → no chain.
//
// A recorded `pathHint` — the exact rollout path `thread/start` reported —
// short-circuits discovery when the file exists, exactly as the claude and
// grok locators do. Before the first turn the file does not exist yet, so a
// hint naming nothing falls through to the resume lookup, which also finds
// nothing: an empty chain, never an error.
export async function codexChainPaths(input: TranscriptSourceInput): Promise<string[]> {
  if (input.pathHint) {
    try {
      const st = await stat(input.pathHint)
      if (st.isFile()) return [input.pathHint]
    } catch {
      // Not there yet (or unreadable) — fall through to the resume lookup.
    }
  }
  if (!input.resumeValue) return []
  const path = await findCodexRolloutPath({
    resumeValue: input.resumeValue,
    homeDir: input.account.home,
    // The account env's CODEX_HOME is the selector the one Codex root rule
    // reads (POD-6534); absent, the default `<home>/.codex`.
    ...(input.account.env.CODEX_HOME ? { codexHome: input.account.env.CODEX_HOME } : {}),
  })
  return path ? [path] : []
}

export const codexTranscript = supported(
  fileTranscript(codexChainPaths, codexRecordToItems, codexRuntime),
)
