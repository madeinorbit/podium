-- THE REMOVED STAGE IN THE LOGGED TASK RECORDS (POD-9552). remove-shipper moved every task in the
-- stages shipping and verifying to review, but left them in the records the change log keeps. A
-- device that catches up from before would refuse them, as it did the old session records. They get
-- the stage the task got.
-- reactions: none, because the change log builds no synced record and no task changed.
UPDATE changes SET payload = json_set(payload, '$.stage', 'review') WHERE entity = 'issueProjection' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.stage') IN ('shipping', 'verifying');
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.suggestedStage', 'review') WHERE entity = 'issueProjection' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.suggestedStage') IN ('shipping', 'verifying');
