DROP INDEX IF EXISTS `idx_messaging_session_attachments_session`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_telegram_inbox_chat`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_telegram_inbox_pairing`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_telegram_inbox_retention`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_telegram_replies_sent`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_telegram_setups_user`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_telegram_setups_expiry`;--> statement-breakpoint
DROP TABLE `messaging_session_attachments`;--> statement-breakpoint
DROP TABLE `telegram_chat_bindings`;--> statement-breakpoint
DROP TABLE `telegram_inbox`;--> statement-breakpoint
DROP TABLE `telegram_poll_state`;--> statement-breakpoint
DROP TABLE `telegram_replies`;--> statement-breakpoint
DROP TABLE `telegram_setups`;--> statement-breakpoint
-- Operator decision 2026-12-10 (POD-8233): remove this integration without a legacy path.
-- Token envelopes, routing preferences and pending work must not outlive their feature.
DELETE FROM jobs WHERE kind LIKE 'telegram.%';--> statement-breakpoint
DELETE FROM server_secrets WHERE key = 'notifications.telegramBotToken';--> statement-breakpoint
DELETE FROM workspace_secrets WHERE key = 'notifications.telegramBotToken';--> statement-breakpoint
DELETE FROM user_preferences WHERE key IN ('notifications.telegramChatId', 'notifications.telegramBotToken');--> statement-breakpoint
UPDATE meta SET value = json_remove(value, '$.notifications.telegramBotToken', '$.notifications.telegramChatId')
WHERE key = 'settings' AND json_valid(value);--> statement-breakpoint
UPDATE workspace_meta SET value = json_remove(value, '$.notifications.telegramBotToken', '$.notifications.telegramChatId')
WHERE key = 'settings' AND json_valid(value);--> statement-breakpoint
DELETE FROM upstream_outbox WHERE proc LIKE 'settings.telegram%';--> statement-breakpoint
DELETE FROM applied_mutations WHERE proc LIKE 'settings.telegram%';--> statement-breakpoint
-- Historical preference payloads and receipts can still contain the former routing leaves.
UPDATE changes SET payload = json_remove(payload,
  '$.notifications.telegramChatId', '$.notifications.telegramBotToken',
  '$."notifications.telegramChatId"', '$."notifications.telegramBotToken"',
  '$.settings.notifications.telegramChatId', '$.settings.notifications.telegramBotToken')
WHERE entity IN ('userPreferences', 'instancePreferences', 'settings') AND json_valid(payload);--> statement-breakpoint
UPDATE applied_mutations SET result = json_remove(result,
  '$.notifications.telegramChatId', '$.notifications.telegramBotToken',
  '$."notifications.telegramChatId"', '$."notifications.telegramBotToken"',
  '$.settings.notifications.telegramChatId', '$.settings.notifications.telegramBotToken')
WHERE json_valid(result);--> statement-breakpoint
UPDATE upstream_outbox SET input = json_remove(input,
  '$.notifications.telegramChatId', '$.notifications.telegramBotToken',
  '$."notifications.telegramChatId"', '$."notifications.telegramBotToken"',
  '$.settings.notifications.telegramChatId', '$.settings.notifications.telegramBotToken',
  '$.patch.notifications.telegramChatId', '$.patch.notifications.telegramBotToken',
  '$.patch."notifications.telegramChatId"', '$.patch."notifications.telegramBotToken"')
WHERE json_valid(input);--> statement-breakpoint
-- A cached preference record must be rebuilt from the remaining leaves in every workspace.
-- Reactions: none; clients discard the former shape through the kind generation change.
INSERT INTO sync_kind (workspace_id, kind, generation)
SELECT workspace_id, 'userPreferences', 1 FROM sync_feed WHERE true
ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
