ALTER TABLE `chatgpt_sign_in_attempts` ADD `listener_end` text;--> statement-breakpoint
ALTER TABLE `chatgpt_sign_in_attempts` DROP COLUMN `listener_machine_id`;--> statement-breakpoint
ALTER TABLE `chatgpt_sign_in_attempts` DROP COLUMN `listener_id`;