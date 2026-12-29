ALTER TABLE "assistant_connections" ADD COLUMN "alerts_on" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "assistant_connections" ADD COLUMN "alerts_json" json;