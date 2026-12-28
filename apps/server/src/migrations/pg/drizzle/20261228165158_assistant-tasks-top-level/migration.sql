-- podium:backfill-job
-- Assistants reach their person's tasks (`all_tasks`; 0 for the connections that exist, whose person
-- was asked for less) and are paused by a switch (`paused_at`). The tasks of a connection made
-- before lie under a home issue in another project (POD-9313): the job
-- `assistant-connections.lift-home-tasks` puts them in their own projects. It is due a quarter of an
-- hour later, when the build before, which still files tasks there, no longer runs.
ALTER TABLE "assistant_connections" ADD COLUMN "all_tasks" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "assistant_connections" ADD COLUMN "paused_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "assistant_connections" ADD COLUMN "home_retired_at" timestamp(3) with time zone;--> statement-breakpoint
CREATE INDEX "idx_issues_created_by" ON "issues" ("workspace_id","created_by_actor","created_at","id");--> statement-breakpoint
INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
SELECT DISTINCT workspace_id, 'assistant-connections.lift-home-tasks', '', 'worker',
  (extract(epoch from clock_timestamp()) * 1000)::bigint + 900000,
  (extract(epoch from clock_timestamp()) * 1000)::bigint,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
FROM assistant_connections WHERE true
ON CONFLICT (workspace_id, kind, job_key) DO NOTHING;
