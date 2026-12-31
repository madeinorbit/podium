-- WHEN A PERSON LAST SENT A MESSAGE TO A TASK (POD-9612): the sidebar can sort by it. Filled
-- from the stored messages a person sent to the task or to a session now on it.
-- reactions: none, because every device loads its issue user states again: the record's schema,
-- and with it the kind token, changed.
ALTER TABLE "issue_user_state" ADD COLUMN "last_sent_at" timestamp(3) with time zone;
--> statement-breakpoint
INSERT INTO issue_user_state (workspace_id, user_id, issue_id, last_sent_at)
SELECT sent.workspace_id, sent.user_id, sent.issue_id, max(sent.at)
FROM (
  SELECT m.workspace_id AS workspace_id, m.actor_id AS user_id, s.issue_id AS issue_id, m.created_at AS at
  FROM messages m
  JOIN sessions s ON s.workspace_id = m.workspace_id AND s.id = m.to_id
  WHERE m.to_kind = 'session' AND m.from_kind = 'operator' AND m.actor_kind = 'user'
    AND m.actor_id IS NOT NULL AND m.delegation_ref IS NULL
  UNION ALL
  SELECT m.workspace_id, m.actor_id, m.to_id, m.created_at
  FROM messages m
  WHERE m.to_kind = 'issue' AND m.from_kind = 'operator' AND m.actor_kind = 'user'
    AND m.actor_id IS NOT NULL AND m.delegation_ref IS NULL
) sent
JOIN issues i ON i.workspace_id = sent.workspace_id AND i.id = sent.issue_id
GROUP BY sent.workspace_id, sent.user_id, sent.issue_id
ON CONFLICT (workspace_id, user_id, issue_id) DO UPDATE SET last_sent_at = excluded.last_sent_at;
