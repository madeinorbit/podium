/**
 * A SESSION'S MODEL, MODE AND COLOUR, AS MACHINE REPORTS (POD-8002; ADR 15 D6, D7).
 *
 * The daemon reads three facts of a session from the harness: the model that produces its turns
 * (with the reasoning effort, when the harness names one), the permission mode the harness says
 * it is in, and the accent colour the agent picked. Each is the session's current value of a
 * value kind (`machine-reports.ts`), keyed by session: an unchanged value stores nothing and
 * sends nothing; a value set while the link is down waits, and only the newest one of a session
 * is sent after the reconnect. No other path carries them: there is no plain frame and no
 * runtime event for them.
 *
 * Bodies carry no time and no source, so two sightings of the same value are equal. A sighting
 * of the model without an effort keeps the stored effort (the daemon's setter does that): an
 * omitted effort is not a reset.
 *
 * Each string has a largest length; the daemon cuts a longer one ({@link cutSessionFact}) and
 * the server refuses a body over the limit as `invalid`.
 */
import { SessionIdField } from '@podium/model'
import { z } from 'zod'

/** The longest model id, in UTF-16 code units. */
export const SESSION_MODEL_MAX_CHARS = 256
/** The longest effort, mode or colour name, in UTF-16 code units. */
export const SESSION_FACT_NAME_MAX_CHARS = 64

/** The largest `sessionModel` body, in bytes of its JSON text (every character escaped). */
export const SESSION_MODEL_REPORT_MAX_BYTES = 4 * 1024
/** The largest `sessionMode` or `sessionColor` body, in bytes of its JSON text. */
export const SESSION_FACT_REPORT_MAX_BYTES = 1024

/** The body of a `sessionModel` report: the model producing the session's turns. */
export const SessionModelReport = z.object({
  sessionId: SessionIdField,
  model: z.string().min(1).max(SESSION_MODEL_MAX_CHARS),
  /** The reasoning effort the harness names; absent when it never named one. */
  effort: z.string().min(1).max(SESSION_FACT_NAME_MAX_CHARS).optional(),
})
export type SessionModelReport = z.infer<typeof SessionModelReport>

/** The body of a `sessionMode` report: the permission mode the harness says it is in. */
export const SessionModeReport = z.object({
  sessionId: SessionIdField,
  mode: z.string().min(1).max(SESSION_FACT_NAME_MAX_CHARS),
})
export type SessionModeReport = z.infer<typeof SessionModeReport>

/** The body of a `sessionColor` report: the agent's accent colour (`default` is a value too). */
export const SessionColorReport = z.object({
  sessionId: SessionIdField,
  color: z.string().min(1).max(SESSION_FACT_NAME_MAX_CHARS),
})
export type SessionColorReport = z.infer<typeof SessionColorReport>

/**
 * `text` cut to `max` UTF-16 code units, ending in `…` when it was cut. A surrogate pair is never
 * split.
 */
export function cutSessionFact(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max - 1
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}
