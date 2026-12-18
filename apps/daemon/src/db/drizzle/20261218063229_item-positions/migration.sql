CREATE TABLE `item_positions` (
	`session_id` text PRIMARY KEY,
	`item_key` text,
	`item_cursor` text,
	`item_ts` text,
	`updated_at` integer NOT NULL
);
