CREATE TABLE "chat_items" (
	"session_id" text COLLATE "C",
	"seq" bigint,
	"item_key" text COLLATE "C" NOT NULL,
	"rev" bigint NOT NULL,
	"role" text COLLATE "C" NOT NULL,
	"ts" timestamp(3) with time zone,
	"body" json NOT NULL,
	"body_bytes" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "chat_items_pk" PRIMARY KEY("workspace_id","session_id","seq")
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "has_transcript" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_items_key" ON "chat_items" ("workspace_id","session_id","item_key");--> statement-breakpoint
CREATE INDEX "idx_chat_items_rev" ON "chat_items" ("workspace_id","session_id","rev");