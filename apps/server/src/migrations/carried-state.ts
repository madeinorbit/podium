// LEGACY(remove-after: 2027-06): keeps what 0.3.1 and 0.4.0 stored outside the session row on a direct upgrade; removing it drops the "Needs you" flag of sessions that stopped there.
/**
 * STATE A MIGRATION STOPS READING, SAVED JUST BEFORE IT RUNS (POD-9532).
 *
 * 0.4.0 read a session's agent state from three places, the first that holds a JSON object: the
 * runtime event checkpoint, the observation checkpoint, the session row. 0.3.1 had no state in the
 * row. `20261202022625_session-asks-user-row-only` leaves only the row, a later migration drops the
 * observation checkpoint's column, and `20261229230251_session-final-values` makes the final state
 * of a stopped session from the row. On those installs the row is often empty, so a stopped session
 * that had failed or waited for its person lost its flag for good.
 *
 * ONLY AN EMPTY ROW IS FILLED. A state the row holds stays, whatever a checkpoint says: that one may
 * be out of date, and since POD-7682 it no longer counts against the row.
 *
 * The statement runs in the chain's own transaction, in front of the migration it belongs to: every
 * earlier migration has run by then, whatever release the database comes from, and a rolled-back
 * upgrade takes it back too. The migration's file stays as it was published. A database that has
 * applied that migration never runs it, and neither does Postgres, whose chain is not this one.
 */

const object = (json: string): string =>
  `CASE WHEN coalesce(json_valid(${json}), 0) = 1 THEN CASE WHEN json_type(${json}) = 'object' THEN ${json} END END`

/** The state the two checkpoints hold, in the order 0.4.0 read them; NULL where neither holds one. */
const CHECKPOINT_STATE = `coalesce(
  (SELECT ${object('rt.turn_state_json')} FROM runtime_event_checkpoints AS rt
    WHERE rt.workspace_id = sessions.workspace_id AND rt.session_id = sessions.id),
  (SELECT CASE WHEN coalesce(json_valid(oc.checkpoint_json), 0) = 1 THEN
      CASE WHEN json_type(oc.checkpoint_json, '$.turnState') = 'object'
        THEN json_extract(oc.checkpoint_json, '$.turnState') END END
    FROM session_observation_checkpoints AS oc
    WHERE oc.workspace_id = sessions.workspace_id AND oc.session_id = sessions.id))`

const BEFORE: Readonly<Record<string, readonly string[]>> = {
  '20261202022625_session-asks-user-row-only': [
    `UPDATE sessions SET agent_state_json = ${CHECKPOINT_STATE}
WHERE ${object('sessions.agent_state_json')} IS NULL AND ${CHECKPOINT_STATE} IS NOT NULL`,
  ],
}

/** What runs in front of a pending migration, in its transaction. */
export function carriedBefore(migration: string): readonly string[] {
  return BEFORE[migration] ?? []
}
