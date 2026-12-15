-- The app inherits pg_write_all_data. REVOKE on its login role cannot override
-- that membership, so an invoker trigger also refuses direct mutations (42501).
-- Owners/migrators remain trusted: they can alter the schema in any case.
REVOKE UPDATE, DELETE, TRUNCATE ON public.settings_audit_events,
  public.workspace_lifecycle_events FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.podium_guard_audit_mutation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'settings_audit_events'
    AND (
      pg_catalog.pg_has_role(CURRENT_USER,
        (SELECT relowner FROM pg_catalog.pg_class WHERE oid = TG_RELID), 'USAGE')
      -- Successive releases may mint different migration roles. Trust the
      -- maintenance functions' owner too, even before ownership is reassigned.
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_proc
        WHERE oid IN (
          pg_catalog.to_regprocedure('public.podium_prune_settings_audit_events(text,timestamptz,integer)'),
          pg_catalog.to_regprocedure('public.podium_purge_settings_audit_events(text)')
        ) AND pg_catalog.pg_has_role(CURRENT_USER, proowner, 'USAGE')
      )
    ) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'audit history is append-only' USING ERRCODE = '42501';
END
$guard$;
--> statement-breakpoint
CREATE TRIGGER settings_audit_events_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.settings_audit_events
FOR EACH STATEMENT EXECUTE FUNCTION public.podium_guard_audit_mutation();
--> statement-breakpoint
CREATE TRIGGER workspace_lifecycle_events_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.workspace_lifecycle_events
FOR EACH STATEMENT EXECUTE FUNCTION public.podium_guard_audit_mutation();
--> statement-breakpoint
-- Only expired rows, one workspace and a bounded oldest-first batch. No caller
-- can move the retention boundary forward to remove a recent event.
CREATE FUNCTION public.podium_prune_settings_audit_events(
  p_workspace text, p_cutoff timestamptz, p_limit integer
) RETURNS SETOF bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $prune$
BEGIN
  IF p_workspace IS NULL OR p_workspace = '' OR p_cutoff IS NULL
    OR p_cutoff > statement_timestamp() - interval '400 days'
    OR p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'invalid audit retention boundary or batch' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY DELETE FROM public.settings_audit_events AS audit
    WHERE audit.workspace_id = p_workspace AND audit.id IN (
      SELECT oldest.id FROM public.settings_audit_events AS oldest
      WHERE oldest.workspace_id = p_workspace AND oldest.created_at < p_cutoff
      ORDER BY oldest.created_at, oldest.id LIMIT p_limit
    ) RETURNING audit.id;
END
$prune$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.podium_prune_settings_audit_events(text, timestamptz, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.podium_prune_settings_audit_events(text, timestamptz, integer) TO pg_write_all_data;
--> statement-breakpoint
-- A purge may remove recent events only after the lifecycle started deletion.
-- The lifecycle trail itself is retained as the workspace's tombstone.
CREATE FUNCTION public.podium_purge_settings_audit_events(p_workspace text)
RETURNS SETOF bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $purge$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.workspace_state AS state
    JOIN public.workspace_suspensions AS suspension USING (workspace_id)
    WHERE state.workspace_id = p_workspace AND state.purge_started_at IS NOT NULL
      AND suspension.kind = 'deletion' AND suspension.level = 'deleting'
  ) THEN
    RAISE EXCEPTION 'audit purge requires a deleting workspace' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY DELETE FROM public.settings_audit_events AS audit
    WHERE audit.workspace_id = p_workspace AND audit.id IN (
      SELECT batch.id FROM public.settings_audit_events AS batch
      WHERE batch.workspace_id = p_workspace ORDER BY batch.id LIMIT 5000
    ) RETURNING audit.id;
END
$purge$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.podium_purge_settings_audit_events(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.podium_purge_settings_audit_events(text) TO pg_write_all_data;
