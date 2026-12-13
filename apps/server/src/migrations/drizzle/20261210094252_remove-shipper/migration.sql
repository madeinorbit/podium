PRAGMA foreign_keys=OFF;--> statement-breakpoint
-- reactions: none, because boot loads the contracted facts and the retired workers have no owner; affected record generations are bumped below.
-- Operator decision 2026-12-10 (POD-8250): custody returns to the person for review.
-- Preserve branch placement, closure history and landed_sha for the ordinary merge action.
UPDATE issues SET stage = 'review', needs_human = 1, revision = revision + 1
WHERE stage IN ('shipping', 'verifying');--> statement-breakpoint
UPDATE issues SET suggested_stage = 'review'
WHERE suggested_stage IN ('shipping', 'verifying');--> statement-breakpoint
CREATE TABLE `__new_issues` (
	`id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`visibility` text DEFAULT 'personal' NOT NULL,
	`created_by_actor` text NOT NULL,
	`created_by_on_behalf_of` text,
	`repo_path` text NOT NULL,
	`repo_id` text,
	`seq` integer NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`brief` text,
	`stage` text NOT NULL,
	`worktree_path` text,
	`branch` text,
	`parent_branch` text DEFAULT 'main' NOT NULL,
	`default_agent` text NOT NULL,
	`default_model` text DEFAULT 'auto' NOT NULL,
	`default_effort` text DEFAULT 'auto' NOT NULL,
	`machine_id` text,
	`agent_profile_id` text,
	`linear_id` text,
	`linear_identifier` text,
	`linear_url` text,
	`suggested_stage` text,
	`suggested_reason` text,
	`blocked_by` text DEFAULT '[]' NOT NULL,
	`dependency_note` text,
	`pr_url` text,
	`priority` integer DEFAULT 2 NOT NULL,
	`type` text DEFAULT 'task' NOT NULL,
	`assignee` text,
	`parent_id` text,
	`acceptance` text,
	`due_at` text,
	`defer_until` text,
	`closed_reason` text,
	`closed_at` text,
	`closed_by_user_id` text,
	`landed_at` text,
	`landed_sha` text,
	`superseded_by` text,
	`duplicate_of` text,
	`sort_key` text,
	`estimate_min` integer,
	`needs_human` integer DEFAULT 0 NOT NULL,
	`human_question` text,
	`human_question_options` text,
	`human_question_asked_by` text,
	`human_question_asked_at` text,
	`human_question_attribution` text,
	`created_at` text NOT NULL,
	`actor` text,
	`on_behalf_of` text,
	`updated_at` text NOT NULL,
	`archived` integer DEFAULT 0 NOT NULL,
	`origin` text DEFAULT 'human' NOT NULL,
	`draft` integer DEFAULT 0 NOT NULL,
	`audience` text DEFAULT 'human' NOT NULL,
	`deleted_at` text,
	`revision` integer DEFAULT 1 NOT NULL,
	`coordinator_session_id` text,
	`started_by_session` text,
	`workspace_id` text NOT NULL,
	CONSTRAINT `issues_pk` PRIMARY KEY(`workspace_id`, `id`),
	CONSTRAINT `fk_issues_parent_id_issues_id_fk` FOREIGN KEY (`workspace_id`,`parent_id`) REFERENCES `issues`(`workspace_id`,`id`),
	CONSTRAINT `fk_issues_superseded_by_issues_id_fk` FOREIGN KEY (`workspace_id`,`superseded_by`) REFERENCES `issues`(`workspace_id`,`id`),
	CONSTRAINT `fk_issues_duplicate_of_issues_id_fk` FOREIGN KEY (`workspace_id`,`duplicate_of`) REFERENCES `issues`(`workspace_id`,`id`),
	CONSTRAINT "issues_check_1" CHECK(stage IN ('proposed', 'backlog', 'planning', 'in_progress', 'review', 'done')),
	CONSTRAINT "issues_check_2" CHECK(priority BETWEEN 0 AND 4),
	CONSTRAINT "issues_check_3" CHECK(type IN ('task', 'phase', 'decision'))
);
--> statement-breakpoint
INSERT INTO `__new_issues`(`id`, `owner_user_id`, `visibility`, `created_by_actor`, `created_by_on_behalf_of`, `repo_path`, `repo_id`, `seq`, `title`, `description`, `brief`, `stage`, `worktree_path`, `branch`, `parent_branch`, `default_agent`, `default_model`, `default_effort`, `machine_id`, `agent_profile_id`, `linear_id`, `linear_identifier`, `linear_url`, `suggested_stage`, `suggested_reason`, `blocked_by`, `dependency_note`, `pr_url`, `priority`, `type`, `assignee`, `parent_id`, `acceptance`, `due_at`, `defer_until`, `closed_reason`, `closed_at`, `closed_by_user_id`, `landed_at`, `landed_sha`, `superseded_by`, `duplicate_of`, `sort_key`, `estimate_min`, `needs_human`, `human_question`, `human_question_options`, `human_question_asked_by`, `human_question_asked_at`, `human_question_attribution`, `created_at`, `actor`, `on_behalf_of`, `updated_at`, `archived`, `origin`, `draft`, `audience`, `deleted_at`, `revision`, `coordinator_session_id`, `started_by_session`, `workspace_id`) SELECT `id`, `owner_user_id`, `visibility`, `created_by_actor`, `created_by_on_behalf_of`, `repo_path`, `repo_id`, `seq`, `title`, `description`, `brief`, `stage`, `worktree_path`, `branch`, `parent_branch`, `default_agent`, `default_model`, `default_effort`, `machine_id`, `agent_profile_id`, `linear_id`, `linear_identifier`, `linear_url`, `suggested_stage`, `suggested_reason`, `blocked_by`, `dependency_note`, `pr_url`, `priority`, `type`, `assignee`, `parent_id`, `acceptance`, `due_at`, `defer_until`, `closed_reason`, `closed_at`, `closed_by_user_id`, `landed_at`, `landed_sha`, `superseded_by`, `duplicate_of`, `sort_key`, `estimate_min`, `needs_human`, `human_question`, `human_question_options`, `human_question_asked_by`, `human_question_asked_at`, `human_question_attribution`, `created_at`, `actor`, `on_behalf_of`, `updated_at`, `archived`, `origin`, `draft`, `audience`, `deleted_at`, `revision`, `coordinator_session_id`, `started_by_session`, `workspace_id` FROM `issues`;--> statement-breakpoint
DROP TABLE `issues`;--> statement-breakpoint
ALTER TABLE `__new_issues` RENAME TO `issues`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_delivery_receipts_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_attempts_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_effect_envelopes_attempt_effect`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_evidence_source`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_holds_order_generation`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_holds_one_open_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_order_stack_edges_lower`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_orders_issue`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_orders_repo_state_id`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_orders_predecessors`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_orders_recovery`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_orders_lane`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_orders_one_active_issue`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_recovery_work_kind_key`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_recovery_work_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_repair_candidates_ref`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_repair_candidates_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_steps_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_steps_effect`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_steps_attempt_idempotency`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_active_claims_order`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_active_claims_attempt`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_manifests_subset`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_manifests_digest`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_manifests_open_lane`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_manifests_leader`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_members_attempt_global`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_members_issue_ref`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_ship_train_members_live_custody`;--> statement-breakpoint
CREATE INDEX `idx_issues_tombstones` ON `issues` (`workspace_id`,`deleted_at`) WHERE "issues"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_closed_projection` ON `issues` (`workspace_id`,`id`,`stage`,`closed_reason`,`deleted_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_issues_repo_id_seq` ON `issues` (`workspace_id`,`repo_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_issues_children` ON `issues` (`workspace_id`,`parent_id`) WHERE "issues"."parent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_started_by` ON `issues` (`workspace_id`,`started_by_session`) WHERE "issues"."started_by_session" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_seq` ON `issues` (`workspace_id`,`seq`,`repo_path`,`id`);--> statement-breakpoint
CREATE INDEX `idx_issues_repo` ON `issues` (`workspace_id`,`repo_path`);--> statement-breakpoint
CREATE INDEX `idx_issues_stage_updated` ON `issues` (`workspace_id`,`stage`,"updated_at" desc,`id`);--> statement-breakpoint
CREATE INDEX `idx_issues_updated` ON `issues` (`workspace_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_issues_worktree` ON `issues` (`workspace_id`,`worktree_path`) WHERE "issues"."worktree_path" IS NOT NULL AND "issues"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_worktree_folded` ON `issues` (`workspace_id`,lower(replace("worktree_path", '/', '\'))) WHERE "issues"."worktree_path" IS NOT NULL AND "issues"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_superseded_by` ON `issues` (`workspace_id`,`superseded_by`) WHERE "issues"."superseded_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_duplicate_of` ON `issues` (`workspace_id`,`duplicate_of`) WHERE "issues"."duplicate_of" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_issues_agent_profile` ON `issues` (`workspace_id`,`agent_profile_id`) WHERE "issues"."agent_profile_id" IS NOT NULL;--> statement-breakpoint
DROP TABLE `delivery_receipts`;--> statement-breakpoint
DROP TABLE `ship_attempts`;--> statement-breakpoint
DROP TABLE `ship_effect_envelopes`;--> statement-breakpoint
DROP TABLE `ship_evidence`;--> statement-breakpoint
DROP TABLE `ship_holds`;--> statement-breakpoint
DROP TABLE `ship_lane_revisions`;--> statement-breakpoint
DROP TABLE `ship_order_stack_edges`;--> statement-breakpoint
DROP TABLE `ship_orders`;--> statement-breakpoint
DROP TABLE `ship_recovery_revision`;--> statement-breakpoint
DROP TABLE `ship_recovery_work`;--> statement-breakpoint
DROP TABLE `ship_repair_candidates`;--> statement-breakpoint
DROP TABLE `ship_steps`;--> statement-breakpoint
DROP TABLE `ship_train_active_claims`;--> statement-breakpoint
DROP TABLE `ship_train_manifests`;--> statement-breakpoint
DROP TABLE `ship_train_members`;--> statement-breakpoint
-- The rebuild must retain the shared issue-reference cleanup trigger.
CREATE TRIGGER `issues_clear_references` BEFORE DELETE ON `issues`
BEGIN
  UPDATE `issues` SET `parent_id` = NULL
   WHERE `workspace_id` = OLD.`workspace_id` AND `parent_id` = OLD.`id` AND `id` IS NOT OLD.`id`;
  UPDATE `issues` SET `superseded_by` = NULL
   WHERE `workspace_id` = OLD.`workspace_id` AND `superseded_by` = OLD.`id` AND `id` IS NOT OLD.`id`;
  UPDATE `issues` SET `duplicate_of` = NULL
   WHERE `workspace_id` = OLD.`workspace_id` AND `duplicate_of` = OLD.`id` AND `id` IS NOT OLD.`id`;
END;--> statement-breakpoint
-- No retired executor, lock principal, command or feed row survives the contraction.
DELETE FROM jobs WHERE kind LIKE 'shipping.%';--> statement-breakpoint
DELETE FROM lock_waiters WHERE session_id LIKE 'system:shipping:%';--> statement-breakpoint
DELETE FROM locks WHERE holder_session_id LIKE 'system:shipping:%';--> statement-breakpoint
DELETE FROM changes WHERE entity IN ('shipOrder', 'shipLane');--> statement-breakpoint
DELETE FROM changes WHERE entity = 'effect' AND entity_id IN (
  SELECT id FROM effects WHERE workspace_id = changes.workspace_id AND kind = 'issue.ship'
);--> statement-breakpoint
DELETE FROM upstream_outbox WHERE proc IN ('effects.cancel', 'effects.dismiss') AND json_valid(input)
  AND json_extract(input, '$.id') IN (
    SELECT id FROM effects WHERE workspace_id = upstream_outbox.workspace_id AND kind = 'issue.ship'
  );--> statement-breakpoint
DELETE FROM applied_mutations WHERE proc IN ('effects.create', 'effects.cancel', 'effects.dismiss') AND json_valid(result)
  AND json_extract(result, '$.id') IN (
    SELECT id FROM effects WHERE workspace_id = applied_mutations.workspace_id AND kind = 'issue.ship'
  );--> statement-breakpoint
DELETE FROM effects WHERE kind = 'issue.ship';--> statement-breakpoint
DELETE FROM podium_events WHERE kind LIKE 'shipping.%' OR kind LIKE 'issue.shipping_%'
  OR kind LIKE 'issue.ship_hold_%' OR kind = 'issue.shipped';--> statement-breakpoint
DELETE FROM sync_kind WHERE kind IN ('shipOrder', 'shipLane');--> statement-breakpoint
DELETE FROM upstream_outbox WHERE proc IN ('issues.ship', 'issues.cancelShip', 'issues.resolveShipHold', 'issues.deliveryReceipt')
  OR (proc = 'effects.create' AND json_valid(input) AND json_extract(input, '$.kind') = 'issue.ship')
  OR (proc LIKE 'settings.%' AND json_valid(input) AND json_extract(input, '$.path') LIKE 'roles.shipwright.%');--> statement-breakpoint
DELETE FROM applied_mutations WHERE proc IN ('issues.ship', 'issues.cancelShip', 'issues.resolveShipHold', 'issues.deliveryReceipt');--> statement-breakpoint
DELETE FROM upstream_outbox WHERE proc LIKE 'machine%' AND json_valid(input)
  AND json_extract(input, '$.kind') LIKE 'shipping.%';--> statement-breakpoint
DELETE FROM machine_command_files WHERE command_id IN (
  SELECT id FROM machine_commands WHERE workspace_id = machine_command_files.workspace_id AND kind LIKE 'shipping.%'
);--> statement-breakpoint
DELETE FROM machine_commands WHERE kind LIKE 'shipping.%';--> statement-breakpoint
-- Remove the role's personal choices and both feature switches in every stored shape.
DELETE FROM user_preferences WHERE key LIKE 'roles.shipwright.%';--> statement-breakpoint
UPDATE user_preferences SET value = json_remove(value, '$.shipping', '$.shipwright')
WHERE key = 'experimental' AND json_valid(value);--> statement-breakpoint
DELETE FROM user_preferences WHERE key IN ('experimental.shipping', 'experimental.shipwright');--> statement-breakpoint
UPDATE meta SET value = json_remove(value, '$.roles.shipwright', '$.experimental.shipping', '$.experimental.shipwright')
WHERE key = 'settings' AND json_valid(value);--> statement-breakpoint
UPDATE workspace_meta SET value = json_remove(value, '$.roles.shipwright', '$.experimental.shipping', '$.experimental.shipwright')
WHERE key = 'settings' AND json_valid(value);--> statement-breakpoint
-- Flat preference records and nested receipts may both carry the retired settings.
UPDATE changes SET payload = json_remove(payload,
  '$.roles.shipwright', '$.experimental.shipping', '$.experimental.shipwright',
  '$."roles.shipwright.accountId"', '$."roles.shipwright.model"', '$."roles.shipwright.effort"',
  '$."roles.shipwright.harness"', '$."roles.shipwright.credentialId"',
  '$."experimental.shipping"', '$."experimental.shipwright"',
  '$.settings.roles.shipwright', '$.settings.experimental.shipping', '$.settings.experimental.shipwright')
WHERE entity IN ('userPreferences', 'instancePreferences', 'settings') AND json_valid(payload);--> statement-breakpoint
UPDATE applied_mutations SET result = json_remove(result,
  '$.roles.shipwright', '$.experimental.shipping', '$.experimental.shipwright',
  '$."roles.shipwright.accountId"', '$."roles.shipwright.model"', '$."roles.shipwright.effort"',
  '$."roles.shipwright.harness"', '$."roles.shipwright.credentialId"',
  '$."experimental.shipping"', '$."experimental.shipwright"',
  '$.settings.roles.shipwright', '$.settings.experimental.shipping', '$.settings.experimental.shipwright')
WHERE json_valid(result);--> statement-breakpoint
UPDATE upstream_outbox SET input = json_remove(input,
  '$.roles.shipwright', '$.experimental.shipping', '$.experimental.shipwright',
  '$."roles.shipwright.accountId"', '$."roles.shipwright.model"', '$."roles.shipwright.effort"',
  '$."roles.shipwright.harness"', '$."roles.shipwright.credentialId"',
  '$."experimental.shipping"', '$."experimental.shipwright"',
  '$.settings.roles.shipwright', '$.settings.experimental.shipping', '$.settings.experimental.shipwright',
  '$.patch.roles.shipwright', '$.patch.experimental.shipping', '$.patch.experimental.shipwright',
  '$.patch."roles.shipwright.accountId"', '$.patch."roles.shipwright.model"', '$.patch."roles.shipwright.effort"',
  '$.patch."roles.shipwright.harness"', '$.patch."roles.shipwright.credentialId"',
  '$.patch."experimental.shipping"', '$.patch."experimental.shipwright"')
WHERE json_valid(input);--> statement-breakpoint
-- Rebuild changed records in every workspace; no retired kind is reintroduced.
INSERT INTO sync_kind (workspace_id, kind, generation)
SELECT f.workspace_id, k.kind, 1 FROM sync_feed f CROSS JOIN (
  SELECT 'issueProjection' AS kind UNION ALL SELECT 'issueBrief' UNION ALL SELECT 'issueDescription'
  UNION ALL SELECT 'issueDep' UNION ALL SELECT 'issueUserState' UNION ALL SELECT 'issueGitState'
  UNION ALL SELECT 'issuePanelTodo' UNION ALL SELECT 'issuePanelArtifact' UNION ALL SELECT 'issuePanelDeferred'
  UNION ALL SELECT 'issuePanelState' UNION ALL SELECT 'session' UNION ALL SELECT 'userPreferences'
  UNION ALL SELECT 'instancePreferences' UNION ALL SELECT 'effect' UNION ALL SELECT 'machine'
) k WHERE true
ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
