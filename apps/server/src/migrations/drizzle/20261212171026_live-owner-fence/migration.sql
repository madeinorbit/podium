ALTER TABLE `sync_feed` ADD `live_holder` text;--> statement-breakpoint
ALTER TABLE `sync_feed` ADD `live_address` text;--> statement-breakpoint
ALTER TABLE `sync_feed` ADD `live_epoch` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- The live-holder mark of POD-8124 (`workspace_meta`, key `live-holder.v1`) moves onto the
-- workspace's lock row (POD-8469): a mark left by a process that ended without closing names its
-- holder there, so the next load still asks it and runs the recovery pass after an unclean end.
UPDATE `sync_feed` SET
  `live_holder` = (
    SELECT json_extract(`value`, '$.holder') FROM `workspace_meta`
    WHERE `workspace_meta`.`workspace_id` = `sync_feed`.`workspace_id`
      AND `key` = 'live-holder.v1' AND json_valid(`value`)
  ),
  `live_address` = (
    SELECT json_extract(`value`, '$.address') FROM `workspace_meta`
    WHERE `workspace_meta`.`workspace_id` = `sync_feed`.`workspace_id`
      AND `key` = 'live-holder.v1' AND json_valid(`value`)
  )
WHERE EXISTS (
  SELECT 1 FROM `workspace_meta`
  WHERE `workspace_meta`.`workspace_id` = `sync_feed`.`workspace_id`
    AND `key` = 'live-holder.v1' AND json_valid(`value`)
);
--> statement-breakpoint
DELETE FROM `workspace_meta` WHERE `key` = 'live-holder.v1';
