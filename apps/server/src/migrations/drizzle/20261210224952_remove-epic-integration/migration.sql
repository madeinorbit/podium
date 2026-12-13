-- Operator decision 2026-12-10 (POD-8264): epic integration and its root receipts are removed.
-- The per-issue merge action, its effects and landed_sha remain untouched.
-- reactions: none, because only the retired command's effects, events and queued writes are deleted; the effect generation is bumped below.
DELETE FROM changes WHERE entity = 'effect' AND entity_id IN (
  SELECT id FROM effects WHERE workspace_id = changes.workspace_id AND kind = 'issue.integrate'
);--> statement-breakpoint
DELETE FROM upstream_outbox WHERE proc IN ('effects.cancel', 'effects.dismiss') AND json_valid(input)
  AND json_extract(input, '$.id') IN (
    SELECT id FROM effects WHERE workspace_id = upstream_outbox.workspace_id AND kind = 'issue.integrate'
  );--> statement-breakpoint
DELETE FROM applied_mutations WHERE proc IN ('effects.create', 'effects.cancel', 'effects.dismiss') AND json_valid(result)
  AND json_extract(result, '$.id') IN (
    SELECT id FROM effects WHERE workspace_id = applied_mutations.workspace_id AND kind = 'issue.integrate'
  );--> statement-breakpoint
DELETE FROM effects WHERE kind = 'issue.integrate';--> statement-breakpoint
DELETE FROM upstream_outbox WHERE proc = 'issues.integrate'
  OR (proc = 'effects.create' AND json_valid(input) AND json_extract(input, '$.kind') = 'issue.integrate');--> statement-breakpoint
DELETE FROM applied_mutations WHERE proc = 'issues.integrate';--> statement-breakpoint
DELETE FROM podium_events WHERE kind = 'issue.integration';--> statement-breakpoint
-- Devices reload effect records without the deleted ones.
INSERT INTO sync_kind (workspace_id, kind, generation)
SELECT workspace_id, 'effect', 1 FROM sync_feed WHERE true
ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;--> statement-breakpoint
DROP TABLE `root_integration_receipts`;
