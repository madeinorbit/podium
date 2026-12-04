-- POD-7763: ONE-TIME FAST-FORWARD OF A STUCK RUNTIME BOARD CURSOR.
-- From 2026-11-30 the runtime.board.v1 projector retried one record it could
-- never project. Its cursor stood still while the server kept logging runtime
-- events, and event retention, fenced on that cursor, kept every one of them.
-- This release sets such records aside instead, but replaying days of backlog
-- would apply stale effects (old asks, failure cards, deferral clears). The
-- operator chose to skip the backlog once instead: the cursor moves to the
-- workspace's newest runtime event, and the skipped range is lost on purpose.
--
-- A cursor counts as STUCK only when both hold, so a healthy install that just
-- restarted loses nothing:
--   * it has not moved for more than an hour (updated_at is the server's clock,
--     written by the gate on every save), and
--   * more than 10,000 runtime events lie above it. A running projector saves
--     at least once per 128 records and drains within seconds, so a clean stop
--     leaves a few hundred at most; ten thousand means it stood still while the
--     server kept taking events in.
-- An install idle for days has an old cursor and nothing above it: no change.
--
-- The receipt is written first and the cursor follows it, so both statements
-- act on the same decision. The runner logs the receipt
-- (runtime-board-fast-forward.ts); it stays in workspace_meta as the record.
INSERT INTO workspace_meta (workspace_id, key, value)
SELECT stuck.workspace_id, 'data_migration:runtime-board-fast-forward-v1',
  json_object(
    'projector', 'runtime.board.v1',
    'cursorWas', stuck.cursor_was,
    'cursorUpdatedAt', stuck.cursor_updated_at,
    'fromId', stuck.from_id,
    'throughId', stuck.through_id,
    'skipped', stuck.skipped,
    'at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
FROM (
  SELECT c.workspace_id AS workspace_id,
    c.last_event_id AS cursor_was,
    c.updated_at AS cursor_updated_at,
    (SELECT count(*) FROM podium_events e
      WHERE e.workspace_id = c.workspace_id AND e.kind = 'session.runtime'
        AND e.id > c.last_event_id) AS skipped,
    (SELECT min(e.id) FROM podium_events e
      WHERE e.workspace_id = c.workspace_id AND e.kind = 'session.runtime'
        AND e.id > c.last_event_id) AS from_id,
    (SELECT max(e.id) FROM podium_events e
      WHERE e.workspace_id = c.workspace_id AND e.kind = 'session.runtime') AS through_id
  FROM runtime_event_projection_cursors c
  WHERE c.projector = 'runtime.board.v1'
    AND c.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')
) AS stuck
WHERE stuck.skipped > 10000
ON CONFLICT (workspace_id, key) DO NOTHING;
--> statement-breakpoint
UPDATE runtime_event_projection_cursors
SET last_event_id = (
    SELECT json_extract(m.value, '$.throughId') FROM workspace_meta m
    WHERE m.workspace_id = runtime_event_projection_cursors.workspace_id
      AND m.key = 'data_migration:runtime-board-fast-forward-v1'
  ),
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE projector = 'runtime.board.v1'
  AND last_event_id < (
    SELECT json_extract(m.value, '$.throughId') FROM workspace_meta m
    WHERE m.workspace_id = runtime_event_projection_cursors.workspace_id
      AND m.key = 'data_migration:runtime-board-fast-forward-v1'
  );
