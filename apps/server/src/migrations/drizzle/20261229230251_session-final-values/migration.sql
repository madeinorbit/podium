-- podium:contract
-- THE FINAL VALUES OF A SESSION (POD-9451). When a session stops, its last activity, its last
-- finished turn and, if its agent was blocked or had failed, that state are written to its row
-- once. Every existing row gets them from what it holds: both times from last_active_at, and the
-- state from the old phases needs_user (blocked) and errored (error). Whether a session asks the
-- user now reads the final state instead of agent_state_json, so the view, its triggers and every
-- flag are made again. The session record carries the new values, hence its generation. A session
-- the build before this one stops during a rolling deploy keeps the values written here.
-- starts_with_prompt: whether the last start carried a prompt inside its run command.
-- error_retryable, error_detail: two more facts of a running agent's error for the activity feed; a
-- row has them from its next report on.
-- reactions: none, because nothing happened to the sessions: the values restate what each row held.
ALTER TABLE `session_agent_state` ADD `error_retryable` integer;--> statement-breakpoint
ALTER TABLE `session_agent_state` ADD `error_detail` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `final_activity_at` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `final_turn_finished_at` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `final_state_json` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `starts_with_prompt` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__sessions__i`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__sessions__u`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__offers__i`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__offers__u`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__offers__d`;--> statement-breakpoint
DROP VIEW IF EXISTS `session_asks_user`;--> statement-breakpoint
UPDATE `sessions` SET
  `final_activity_at` = `last_active_at`,
  `final_turn_finished_at` = `last_active_at`,
  `final_state_json` = CASE WHEN coalesce(json_valid(`agent_state_json`), 0) = 1 THEN
    CASE WHEN json_type(`agent_state_json`, '$.since') = 'text' THEN
      CASE json_extract(`agent_state_json`, '$.phase')
        WHEN 'needs_user' THEN CASE WHEN json_type(`agent_state_json`, '$.need') = 'object'
          THEN json_object('state', 'blocked', 'since', json_extract(`agent_state_json`, '$.since'), 'need', json_extract(`agent_state_json`, '$.need'))
          ELSE json_object('state', 'blocked', 'since', json_extract(`agent_state_json`, '$.since')) END
        WHEN 'errored' THEN CASE WHEN json_type(`agent_state_json`, '$.error') = 'object'
          THEN json_object('state', 'error', 'since', json_extract(`agent_state_json`, '$.since'), 'error', json_extract(`agent_state_json`, '$.error'))
          ELSE json_object('state', 'error', 'since', json_extract(`agent_state_json`, '$.since')) END
      END
    END
  END;
--> statement-breakpoint
CREATE VIEW `session_asks_user` AS
SELECT `workspace_id`, `session_id`,
  CASE WHEN `deleted_at` IS NULL AND `archived` = 0 AND (
    `offered` OR json_extract(`final_state`, '$.state') IN ('blocked', 'error')
  ) THEN 1 ELSE 0 END AS `asks`
FROM (
  SELECT r.`workspace_id`, r.`id` AS `session_id`, r.`deleted_at`, r.`archived`,
    EXISTS (
      SELECT 1 FROM `offers` AS o
      WHERE o.`workspace_id` = r.`workspace_id` AND o.`session_id` = r.`id` AND o.`created_at` <> ''
        AND o.`input_seen_at` IS NULL
    ) AS `offered`,
    CASE WHEN coalesce(json_valid(r.`final_state_json`), 0) = 1 THEN CASE WHEN json_type(r.`final_state_json`) = 'object' THEN r.`final_state_json` END END AS `final_state`
  FROM `sessions` AS r
);
--> statement-breakpoint
CREATE TRIGGER `asks_user__sessions__i` AFTER INSERT ON `sessions` FOR EACH ROW
BEGIN
  UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
    WHERE `sessions`.`workspace_id` = NEW.`workspace_id` AND `sessions`.`id` = NEW.`id` AND `sessions`.`asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
END;
--> statement-breakpoint
CREATE TRIGGER `asks_user__sessions__u` AFTER UPDATE OF `final_state_json`, `archived`, `deleted_at` ON `sessions` FOR EACH ROW
WHEN OLD.`final_state_json` IS NOT NEW.`final_state_json` OR OLD.`archived` IS NOT NEW.`archived` OR OLD.`deleted_at` IS NOT NEW.`deleted_at`
BEGIN
  UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
    WHERE `sessions`.`workspace_id` = NEW.`workspace_id` AND `sessions`.`id` = NEW.`id` AND `sessions`.`asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
END;
--> statement-breakpoint
CREATE TRIGGER `asks_user__offers__i` AFTER INSERT ON `offers` FOR EACH ROW
BEGIN
  UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
    WHERE `sessions`.`workspace_id` = NEW.`workspace_id` AND `sessions`.`id` = NEW.`session_id` AND `sessions`.`asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
END;
--> statement-breakpoint
CREATE TRIGGER `asks_user__offers__u` AFTER UPDATE OF `session_id`, `created_at`, `input_seen_at` ON `offers` FOR EACH ROW
WHEN OLD.`session_id` IS NOT NEW.`session_id` OR OLD.`created_at` IS NOT NEW.`created_at` OR OLD.`input_seen_at` IS NOT NEW.`input_seen_at`
BEGIN
  UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
    WHERE ((`sessions`.`workspace_id` = OLD.`workspace_id` AND `sessions`.`id` = OLD.`session_id`)
      OR (`sessions`.`workspace_id` = NEW.`workspace_id` AND `sessions`.`id` = NEW.`session_id`)) AND `sessions`.`asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
END;
--> statement-breakpoint
CREATE TRIGGER `asks_user__offers__d` AFTER DELETE ON `offers` FOR EACH ROW
BEGIN
  UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
    WHERE `sessions`.`workspace_id` = OLD.`workspace_id` AND `sessions`.`id` = OLD.`session_id` AND `sessions`.`asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
END;
--> statement-breakpoint
UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
  WHERE `asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
--> statement-breakpoint
INSERT INTO sync_kind (workspace_id, kind, generation) SELECT feed.workspace_id, bumped.kind, 1 FROM sync_feed AS feed, (SELECT 'session' AS kind) AS bumped WHERE true ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
--> statement-breakpoint
INSERT INTO schema_floor (id, floor) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET floor = excluded.floor WHERE schema_floor.floor < excluded.floor;
