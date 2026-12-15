CREATE TABLE `machine_report_values` (
	`machine_id` text NOT NULL,
	`kind` text NOT NULL,
	`value_key` text NOT NULL,
	`epoch` integer NOT NULL,
	`seq` integer NOT NULL,
	`workspace_id` text NOT NULL,
	CONSTRAINT `machine_report_values_pk` PRIMARY KEY(`workspace_id`, `machine_id`, `kind`, `value_key`)
);
--> statement-breakpoint
-- The empty kind is reserved (wire kind names are nonempty). Values saved before receipts
-- cannot safely be replayed; the next handshake starts an epoch that restates current values.
INSERT INTO `machine_report_values` (`workspace_id`, `machine_id`, `kind`, `value_key`, `epoch`, `seq`)
SELECT `workspace_id`, `machine_id`, '', '', `epoch`, `saved_through` FROM `machine_report_heads`;
