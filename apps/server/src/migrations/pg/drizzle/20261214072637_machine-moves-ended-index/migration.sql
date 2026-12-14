CREATE INDEX "idx_machine_moves_ended" ON "machine_moves" ("workspace_id","updated_at","id") WHERE "outcome" IS NOT NULL;
