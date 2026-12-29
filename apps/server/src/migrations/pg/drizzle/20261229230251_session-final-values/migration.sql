-- podium:contract
-- THE FINAL VALUES OF A SESSION (POD-9451). When a session stops, its last activity, its last
-- finished turn and, if its agent was blocked or had failed, that state are written to its row
-- once. Every existing row gets them from what it holds: both times from last_active_at, and the
-- state from the old phases needs_user (blocked) and errored (error). Whether a session asks the
-- user now reads the final state instead of agent_state_json, so the view, its triggers and every
-- flag are made again. The session record carries the new values, hence its generation. A session
-- the build before this one stops during a rolling deploy keeps the values written here.
-- starts_with_prompt: whether the last start carried a prompt inside its run command.
-- error_retryable, error_detail: two more facts of a running agent's error for the activity feed; a
-- row has them from its next report on.
-- reactions: none, because nothing happened to the sessions: the values restate what each row held.
ALTER TABLE "session_agent_state" ADD COLUMN "error_retryable" boolean;--> statement-breakpoint
ALTER TABLE "session_agent_state" ADD COLUMN "error_detail" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "final_activity_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "final_turn_finished_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "final_state_json" json;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "starts_with_prompt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "sessions" AS s SET
  "final_activity_at" = s."last_active_at",
  "final_turn_finished_at" = s."last_active_at",
  "final_state_json" = v."final_state",
  "asks_user" = s."deleted_at" IS NULL AND s."archived" = false AND (
    v."final_state" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "offers" AS o
      WHERE o."workspace_id" = s."workspace_id" AND o."session_id" = s."id"
        AND o."created_at" <> '-infinity'::timestamptz AND o."input_seen_at" IS NULL))
FROM (
  SELECT r."workspace_id", r."id",
    CASE WHEN json_typeof(r."agent_state_json") = 'object' THEN
      CASE WHEN json_typeof(r."agent_state_json" -> 'since') = 'string' THEN
        CASE r."agent_state_json" ->> 'phase'
          WHEN 'needs_user' THEN CASE WHEN json_typeof(r."agent_state_json" -> 'need') = 'object'
            THEN json_build_object('state', 'blocked', 'since', r."agent_state_json" ->> 'since', 'need', r."agent_state_json" -> 'need')
            ELSE json_build_object('state', 'blocked', 'since', r."agent_state_json" ->> 'since') END
          WHEN 'errored' THEN CASE WHEN json_typeof(r."agent_state_json" -> 'error') = 'object'
            THEN json_build_object('state', 'error', 'since', r."agent_state_json" ->> 'since', 'error', r."agent_state_json" -> 'error')
            ELSE json_build_object('state', 'error', 'since', r."agent_state_json" ->> 'since') END
        END
      END
    END AS "final_state"
  FROM "sessions" AS r
) AS v
WHERE v."workspace_id" = s."workspace_id" AND v."id" = s."id";
--> statement-breakpoint
INSERT INTO sync_kind (workspace_id, kind, generation) SELECT feed.workspace_id, bumped.kind, 1 FROM sync_feed AS feed, (SELECT 'session' AS kind) AS bumped WHERE true ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = sync_kind.generation + 1;
--> statement-breakpoint
INSERT INTO schema_floor (id, floor) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET floor = excluded.floor WHERE schema_floor.floor < excluded.floor;
