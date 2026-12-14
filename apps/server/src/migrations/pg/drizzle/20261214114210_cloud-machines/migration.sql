-- The hosted baseline is frozen (POD-8855). Add the cloud-machine schema from
-- POD-8516 after it, preserving every existing machine and credential.
-- Widening the CHECK admits pending enrollment; both existing credential kinds
-- remain valid, so the previous build still runs without a schema floor raise.
ALTER TABLE "machines" DROP CONSTRAINT "machines_credential_material";
--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_credential_material" CHECK ((
  ("credential_kind" = 'bearer-hash' AND "token_hash" <> '' AND "public_key" IS NULL)
  OR ("credential_kind" = 'ed25519' AND "token_hash" = '' AND "public_key" IS NOT NULL
      AND length("public_key") = 51 AND substr("public_key", 1, 8) = 'ed25519:')
  OR ("credential_kind" = 'pending' AND "token_hash" = '' AND "public_key" IS NULL)
));
--> statement-breakpoint
CREATE TABLE "cloud_machines" (
	"workspace_id" text COLLATE "C",
	"machine_id" text COLLATE "C",
	"runtime_ref" text COLLATE "C",
	"size" text COLLATE "C" NOT NULL,
	"power_desired" text COLLATE "C" NOT NULL,
	"power_observed" text COLLATE "C" NOT NULL,
	"generation" bigint NOT NULL,
	"operation_ref" text COLLATE "C",
	"operation_kind" text COLLATE "C",
	"observed_at" timestamp(3) with time zone NOT NULL,
	"failure_code" text COLLATE "C",
	"failure_reason" text COLLATE "C",
	"sleep_after_minutes" bigint DEFAULT 30 NOT NULL,
	"created_by_user_id" text COLLATE "C" NOT NULL,
	"created_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "cloud_machines_pk" PRIMARY KEY("workspace_id","machine_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_cloud_machines_runtime_ref" ON "cloud_machines" ("workspace_id","runtime_ref");
--> statement-breakpoint
ALTER TABLE "cloud_machines" ADD CONSTRAINT "fk_cloud_machines_machine_id_machines_id_fk" FOREIGN KEY ("workspace_id","machine_id") REFERENCES "machines"("workspace_id","id") ON DELETE CASCADE;
