const DOWN_SQL = `
  DO $migration_021_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 021 is forward-only; use a separately reviewed forward repair.';
  END $migration_021_forward_only$;
`;

export const up = (pgm) => {
  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 021_event_creator_preflight */
    DO $migration_021_event_creator_preflight$ DECLARE
      permission_function_owner oid;
      permission_function_is_definer boolean;
      event_guard_owner oid;
      event_guard_is_definer boolean;
      audit_guard_owner oid;
      audit_guard_is_definer boolean;
      current_role_oid oid;
      current_role_is_superuser boolean;
    BEGIN
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT proc.proowner, proc.prosecdef
        INTO permission_function_owner, permission_function_is_definer
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_event_has_permission(uuid,text,text)'
       )::oid;
      SELECT proc.proowner, proc.prosecdef
        INTO event_guard_owner, event_guard_is_definer
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_guard_tournament_event()'
       )::oid;
      SELECT proc.proowner, proc.prosecdef
        INTO audit_guard_owner, audit_guard_is_definer
        FROM pg_catalog.pg_proc AS proc
       WHERE proc.oid = pg_catalog.to_regprocedure(
         'public.breakdish_validate_tournament_event_audit()'
       )::oid;

      IF permission_function_owner IS NULL OR event_guard_owner IS NULL OR audit_guard_owner IS NULL THEN
        RAISE EXCEPTION 'Migration 021 requires the three existing Migration 015 event authorization functions.';
      END IF;
      IF permission_function_is_definer IS DISTINCT FROM false OR
         event_guard_is_definer IS DISTINCT FROM false OR audit_guard_is_definer IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'Migration 021 requires the existing event authorization functions to remain SECURITY INVOKER.';
      END IF;
      IF current_role_is_superuser IS DISTINCT FROM true AND
         (permission_function_owner IS DISTINCT FROM current_role_oid OR
          event_guard_owner IS DISTINCT FROM current_role_oid OR
          audit_guard_owner IS DISTINCT FROM current_role_oid) THEN
        RAISE EXCEPTION 'Migration 021 requires ownership of the existing event authorization functions or a superuser executor.';
      END IF;
    END $migration_021_event_creator_preflight$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 021_event_creator_ownership */
    CREATE OR REPLACE FUNCTION public.breakdish_event_has_permission(
      event_key uuid, user_key text, permission_key text
    ) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT coalesce(permission_key IN (
        'view_private','manage_event','manage_entries','manage_draw','manage_tables',
        'manage_publication','manage_disputes'
      ),false) AND user_key IS NOT NULL AND (
        EXISTS (
          SELECT 1 FROM public.tournament_events AS event_row
           WHERE event_row.id=event_key AND event_row.created_by=user_key
        ) OR
        EXISTS (
          SELECT 1 FROM public.platform_roles
           WHERE user_id=user_key AND role='super_admin'
        ) OR
        EXISTS (
          SELECT 1 FROM public.tournament_event_assignments AS assignment
           WHERE assignment.event_id=event_key AND assignment.user_id=user_key
             AND assignment.revoked_at IS NULL
             AND assignment.permissions -> permission_key = 'true'::jsonb
        )
      );
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_event_has_permission(uuid,text,text) FROM PUBLIC;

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
        IF NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
          RAISE EXCEPTION 'Event access assignments require a verified Super Admin.'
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
          )) AND
          NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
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

    CREATE OR REPLACE FUNCTION public.breakdish_guard_tournament_event() RETURNS trigger
      LANGUAGE plpgsql AS $$
    DECLARE actor_id text;
            frozen boolean;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Tournament events are retained as historical records.'
          USING ERRCODE='55000', CONSTRAINT='tournament_event_retained';
      END IF;
      IF TG_OP = 'INSERT' THEN
        IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id THEN
          RAISE EXCEPTION 'Creating an event requires the authenticated registered creator.'
            USING ERRCODE='23514', CONSTRAINT='tournament_event_create_actor_required';
        END IF;
        NEW.publication_status := 'unpublished';
        NEW.registration_status := 'closed';
        RETURN NEW;
      END IF;
      IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
        RAISE EXCEPTION 'Event changes require an authenticated actor and preserve the creator.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_actor_required';
      END IF;
      SELECT EXISTS (SELECT 1 FROM public.competition_entries
          WHERE tournament_event_id=OLD.id AND status NOT IN ('rejected','withdrawn'))
        OR EXISTS (SELECT 1 FROM public.matches WHERE tournament_event_id=OLD.id AND status <> 'cancelled')
        OR EXISTS (SELECT 1 FROM public.tournament_event_draws WHERE event_id=OLD.id)
        INTO frozen;
      IF (NEW.event_kind IS DISTINCT FROM OLD.event_kind OR NEW.competition_type IS DISTINCT FROM OLD.competition_type)
         AND frozen THEN
        RAISE EXCEPTION 'Event category and format are frozen after entries or fixtures exist.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_identity_frozen';
      END IF;
      IF NEW.publication_status IS DISTINCT FROM OLD.publication_status AND
         NOT public.breakdish_event_has_permission(OLD.id, actor_id, 'manage_publication') THEN
        RAISE EXCEPTION 'The actor lacks publication permission for this event change.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_permission_required';
      END IF;
      IF NEW.registration_status IS DISTINCT FROM OLD.registration_status AND
         NOT public.breakdish_event_has_permission(OLD.id, actor_id, 'manage_entries') THEN
        RAISE EXCEPTION 'The actor lacks entry permission for this event change.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_permission_required';
      END IF;
      IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.description IS DISTINCT FROM OLD.description OR
          NEW.venue IS DISTINCT FROM OLD.venue OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR
          NEW.ends_at IS DISTINCT FROM OLD.ends_at OR NEW.registration_deadline IS DISTINCT FROM OLD.registration_deadline OR
          NEW.capacity IS DISTINCT FROM OLD.capacity OR NEW.rules_snapshot IS DISTINCT FROM OLD.rules_snapshot OR
          NEW.event_kind IS DISTINCT FROM OLD.event_kind OR NEW.competition_type IS DISTINCT FROM OLD.competition_type OR
          NEW.status IS DISTINCT FROM OLD.status) AND
         NOT public.breakdish_event_has_permission(OLD.id, actor_id, 'manage_event') THEN
        RAISE EXCEPTION 'The actor lacks the required permission for this event change.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_permission_required';
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (OLD.status='draft' AND NEW.status IN ('in_progress','cancelled')) OR
        (OLD.status='registration_open' AND NEW.status IN ('in_progress','completed','cancelled')) OR
        (OLD.status='in_progress' AND NEW.status IN ('completed','cancelled'))
      ) THEN
        RAISE EXCEPTION 'Invalid event lifecycle transition.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_lifecycle_transition';
      END IF;
      IF NEW.status='in_progress' AND NEW.registration_status<>'closed' THEN
        RAISE EXCEPTION 'Close event registration before starting the event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_registration_must_close';
      END IF;
      IF NEW.status='in_progress' AND (
        SELECT draw_row.status FROM public.tournament_event_draws AS draw_row
         WHERE draw_row.event_id=NEW.id ORDER BY draw_row.version DESC LIMIT 1
      ) IS DISTINCT FROM 'confirmed' THEN
        RAISE EXCEPTION 'Confirm a reviewed event draw before starting the event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_draw_required';
      END IF;
      IF NEW.status='completed' AND (
        NOT EXISTS (SELECT 1 FROM public.matches WHERE tournament_event_id=NEW.id) OR
        EXISTS (SELECT 1 FROM public.matches WHERE tournament_event_id=NEW.id AND status NOT IN ('completed','cancelled'))
      ) THEN
        RAISE EXCEPTION 'All event fixtures must be completed or cancelled before the event is completed.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_fixtures_incomplete';
      END IF;
      IF OLD.publication_status='published' AND NEW.publication_status='published' AND
         (NEW.name IS DISTINCT FROM OLD.name OR NEW.description IS DISTINCT FROM OLD.description OR
          NEW.competition_type IS DISTINCT FROM OLD.competition_type OR NEW.starts_at IS DISTINCT FROM OLD.starts_at OR
          NEW.ends_at IS DISTINCT FROM OLD.ends_at OR NEW.rules_snapshot IS DISTINCT FROM OLD.rules_snapshot) AND frozen THEN
        RAISE EXCEPTION 'Published event rules and identity cannot change after entries or fixtures exist.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_published_immutable';
      END IF;
      NEW.updated_at := pg_catalog.clock_timestamp();
      RETURN NEW;
    END;
    $$;
  `);
};

export const down = (pgm) => pgm.sql(DOWN_SQL);
