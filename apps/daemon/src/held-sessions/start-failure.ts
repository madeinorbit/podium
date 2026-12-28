/**
 * WHAT A PROGRAM SAID WHEN IT ENDED RIGHT AFTER ITS START (POD-9360).
 *
 * A harness that cannot start (a login its server refuses, a broken setting) prints one line and
 * exits within seconds. The terminal closes with it, so the reason was gone and the session only
 * said that it ended. The daemon reads that line off the session's last screen and reports the end
 * as a failed start, which every client already shows with its reason.
 */

/** An exit this soon after the start is the start's failure, not the end of its work. */
export const START_FAILURE_WINDOW_MS = 30_000
/** Longer text is a screen, not a reason. */
const MAX_TEXT = 600

/** Only an exit code of the program's own (1..127): a higher one is a signal somebody sent. */
export const isOwnFailure = (code: number): boolean => code > 0 && code < 128

/**
 * The reason on a program's last screen: from its last line that names an error to the end, else
 * its last lines. A row filled to the edge continues on the next one.
 */
export function lastWords(rows: readonly string[], cols: number): string | undefined {
  const lines: string[] = []
  let continues = false
  for (const row of rows) {
    const text = row.trimEnd()
    if (continues && text) lines[lines.length - 1] += text
    else if (text.trim()) lines.push(text)
    continues = text.length >= cols
  }
  const named = lines.findLastIndex((line) => /^\W*(\w+ )?(error|fatal|panic)/i.test(line))
  const words = lines
    .slice(named === -1 ? -3 : named)
    .map((line) => line.trim())
    .join('\n')
  return words ? words.slice(0, MAX_TEXT) : undefined
}

/** The failure a person reads. */
export const startFailureText = (code: number, words: string | undefined): string =>
  words ?? `it ended with code ${code} right after its start and said nothing`
