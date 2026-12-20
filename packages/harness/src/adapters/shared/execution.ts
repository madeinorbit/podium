import {
  type FullOutputCarrier,
  type FullOutputSource,
  needsOutputBody,
  previewHead,
  previewTail,
  type TranscriptExecutionInput,
  type TranscriptItem,
  type TranscriptToolExecution,
} from '@podium/model'

/** Bounds apply to retained content, never to an inferred execution outcome. */
export const EXECUTION_INPUT_LIMIT = 24_000
const INPUT_COUNT_LIMIT = 64

type InputSource = Omit<TranscriptExecutionInput, 'capture'> & {
  capture?: TranscriptExecutionInput['capture']
}

/** Called only after a driver has identified its native input vocabulary. */
export function executionInputs(inputs: readonly InputSource[]): TranscriptToolExecution {
  let remaining = EXECUTION_INPUT_LIMIT
  const retained: TranscriptExecutionInput[] = []
  for (const input of inputs.slice(0, INPUT_COUNT_LIMIT)) {
    const toolName = input.toolName.slice(0, 128)
    if (remaining < toolName.length || remaining === 0) break
    remaining -= toolName.length
    const description = input.description?.slice(0, Math.min(1_000, remaining))
    remaining -= description?.length ?? 0
    const text = input.text.slice(0, remaining)
    remaining -= text.length
    retained.push({
      kind: input.kind,
      toolName,
      text,
      ...(description ? { description } : {}),
      capture:
        text.length < input.text.length || input.capture === 'truncated'
          ? 'truncated'
          : (input.capture ?? 'complete'),
    })
  }
  const kind =
    inputs.length > 0 && inputs.every((input) => input.kind === 'command')
      ? 'commands'
      : inputs.length === 1 && inputs[0]?.kind === 'continuation'
        ? 'continuation'
        : 'actions'
  return {
    kind,
    inputs: retained,
    ...(retained.length < inputs.length ? { omittedInputs: inputs.length - retained.length } : {}),
  }
}

export function commandExecution(command: string, description?: string): TranscriptToolExecution {
  return executionInputs([
    { kind: 'command', toolName: 'Bash', text: command, ...(description ? { description } : {}) },
  ])
}

interface OutputFacts {
  status?: TranscriptToolExecution['status']
  exitCode?: number
  durationMs?: number
  truncated?: boolean
  note?: string
  /** The whole output is in a side file the harness wrote; `text` is the part the record holds
   * (POD-9059). */
  file?: { path: string; bytes?: number; tempTail?: string }
  mediaType?: string
}

/** The caller supplies native output, without trimming it or guessing whether
 * arbitrary JSON printed by a command is a transport envelope.
 *
 * LONG OUTPUT (POD-9059). An output of at most 4 kB is kept whole in `toolResult`. A longer one
 * keeps its first lines there and its last lines in `output.tail`, and the item says where the
 * whole text is (`fullOutput`): the daemon stores it as the item's body and drops `fullOutput`
 * before the item leaves the machine. Until then the capture says `truncated`, which is also
 * what a reader without the daemon (the api and worker roles) keeps. An output the harness put
 * in a side file (`facts.file`) has only the record's part here; the daemon reads the file for
 * the preview and the body. */
export function executionOutput(
  text: string | undefined,
  facts: OutputFacts = {},
): Pick<TranscriptItem, 'toolResult' | 'toolExecution'> & FullOutputCarrier {
  const long = text !== undefined && needsOutputBody(text)
  const exitCode =
    typeof facts.exitCode === 'number' && Number.isSafeInteger(facts.exitCode)
      ? facts.exitCode
      : undefined
  const durationMs =
    typeof facts.durationMs === 'number' &&
    Number.isFinite(facts.durationMs) &&
    facts.durationMs >= 0
      ? facts.durationMs
      : undefined
  const shared = {
    ...(facts.mediaType ? { mediaType: facts.mediaType } : {}),
    ...(facts.truncated ? { truncated: true } : {}),
  }
  const fullOutput: FullOutputSource | undefined = facts.file
    ? {
        file: facts.file.path,
        ...(facts.file.bytes !== undefined ? { bytes: facts.file.bytes } : {}),
        ...(facts.file.tempTail !== undefined ? { tempTail: facts.file.tempTail } : {}),
        ...shared,
      }
    : long
      ? { text, ...shared }
      : undefined
  return {
    // Even a non-text result remains a result, so it pairs with its real owner.
    toolResult: long ? previewHead(text) : (text ?? ''),
    toolExecution: {
      ...(facts.status || exitCode !== undefined
        ? {
            status: facts.status ?? (exitCode === 0 ? ('completed' as const) : ('failed' as const)),
          }
        : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      output: {
        capture:
          text === undefined && !facts.file
            ? 'unavailable'
            : long || facts.file || facts.truncated
              ? 'truncated'
              : 'complete',
        ...(facts.note ? { note: facts.note.slice(0, 1_000) } : {}),
        // Keep the last lines when the record includes the end of a temporary log.
        ...(long && (!facts.file || facts.file.tempTail !== undefined)
          ? { tail: previewTail(text) }
          : {}),
      },
    },
    ...(fullOutput ? { fullOutput } : {}),
  }
}

/** Only native text content is retained. Missing or media-only content is not
 * evidence that a command printed nothing; an explicit empty array is. */
export function executionText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    if (content.length === 0) return ''
    const texts = content.map(executionText).filter((text): text is string => text !== undefined)
    return texts.length ? texts.join('\n') : undefined
  }
  if (!content || typeof content !== 'object') return undefined
  const part = content as Record<string, unknown>
  if (typeof part.text === 'string') return part.text
  if (part.content !== undefined) return executionText(part.content)
  return undefined
}
