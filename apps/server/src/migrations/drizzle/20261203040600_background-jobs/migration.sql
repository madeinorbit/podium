CREATE TABLE `jobs` (
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`job_key` text NOT NULL,
	`lane` text DEFAULT 'worker' NOT NULL,
	`due_at` integer,
	`holder` text,
	`hold_until` integer,
	`pending_due_at` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`payload_json` text,
	`last_error` text,
	`parked_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `jobs_pk` PRIMARY KEY(`workspace_id`, `kind`, `job_key`)
);
--> statement-breakpoint
CREATE INDEX `idx_jobs_due` ON `jobs` (`lane`,`due_at`);--> statement-breakpoint
CREATE INDEX `idx_jobs_parked` ON `jobs` (`kind`,`parked_at`) WHERE parked_at IS NOT NULL;--> statement-breakpoint
-- POD-7291: the machine command sweep became two job kinds. Commands stored before this
-- migration have no job rows yet: schedule both for every workspace that has commands, due
-- now; each run re-schedules itself from the commands it finds.
INSERT INTO `jobs` (`workspace_id`, `kind`, `job_key`, `lane`, `due_at`, `created_at`, `updated_at`)
SELECT DISTINCT `machine_commands`.`workspace_id`, `sweep`.`kind`, '', 'worker', 0, 0, 0
FROM `machine_commands`,
  (SELECT 'machine-commands.expire' AS `kind` UNION ALL SELECT 'machine-commands.purge') AS `sweep`
WHERE true
ON CONFLICT DO NOTHING;
