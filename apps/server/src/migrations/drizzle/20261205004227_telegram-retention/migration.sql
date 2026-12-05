ALTER TABLE `telegram_replies` ADD `dispatched_at` text;--> statement-breakpoint
CREATE INDEX `idx_telegram_inbox_retention` ON `telegram_inbox` (`workspace_id`,`handled_at`,`bot_id`,`update_id`) WHERE "telegram_inbox"."handled_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_telegram_replies_sent` ON `telegram_replies` (`workspace_id`,`dispatched_at`,`bot_id`,`update_id`,`ordinal`) WHERE "telegram_replies"."state" = 'sent' AND "telegram_replies"."dispatched_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_telegram_setups_expiry` ON `telegram_setups` (`workspace_id`,`expires_at`,`setup_id`);--> statement-breakpoint
-- Reactions: none; Telegram delivery state is private server data.
-- Replies share their dispatch receipt timestamp, so retention can seek its own index.
UPDATE telegram_replies SET dispatched_at = (
 SELECT handled_at FROM telegram_inbox
 WHERE telegram_inbox.workspace_id = telegram_replies.workspace_id
   AND telegram_inbox.bot_id = telegram_replies.bot_id
   AND telegram_inbox.update_id = telegram_replies.update_id
);
--> statement-breakpoint
-- Seed only workspaces with Telegram delivery or pairing history. New work schedules
-- its earliest cleanup deadline in the same transaction that saves the row.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'telegram.prune', '', 'worker', 0, 0, 0
FROM sync_feed
WHERE workspace_id IN (SELECT workspace_id FROM telegram_inbox
                       UNION SELECT workspace_id FROM telegram_setups)
ON CONFLICT DO NOTHING;
