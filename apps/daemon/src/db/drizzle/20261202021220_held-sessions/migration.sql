CREATE TABLE `held_sessions` (
	`session_id` text PRIMARY KEY,
	`durable_label` text NOT NULL,
	`agent_kind` text NOT NULL,
	`cwd` text NOT NULL,
	`requested_driver_id` text,
	`bound_driver_id` text,
	`resume` text,
	`path_hint` text,
	`created_at_ms` integer,
	`geometry` text,
	`state` text NOT NULL,
	`reason` text,
	`bind` text,
	`observer_generation` integer,
	`last_active_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `held_sessions_last_active` ON `held_sessions` (`last_active_at`);