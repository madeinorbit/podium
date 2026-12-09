-- POD-8002, THE UPDATE PATH: a session's title, model and colour are machine report values now,
-- and the runtime event stream carries no metadata of theirs. A runtime event of those kinds that
-- still waited for the server's confirmation when this daemon was updated cannot be sent any
-- more (the server no longer parses it), so it is deleted. The values themselves are reported
-- again from the next sighting.
DELETE FROM `reports`
WHERE `type` = 'runtimeEvent'
  AND json_extract(`body`, '$.event.t') = 'metadata'
  AND json_extract(`body`, '$.event.change.kind') IN ('title', 'model', 'color');
