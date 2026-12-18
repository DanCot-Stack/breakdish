const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

const DOWN_SQL = `
  DO $migration_024_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 024 is forward-only; table-release audit history must be preserved.';
  END $migration_024_forward_only$;
`;

function quoteApiRole(role) {
  if (!API_ROLE_PATTERN.test(role)) {
    throw new Error("API_DATABASE_ROLE must be a PostgreSQL role identifier, not a connection string.");
  }
  return `"${role.replaceAll('"', '""')}"`;
}

function literal(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

export const up = (pgm) => {
  const apiRole = process.env.API_DATABASE_ROLE;
  if (!apiRole) throw new Error("API_DATABASE_ROLE is required before Migration 024 can verify table-release permissions.");
  const apiRoleIdentifier = quoteApiRole(apiRole);
  const apiRoleLiteral = literal(apiRole);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 024_event_table_release_preflight */
    DO $migration_024_event_table_release_preflight$ DECLARE
      current_role_oid oid;
      current_role_is_superuser boolean;
      api_role_oid oid;
      api_role_is_superuser boolean;
      assignment_table_oid oid;
      assignment_trigger_function_oid oid;
      event_audit_function_oid oid;
      assignment_function_is_definer boolean;
      event_audit_function_is_definer boolean;
      assignment_trigger_count integer;
      event_audit_trigger_count integer;
    BEGIN
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT oid, rolsuper INTO api_role_oid, api_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=${apiRoleLiteral};
      SELECT relation_row.oid INTO assignment_table_oid
        FROM pg_catalog.pg_class relation_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation_row.relnamespace
       WHERE schema_row.nspname='public' AND relation_row.relname='tournament_table_assignments'
         AND relation_row.relkind='r';
      SELECT function_row.oid INTO assignment_trigger_function_oid
        FROM pg_catalog.pg_proc function_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
       WHERE schema_row.nspname='public' AND function_row.proname='breakdish_validate_tournament_table_assignment'
         AND pg_catalog.pg_get_function_identity_arguments(function_row.oid)='';
      SELECT function_row.oid INTO event_audit_function_oid
        FROM pg_catalog.pg_proc function_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
       WHERE schema_row.nspname='public' AND function_row.proname='breakdish_validate_tournament_event_audit'
         AND pg_catalog.pg_get_function_identity_arguments(function_row.oid)='';
      SELECT function_row.prosecdef INTO assignment_function_is_definer
        FROM pg_catalog.pg_proc function_row WHERE function_row.oid=assignment_trigger_function_oid;
      SELECT function_row.prosecdef INTO event_audit_function_is_definer
        FROM pg_catalog.pg_proc function_row WHERE function_row.oid=event_audit_function_oid;
      SELECT count(*)::integer INTO assignment_trigger_count
        FROM pg_catalog.pg_trigger trigger_row
       WHERE trigger_row.tgrelid=assignment_table_oid AND trigger_row.tgname='tournament_table_assignments_validate'
         AND trigger_row.tgfoid=assignment_trigger_function_oid AND NOT trigger_row.tgisinternal
         AND trigger_row.tgenabled IN ('O','A');
      SELECT count(*)::integer INTO event_audit_trigger_count
        FROM pg_catalog.pg_trigger trigger_row
        JOIN pg_catalog.pg_class relation_row ON relation_row.oid=trigger_row.tgrelid
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation_row.relnamespace
       WHERE schema_row.nspname='public' AND relation_row.relname='tournament_event_audit'
         AND trigger_row.tgname='tournament_event_audit_validate'
         AND trigger_row.tgfoid=event_audit_function_oid AND NOT trigger_row.tgisinternal
         AND trigger_row.tgenabled IN ('O','A');

      IF current_role_oid IS NULL OR assignment_table_oid IS NULL OR assignment_trigger_function_oid IS NULL OR
         event_audit_function_oid IS NULL OR assignment_trigger_count<>1 OR event_audit_trigger_count<>1 THEN
        RAISE EXCEPTION 'Migration 024 requires the existing event table-assignment and append-only audit validation triggers.';
      END IF;
      IF api_role_oid IS NULL OR api_role_is_superuser IS DISTINCT FROM false OR
         NOT pg_catalog.has_table_privilege(api_role_oid,assignment_table_oid,'UPDATE') THEN
        RAISE EXCEPTION 'Migration 024 requires the configured non-superuser API role to retain its existing table-assignment update capability.';
      END IF;
      IF current_role_is_superuser IS DISTINCT FROM true AND EXISTS (
        SELECT 1 FROM (VALUES (assignment_trigger_function_oid),(event_audit_function_oid)) AS target(function_oid)
        JOIN pg_catalog.pg_proc function_row ON function_row.oid=target.function_oid
        WHERE function_row.proowner IS DISTINCT FROM current_role_oid
      ) THEN
        RAISE EXCEPTION 'Migration 024 must run as the owner of the existing event assignment validation functions or as a superuser.';
      END IF;
      IF assignment_function_is_definer IS DISTINCT FROM false OR event_audit_function_is_definer IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'Migration 024 refuses to replace an unexpected SECURITY DEFINER event validation trigger.';
      END IF;
      IF api_role_oid IN (
        SELECT function_row.proowner FROM pg_catalog.pg_proc function_row
        WHERE function_row.oid IN (assignment_trigger_function_oid,event_audit_function_oid)
      ) THEN
        RAISE EXCEPTION 'Migration 024 refuses to make the API role an owner of event validation functions.';
      END IF;
    END $migration_024_event_table_release_preflight$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 024_event_table_release_guard */
    CREATE OR REPLACE FUNCTION public.breakdish_validate_tournament_table_assignment()
      RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
    DECLARE actor_id text;
            match_event uuid;
            match_status text;
            match_scheduled_at timestamptz;
            auto_release boolean := false;
    BEGIN
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Table assignments are retained as event history.' USING ERRCODE='55000', CONSTRAINT='tournament_table_assignment_immutable';
      END IF;
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP='UPDATE' AND OLD.status='reserved' AND NEW.status='released'
         AND current_setting('breakdish.automatic_match_table_release',true)='on'
         AND current_setting('breakdish.audit_action',true)='match_finalized' THEN
        SELECT EXISTS (
          SELECT 1 FROM public.matches match_row
          JOIN public.match_scoreboard scoreboard_row ON scoreboard_row.match_id=match_row.id
          WHERE match_row.id=OLD.match_id AND match_row.tournament_event_id=OLD.event_id
            AND match_row.match_type='tournament_flyer' AND match_row.status='completed'
            AND scoreboard_row.winner_side IN (1,2)
            AND (EXISTS (SELECT 1 FROM public.tournament_events event_row
                          WHERE event_row.id=OLD.event_id AND event_row.created_by=actor_id) OR EXISTS (
              SELECT 1 FROM public.match_participants participant_row
               WHERE participant_row.match_id=match_row.id AND participant_row.user_id=actor_id
            ) OR EXISTS (
              SELECT 1 FROM public.tournament_event_assignments assignment_row
               WHERE assignment_row.event_id=OLD.event_id AND assignment_row.user_id=actor_id
                 AND assignment_row.revoked_at IS NULL
                 AND assignment_row.permissions -> 'manage_disputes' = 'true'::jsonb
            ))
        ) INTO auto_release;
      END IF;
      IF actor_id IS NULL OR NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables')
         AND NOT auto_release THEN
        RAISE EXCEPTION 'Table assignment requires event-scoped table permission or an authorized completed-match release.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_permission';
      END IF;
      IF TG_OP='UPDATE' THEN
        IF OLD.status<>'reserved' OR NEW.status<>'released' OR NEW.released_by IS DISTINCT FROM actor_id OR
          NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.match_id IS DISTINCT FROM OLD.match_id OR
          NEW.venue_id IS DISTINCT FROM OLD.venue_id OR NEW.venue_table_id IS DISTINCT FROM OLD.venue_table_id OR
          NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.ends_at IS DISTINCT FROM OLD.ends_at OR
          NEW.assigned_by IS DISTINCT FROM OLD.assIGNED_BY OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at OR
          NEW.released_at IS NULL OR NEW.release_reason IS NULL OR length(pg_catalog.btrim(NEW.release_reason))<10 THEN
          RAISE EXCEPTION 'A table assignment can only be released once; create a new record for changes.'
            USING ERRCODE='55000', CONSTRAINT='tournament_table_assignment_immutable';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.assigned_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Table assignments must be attributed to the authenticated organiser.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_actor';
      END IF;
      SELECT tournament_event_id,status,scheduled_at INTO match_event,match_status,match_scheduled_at
        FROM public.matches WHERE id=NEW.match_id FOR SHARE;
      IF match_event IS DISTINCT FROM NEW.event_id OR match_status IS DISTINCT FROM 'scheduled' OR
        match_scheduled_at IS NULL OR NEW.starts_at IS DISTINCT FROM match_scheduled_at OR NOT EXISTS (
        SELECT 1 FROM public.matches match_row
        JOIN public.tournament_events event_row ON event_row.id=match_row.tournament_event_id
        JOIN public.tournament_event_venues event_venue_row ON event_venue_row.event_id=event_row.id
        JOIN public.venues venue_row ON venue_row.id=event_venue_row.venue_id
        JOIN public.venue_tables table_row ON table_row.venue_id=venue_row.id
        WHERE match_row.id=NEW.match_id AND match_row.tournament_event_id=NEW.event_id
          AND event_venue_row.venue_id=NEW.venue_id AND table_row.id=NEW.venue_table_id
          AND venue_row.verification_status='verified' AND table_row.active
      ) OR NEW.ends_at<=NEW.starts_at THEN
        RAISE EXCEPTION 'The fixture, verified venue and active table must be linked to this event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_scope';
      END IF;
      PERFORM 1 FROM public.venue_tables WHERE id=NEW.venue_table_id FOR UPDATE;
      IF NEW.status='reserved' AND EXISTS (
        SELECT 1 FROM public.tournament_table_assignments assignment_row
        WHERE assignment_row.venue_table_id=NEW.venue_table_id AND assignment_row.status='reserved'
          AND assignment_row.id IS DISTINCT FROM NEW.id AND assignment_row.starts_at<NEW.ends_at
          AND NEW.starts_at<assignment_row.ends_at
      ) THEN
        RAISE EXCEPTION 'The physical table is already reserved during this time.'
          USING ERRCODE='23514', CONSTRAINT='tournament_table_overlap';
      END IF;
      RETURN NEW;
    END;
    $$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 024_event_audit_release_guard */
    CREATE OR REPLACE FUNCTION public.breakdish_validate_tournament_event_audit()
      RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
    DECLARE actor_id text;
            automatic_release_authorized boolean := false;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
         NOT EXISTS (SELECT 1 FROM public.tournament_events WHERE id=NEW.event_id) THEN
        RAISE EXCEPTION 'Event audit records must match the authenticated event scope.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_actor_scope';
      END IF;
      IF NEW.action='event_created' THEN
        IF NOT EXISTS (SELECT 1 FROM public.tournament_events WHERE id=NEW.event_id AND created_by=actor_id) THEN
          RAISE EXCEPTION 'Event creation history requires the authenticated event creator.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('access_granted','access_revoked') THEN
        IF NEW.entity_type IS DISTINCT FROM 'assignment' OR NEW.entity_id IS NULL OR NOT (
          EXISTS (SELECT 1 FROM public.tournament_events
            WHERE id=NEW.event_id AND created_by=actor_id) OR
          EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin')
        ) OR NOT EXISTS (
          SELECT 1 FROM public.tournament_event_assignments assignment
           WHERE assignment.id=NEW.entity_id AND assignment.event_id=NEW.event_id AND
             ((NEW.action='access_granted' AND assignment.granted_by=actor_id AND assignment.revoked_at IS NULL) OR
              (NEW.action='access_revoked' AND assignment.revoked_by=actor_id AND assignment.revoked_at IS NOT NULL AND
                NEW.reason IS NOT DISTINCT FROM assignment.revocation_reason))
        ) THEN
          RAISE EXCEPTION 'Event access history requires an owner or Super Admin action matching the immutable assignment.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action='participant_added' THEN
        IF NOT EXISTS (SELECT 1 FROM public.competition_entries ce JOIN public.competition_entry_participants ep ON ep.entry_id=ce.id
          WHERE ce.id=NEW.entity_id AND ce.tournament_event_id=NEW.event_id AND ep.added_by=actor_id) AND
          NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Participant registration history requires the registering account or event entry manager.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action='participant_confirmation_changed' THEN
        IF NOT EXISTS (SELECT 1 FROM public.competition_entries ce JOIN public.competition_entry_participants ep ON ep.entry_id=ce.id
          WHERE ce.id=NEW.entity_id AND ce.tournament_event_id=NEW.event_id AND ep.user_id=actor_id) THEN
          RAISE EXCEPTION 'Participation confirmation history requires the affected registered participant.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_team_created','team_member_invited','team_member_confirmation_changed') THEN
        IF NOT EXISTS (SELECT 1 FROM public.tournament_event_teams team_row WHERE team_row.id=NEW.entity_id AND team_row.event_id=NEW.event_id
             AND (team_row.created_by=actor_id OR team_row.captain_user_id=actor_id)) AND
           NOT (NEW.action='team_member_confirmation_changed' AND EXISTS (
             SELECT 1 FROM public.tournament_event_team_members member_row
             WHERE member_row.event_team_id=NEW.entity_id AND member_row.event_id=NEW.event_id AND member_row.user_id=actor_id
           )) AND NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Event team history requires an authorised captain or entry manager.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_published','event_unpublished') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_publication') THEN
          RAISE EXCEPTION 'Publication history requires event-scoped publication permission.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('registration_opened','registration_closed','registration_reason_recorded','entry_reviewed') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Registration history requires event-scoped entry permission.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('draw_created','draw_confirmed') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') THEN
          RAISE EXCEPTION 'Draw history requires event-scoped draw permission.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_venue_added','table_assigned','table_released') THEN
        IF NEW.action='table_released' AND NEW.entity_type='table_assignment'
           AND current_setting('breakdish.automatic_match_table_release',true)='on'
           AND current_setting('breakdish.audit_action',true)='match_finalized' THEN
          SELECT EXISTS (
            SELECT 1 FROM public.tournament_table_assignments assignment_row
            JOIN public.matches match_row ON match_row.id=assignment_row.match_id
            JOIN public.match_scoreboard scoreboard_row ON scoreboard_row.match_id=match_row.id
            WHERE assignment_row.id=NEW.entity_id AND assignment_row.event_id=NEW.event_id
              AND assignment_row.status='released' AND match_row.tournament_event_id=NEW.event_id
              AND match_row.match_type='tournament_flyer' AND match_row.status='completed'
              AND scoreboard_row.winner_side IN (1,2)
              AND (EXISTS (SELECT 1 FROM public.tournament_events event_row
                            WHERE event_row.id=NEW.event_id AND event_row.created_by=actor_id) OR EXISTS (
                SELECT 1 FROM public.match_participants participant_row
                 WHERE participant_row.match_id=match_row.id AND participant_row.user_id=actor_id
              ) OR EXISTS (
                SELECT 1 FROM public.tournament_event_assignments role_row
                 WHERE role_row.event_id=NEW.event_id AND role_row.user_id=actor_id
                   AND role_row.revoked_at IS NULL AND role_row.permissions -> 'manage_disputes'='true'::jsonb
              ))
          ) INTO automatic_release_authorized;
        END IF;
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables')
           AND NOT automatic_release_authorized THEN
          RAISE EXCEPTION 'Venue and table history requires table permission or an authorized completed-match release.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSE
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_event') THEN
          RAISE EXCEPTION 'Event history requires event-scoped management permission.' USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 024_event_table_release_postflight */
    DO $migration_024_event_table_release_postflight$ DECLARE
      api_role_oid oid;
      current_role_oid oid;
      current_role_is_superuser boolean;
      assignment_function_owner oid;
      event_audit_function_owner oid;
      assignment_function_is_definer boolean;
      event_audit_function_is_definer boolean;
      assignment_function_config text[];
      event_audit_function_config text[];
    BEGIN
      SELECT oid INTO api_role_oid FROM pg_catalog.pg_roles WHERE rolname=${apiRoleLiteral};
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT proowner,prosecdef,proconfig INTO assignment_function_owner,assignment_function_is_definer,assignment_function_config
        FROM pg_catalog.pg_proc WHERE oid='public.breakdish_validate_tournament_table_assignment()'::regprocedure;
      SELECT proowner,prosecdef,proconfig INTO event_audit_function_owner,event_audit_function_is_definer,event_audit_function_config
        FROM pg_catalog.pg_proc WHERE oid='public.breakdish_validate_tournament_event_audit()'::regprocedure;
      IF api_role_oid IS NULL OR
         current_role_oid IS NULL OR assignment_function_owner IS NULL OR event_audit_function_owner IS NULL OR
         assignment_function_is_definer IS DISTINCT FROM false OR event_audit_function_is_definer IS DISTINCT FROM false OR
         api_role_oid IN (assignment_function_owner,event_audit_function_owner) OR
         (current_role_is_superuser IS DISTINCT FROM true AND
           (assignment_function_owner IS DISTINCT FROM current_role_oid OR event_audit_function_owner IS DISTINCT FROM current_role_oid)) OR
         NOT EXISTS (SELECT 1 FROM unnest(assignment_function_config) AS config(config_value)
                      WHERE pg_catalog.regexp_replace(config.config_value,'[[:space:]]','','g')='search_path=pg_catalog,public,pg_temp') OR
         NOT EXISTS (SELECT 1 FROM unnest(event_audit_function_config) AS config(config_value)
                      WHERE pg_catalog.regexp_replace(config.config_value,'[[:space:]]','','g')='search_path=pg_catalog,public,pg_temp') OR
         NOT pg_catalog.has_table_privilege(api_role_oid,'public.tournament_table_assignments','UPDATE') OR
         NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_trigger trigger_row
           WHERE trigger_row.tgrelid='public.tournament_table_assignments'::regclass
             AND trigger_row.tgname='tournament_table_assignments_validate'
             AND trigger_row.tgfoid='public.breakdish_validate_tournament_table_assignment()'::regprocedure
             AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled IN ('O','A')
         ) OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_trigger trigger_row
           WHERE trigger_row.tgrelid='public.tournament_event_audit'::regclass
             AND trigger_row.tgname='tournament_event_audit_validate'
             AND trigger_row.tgfoid='public.breakdish_validate_tournament_event_audit()'::regprocedure
             AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled IN ('O','A')
         ) THEN
        RAISE EXCEPTION 'Migration 024 could not verify the guarded automatic-release trigger boundary.';
      END IF;
    END $migration_024_event_table_release_postflight$;
  `);
};

export const down = (pgm) => pgm.sql(DOWN_SQL);
