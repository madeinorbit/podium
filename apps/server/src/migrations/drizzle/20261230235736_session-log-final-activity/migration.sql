-- THE LAST ACTIVITY IN THE LOGGED SESSION RECORDS (POD-9552). Since final_activity_at exists, a
-- session record must carry finalActivityAt. The change log still held the records written before,
-- without it. A device that had been away since then got them as its catch-up, could not read the
-- answer and stayed offline, at every start. Each gets the last activity it names,
-- else its creation. The device loads its sessions again right after (the kind token moved).
-- reactions: none, because the change log builds no synced record and no session changed.
UPDATE changes SET payload = json_set(payload, '$.finalActivityAt', coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt'))) WHERE entity = 'session' AND op = 'upsert' AND json_valid(payload) AND json_extract(payload, '$.finalActivityAt') IS NULL AND coalesce(json_extract(payload, '$.lastActiveAt'), json_extract(payload, '$.createdAt')) IS NOT NULL;
