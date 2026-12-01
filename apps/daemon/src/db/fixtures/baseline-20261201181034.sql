-- A DAEMON DATABASE AS THE BASELINE DAEMON WROTE IT (POD-7691). FROZEN: never regenerate it.
--
-- Dumped on 2026-12-01 from a file opened by openDaemonDatabase when the chain held only
-- 20261201181034_baseline: the ledger table exactly as that build's drizzle created it, the
-- ledger row it wrote, and daemon_meta with a fixed identity plus one row the daemon did not
-- write. `baseline-fixture.test.ts` loads it into a file and opens it with the current chain;
-- every later chain must open and migrate it without losing a row. A new fixture for a later
-- release goes next to this one; this one stays.
CREATE TABLE "__drizzle_migrations" (
				id INTEGER PRIMARY KEY,
				hash text NOT NULL,
				created_at numeric,
				name text,
				applied_at TEXT
			);
CREATE TABLE `daemon_meta` (
	`key` text PRIMARY KEY,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
INSERT INTO "__drizzle_migrations" ("id", "hash", "created_at", "name", "applied_at") VALUES (1, '', 1796148634000, '20261201181034_baseline', '2026-12-01T18:56:33.330Z');
INSERT INTO "daemon_meta" ("key", "value", "updated_at") VALUES ('created_at', '1764612000000', 1764612000000);
INSERT INTO "daemon_meta" ("key", "value", "updated_at") VALUES ('database_id', 'd0d0d0d0-0000-4000-8000-000000000001', 1764612000000);
INSERT INTO "daemon_meta" ("key", "value", "updated_at") VALUES ('fixture.note', 'a row the baseline daemon did not write itself; every later chain must keep it', 1764612000001);
