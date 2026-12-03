/**
 * A DRIVER'S ASK ID IS NOT A WORKSPACE IDENTITY (POD-7763).
 *
 * `pending_interactions` is keyed by `(workspace_id, id)`, and a protocol ask
 * arrives with the id its driver minted. Drivers used to mint the bare JSON-RPC
 * request id, which restarts at `0` with every connection, so two sessions
 * produced the same `'0'`. On 2026-11-30 a Codex elicitation `'0'` met another
 * session's permission `'0'`; the aggregate refused it as an identity collision,
 * and the refusal stalled the board projection and the event-log retention fenced
 * behind it for three days.
 *
 * Drivers now scope their ids by connection, but the event log still holds the
 * old ones, and an older daemon still sends them. So when a driver id is already
 * owned by ANOTHER session, this session's row takes the id below instead: the
 * same ask, a distinct interaction. Answering maps the row id back to the
 * driver's own id with {@link driverInteractionId}, because the driver answers
 * by the id it minted.
 *
 * The session id is a UUID and the row's own session, so the suffix cannot be
 * confused with a driver id that merely contains an `@`.
 */

/** The row id this session's ask takes when another session owns `driverId`. */
export const sessionScopedInteractionId = (sessionId: string, driverId: string): string =>
  `${driverId}@${sessionId}`

/** The id the session's driver minted for a row, which is what answering it needs. */
export function driverInteractionId(row: {
  readonly id: string
  readonly sessionId: string
}): string {
  const suffix = `@${row.sessionId}`
  return row.id.endsWith(suffix) ? row.id.slice(0, -suffix.length) : row.id
}
