CREATE TABLE "sandbox_saves" (
	"workspace_id" text COLLATE "C",
	"id" text COLLATE "C",
	"machine_id" text COLLATE "C" NOT NULL,
	"kind" text COLLATE "C" NOT NULL,
	"session_id" text COLLATE "C",
	"repo_path" text COLLATE "C",
	"worktree_path" text COLLATE "C",
	"branch" text COLLATE "C",
	"mark" text COLLATE "C" NOT NULL,
	"facts_json" json NOT NULL,
	"size_bytes" bigint,
	"saved_at" bigint NOT NULL,
	"present" boolean DEFAULT true NOT NULL,
	"problem" text COLLATE "C",
	CONSTRAINT "sandbox_saves_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "work_saved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "saved_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "save_problem" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "unused_since" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "delete_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "delete_unsaved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "return_json" json;--> statement-breakpoint
CREATE INDEX "idx_issues_machine" ON "issues" ("workspace_id","machine_id","seq") WHERE "machine_id" IS NOT NULL AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_sandbox_saves_machine" ON "sandbox_saves" ("workspace_id","machine_id","id");--> statement-breakpoint
CREATE INDEX "idx_sandbox_saves_session" ON "sandbox_saves" ("workspace_id","session_id");