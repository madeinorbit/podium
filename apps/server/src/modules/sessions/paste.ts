/**
 * THE PASTE BOUNDARY, SERVER SIDE (POD-2708).
 *
 * The authoritative statement of this boundary — what `send()` promises about
 * arbitrary bytes, why the promise cannot vary by origin, and why removing the
 * ESC character class is a proof rather than a pattern match — lives with the
 * driver, in `packages/harness/src/driver/families/terminal/paste.ts`. Read it
 * there; this file is deliberately the same rule and not a second opinion.
 *
 * WHAT IS LEFT ON THIS SIDE. The server builds no envelope any more: an agent's turn is typed by
 * its driver, and a shell's by its machine's `session.deliver` with the driver's builder
 * (POD-8383). What stays is the shared sanitize rule (`sanitizeForInjection`, borrowed by the
 * message renderer), so a body is shown as it will be typed.
 *
 * ANOTHER BUILDER EXISTS AND IS NOT COVERED: the shared composer vocabulary (`packages/harness/src/adapters/shared/composer.ts`) exports the two
 * markers publicly and wraps text in them without a strip. It ships dark, so it
 * is not the live hole this closes, but it is the copy the next person reaches
 * for — filed as POD-2733 rather than fixed here.
 *
 * THE CLASS IS THE RENDERER'S CLASS, which is now stated HERE and borrowed there
 * rather than the other way round. `sanitizeBody` in `../messages/render.ts` is
 * the same function under its display-facing name; it keeps its call site, but it
 * has stopped being the place the rule is defined, because a rule defined in a
 * rendering layer is a rule every non-rendering caller can miss.
 */

/** C0 minus TAB and LF, DEL, and the C1 block — everything a CLI's key parser
 *  would read as control rather than content. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/g

/** Caller text in, content-only text out. Idempotent, so applying it at both the
 *  renderer and the injection point yields the same bytes as applying it once. */
export function sanitizeForInjection(text: string): string {
  return text.replace(CONTROL_CHARACTERS, '')
}
