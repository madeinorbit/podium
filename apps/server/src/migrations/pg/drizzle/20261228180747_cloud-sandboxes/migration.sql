ALTER TABLE "cloud_machines" ADD COLUMN "made_for_issue_id" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "purpose" text COLLATE "C" DEFAULT 'machine' NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD COLUMN "provider" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "cloud_place_json" json;