-- SAVED READINGS (POD-8050). A session's terminal activity leaves the sessions row for a typed
-- table of its own, session_activity, outside the change log: the server keeps the last value
-- each machine reported and delivers it as live, last known or never. Input that follows an offer
-- now hides it on the offer row (offers.input_seen_at) instead of being compared with the
-- session's last input, so whether a session asks the user no longer reads an activity column.
-- reactions: none, because the offers it marks seen are exactly those a later input already made stale (read as absent before and after), and asks_user is recomputed to the value it already had.
--
-- The view and every trigger that reads it go first: SQLite refuses to drop a column a view
-- or a trigger still names.
DROP TRIGGER IF EXISTS `asks_user__sessions__i`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__sessions__u`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__offers__i`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__offers__u`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `asks_user__offers__d`;
--> statement-breakpoint
DROP VIEW IF EXISTS `session_asks_user`;
--> statement-breakpoint
CREATE TABLE `session_activity` (
	`session_id` text NOT NULL,
	`busy` integer NOT NULL,
	`active` integer NOT NULL,
	`last_input_at` text,
	`last_human_input_at` text,
	`last_output_at` text,
	`observed_at` text NOT NULL,
	`machine_id` text NOT NULL,
	`saved_at` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `session_activity_pk` PRIMARY KEY(`workspace_id`, `session_id`)
);
--> statement-breakpoint
ALTER TABLE `offers` ADD `input_seen_at` text;
--> statement-breakpoint
CREATE INDEX `idx_session_activity_saved` ON `session_activity` (`workspace_id`,`saved_at`);
--> statement-breakpoint
-- The last activity of every session that has one, observed when its newest time was, by its
-- machine, saved now by the database clock. A deleted session keeps none.
INSERT INTO `session_activity` (`workspace_id`, `session_id`, `busy`, `active`, `last_input_at`,
  `last_human_input_at`, `last_output_at`, `observed_at`, `machine_id`, `saved_at`)
SELECT s.`workspace_id`, s.`id`, coalesce(s.`busy`, 0), coalesce(s.`active`, 0), s.`last_input_at`,
  s.`last_human_input_at`, s.`last_output_at`,
  coalesce(NULLIF(max(coalesce(s.`last_input_at`, ''), coalesce(s.`last_human_input_at`, ''),
    coalesce(s.`last_output_at`, '')), ''), s.`last_active_at`),
  s.`machine_id`, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
FROM `sessions` AS s
WHERE s.`deleted_at` IS NULL AND (s.`last_input_at` IS NOT NULL OR s.`last_human_input_at` IS NOT NULL
  OR s.`last_output_at` IS NOT NULL OR s.`busy` = 1 OR s.`active` = 1);
--> statement-breakpoint
-- An offer the session's last input followed is seen at that input.
UPDATE `offers` SET `input_seen_at` = (
  SELECT s.`last_input_at` FROM `sessions` AS s
  WHERE s.`workspace_id` = `offers`.`workspace_id` AND s.`id` = `offers`.`session_id`
)
WHERE EXISTS (
  SELECT 1 FROM `sessions` AS s
  WHERE s.`workspace_id` = `offers`.`workspace_id` AND s.`id` = `offers`.`session_id`
    AND s.`last_input_at` > `offers`.`created_at`
);
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_output_at`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_input_at`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_human_input_at`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `active`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `busy`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `input_count`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `output_count`;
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
        AND o.`input_seen_at` IS NULL
    ) AS `offered`,
    CASE WHEN coalesce(json_valid(r.`agent_state_json`), 0) = 1 THEN CASE WHEN json_type(r.`agent_state_json`) = 'object' THEN r.`agent_state_json` END END AS `agent_state`
  FROM `sessions` AS r
);
--> statement-breakpoint
CREATE TRIGGER `asks_user__sessions__i` AFTER INSERT ON `sessions` FOR EACH ROW
BEGIN
  UPDATE `sessions` SET `asks_user` = (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`)
    WHERE `sessions`.`workspace_id` = NEW.`workspace_id` AND `sessions`.`id` = NEW.`id` AND `sessions`.`asks_user` IS NOT (SELECT v.`asks` FROM `session_asks_user` AS v WHERE v.`workspace_id` = `sessions`.`workspace_id` AND v.`session_id` = `sessions`.`id`);
END;
--> statement-breakpoint
CREATE TRIGGER `asks_user__sessions__u` AFTER UPDATE OF `agent_state_json`, `archived`, `deleted_at` ON `sessions` FOR EACH ROW
WHEN OLD.`agent_state_json` IS NOT NEW.`agent_state_json` OR OLD.`archived` IS NOT NEW.`archived` OR OLD.`deleted_at` IS NOT NEW.`deleted_at`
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
