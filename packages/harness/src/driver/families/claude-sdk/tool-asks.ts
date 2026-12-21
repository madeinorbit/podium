/**
 * TWO TOOL ASKS THE STREAM ENGINE ANSWERS ITSELF (POD-9028).
 *
 * Claude's `--permission-prompt-tool stdio` routes two built-in tools through
 * `can_use_tool` even in auto mode, and neither is a yes/no question for a
 * person:
 *
 * - `AskUserQuestion` IS the question. Allowing it with its own input gives the
 *   model "The user did not answer the questions"; the answers travel in the
 *   allow reply as `updatedInput.answers`, keyed by question text, a
 *   multi-select's labels joined by ", " (measured, 2.1.351). So the ask opens
 *   as a question card and the person's picks become that reply.
 * - `EnterWorktree` with a model-supplied path outside `.claude/worktrees/` is a
 *   safety check auto mode and allow rules cannot clear (measured, 2.1.348 and
 *   2.1.351). Podium's issue worktrees live in `.worktrees/`, so a move into a
 *   worktree of the session's own repository is allowed; the daemon answers
 *   that question (`isSessionWorktree`), since a harness does not run git.
 *   Any other path still asks the person.
 */

import type { QuestionPrompt } from '../../host.js'

/** The reply the stream client writes for one `can_use_tool` ask. */
export type ClaudeToolAskReply =
  | { decision: 'allow-once'; updatedInput: Record<string, unknown> }
  | { decision: 'deny'; feedback: string }

/**
 * The card for an `AskUserQuestion` input, in the shape the chat's own
 * AskUserQuestion card matches against the tool call: the CLI's
 * preview-layout predicate, and the synthetic Other row one past the last
 * option except under that layout. Null when the input carries no question.
 */
export function askUserQuestionPrompts(input: unknown): QuestionPrompt[] | null {
  const raw = isRecord(input) ? input.questions : undefined
  if (!Array.isArray(raw) || raw.length === 0) return null
  const prompts: QuestionPrompt[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.question !== 'string') return null
    const options = (Array.isArray(entry.options) ? entry.options : [])
      .filter(isRecord)
      .filter((option) => typeof option.label === 'string')
      .map((option) => ({
        label: option.label as string,
        ...(typeof option.description === 'string' && option.description
          ? { description: option.description }
          : {}),
        ...(typeof option.preview === 'string' && option.preview
          ? { preview: option.preview }
          : {}),
      }))
    const multiSelect = entry.multiSelect === true
    const previewLayout = !multiSelect && options.some((option) => option.preview !== undefined)
    prompts.push({
      question: entry.question,
      ...(typeof entry.header === 'string' && entry.header ? { header: entry.header } : {}),
      multiSelect,
      ...(!previewLayout && options.length > 0 ? { otherIndex: options.length + 1 } : {}),
      previewLayout,
      options,
    })
  }
  return prompts
}

/**
 * The allow reply that answers an `AskUserQuestion`, from a question answer:
 * the typed `{kind:'question', selections}` (1-based option indices, free text
 * on the Other row) or the corpus shorthand `{index}` (0-based) / `{skip}`.
 * A skip is a deny the model reads; a question left without an answer throws,
 * so the card stays open rather than sending half an answer.
 */
export function askUserQuestionReply(
  input: unknown,
  prompts: readonly QuestionPrompt[],
  answer: unknown,
): ClaudeToolAskReply {
  const raw = isRecord(answer) ? answer : {}
  if (raw.skip === true) {
    return { decision: 'deny', feedback: 'The user chose not to answer these questions.' }
  }
  const selections: readonly unknown[] = Array.isArray(raw.selections)
    ? raw.selections
    : typeof raw.index === 'number'
      ? prompts.map(() => ({ optionIndices: [(raw.index as number) + 1] }))
      : []
  const answers: Record<string, string> = {}
  prompts.forEach((prompt, index) => {
    const selection = selections[index]
    const picked = isRecord(selection) ? selection : {}
    const labels = (Array.isArray(picked.optionIndices) ? picked.optionIndices : [])
      .filter((n): n is number => typeof n === 'number' && n >= 1 && n <= prompt.options.length)
      .map((n) => prompt.options[n - 1]?.label ?? '')
      .filter((label) => label !== '')
    const text = typeof picked.text === 'string' ? picked.text.trim() : ''
    if (text) labels.push(text)
    if (labels.length === 0) throw new Error(`no answer for "${prompt.question}"`)
    answers[prompt.question] = labels.join(', ')
  })
  return {
    decision: 'allow-once',
    updatedInput: { ...(isRecord(input) ? input : {}), answers },
  }
}

/** The `path` an `EnterWorktree` call names, when it names one. */
export function enterWorktreePath(input: unknown): string | undefined {
  const path = isRecord(input) ? input.path : undefined
  return typeof path === 'string' && path.trim() ? path : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
