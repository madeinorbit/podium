import { isAbsoluteMachinePath, machinePathBasename, type TranscriptItem } from '@podium/model'
import { fileTranscript, supported, type TranscriptSourceInput } from '../../manifest.js'
import { locatePiSessionFile } from '../../pi/paths.js'
import type { HarnessRuntimeObservation } from '../../transcript-types.js'
import { SYNTHESIZED_ITEM_ID_PREFIX } from '../../transcript-types.js'
import { toolInputPreview } from '../claude-code/transcript.js'
import { commandExecution, executionOutput, executionText } from '../shared/execution.js'
import { ImageTags } from '../shared/images.js'
import { contentToText, isRecord, stringField } from '../shared/json-util.js'
import { safeToolEditJsonFromInput } from '../shared/tool-edit.js'

/**
 * Normalize one Pi session JSONL entry into Podium chat items.
 *
 * Pi's file is a TREE of entries (`id`/`parentId`), but Podium's chat view reads
 * it as the append order — the active leaf path in every session Podium itself
 * drives (no in-file forks). Entry shapes (pi 0.84.4, `session-format.md`):
 *
 *   {type:'session', …}                          header — not an item
 *   {type:'message', id, parentId, timestamp, message:{role, content, …}}
 *   {type:'model_change' | 'thinking_level_change' | 'session_info' | …}
 *
 * `message.role` ∈ user | assistant | toolResult | bashExecution | custom |
 * branchSummary | compactionSummary. Assistant content parts are `text`,
 * `thinking` (a thinking item, POD-9052) and `toolCall` ({id, name, arguments}).
 */
export function piRecordToItems(record: unknown): TranscriptItem[] {
  if (!isRecord(record)) return []
  if (stringField(record, 'type') !== 'message') return []
  const message = isRecord(record.message) ? record.message : undefined
  if (!message) return []
  const entryId = stringField(record, 'id')
  const ts = stringField(record, 'timestamp') ?? epochIso(message.timestamp)
  const role = stringField(message, 'role')

  switch (role) {
    case 'user':
      return textItem(entryId ?? SYNTHESIZED_ITEM_ID_PREFIX, 'user', message.content, ts)
    case 'assistant':
      return assistantItems(entryId, message, ts)
    case 'toolResult': {
      const item = toolResultItem(entryId, message, ts)
      return item ? [item] : []
    }
    case 'bashExecution': {
      const command = stringField(message, 'command')
      if (!command) return []
      const output = typeof message.output === 'string' ? message.output : undefined
      const id = entryId ?? SYNTHESIZED_ITEM_ID_PREFIX
      return [
        {
          id,
          role: 'tool',
          text: '',
          toolName: 'bash',
          toolInput: command,
          toolExecution: commandExecution(command),
          ...(entryId ? { toolUseId: entryId } : {}),
          ...(ts ? { ts } : {}),
        },
        {
          id: `${id}:result`,
          role: 'tool',
          text: '',
          ...executionOutput(output, {
            ...(typeof message.exitCode === 'number' ? { exitCode: message.exitCode } : {}),
            ...(message.cancelled === true ? { status: 'interrupted' as const } : {}),
            ...(message.truncated === true ? shellLog('bash', message.fullOutputPath, output) : {}),
          }),
          ...(entryId ? { toolUseId: entryId } : {}),
          ...(ts ? { ts } : {}),
        },
      ]
    }
    case 'custom': {
      // Extension-private state; only entries the extension flagged for display
      // are conversation, and they render as system lines.
      if (message.display !== true) return []
      const text = contentToText(message.content).trim()
      return text
        ? [
            {
              id: entryId ?? SYNTHESIZED_ITEM_ID_PREFIX,
              role: 'system',
              text,
              ...(ts ? { ts } : {}),
            },
          ]
        : []
    }
    case 'compactionSummary':
    case 'branchSummary': {
      const summary = stringField(message, 'summary')
      return summary
        ? [
            {
              id: entryId ?? SYNTHESIZED_ITEM_ID_PREFIX,
              role: 'system',
              text: summary,
              systemKind: 'recap',
              ...(ts ? { ts } : {}),
            },
          ]
        : []
    }
    default:
      return []
  }
}

