-- POD-7964: operator decision 2026-12-05 removes the feature, including its cursor
-- and unused issue-event replica projection. Ordinary issue history, automations,
-- concertmaster, generic headless sessions and direct Telegram attachments remain.
-- Only headless sessions with the retired provenance are feature-owned. Ordinary
-- children survive with generic provenance; every lookup includes the workspace.
-- reactions: none, because retired session satellites are removed explicitly below; surviving rows only lose retired metadata, and the feed epoch/generations force fresh projections.
-- The feed epoch changes so old device caches replace their removed record kinds.
-- All surviving kinds reload after the data rewrites; the feed head never rewinds.
DELETE FROM session_observation_rebinds WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_observation_rebinds.workspace_id AND s.id = session_observation_rebinds.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM session_observation_checkpoints WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_observation_checkpoints.workspace_id AND s.id = session_observation_checkpoints.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM runtime_event_checkpoints WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = runtime_event_checkpoints.workspace_id AND s.id = runtime_event_checkpoints.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM session_user_state WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_user_state.workspace_id AND s.id = session_user_state.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM session_drafts WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_drafts.workspace_id AND s.id = session_drafts.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM snoozes WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = snoozes.workspace_id AND s.id = snoozes.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM offers WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = offers.workspace_id AND s.id = offers.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM queued_messages WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = queued_messages.workspace_id AND s.id = queued_messages.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM session_message_hops WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_message_hops.workspace_id AND s.id = session_message_hops.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM recap_watermarks WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = recap_watermarks.workspace_id AND s.id = recap_watermarks.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM session_parking_facts WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_parking_facts.workspace_id AND s.id = session_parking_facts.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM session_tool_tokens WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_tool_tokens.workspace_id AND s.id = session_tool_tokens.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM pending_interactions WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = pending_interactions.workspace_id AND s.id = pending_interactions.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM user_dock_shell WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = user_dock_shell.workspace_id AND s.id = user_dock_shell.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM messaging_session_attachments WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = messaging_session_attachments.workspace_id AND s.id = messaging_session_attachments.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM transcript_costs WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = transcript_costs.workspace_id AND s.id = transcript_costs.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM approval_requests WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = approval_requests.workspace_id AND s.id = approval_requests.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM client_sessions WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = client_sessions.workspace_id AND s.id = client_sessions.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM lock_waiters WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = lock_waiters.workspace_id AND s.id = lock_waiters.session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM locks WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = locks.workspace_id AND s.id = locks.holder_session_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM pins WHERE kind = 'panel' AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = pins.workspace_id AND s.id = pins.id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM machine_commands WHERE kind IN ('session.run', 'session.park', 'session.interrupt') AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = machine_commands.workspace_id AND s.id = machine_commands.partition_key AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM jobs WHERE json_valid(payload_json) AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = jobs.workspace_id AND s.id = json_extract(jobs.payload_json, '$.sessionId') AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
UPDATE tab_order SET ids = (SELECT json_group_array(j.value) FROM json_each(tab_order.ids) AS j WHERE NOT EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = tab_order.workspace_id AND s.id = j.value AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'))) WHERE json_valid(ids) AND EXISTS (SELECT 1 FROM json_each(tab_order.ids) AS j JOIN sessions AS s ON s.workspace_id = tab_order.workspace_id AND s.id = j.value WHERE s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM changes WHERE entity = 'session' AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = changes.workspace_id AND s.id = changes.entity_id AND s.headless = 1 AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*'));
--> statement-breakpoint
DELETE FROM sessions WHERE headless = 1 AND (spawned_by = 'superagent' OR spawned_by GLOB 'superagent:*');
--> statement-breakpoint
UPDATE sessions SET spawned_by = 'agent' WHERE spawned_by = 'superagent' OR spawned_by GLOB 'superagent:*';
--> statement-breakpoint
UPDATE messages SET from_kind = 'agent' WHERE from_kind = 'superagent';
--> statement-breakpoint
UPDATE pending_interactions SET answered_by = 'agent' WHERE answered_by = 'superagent';
--> statement-breakpoint
DELETE FROM message_wake_cooldowns WHERE key GLOB 'superagent|*';
--> statement-breakpoint
DELETE FROM user_preferences WHERE key GLOB 'roles.superagent.*' OR key IN ('superagentHarness', 'superagentBackend', 'superagentAgentKind');
--> statement-breakpoint
UPDATE workspace_meta SET value = json_remove(value, '$.roles.superagent', '$.superagentHarness', '$.superagentBackend', '$.superagentAgentKind') WHERE key = 'settings' AND json_valid(value);
--> statement-breakpoint
UPDATE meta SET value = json_remove(value, '$.roles.superagent', '$.superagentHarness', '$.superagentBackend', '$.superagentAgentKind') WHERE key = 'settings' AND json_valid(value);
--> statement-breakpoint
INSERT INTO user_layout (workspace_id, user_id, key, value, updated_at) SELECT workspace_id, user_id, 'flightDeck.columnMode', value, updated_at FROM user_layout WHERE key = 'superagent.mode' ON CONFLICT DO NOTHING;
--> statement-breakpoint
DELETE FROM user_layout WHERE key = 'superOpen' OR key GLOB 'superagent.*' OR key GLOB 'superThread*';
--> statement-breakpoint
DELETE FROM changes WHERE entity IN ('superagentThread', 'userReadPosition', 'issueEvent');
--> statement-breakpoint
DELETE FROM sync_kind WHERE kind IN ('superagentThread', 'userReadPosition', 'issueEvent');
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.spawnedBy', 'agent') WHERE entity = 'session' AND json_valid(payload) AND (json_extract(payload, '$.spawnedBy') = 'superagent' OR json_extract(payload, '$.spawnedBy') GLOB 'superagent:*');
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.fromKind', 'agent') WHERE entity = 'message' AND json_valid(payload) AND json_extract(payload, '$.fromKind') = 'superagent';
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.answeredBy', 'agent') WHERE entity = 'pendingInteraction' AND json_valid(payload) AND json_extract(payload, '$.answeredBy') = 'superagent';
--> statement-breakpoint
UPDATE changes SET payload = json_remove(payload, '$.roles.superagent', '$."roles.superagent.harness"', '$."roles.superagent.model"', '$."roles.superagent.effort"', '$."roles.superagent.accountId"', '$."roles.superagent.credentialId"', '$.superagentHarness', '$.superagentBackend', '$.superagentAgentKind') WHERE entity IN ('userPreferences', 'instancePreferences') AND json_valid(payload);
--> statement-breakpoint
UPDATE sync_feed SET epoch = 'epoch-' || lower(hex(randomblob(16)));
--> statement-breakpoint
INSERT INTO sync_kind (workspace_id, kind, generation) SELECT feed.workspace_id, bumped.kind, 1 FROM sync_feed AS feed, (SELECT 'conversation' AS kind UNION ALL SELECT 'issueGitState' UNION ALL SELECT 'machine' UNION ALL SELECT 'machineAccess' UNION ALL SELECT 'repo' UNION ALL SELECT 'issueProjection' UNION ALL SELECT 'issueBrief' UNION ALL SELECT 'issueDescription' UNION ALL SELECT 'issuePanelTodo' UNION ALL SELECT 'issuePanelArtifact' UNION ALL SELECT 'issuePanelDeferred' UNION ALL SELECT 'issuePanelState' UNION ALL SELECT 'issueDep' UNION ALL SELECT 'issueUserState' UNION ALL SELECT 'subscription' UNION ALL SELECT 'shipOrder' UNION ALL SELECT 'shipLane' UNION ALL SELECT 'automation' UNION ALL SELECT 'automationRun' UNION ALL SELECT 'userLayout' UNION ALL SELECT 'pin' UNION ALL SELECT 'tabOrder' UNION ALL SELECT 'userPreferences' UNION ALL SELECT 'sessionUserState' UNION ALL SELECT 'agentProfile' UNION ALL SELECT 'workflow' UNION ALL SELECT 'workflowRevision' UNION ALL SELECT 'workflowBinding' UNION ALL SELECT 'workflowRun' UNION ALL SELECT 'instancePreferences' UNION ALL SELECT 'effect' UNION ALL SELECT 'checkout' UNION ALL SELECT 'inboxNotice' UNION ALL SELECT 'concertmasterEntry' UNION ALL SELECT 'memoryFact' UNION ALL SELECT 'pendingInteraction' UNION ALL SELECT 'message' UNION ALL SELECT 'session') AS bumped WHERE true ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_messages` (
	`id` text NOT NULL,
	`thread_id` text NOT NULL,
	`in_reply_to` text,
	`from_kind` text NOT NULL,
	`from_session` text,
	`from_issue` text,
	`actor_kind` text,
	`actor_id` text,
	`on_behalf_of` text,
	`delegation_ref` text,
	`to_kind` text NOT NULL,
	`to_id` text,
	`kind` text DEFAULT 'message' NOT NULL,
	`urgency` text DEFAULT 'fyi' NOT NULL,
	`lifecycle` text DEFAULT 'wait' NOT NULL,
	`body` text NOT NULL,
	`attachments_json` text,
	`expires_at` text,
	`created_at` text NOT NULL,
	`delivery_status` text DEFAULT 'stored' NOT NULL,
	`delivery_held` text,
	`delivered_at` text,
	`delivered_to` text,
	`acked_by` text,
	`hop` integer DEFAULT 0 NOT NULL,
	`clamped_from` text,
	`reminded_at` text,
	`from_name` text,
	`read_at` text,
	`injected_at` text,
	`delivery_deferred_at` text,
	`delivery_deferred_reason` text,
	`dead_lettered_at` text,
	`expects_response` integer DEFAULT 0 NOT NULL,
	`fact_key` text,
	`fact_target` text,
	`transcript_item_id` text,
	`transcript_item_cursor` text,
	`harness_ref_json` text,
	`notice_dismissed_at` text,
	`retract_requested_at` text,
	`context` text,
	`context_at` text,
	`focus_json` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `messages_pk` PRIMARY KEY(`workspace_id`, `id`),
	CONSTRAINT "messages_check_5" CHECK(from_kind IN ('operator','agent','system')),
	CONSTRAINT "messages_check_6" CHECK(to_kind IN ('issue','session','operator')),
	CONSTRAINT "messages_check_7" CHECK(kind IN ('message','ack','notification','question')),
	CONSTRAINT "messages_check_8" CHECK(urgency IN ('fyi','next-turn','interrupt')),
	CONSTRAINT "messages_check_9" CHECK(lifecycle IN ('wait','wake')),
	CONSTRAINT "messages_delivery_status" CHECK(delivery_status IN ('stored','dispatched','reached-machine','typing','typed','accepted','confirmed','cancelled','failed','expired','unknown')),
	CONSTRAINT "messages_delivery_held" CHECK(delivery_held IN ('memory','durable'))
);
--> statement-breakpoint
INSERT INTO `__new_messages`(`rowid`, `id`, `thread_id`, `in_reply_to`, `from_kind`, `from_session`, `from_issue`, `actor_kind`, `actor_id`, `on_behalf_of`, `delegation_ref`, `to_kind`, `to_id`, `kind`, `urgency`, `lifecycle`, `body`, `attachments_json`, `expires_at`, `created_at`, `delivery_status`, `delivery_held`, `delivered_at`, `delivered_to`, `acked_by`, `hop`, `clamped_from`, `reminded_at`, `from_name`, `read_at`, `injected_at`, `delivery_deferred_at`, `delivery_deferred_reason`, `dead_lettered_at`, `expects_response`, `fact_key`, `fact_target`, `transcript_item_id`, `transcript_item_cursor`, `harness_ref_json`, `notice_dismissed_at`, `retract_requested_at`, `context`, `context_at`, `focus_json`, `workspace_id`) SELECT `rowid`, `id`, `thread_id`, `in_reply_to`, `from_kind`, `from_session`, `from_issue`, `actor_kind`, `actor_id`, `on_behalf_of`, `delegation_ref`, `to_kind`, `to_id`, `kind`, `urgency`, `lifecycle`, `body`, `attachments_json`, `expires_at`, `created_at`, `delivery_status`, `delivery_held`, `delivered_at`, `delivered_to`, `acked_by`, `hop`, `clamped_from`, `reminded_at`, `from_name`, `read_at`, `injected_at`, `delivery_deferred_at`, `delivery_deferred_reason`, `dead_lettered_at`, `expects_response`, `fact_key`, `fact_target`, `transcript_item_id`, `transcript_item_cursor`, `harness_ref_json`, `notice_dismissed_at`, `retract_requested_at`, `context`, `context_at`, `focus_json`, `workspace_id` FROM `messages`;--> statement-breakpoint
DROP TABLE `messages`;--> statement-breakpoint
ALTER TABLE `__new_messages` RENAME TO `messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_messaging_issue_topics_ref`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_superagent_messages_thread`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_superagent_queued_thread_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_superagent_threads_owner`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_superagent_threads_running`;--> statement-breakpoint
CREATE INDEX `idx_messages_delivered_to_time` ON `messages` (`workspace_id`,`delivered_to`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_messages_open_chat` ON `messages` (`workspace_id`,`created_at`) WHERE "messages"."from_kind" = 'operator' AND "messages"."to_kind" = 'session' AND "messages"."notice_dismissed_at" IS NULL AND "messages"."delivery_status" NOT IN ('confirmed', 'cancelled');--> statement-breakpoint
CREATE INDEX `idx_messages_from_session_time` ON `messages` (`workspace_id`,`from_session`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_messages_from_issue` ON `messages` (`workspace_id`,`from_issue`,`created_at`,`id`) WHERE "messages"."from_issue" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_messages_recipient_time` ON `messages` (`workspace_id`,`to_kind`,`to_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_messages_reply` ON `messages` (`workspace_id`,`in_reply_to`,`kind`) WHERE "messages"."in_reply_to" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_messages_thread` ON `messages` (`workspace_id`,`thread_id`);--> statement-breakpoint
CREATE INDEX `idx_messages_recipient_delivery` ON `messages` (`workspace_id`,`to_kind`,`to_id`,`delivery_status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_messages_delivery_order` ON `messages` (`workspace_id`,`delivery_status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_messages_delivery_expiry_explicit` ON `messages` (`workspace_id`,`delivery_status`,`expires_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_messages_delivery_expiry_implicit` ON `messages` (`workspace_id`,`delivery_status`,`lifecycle`,`expires_at`,`created_at`,`id`);--> statement-breakpoint
DROP TABLE `messaging_issue_topics`;--> statement-breakpoint
DROP TABLE `superagent_messages`;--> statement-breakpoint
DROP TABLE `superagent_pending_turns`;--> statement-breakpoint
DROP TABLE `superagent_queued_inputs`;--> statement-breakpoint
DROP TABLE `superagent_threads`;--> statement-breakpoint
DROP TABLE `user_read_position`;
