-- podium:backfill-job
CREATE TABLE "workspace_upload_charges" (
	"workspace_id" text COLLATE "C",
	"storage_key" text COLLATE "C",
	"kind" text COLLATE "C",
	"generation" bigint,
	"bytes" bigint NOT NULL,
	CONSTRAINT "workspace_upload_charges_pk" PRIMARY KEY("workspace_id","storage_key","kind","generation"),
	CONSTRAINT "workspace_upload_charges_nonnegative" CHECK ("generation" >= 0 AND "bytes" >= 0),
	CONSTRAINT "workspace_upload_charges_kind" CHECK ("kind" IN ('reserved', 'measured'))
);
--> statement-breakpoint
ALTER TABLE "workspace_usage" ADD COLUMN "upload_generation" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_usage" ADD COLUMN "measured_upload_generation" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_upload_charges_generation" ON "workspace_upload_charges" ("workspace_id","kind","generation","storage_key");
--> statement-breakpoint
-- Seed object ownership from one fresh pass after this upgrade. Existing holds
-- remain owned; the normal queue retains an immediate follow-up for them.
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT workspace_id, 'usage.measure', workspace_id, 'worker', 0,
  (extract(epoch from clock_timestamp()) * 1000)::bigint,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
FROM sync_feed WHERE true
ON CONFLICT (workspace_id, kind, job_key) DO UPDATE SET
  due_at = CASE WHEN jobs.holder IS NULL THEN 0 ELSE jobs.due_at END,
  pending_due_at = CASE WHEN jobs.holder IS NULL THEN jobs.pending_due_at ELSE 0 END,
  payload_json = NULL,
  updated_at = excluded.updated_at,
  revision = jobs.revision + 1,
  attempt = CASE WHEN jobs.parked_at IS NOT NULL THEN 0 ELSE jobs.attempt END,
  parked_at = NULL,
  last_error = NULL;