/** Pi: the model rides `model_change` entries and every assistant message; the
 *  thinking level (Podium's effort) rides `thinking_level_change`. */
export function piRuntime(record: unknown): HarnessRuntimeObservation {
  if (!isRecord(record)) return {}
  const type = stringField(record, 'type')
  if (type === 'model_change') {
    const provider = stringField(record, 'provider')
    const modelId = stringField(record, 'modelId')
    if (!modelId) return {}
    return { model: provider ? `${provider}/${modelId}` : modelId }
  }
  if (type === 'thinking_level_change') {
    const level = stringField(record, 'thinkingLevel')
    return level ? { effort: level } : {}
  }
  if (type === 'message') {
    const message = isRecord(record.message) ? record.message : undefined
    if (!message || stringField(message, 'role') !== 'assistant') return {}
    const provider = stringField(message, 'provider')
    const model = stringField(message, 'model')
    if (!model) return {}
    return { model: provider ? `${provider}/${model}` : model }
  }
  return {}
}

function assistantItems(
  entryId: string | undefined,
  message: Record<string, unknown>,
  ts: string | undefined,
): TranscriptItem[] {
  const parts = Array.isArray(message.content) ? message.content : [message.content]
  const texts: string[] = []
  const thoughts: TranscriptItem[] = []
  const tools: TranscriptItem[] = []
  for (const [sub, part] of parts.entries()) {
    if (typeof part === 'string') {
      texts.push(part)
      continue
    }
    if (!isRecord(part)) continue
    const kind = stringField(part, 'type')
    if (kind === 'text') {
      const text = stringField(part, 'text')
      if (text) texts.push(text)
    } else if (kind === 'toolCall') {
      const toolName = stringField(part, 'name')
      if (!toolName) continue
      const toolUseId = stringField(part, 'id')
      const input = part.arguments
      const toolInputJson = safeToolEditJsonFromInput(toolName, input)
      const command =
        toolName === 'bash' && isRecord(input) && typeof input.command === 'string'
          ? input.command
          : undefined
      tools.push({
        id: toolUseId ?? (entryId ? `${entryId}:tool:${sub}` : SYNTHESIZED_ITEM_ID_PREFIX),
        role: 'tool',
        text: '',
        toolName,
        toolInput: toolInputPreview(input),
        ...(command !== undefined ? { toolExecution: commandExecution(command) } : {}),
        ...(entryId ? { toolBatch: { id: entryId, kind: 'message' as const } } : {}),
        ...(toolInputJson ? { toolInputJson } : {}),
        ...(toolUseId ? { toolUseId } : {}),
        ...(ts ? { ts } : {}),
      })
    } else if (kind === 'thinking') {
      // `thinkingSignature` (a signature, an encrypted item or a field name)
      // is never copied (POD-9052).
      const text = part.redacted === true ? '' : (stringField(part, 'thinking')?.trim() ?? '')
      thoughts.push({
        id: entryId ? `${entryId}:thinking:${sub}` : SYNTHESIZED_ITEM_ID_PREFIX,
        role: 'thinking',
        text,
        thinking: { visibility: text ? piThinkingVisibility(message) : 'redacted' },
        ...(ts ? { ts } : {}),
      })
    }
  }
  const text = texts.join('\n').trim()
  const stopReason = stringField(message, 'stopReason')
  const errorMessage = stringField(message, 'errorMessage')
  const items: TranscriptItem[] = [...thoughts]
  if (text || (stopReason === 'error' && errorMessage)) {
    items.push({
      id: entryId ?? SYNTHESIZED_ITEM_ID_PREFIX,
      role: 'assistant',
      text: text || `Error: ${errorMessage}`,
      // 'stop' ends the turn; 'toolUse' is intermediate narration. 'length' and
      // 'error' end it too, but not with a user-facing answer.
      ...(stopReason === 'stop' && text ? { answer: true } : {}),
      ...(ts ? { ts } : {}),
    })
  }
  items.push(...tools)
  return items
}

