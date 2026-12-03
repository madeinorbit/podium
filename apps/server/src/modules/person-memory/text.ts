/**
 * THE TEXT OF A FACT (POD-7745, person memory design §5.1, §8.2, §8.5).
 *
 * A fact is one self-contained sentence of at most about 300 characters. Two
 * writes are the same fact when their text is the same after folding case,
 * spaces and punctuation ({@link normalizeMemoryText}). Text that looks like a
 * credential is refused ({@link looksLikeCredential}): secrets belong in the
 * credential vault, never in memory.
 */

/** The dedup key: case, punctuation and runs of spaces folded away (§8.2). */
export function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The text as stored: one line, its outer spaces trimmed. */
export const cleanMemoryText = (text: string): string =>
  text.replaceAll(String.fromCharCode(0), '').replace(/\s+/g, ' ').trim()

/** Shapes a credential has: tokens with a known prefix, keys, a password given in the text. */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // Tokens with a known shape (API keys, personal access tokens, chat tokens, cloud keys).
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,})\b/,
  // A JSON web token.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  // A private key block.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // A password, secret, token or key given with its value: `password: hunter2`, `api key = …`.
  /\b(?:password|passwd|passphrase|secret|api[ _-]?key|access[ _-]?token|auth[ _-]?token|token|pin code)\b\s*(?:is\s*)?[:=]\s*\S{4,}/i,
  // A URL with a password in it.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
]

/** A long opaque string with letters and digits mixed: hex, base64 and the like. */
const OPAQUE = /[A-Za-z0-9+/_=-]{32,}/g

/** Whether `text` looks like it carries a credential (§8.5). */
export function looksLikeCredential(text: string): boolean {
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) return true
  for (const match of text.matchAll(OPAQUE)) {
    if (/\d/.test(match[0]) && /[A-Za-z]/.test(match[0])) return true
  }
  return false
}

/** Words too common to make two facts look alike. */
const COMMON = new Set(
  (
    'a an and are as at be but by for from has have he her his i in is it its me my of on or ' +
    'our she so that the their them they this to us was we were will with you your'
  ).split(' '),
)

/** The words of a fact that say something: what a close-match search looks for. */
export function distinctiveWords(text: string): string[] {
  return [
    ...new Set(
      normalizeMemoryText(text)
        .split(' ')
        .filter((word) => word.length >= 3 && !COMMON.has(word)),
    ),
  ]
}
