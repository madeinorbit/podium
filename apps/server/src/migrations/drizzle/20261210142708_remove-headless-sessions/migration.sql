-- Operator decision 2026-12-10 (POD-8253): remove the shipper's internal tool-less sessions.
-- Ordinary sessions selected with the headless runtime driver have headless = 0 and survive.
-- reactions: none, because boot installs the contracted facts; retired satellites and work are removed explicitly, and affected record generations reload below.
DELETE FROM session_observation_rebinds WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_observation_rebinds.workspace_id AND s.id = session_observation_rebinds.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM session_observation_checkpoints WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_observation_checkpoints.workspace_id AND s.id = session_observation_checkpoints.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM runtime_event_checkpoints WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = runtime_event_checkpoints.workspace_id AND s.id = runtime_event_checkpoints.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM session_user_state WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_user_state.workspace_id AND s.id = session_user_state.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM session_drafts WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_drafts.workspace_id AND s.id = session_drafts.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM snoozes WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = snoozes.workspace_id AND s.id = snoozes.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM offers WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = offers.workspace_id AND s.id = offers.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM queued_messages WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = queued_messages.workspace_id AND s.id = queued_messages.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM session_message_hops WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_message_hops.workspace_id AND s.id = session_message_hops.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM message_reads WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = message_reads.workspace_id AND s.id = message_reads.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM recap_watermarks WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = recap_watermarks.workspace_id AND s.id = recap_watermarks.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM session_parking_facts WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_parking_facts.workspace_id AND s.id = session_parking_facts.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM session_tool_tokens WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = session_tool_tokens.workspace_id AND s.id = session_tool_tokens.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM pending_interactions WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = pending_interactions.workspace_id AND s.id = pending_interactions.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM user_dock_shell WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = user_dock_shell.workspace_id AND s.id = user_dock_shell.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM transcript_costs WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = transcript_costs.workspace_id AND s.id = transcript_costs.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM approval_requests WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = approval_requests.workspace_id AND s.id = approval_requests.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM client_sessions WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = client_sessions.workspace_id AND s.id = client_sessions.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM lock_waiters WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = lock_waiters.workspace_id AND s.id = lock_waiters.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM locks WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = locks.workspace_id AND s.id = locks.holder_session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM concertmaster_entries WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = concertmaster_entries.workspace_id AND s.id = concertmaster_entries.session_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM pins WHERE kind = 'panel' AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = pins.workspace_id AND s.id = pins.id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM machine_command_files WHERE EXISTS (SELECT 1 FROM machine_commands AS c JOIN sessions AS s ON s.workspace_id = c.workspace_id AND c.partition_key = 'session:' || s.id WHERE c.workspace_id = machine_command_files.workspace_id AND c.id = machine_command_files.command_id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM machine_commands WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = machine_commands.workspace_id AND machine_commands.partition_key = 'session:' || s.id AND s.headless = 1);
--> statement-breakpoint
DELETE FROM jobs WHERE json_valid(payload_json) AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = jobs.workspace_id AND s.id = json_extract(jobs.payload_json, '$.sessionId') AND s.headless = 1);
--> statement-breakpoint
UPDATE issues SET coordinator_session_id = NULL WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = issues.workspace_id AND s.id = issues.coordinator_session_id AND s.headless = 1);
--> statement-breakpoint
UPDATE issues SET started_by_session = NULL WHERE EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = issues.workspace_id AND s.id = issues.started_by_session AND s.headless = 1);
--> statement-breakpoint
UPDATE tab_order SET ids = (SELECT json_group_array(j.value) FROM json_each(tab_order.ids) AS j WHERE NOT EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = tab_order.workspace_id AND s.id = j.value AND s.headless = 1)) WHERE json_valid(ids) AND EXISTS (SELECT 1 FROM json_each(tab_order.ids) AS j JOIN sessions AS s ON s.workspace_id = tab_order.workspace_id AND s.id = j.value WHERE s.headless = 1);
--> statement-breakpoint
DELETE FROM changes WHERE entity = 'session' AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = changes.workspace_id AND s.id = changes.entity_id AND s.headless = 1);
--> statement-breakpoint
UPDATE changes SET payload = json_remove(payload, '$.headless') WHERE entity = 'session' AND json_valid(payload);
--> statement-breakpoint
DELETE FROM sessions WHERE headless = 1;
--> statement-breakpoint
DROP INDEX IF EXISTS `idx_sessions_headless`;
--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `headless`;
--> statement-breakpoint
INSERT INTO sync_kind (workspace_id, kind, generation) SELECT feed.workspace_id, bumped.kind, 1 FROM sync_feed AS feed, (SELECT 'session' AS kind UNION ALL SELECT 'sessionUserState' UNION ALL SELECT 'issueProjection' UNION ALL SELECT 'pendingInteraction' UNION ALL SELECT 'concertmasterEntry' UNION ALL SELECT 'pin' UNION ALL SELECT 'tabOrder' UNION ALL SELECT 'message' UNION ALL SELECT 'machine') AS bumped WHERE true ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
