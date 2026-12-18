const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

const DOWN_SQL = `
  DO $migration_023_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 023 is forward-only; fixture-match links and their audit history must be preserved.';
  END $migration_023_forward_only$;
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
  if (!apiRole) throw new Error("API_DATABASE_ROLE is required before Migration 023 can grant the fixture-link runtime permissions.");
  const apiRoleIdentifier = quoteApiRole(apiRole);
  const apiRoleLiteral = literal(apiRole);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 023_fixture_link_preflight */
    DO $migration_023_fixture_link_preflight$ DECLARE
      current_role_oid oid;
      current_role_is_superuser boolean;
      api_role_oid oid;
      api_role_is_superuser boolean;
      fixture_relation_owner oid;
      immutable_function_owner oid;
      fixture_trigger_count integer;
    BEGIN
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT oid, rolsuper INTO api_role_oid, api_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=${apiRoleLiteral};
      SELECT relation_row.relowner INTO fixture_relation_owner
        FROM pg_catalog.pg_class relation_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation_row.relnamespace
       WHERE schema_row.nspname='public' AND relation_row.relname='tournament_event_draw_fixtures'
         AND relation_row.relkind='r';
      SELECT function_row.proowner INTO immutable_function_owner
        FROM pg_catalog.pg_proc function_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
       WHERE schema_row.nspname='public' AND function_row.proname='breakdish_immutable_tournament_history'
         AND pg_catalog.pg_get_function_identity_arguments(function_row.oid)='';
      SELECT count(*)::integer INTO fixture_trigger_count
        FROM pg_catalog.pg_trigger trigger_row
        JOIN pg_catalog.pg_class relation_row ON relation_row.oid=trigger_row.tgrelid
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation_row.relnamespace
        JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
        JOIN pg_catalog.pg_namespace function_schema ON function_schema.oid=function_row.pronamespace
       WHERE schema_row.nspname='public' AND relation_row.relname='tournament_event_draw_fixtures'
         AND trigger_row.tgname='tournament_event_draw_fixtures_immutable' AND NOT trigger_row.tgisinternal
         AND function_schema.nspname='public' AND function_row.proname='breakdish_immutable_tournament_history'
         AND pg_catalog.pg_get_function_identity_arguments(function_row.oid)=''
         AND trigger_row.tgenabled IN ('O','A');

      IF current_role_oid IS NULL OR fixture_relation_owner IS NULL OR immutable_function_owner IS NULL OR fixture_trigger_count<>1 THEN
        RAISE EXCEPTION 'Migration 023 requires the existing Migration 015 fixture table and enabled append-only guard.';
      END IF;
      IF current_role_is_superuser IS DISTINCT FROM true AND
         (fixture_relation_owner IS DISTINCT FROM current_role_oid OR immutable_function_owner IS DISTINCT FROM current_role_oid) THEN
        RAISE EXCEPTION 'Migration 023 requires ownership of the fixture table and immutable-history guard, or a superuser executor.';
      END IF;
      IF api_role_oid IS NULL OR api_role_is_superuser IS DISTINCT FROM false OR api_role_oid=current_role_oid THEN
        RAISE EXCEPTION 'Migration 023 requires a distinct, existing, non-superuser API_DATABASE_ROLE.';
      END IF;
    END $migration_023_fixture_link_preflight$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 023_fixture_link_audit */
    CREATE TABLE public.tournament_event_fixture_match_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
      draw_id uuid NOT NULL REFERENCES public.tournament_event_draws(id) ON DELETE RESTRICT,
      fixture_id uuid NOT NULL,
      match_id uuid NOT NULL UNIQUE REFERENCES public.matches(id) ON DELETE RESTRICT,
      actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (fixture_id),
      FOREIGN KEY (fixture_id,draw_id) REFERENCES public.tournament_event_draw_fixtures(id,draw_id) ON DELETE RESTRICT
    );
    CREATE INDEX tournament_event_fixture_match_events_event_time
      ON public.tournament_event_fixture_match_events(event_id,occurred_at,id);
    REVOKE ALL ON TABLE public.tournament_event_fixture_match_events FROM PUBLIC;
    REVOKE ALL ON TABLE public.tournament_event_fixture_match_events FROM ${apiRoleIdentifier};
    GRANT SELECT, INSERT ON TABLE public.tournament_event_fixture_match_events TO ${apiRoleIdentifier};
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 023_fixture_link_guards */
    CREATE OR REPLACE FUNCTION public.breakdish_immutable_tournament_history() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
    DECLARE actor_id text;
            fixture_event_id uuid;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF TG_OP='UPDATE' AND TG_TABLE_SCHEMA='public' AND TG_TABLE_NAME='tournament_event_draw_fixtures' AND
         OLD.match_id IS NULL AND NEW.match_id IS NOT NULL AND
         (to_jsonb(NEW)-'match_id')=(to_jsonb(OLD)-'match_id') AND actor_id IS NOT NULL THEN
        SELECT event_id INTO fixture_event_id FROM public.tournament_event_draws
         WHERE id=NEW.draw_id AND status='confirmed' FOR KEY SHARE;
        IF fixture_event_id IS NOT NULL AND
           public.breakdish_event_has_permission(fixture_event_id,actor_id,'manage_draw') AND
           EXISTS (SELECT 1 FROM public.matches match_row
             WHERE match_row.id=NEW.match_id AND match_row.tournament_event_id=fixture_event_id
               AND match_row.match_type='tournament_flyer' AND match_row.created_by=actor_id
               AND match_row.status='scheduled') THEN
          RETURN NEW;
        END IF;
      END IF;
      RAISE EXCEPTION 'Draw history is immutable; only a one-time authorized saved-match link may be added to a confirmed fixture.'
        USING ERRCODE='55000', CONSTRAINT='tournament_draw_fixture_immutable';
    END;
    $$;

    CREATE FUNCTION public.breakdish_validate_fixture_match_event() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
         NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') OR
         NOT EXISTS (
           SELECT 1 FROM public.tournament_event_draw_fixtures fixture_row
           JOIN public.tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id
           JOIN public.matches match_row ON match_row.id=fixture_row.match_id
           WHERE fixture_row.id=NEW.fixture_id AND fixture_row.draw_id=NEW.draw_id
             AND draw_row.event_id=NEW.event_id AND draw_row.status='confirmed'
             AND fixture_row.match_id=NEW.match_id AND match_row.tournament_event_id=NEW.event_id
             AND match_row.match_type='tournament_flyer' AND match_row.created_by=actor_id
         ) THEN
        RAISE EXCEPTION 'Fixture-match history must match the authorized one-time link in the same event.'
          USING ERRCODE='23514', CONSTRAINT='tournament_event_fixture_match_actor_scope';
      END IF;
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_validate_fixture_match_event() FROM PUBLIC;
    CREATE TRIGGER tournament_event_fixture_match_events_validate
      BEFORE INSERT ON public.tournament_event_fixture_match_events
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_validate_fixture_match_event();
    CREATE TRIGGER tournament_event_fixture_match_events_immutable
      BEFORE UPDATE OR DELETE ON public.tournament_event_fixture_match_events
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_tournament_audit_append_only();
    CREATE TRIGGER tournament_event_fixture_match_events_no_truncate
      BEFORE TRUNCATE ON public.tournament_event_fixture_match_events
      FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_tournament_audit_append_only();
    CREATE FUNCTION public.breakdish_audit_fixture_match_link() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
    DECLARE actor_id text;
            fixture_event_id uuid;
    BEGIN
      IF OLD.match_id IS NULL AND NEW.match_id IS NOT NULL THEN
        actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
        SELECT event_id INTO fixture_event_id FROM public.tournament_event_draws WHERE id=NEW.draw_id;
        INSERT INTO public.tournament_event_fixture_match_events
          (event_id,draw_id,fixture_id,match_id,actor_user_id)
        VALUES(fixture_event_id,NEW.draw_id,NEW.id,NEW.match_id,actor_id);
      END IF;
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_audit_fixture_match_link() FROM PUBLIC;
    CREATE TRIGGER tournament_event_draw_fixtures_match_audit
      AFTER UPDATE OF match_id ON public.tournament_event_draw_fixtures
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_audit_fixture_match_link();
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 023_fixture_link_postflight */
    DO $migration_023_fixture_link_postflight$ DECLARE api_role_oid oid;
    BEGIN
      SELECT oid INTO api_role_oid FROM pg_catalog.pg_roles WHERE rolname=${apiRoleLiteral};
      IF api_role_oid IS NULL OR
         NOT pg_catalog.has_table_privilege(api_role_oid,'public.tournament_event_fixture_match_events','SELECT') OR
         NOT pg_catalog.has_table_privilege(api_role_oid,'public.tournament_event_fixture_match_events','INSERT') OR
         pg_catalog.has_table_privilege(api_role_oid,'public.tournament_event_fixture_match_events','UPDATE') OR
         pg_catalog.has_table_privilege(api_role_oid,'public.tournament_event_fixture_match_events','DELETE') OR
         pg_catalog.has_table_privilege(api_role_oid,'public.tournament_event_fixture_match_events','TRUNCATE') THEN
        RAISE EXCEPTION 'Migration 023 could not establish the minimum append-only fixture-link audit permissions.';
      END IF;
    END $migration_023_fixture_link_postflight$;
  `);
};

export const down = (pgm) => pgm.sql(DOWN_SQL);
