-- THE LAST ACTIVITY IN THE LOGGED SESSION RECORDS (POD-9552). Since final_activity_at exists, a
-- session record must carry finalActivityAt. The change log still held the records written before,
-- without it. A device that had been away since then got them as its catch-up, could not read the
-- answer and stayed offline, at every start. Each gets the last activity it names,
-- else its creation. The device loads its sessions again right after (the kind token moved).
-- reactions: none, because the change log builds no synced record and no session changed.
--
-- IN 16 PARTS of the table's rowids, on SQLite only (POD-9505): one statement over a log of 280,000
-- records ran 19 s without a word to the supervisor, which ends an update after 90 s of silence. The
-- parts cover every rowid once, whatever gaps the log has, and each reads its own range alone. The
-- update reports before each. Postgres keeps the one statement: it has run there.
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 0 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 1 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 1 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 2 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 2 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 3 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 3 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 4 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 4 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 5 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 5 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 6 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 6 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 7 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 7 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 8 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 8 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 9 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 9 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 10 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 10 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 11 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 11 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 12 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 12 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 13 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 13 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 14 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 14 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 15 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
--> statement-breakpoint
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')))
WHERE rowid >= (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 15 / 16
  AND rowid < (SELECT min(rowid) FROM changes) + ((SELECT max(rowid) FROM changes) - (SELECT min(rowid) FROM changes) + 1) * 16 / 16
  AND entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
