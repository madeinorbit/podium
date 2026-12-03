/**
 * MESSAGE CONTEXT: text the server puts in front of one message when it types it
 * to an agent (POD-7777). The person did not write it, so every conversation
 * view folds it away, and the only way a transcript reader can tell it from the
 * person's words is the two fixed lines around it.
 *
 * Defined once, here, because the server writes the block and every client app
 * reads it back out of the agent's own transcript: a marker spelled twice is a
 * fold that silently stops working the day one copy changes.
 *
 * Typed text with context is exactly:
 *
 *     [PODIUM CONTEXT]
 *     <context>
 *     [/PODIUM CONTEXT]
 *
 *     <what would be typed without context>
 *
 * A context that contains either marker line is refused before it is stored, so
 * a block can be neither forged nor cut short by its own content.
 */

/** The first line of a context block. */
export const MESSAGE_CONTEXT_OPEN = '[PODIUM CONTEXT]'
/** The last line of a context block. */
export const MESSAGE_CONTEXT_CLOSE = '[/PODIUM CONTEXT]'

const LINE_BREAK = /\r?\n/

/** Whether any line of `text` is a marker line (surrounding blanks ignored). */
export function containsMessageContextMarker(text: string): boolean {
  return text.split(LINE_BREAK).some((line) => {
    const trimmed = line.trim()
    return trimmed === MESSAGE_CONTEXT_OPEN || trimmed === MESSAGE_CONTEXT_CLOSE
  })
}

/** The text typed for a message with `context`: the block, a blank line, then `typed`. */
export function wrapWithMessageContext(context: string, typed: string): string {
  return `${MESSAGE_CONTEXT_OPEN}\n${context}\n${MESSAGE_CONTEXT_CLOSE}\n\n${typed}`
}

export interface SplitMessageContext {
  /** The text between the markers. */
  readonly context: string
  /** What follows the block: the person's message (or a mail envelope). */
  readonly body: string
}

/**
 * A transcript user item's text, read back into its context block and its body.
 * Null when the text does not open with a block, or the block never closes.
 * Line endings and the blank line after the block are tolerated the way a
 * harness may record them (CRLF, a trimmed or doubled blank line).
 */
export function splitMessageContext(text: string): SplitMessageContext | null {
  const start = text.search(/\S/)
  if (start < 0 || !text.startsWith(MESSAGE_CONTEXT_OPEN, start)) return null
  const lines = text.slice(start + MESSAGE_CONTEXT_OPEN.length).split(LINE_BREAK)
  // `[PODIUM CONTEXT]something` on one line is not a block.
  if (lines.length < 2 || lines[0]?.trim() !== '') return null
  // lines[0] is what followed the marker on its own line (blank).
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() !== MESSAGE_CONTEXT_CLOSE) continue
    const context = lines.slice(1, i).join('\n')
    const body = lines
      .slice(i + 1)
      .join('\n')
      .replace(/^\s*\n/, '')
    return { context, body }
  }
  return null
}
