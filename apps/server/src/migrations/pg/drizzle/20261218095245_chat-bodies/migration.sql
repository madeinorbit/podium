CREATE TABLE "chat_bodies" (
	"session_id" text COLLATE "C",
	"sha256" text COLLATE "C",
	"bytes" bigint NOT NULL,
	"media_type" text COLLATE "C" NOT NULL,
	"parts" bigint NOT NULL,
	"stored_at" bigint NOT NULL,
	"lost_reason" text COLLATE "C",
	"workspace_id" text COLLATE "C",
	CONSTRAINT "chat_bodies_pk" PRIMARY KEY("workspace_id","session_id","sha256")
);
