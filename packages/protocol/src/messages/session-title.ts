/**
 * A SESSION'S TERMINAL TITLE, AS A MACHINE REPORT (POD-7671; ADR 15 D6).
 *
 * The daemon sees every title a session's terminal sets: the PTY's title sequence (source `osc`)
 * and the harness observer's own reading (source `native`). A harness that animates its title
 * sets a new one per spinner frame for as long as it works. The daemon filters each title before
 * it leaves the machine (`stableSessionTitle` in `@podium/harness/metadata`) and sets the
 * session's current value of the `sessionTitle` kind (`machine-reports.ts`): an unchanged stable
 * title stores nothing and sends nothing; a title set while the link is down waits, and only the
 * newest one of a session is sent after the reconnect.
 *
 * A title is at most {@link SESSION_TITLE_MAX_CHARS} characters. The daemon cuts a longer one
 * ({@link cutSessionTitle}); the server refuses a body over the limit as `invalid`.
 */
import { SessionIdField } from '@podium/model'
import { z } from 'zod'

/** The longest title, in UTF-16 code units (a JavaScript string's length). */
export const SESSION_TITLE_MAX_CHARS = 256
/** The largest body of the kind, in bytes of its JSON text: a full title, its session and source. */
export const SESSION_TITLE_REPORT_MAX_BYTES = 2 * 1024

/** Where the title was seen: the terminal's title sequence, or the harness observer. */
export const SessionTitleSource = z.enum(['osc', 'native'])
export type SessionTitleSource = z.infer<typeof SessionTitleSource>

/** The body of a `sessionTitle` report: the session's current stable title. */
export const SessionTitleReport = z.object({
  sessionId: SessionIdField,
  title: z.string().min(1).max(SESSION_TITLE_MAX_CHARS),
  source: SessionTitleSource,
})
export type SessionTitleReport = z.infer<typeof SessionTitleReport>

/**
 * The title cut to {@link SESSION_TITLE_MAX_CHARS}, ending in `…` when it was cut. A surrogate
 * pair is never split.
 */
export function cutSessionTitle(title: string): string {
  if (title.length <= SESSION_TITLE_MAX_CHARS) return title
  let end = SESSION_TITLE_MAX_CHARS - 1
  const last = title.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${title.slice(0, end)}…`
}
