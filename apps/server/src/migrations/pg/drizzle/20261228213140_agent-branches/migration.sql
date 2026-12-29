CREATE TABLE "agent_branches" (
	"workspace_id" text COLLATE "C",
	"session_id" text COLLATE "C",
	"issue_id" text COLLATE "C" NOT NULL,
	"machine_id" text COLLATE "C" NOT NULL,
	"branch" text COLLATE "C" NOT NULL,
	"repo_path" text COLLATE "C",
	"worktree_path" text COLLATE "C",
	"base_commit" text COLLATE "C",
	"asks" bigint DEFAULT 0 NOT NULL,
	"export_command" text COLLATE "C",
	"ask_again" boolean DEFAULT false NOT NULL,
	"saved_tip" text COLLATE "C",
	"saved_commits" bigint,
	"saved_basis" text COLLATE "C",
	"uncommitted" bigint,
	"import_command" text COLLATE "C",
	"brought_tip" text COLLATE "C",
	"brought_branch" text COLLATE "C",
	"brought_machine_id" text COLLATE "C",
	"problem" text COLLATE "C",
	"told_key" text COLLATE "C",
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agent_branches_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "subtask_sandbox" text COLLATE "C";--> statement-breakpoint
CREATE INDEX "idx_agent_branches_issue" ON "agent_branches" ("workspace_id","issue_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_agent_branches_machine" ON "agent_branches" ("workspace_id","machine_id","session_id");