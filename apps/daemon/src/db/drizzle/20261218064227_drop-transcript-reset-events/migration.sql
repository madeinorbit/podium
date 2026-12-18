-- POD-9055, THE UPDATE PATH: a finished item leaves the machine as one `item` runtime event and
-- no other way. The `transcript-reset` arm is gone from the wire, so a reset that still waited
-- for the server's confirmation when this daemon was updated cannot be sent any more (the server
-- no longer parses it), and it is deleted. Its items reach the server through the read-on from
-- each session's last finished item.
DELETE FROM `reports`
WHERE `type` = 'runtimeEvent'
  AND json_extract(`body`, '$.event.t') = 'transcript-reset';
