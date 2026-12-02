import { claudeCodeDescriptor } from './adapters/claude-code/descriptor.js'

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control chars is the point
const CONTROL = /[\x00-\x1f\x7f]/

/**
 * Known leading frames emitted with a real terminal title. A closed set matters
 * here because titles may legitimately begin with symbols such as `●` or `○`.
 * Braille stays out of the set because `isTransientTitle` rejects a title that
 * contains it, allowing the prompt-derived fallback to win.
 */
const SPINNER_FRAMES = '◐◑◒◓▁▂▃▄▅▆▇█✲✳✴✶✷✸✹✺'
const LEADING_SPINNER = new RegExp(`^[${SPINNER_FRAMES}]+[\\s\\u00a0]+(?=\\S)`, 'u')

/** The title without its spinner frame; unchanged when there is not one. */
export function stripSpinnerFrame(title: string): string {
  return title.replace(LEADING_SPINNER, '')
}

export function isTransientTitle(title: string): boolean {
  const t = title.trim()
  if (t.length === 0) return true
  if (CONTROL.test(title)) return true
  if (/^[\p{P}\p{S}\s]+$/u.test(t)) return true
  if (/[⠀-⣿]/.test(t)) return true
  return false
}

/** The generic placeholder Claude Code shows before it generates a real title.
 *  We treat it as low-priority: a first-prompt title beats it, and it must never
 *  overwrite a real title the agent later sets. Read off the adapter's
 *  descriptor label (POD-4737 D3) — never a second copy of the name. Stays
 *  Claude-scoped on purpose: other harnesses' boot titles have their own
 *  shapes, and folding them in here would drop real titles. */
export function isGenericClaudeTitle(title: string): boolean {
  return title.trim() === claudeCodeDescriptor.label
}

/** Claude Code records a first turn that was a slash command (`/model`, `/effort`)
 *  as a pseudo-XML wrapper in the transcript — `<command-name>/model</command-name>`,
 *  `<command-message>…`, `<local-command-stdout>…` — rather than as prose the user
 *  typed. Titling a session from that wrapper produces the literal
 *  "<command-name>/model</command-name>" as the session name, and because the
 *  first-prompt fallback also LOCKS the title, it sticks for the life of the
 *  session. Such a turn is not a prompt and can never be a title: skip it and wait
 *  for the first real one. Same rule the discovery providers already apply when
 *  parsing transcripts from disk (adapters/claude-code/discovery.ts). */
export function isCommandWrapperText(text: string): boolean {
  return text.trim().startsWith('<')
}

/**
 * THE STABLE TITLE OF ONE TITLE A TERMINAL SET, OR NOTHING (POD-7671). The stateless filters, in
 * the one order both sides run them: the daemon before it reports a title, the server again on
 * what arrives (it does not trust the daemon). Undefined means the title is not one to keep:
 * - command-wrapper text (a slash command's transcript wrapper);
 * - an `osc` title of a harness whose manifest says `oscTitle: false` (its title sequence is
 *   not a title, e.g. codex's cwd with a spinner);
 * - a transient title, once its spinner frame is stripped (empty, control characters, only
 *   punctuation or symbols, a braille spinner).
 * Otherwise the title without its spinner frame. Which title wins over which (a generic Claude
 * title against a specific one) needs the session's current title and is the server's.
 */
export function stableSessionTitle(
  title: string,
  seen: { readonly source: 'osc' | 'native'; readonly oscTitle?: boolean | undefined },
): string | undefined {
  if (isCommandWrapperText(title)) return undefined
  if (seen.source === 'osc' && seen.oscTitle === false) return undefined
  const stable = stripSpinnerFrame(title)
  return isTransientTitle(stable) ? undefined : stable
}