/**
 * Whether Pi's provider returned the model's reasoning or a summary of it
 * (POD-9052). Pi records the API it spoke on every assistant message. Claude 4+
 * (Anthropic), OpenAI's Responses API and Gemini return summaries; the chat
 * completions APIs that carry `reasoning_content` (DeepSeek, Qwen, …) return
 * the reasoning itself.
 */
function piThinkingVisibility(message: Record<string, unknown>): 'full' | 'summary' {
  const api = stringField(message, 'api') ?? ''
  return api.startsWith('anthropic') || api.includes('responses') || api.startsWith('google')
    ? 'summary'
    : 'full'
}

/** Pi 1.5 writes private logs in the OS temp directory (utils/output-files.js).
 * A shell tool puts its path in details, an interactive bashExecution on the message.
 * Only the daemon checks the directory and matches the file to the recorded tail. */
function shellLog(tool: string, path: unknown, tail: string | undefined, bytes?: unknown) {
  if (
    !tail ||
    typeof path !== 'string' ||
    !isAbsoluteMachinePath(path) ||
    /^pi-(bash|powershell)-[0-9a-f]{16}\.log$/.exec(machinePathBasename(path))?.[1] !== tool
  ) {
    return { truncated: true }
  }
  return {
    file: {
      path,
      tempTail: tail,
      ...(typeof bytes === 'number' && Number.isSafeInteger(bytes) ? { bytes } : {}),
    },
  }
}

function toolResultItem(
  entryId: string | undefined,
  message: Record<string, unknown>,
  ts: string | undefined,
): TranscriptItem | undefined {
  const toolUseId = stringField(message, 'toolCallId')
  const tool = stringField(message, 'toolName') ?? ''
  const details =
    (tool === 'bash' || tool === 'powershell') && isRecord(message.details)
      ? message.details
      : undefined
  const truncation =
    isRecord(details?.truncation) && details.truncation.truncated === true
      ? details.truncation
      : undefined
  // The text part appends a local path and sometimes an exit message. The truncation
  // record holds the actual last lines of output, without those annotations.
  const tail = truncation && stringField(truncation, 'content')
  const resultText = tail ?? executionText(message.content)
  const isError = message.isError === true
  return {
    id: entryId ?? (toolUseId ? `${toolUseId}:out` : SYNTHESIZED_ITEM_ID_PREFIX),
    role: 'tool',
    text: '',
    ...executionOutput(resultText, {
      ...(truncation ? shellLog(tool, details?.fullOutputPath, tail, truncation.totalBytes) : {}),
      ...(typeof message.isError === 'boolean'
        ? { status: isError ? ('failed' as const) : ('completed' as const) }
        : {}),
    }),
    ...imageTags(message.content).carrier(),
    ...(toolUseId ? { toolUseId } : {}),
    ...(ts ? { ts } : {}),
  }
}

function textItem(
  id: string,
  role: 'user' | 'assistant',
  content: unknown,
  ts: string | undefined,
): TranscriptItem[] {
  const text = contentToText(content).trim()
  const images = imageTags(content)
  if (!text && images.tags.length === 0) return []
  return [{ id, role, text, ...images.carrier(), ...(ts ? { ts } : {}) }]
}

/** Pi's image parts hold the bytes (`{ type: 'image', data, mimeType }`): the daemon stores
 * them (POD-9064). */
function imageTags(content: unknown): ImageTags {
  const images = new ImageTags()
  if (!Array.isArray(content)) return images
  for (const part of content)
    if (isRecord(part) && stringField(part, 'type') === 'image') images.image(part)
  return images
}

function epochIso(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

// ---------------------------------------------------------------------------
// Transcript section: file-store grammar + layout (POD-4471), the ONE
// authoritative transcript definition for this harness (spec §4).
// ---------------------------------------------------------------------------

export async function piChainPaths(input: TranscriptSourceInput): Promise<string[]> {
  if (!input.resumeValue) return []
  const path = await locatePiSessionFile({
    cwd: input.cwd,
    sessionId: input.resumeValue,
    ...(input.pathHint !== undefined ? { pathHint: input.pathHint } : {}),
    homeDir: input.account.home,
    env: input.account.env,
  })
  return path ? [path] : []
}

export const piTranscript = supported(fileTranscript(piChainPaths, piRecordToItems, piRuntime))
