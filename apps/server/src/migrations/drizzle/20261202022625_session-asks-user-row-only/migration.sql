-- WHETHER A SESSION WAITS FOR THE USER READS THE SESSION ROW ONLY (POD-7682). The daemon now
-- works out a session's agent state once and the server stores the whole value it reports on
-- the session row. Neither checkpoint overrides it any more: the runtime event checkpoint's
-- turn state is no longer written (a stale one would win forever), and the observation
-- checkpoint the server still keeps serves its terminal proof only. The view loses both
-- lookups, their six triggers go, and every session's asks_user is recomputed from its row.
DROP TRIGGER IF EXISTS `asks_user__runtime__i`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__runtime__u`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__runtime__d`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__checkpoint__i`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__checkpoint__u`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__checkpoint__d`;
--> statement-breakpoint
DROP VIEW IF EXISTS `session_asks_user`;
--> statement-breakpoint
CREATE VIEW `session_asks_user` AS
SELECT `workspace_id`, `session_id`,
  CASE WHEN `deleted_at` IS NULL AND `archived` = 0 AND (
    `offered`
    OR json_extract(`agent_state`, '$.phase') IN ('needs_user', 'errored')
    OR (json_extract(`agent_state`, '$.phase') = 'idle' AND json_extract(`agent_state`, '$.idle.kind') IN ('question', 'approval'))
  ) THEN 1 ELSE 0 END AS `asks`
FROM (
  SELECT r.`workspace_id`, r.`id` AS `session_id`, r.`deleted_at`, r.`archived`,
    EXISTS (
      SELECT 1 FROM `offers` AS o
      WHERE o.`workspace_id` = r.`workspace_id` AND o.`session_id` = r.`id` AND o.`created_at` <> ''
        AND (r.`last_input_at` IS NULL OR NOT (r.`last_input_at` > o.`created_at`))
    ) AS `offered`,
    CASE WHEN coalesce(json_valid(r.`agent_state_json`), 0) = 1 THEN CASE WHEN json_type(r.`agent_state_json`) = 'object' THEN r.`agent_state_json` END END AS `agent_state`
  FROM `sessions` AS r
);
--> statement-breakpoint
UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
  WHERE `asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
