CREATE TABLE "machine_report_values" (
	"machine_id" text COLLATE "C",
	"kind" text COLLATE "C",
	"value_key" text COLLATE "C",
	"epoch" bigint NOT NULL,
	"seq" bigint NOT NULL,
	"workspace_id" text COLLATE "C",
	CONSTRAINT "machine_report_values_pk" PRIMARY KEY("workspace_id","machine_id","kind","value_key")
);
