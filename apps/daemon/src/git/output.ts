/**
 * GIT OUTPUT KEPT IN A RESULT (POD-8176; machine commands rule 7). A result is at most 64 KB, and
 * a git step may print up to 1 MiB: every git kind keeps the LAST 32 KB of an output (where git
 * puts its error) and says `truncated: true` when it cut. One helper, used by every git kind.
 */

/** The most bytes of git output a result keeps. */
export const GIT_OUTPUT_KEEP_BYTES = 32 * 1024

export interface KeptGitOutput {
  readonly output: string
  readonly truncated?: true
}

/** The last `keepBytes` bytes of `text` (UTF-8), never starting inside a character. */
export function cutGitOutput(text: string, keepBytes = GIT_OUTPUT_KEEP_BYTES): KeptGitOutput {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= keepBytes) return { output: text }
  let start = bytes.length - keepBytes
  // Skip continuation bytes (10xxxxxx) so the kept text opens on a whole character.
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1
  return { output: bytes.subarray(start).toString('utf8'), truncated: true }
}
