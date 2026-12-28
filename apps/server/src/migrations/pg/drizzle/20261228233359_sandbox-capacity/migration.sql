ALTER TABLE "cloud_machines" ADD COLUMN "requested_provider" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "start_order" bigint;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "capacity_wait" json;--> statement-breakpoint
CREATE INDEX "idx_cloud_machines_start" ON "cloud_machines" ("workspace_id","start_order");