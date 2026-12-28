CREATE TABLE "assistant_connections" (
	"id" text COLLATE "C",
	"member_id" text COLLATE "C" NOT NULL,
	"client_id" text COLLATE "C" NOT NULL,
	"client_name" text COLLATE "C" NOT NULL,
	"home_issue_id" text COLLATE "C" NOT NULL,
	"repos_json" json,
	"agent_profile_id" text COLLATE "C",
	"created_at" timestamp(3) with time zone NOT NULL,
	"last_used_at" timestamp(3) with time zone,
	"revoked_at" timestamp(3) with time zone,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "assistant_connections_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_assistant_connections_live" ON "assistant_connections" ("workspace_id","member_id","client_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_assistant_connections_member" ON "assistant_connections" ("workspace_id","member_id","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_assistant_connections_home" ON "assistant_connections" ("workspace_id","home_issue_id") WHERE "revoked_at" IS NULL;