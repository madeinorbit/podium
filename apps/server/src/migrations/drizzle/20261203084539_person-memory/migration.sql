CREATE TABLE `memory_fact_evidence` (
	`id` text NOT NULL,
	`fact_id` text NOT NULL,
	`kind` text NOT NULL,
	`at` text NOT NULL,
	`at_ms` integer NOT NULL,
	`session_id` text,
	`message_id` text,
	`said_by_person` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `memory_fact_evidence_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `memory_facts` (
	`id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`scope` text NOT NULL,
	`bot_id` text NOT NULL,
	`tier` text NOT NULL,
	`text` text NOT NULL,
	`normalized` text NOT NULL,
	`said_by_person` integer NOT NULL,
	`learned_by_session_id` text,
	`learned_by_name` text,
	`created_at` text NOT NULL,
	`half_life_ms` integer,
	`reinforced_at_ms` integer NOT NULL,
	`fades_at_ms` integer,
	`replaced_by` text,
	`valid_until` text,
	`pinned` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `memory_facts_pk` PRIMARY KEY(`workspace_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `idx_memory_fact_evidence_fact` ON `memory_fact_evidence` (`workspace_id`,`fact_id`,`at`);--> statement-breakpoint
CREATE INDEX `idx_memory_fact_evidence_session` ON `memory_fact_evidence` (`workspace_id`,`session_id`,`at_ms`);--> statement-breakpoint
CREATE INDEX `idx_memory_facts_owner` ON `memory_facts` (`workspace_id`,`owner_user_id`,`scope`,`bot_id`,`tier`,`fades_at_ms`);--> statement-breakpoint
CREATE INDEX `idx_memory_facts_owner_id` ON `memory_facts` (`workspace_id`,`owner_user_id`,`id`);--> statement-breakpoint
CREATE INDEX `idx_memory_facts_normalized` ON `memory_facts` (`workspace_id`,`owner_user_id`,`normalized`);--> statement-breakpoint
CREATE INDEX `idx_memory_facts_created` ON `memory_facts` (`workspace_id`,`created_at`,`id`);--> statement-breakpoint
-- Initialize the new record kind `memoryFact` in every workspace that has a feed
-- (POD-6920's generation rule, keyed per workspace).
INSERT INTO `sync_kind` (`workspace_id`, `kind`, `generation`)
SELECT feed.`workspace_id`, bumped.`kind`, 1
FROM `sync_feed` AS feed, (SELECT 'memoryFact' AS kind) AS bumped
WHERE true
ON CONFLICT (`workspace_id`, `kind`) DO UPDATE SET `generation` = `sync_kind`.`generation` + 1;
