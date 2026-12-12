-- Retire an install secret whose signing endpoint has been removed.
-- reactions: none, because install secrets build no synced record.
DELETE FROM server_secrets WHERE key = 'liveGrants.signingKeys';
