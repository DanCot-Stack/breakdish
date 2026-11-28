const DOWN_SQL = `
  DO $migration_022_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 022 is forward-only; use a separately reviewed forward repair.';
  END $migration_022_forward_only$;
`;

export const up = (pgm) => {
  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 022_event_admin_preflight */
    DO $migration_022_event_admin_preflight$ DECLARE
      current_role_oid oid;
      current_role_is_superuser boolean;
      permission_function_owner oid;
      permission_function_is_definer boolean;
      assignment_guard_owner oid;
      assignment_guard_is_definer boolean;
      audit_guard_owner oid;
      audit_guard_is_definer boolean;
      assignment_audit_owner oid;
      assignment_audit_is_definer boolean;
      permission_function_definition text;
      assignment_trigger_count integer;
      audit_trigger_count integer;
      assignment_audit_trigger_count integer;
    BEGIN
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT proc.proowner, proc.prosecdef, pg_catalog.regexp_replace(
          pg_catalog.lower(pg_catalog.pg_get_functiondef(proc.oid)), '\\s', '', 'g')
        INTO permission_function_owner, permission_function_is_definer, permission_function_definition
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_event_has_permission(uuid,text,text)'
       )::oid;
      SELECT proc.proowner, proc.prosecdef
        INTO assignment_guard_owner, assignment_guard_is_definer
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_validate_event_assignment()'
       )::oid;
      SELECT proc.proowner, proc.prosecdef
        INTO audit_guard_owner, audit_guard_is_definer
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_validate_tournament_event_audit()'
       )::oid;
      SELECT proc.proowner, proc.prosecdef
        INTO assignment_audit_owner, assignment_audit_is_definer
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_audit_event_assignment()'
       )::oid;
      SELECT count(*)::integer INTO assignment_trigger_count
        FROM pg_catalog.pg_trigger trigger_row
        JOIN pg_catalog.pg_class relation_row ON relation_row.oid=trigger_row.tgrelid
        JOIN pg_catalog.pg_namespace schema ON schema.oid=relation_row.relnamespace
        JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
        JOIN pg_catalog.pg_namespace function_schema ON function_schema.oid=function_row.pronamespace
       WHERE schema.nspname='public' AND relation_row.relname='tournament_event_assignments'
         AND trigger_row.tgname='tournament_event_assignments_validate' AND NOT trigger_row.tgisinternal
         AND function_schema.nspname='public' AND function_row.proname='breakdish_validate_event_assignment'
          AND function_row.oid = pg_catalog.to_regprocedure(
            'public.breakdish_validate_event_assignment()'
          )::oid
         AND trigger_row.tgenabled IN ('O','A');
      SELECT count(*)::integer INTO audit_trigger_count
        FROM pg_catalog.pg_trigger trigger_row
        JOIN pg_catalog.pg_class relation_row ON relation_row.oid=trigger_row.tgrelid
        JOIN pg_catalog.pg_namespace schema ON schema.oid=relation_row.relnamespace
        JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
        JOIN pg_catalog.pg_namespace function_schema ON function_schema.oid=function_row.pronamespace
       WHERE schema.nspname='public' AND relation_row.relname='tournament_event_audit'
         AND trigger_row.tgname='tournament_event_audit_validate' AND NOT trigger_row.tgisinternal
         AND function_schema.nspname='public' AND function_row.proname='breakdish_validate_tournament_event_audit'
          AND function_row.oid = pg_catalog.to_regprocedure(
            'public.breakdish_validate_tournament_event_audit()'
          )::oid
         AND trigger_row.tgenabled IN ('O','A');
      SELECT count(*)::integer INTO assignment_audit_trigger_count
        FROM pg_catalog.pg_trigger trigger_row
        JOIN pg_catalog.pg_class relation_row ON relation_row.oid=trigger_row.tgrelid
        JOIN pg_catalog.pg_namespace schema ON schema.oid=relation_row.relnamespace
        JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
        JOIN pg_catalog.pg_namespace function_schema ON function_schema.oid=function_row.pronamespace
       WHERE schema.nspname='public' AND relation_row.relname='tournament_event_assignments'
         AND trigger_row.tgname='tournament_event_assignments_audit' AND NOT trigger_row.tgisinternal
         AND function_schema.nspname='public' AND function_row.proname='breakdish_audit_event_assignment'
          AND function_row.oid = pg_catalog.to_regprocedure(
            'public.breakdish_audit_event_assignment()'
          )::oid
         AND trigger_row.tgenabled IN ('O','A');

      IF permission_function_owner IS NULL OR assignment_guard_owner IS NULL OR audit_guard_owner IS NULL OR
         assignment_audit_owner IS NULL OR assignment_trigger_count<>1 OR audit_trigger_count<>1 OR
         assignment_audit_trigger_count<>1 THEN
        RAISE EXCEPTION 'Migration 022 requires the Migration 015/021 event authorization objects and enabled audit guards.';
      END IF;
      IF permission_function_is_definer IS DISTINCT FROM false OR
         assignment_guard_is_definer IS DISTINCT FROM false OR audit_guard_is_definer IS DISTINCT FROM false OR
         assignment_audit_is_definer IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'Migration 022 requires the event authorization and audit guards to remain SECURITY INVOKER.';
      END IF;
      IF current_role_is_superuser IS DISTINCT FROM true AND
         (permission_function_owner IS DISTINCT FROM current_role_oid OR
          assignment_guard_owner IS DISTINCT FROM current_role_oid OR audit_guard_owner IS DISTINCT FROM current_role_oid OR
          assignment_audit_owner IS DISTINCT FROM current_role_oid) THEN
        RAISE EXCEPTION 'Migration 022 requires ownership of each event authorization function or a superuser executor.';
      END IF;
      IF position('event_row.created_by=user_key' IN permission_function_definition)=0 OR
         position('role=''super_admin''' IN permission_function_definition)=0 OR
         position('assignment.revoked_atisnull' IN permission_function_definition)=0 THEN
        RAISE EXCEPTION 'Migration 022 requires Migration 021 immutable-creator, Super Admin and active-assignment authorization.';
      END IF;
    END $migration_022_event_admin_preflight$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 022_owner_or_super_admin_assignments */
    CREATE OR REPLACE FUNCTION public.breakdish_validate_event_assignment() RETURNS trigger
      LANGUAGE plpgsql AS $$
    DECLARE
      actor_id text;
      event_owner_id text;
      key_name text;
      permission_value jsonb;
      actor_is_super_admin boolean;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      SELECT event_row.created_by INTO event_owner_id
        FROM public.tournament_events AS event_row WHERE event_row.id=NEW.event_id FOR KEY SHARE;
      SELECT EXISTS (SELECT 1 FROM public.platform_roles
        WHERE user_id=actor_id AND role='super_admin') INTO actor_is_super_admin;
      IF actor_id IS NULL OR event_owner_id IS NULL OR
         actor_id IS DISTINCT FROM coalesce(NEW.revoked_by, NEW.granted_by) OR
         (actor_id IS DISTINCT FROM event_owner_id AND NOT actor_is_super_admin) THEN
        RAISE EXCEPTION 'Event administrator changes require the immutable event owner or a verified Super Admin.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_owner_or_super_admin';
      END IF;
      IF TG_OP='INSERT' THEN
        IF NEW.user_id=actor_id OR NEW.user_id=event_owner_id OR NEW.revoked_by IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.revocation_reason IS NOT NULL THEN
          RAISE EXCEPTION 'Event owners cannot appoint themselves, replace event ownership, or create revoked assignments.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_target_protected';
        END IF;
        NEW.granted_at := pg_catalog.clock_timestamp();
      ELSE
        IF OLD.event_id IS DISTINCT FROM NEW.event_id OR OLD.user_id IS DISTINCT FROM NEW.user_id OR
           OLD.role IS DISTINCT FROM NEW.role OR OLD.permissions IS DISTINCT FROM NEW.permissions OR
           OLD.granted_by IS DISTINCT FROM NEW.granted_by OR OLD.granted_at IS DISTINCT FROM NEW.granted_at OR
           OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS DISTINCT FROM actor_id OR
           NEW.revocation_reason IS NULL OR length(trim(NEW.revocation_reason))=0 THEN
          RAISE EXCEPTION 'Event assignments are immutable; an active assignment can only be revoked with an actor and reason.'
            USING ERRCODE='55000', CONSTRAINT='tournament_event_assignment_immutable';
        END IF;
        NEW.revoked_at := pg_catalog.clock_timestamp();
      END IF;
      IF jsonb_typeof(NEW.permissions) <> 'object' THEN
        RAISE EXCEPTION 'Event permissions must be an explicit object.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_permissions';
      END IF;
      FOR key_name, permission_value IN SELECT key, value FROM jsonb_each(NEW.permissions) LOOP
        IF key_name NOT IN ('view_private','manage_event','manage_entries','manage_draw','manage_tables','manage_publication','manage_disputes')
           OR jsonb_typeof(permission_value) <> 'boolean' THEN
          RAISE EXCEPTION 'Event permissions contain an unsupported value.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_assignment_permissions';
        END IF;
      END LOOP;
      RETURN NEW;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.breakdish_validate_tournament_event_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
         NOT EXISTS (SELECT 1 FROM public.tournament_events WHERE id=NEW.event_id) THEN
        RAISE EXCEPTION 'Event audit records must match the authenticated event scope.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_actor_scope';
      END IF;
      IF NEW.action='event_created' THEN
        IF NOT EXISTS (SELECT 1 FROM public.tournament_events
          WHERE id=NEW.event_id AND created_by=actor_id) THEN
          RAISE EXCEPTION 'Event creation history requires the authenticated event creator.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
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
        IF NOT EXISTS (SELECT 1 FROM public.competition_entries ce
          JOIN public.competition_entry_participants ep ON ep.entry_id=ce.id
          WHERE ce.id=NEW.entity_id AND ce.tournament_event_id=NEW.event_id AND ep.added_by=actor_id) AND
          NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Participant registration history requires the registering account or event entry manager.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action='participant_confirmation_changed' THEN
        IF NOT EXISTS (SELECT 1 FROM public.competition_entries ce
          JOIN public.competition_entry_participants ep ON ep.entry_id=ce.id
          WHERE ce.id=NEW.entity_id AND ce.tournament_event_id=NEW.event_id AND ep.user_id=actor_id) THEN
          RAISE EXCEPTION 'Participation confirmation history requires the affected registered participant.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_team_created','team_member_invited','team_member_confirmation_changed') THEN
        IF NOT EXISTS (SELECT 1 FROM public.tournament_event_teams team_row
          WHERE team_row.id=NEW.entity_id AND team_row.event_id=NEW.event_id
            AND (team_row.created_by=actor_id OR team_row.captain_user_id=actor_id)) AND
          NOT (NEW.action='team_member_confirmation_changed' AND EXISTS (
            SELECT 1 FROM public.tournament_event_team_members member_row
            WHERE member_row.event_team_id=NEW.entity_id AND member_row.event_id=NEW.event_id
              AND member_row.user_id=actor_id
          )) AND NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Event team history requires an authorised captain or entry manager.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_published','event_unpublished') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_publication') THEN
          RAISE EXCEPTION 'Publication history requires event-scoped publication permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('registration_opened','registration_closed','registration_reason_recorded','entry_reviewed') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
          RAISE EXCEPTION 'Registration history requires event-scoped entry permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('draw_created','draw_confirmed') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') THEN
          RAISE EXCEPTION 'Draw history requires event-scoped draw permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NEW.action IN ('event_venue_added','table_assigned','table_released') THEN
        IF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') THEN
          RAISE EXCEPTION 'Venue and table history requires event-scoped table permission.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
        END IF;
      ELSIF NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_event') THEN
        RAISE EXCEPTION 'Event history requires event-scoped management permission.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_audit_permission';
      END IF;
      RETURN NEW;
    END;
    $$;

    CREATE OR REPLACE FUNCTION public.breakdish_audit_event_assignment() RETURNS trigger
      LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      INSERT INTO public.tournament_event_audit(event_id,actor_user_id,action,entity_type,entity_id,reason,details)
        VALUES(NEW.event_id,actor_id,
          CASE WHEN TG_OP='INSERT' THEN 'access_granted' ELSE 'access_revoked' END,
          'assignment',NEW.id,NEW.revocation_reason,
          jsonb_build_object('role',NEW.role,'active',NEW.revoked_at IS NULL,'targetUserId',NEW.user_id));
      RETURN NEW;
    END;
    $$;
  `);
};

export const down = (pgm) => pgm.sql(DOWN_SQL);
