ALTER TABLE "assistant_connections" ADD COLUMN "default_machine_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "assistant_connections" ADD COLUMN "default_agent" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "assistant_connections" ADD COLUMN "default_model" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "assistant_connections" ADD COLUMN "default_effort" text COLLATE "C";