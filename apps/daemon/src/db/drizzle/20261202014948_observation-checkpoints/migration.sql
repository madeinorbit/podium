CREATE TABLE `observation_checkpoints` (
	`session_id` text PRIMARY KEY,
	`provider` text NOT NULL,
	`provider_session_id` text,
	`binding_version` integer NOT NULL,
	`observer_generation` integer NOT NULL,
	`checkpoint` text,
	`updated_at` integer NOT NULL
);
