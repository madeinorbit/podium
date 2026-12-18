CREATE TABLE "chat_packs" (
	"session_id" text COLLATE "C",
	"first_seq" bigint,
	"last_seq" bigint NOT NULL,
	"max_rev" bigint NOT NULL,
	"file_key" text COLLATE "C" NOT NULL,
	"bytes" bigint NOT NULL,
	"items" bigint NOT NULL,
	"sha256" text COLLATE "C" NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "chat_packs_pk" PRIMARY KEY("workspace_id","session_id","first_seq")
);
--> statement-breakpoint
ALTER TABLE "chat_items" ADD COLUMN "stored_at" bigint DEFAULT 0 NOT NULL;