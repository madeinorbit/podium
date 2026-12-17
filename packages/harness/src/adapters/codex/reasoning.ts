import { isRecord } from '../shared/json-util.js'

/**
 * THE TEXT OF ONE CODEX REASONING ITEM (POD-9052), shared by the rollout reader
 * and the app-server live map so both keep the same words.
 *
 * The summary is shown when Codex recorded one, else the raw content. With
 * neither, only `encrypted_content` remains, which is never read here, so the
 * item has no text and is `redacted`. Parts are plain strings (app-server) or
 * `{type, text}` objects (rollout).
 */
export function codexReasoningText(
  summary: unknown,
  content: unknown,
): { text: string; visibility: 'full' | 'summary' | 'redacted' } {
  const join = (parts: unknown): string =>
    (Array.isArray(parts) ? parts : [])
      .map((part) =>
        typeof part === 'string'
          ? part
          : isRecord(part) && typeof part.text === 'string'
            ? part.text
            : '',
      )
      .map((part) => part.trim())
      .filter(Boolean)
      .join('\n\n')
  const summaryText = join(summary)
  if (summaryText) return { text: summaryText, visibility: 'summary' }
  const contentText = join(content)
  if (contentText) return { text: contentText, visibility: 'full' }
  return { text: '', visibility: 'redacted' }
}
