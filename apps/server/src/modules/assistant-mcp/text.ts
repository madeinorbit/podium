/**
 * Text an assistant reads, kept on one line. An issue title, a branch or a path may hold a line
 * break; shown bare, it could start a line of its own that the assistant takes for ours.
 */

/** A control, a line or paragraph separator, or a character that reorders what follows. */
const isLineBreaking = (code: number): boolean =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0x2028 ||
  code === 0x2029 ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069)

/** `text` with each such character as a visible `\uXXXX` escape. */
export function oneLine(text: string): string {
  let out = ''
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    out += isLineBreaking(code) ? `\\u${code.toString(16).padStart(4, '0')}` : char
  }
  return out
}
