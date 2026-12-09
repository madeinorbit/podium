-- POD-8045: THE COARSE DRAFT TIME OF EXISTING DRAFTS.
-- `session_drafts.listed_at` is the time a session record carries as
-- `draftUpdatedAt`; until now the record read `updated_at`. An existing
-- non-empty draft keeps the time its record already shows, so no session record
-- changes and no kind generation moves. A row with empty text has no draft and
-- no listed time (a cleared draft deletes its row, so none is expected).
-- reactions: none, because no session record changes: `draftUpdatedAt` reads the same time before and after.
UPDATE `session_drafts` SET `listed_at` = `updated_at` WHERE `text` != '';
