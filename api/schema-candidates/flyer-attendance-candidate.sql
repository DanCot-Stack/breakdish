-- TEST-ONLY CANDIDATE — NOT A DEPLOYMENT MIGRATION.
-- This follow-on schema is deliberately outside api/migrations and is not
-- called by the frozen Gate 4 workflow. It may be exercised only in a fresh,
-- guarded disposable database after flyer-workflow-candidate.sql succeeds.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $attendance_candidate_preflight$
DECLARE
  migration_names text[];
  writer_row pg_catalog.pg_roles%ROWTYPE;
  api_row pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Flyer attendance candidate is restricted to its exact isolated integration database.';
  END IF;
  SELECT array_agg(name ORDER BY id) INTO migration_names FROM public.breakdish_app_migrations;
  IF migration_names IS DISTINCT FROM ARRAY[
    '001_initial_profiles_and_leagues','002_league_membership_workflow','003_seasons_divisions_teams',
    '004_auditable_team_signings','005_protect_registration_history','006_require_official_start_for_signings',
    '007_match_categories_and_practice_stats','008_doubles_league_match_sides','009_fixture_round_numbers',
    '010_platform_roles','011_backup_super_admin','012_test_only_practice_matches','013_race_to_match_formats',
    '014_versioned_league_standings','015_persisted_tournament_events','016_practice_invitations',
    '017_verified_match_venues','018_super_admin_player_profile_audit','019_guest_opponents_and_casual_singles',
    '020_match_venue_audit_noop','021_event_creator_ownership','022_owner_managed_event_administrators',
    '023_event_fixture_match_link','024_event_table_auto_release','025_persisted_event_match_queue'
  ]::text[] THEN
    RAISE EXCEPTION 'Flyer attendance candidate requires the exact ordered 001–025 migration ledger.';
  END IF;
  IF to_regclass('public.tournament_event_entry_attendance') IS NOT NULL OR
     to_regclass('public.tournament_event_entry_attendance_events') IS NOT NULL OR
     to_regclass('public.tournament_event_eligibility_snapshots') IS NOT NULL THEN
    RAISE EXCEPTION 'flyer-attendance-candidate-already-applied'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_candidate_already_applied';
  END IF;
  IF to_regclass('public.tournament_events') IS NULL OR
     to_regclass('public.competition_entries') IS NULL OR
     NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid='public.competition_entries'::regclass
                    AND attname='event_entrant_identity_kind' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'flyer-attendance-predecessor-schema-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_predecessor_schema_missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer') THEN
    RAISE EXCEPTION 'flyer-attendance-state-writer-role-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_state_writer_role_missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test') THEN
    RAISE EXCEPTION 'flyer-attendance-api-test-role-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_api_test_role_missing';
  END IF;
  SELECT * INTO writer_row FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer';
  SELECT * INTO api_row FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test';
  IF writer_row.rolcanlogin OR writer_row.rolsuper OR writer_row.rolcreatedb OR writer_row.rolcreaterole OR
     writer_row.rolreplication OR writer_row.rolbypassrls OR writer_row.rolinherit OR
     api_row.rolinherit OR api_row.rolsuper OR api_row.rolcreatedb OR api_row.rolcreaterole OR
     api_row.rolreplication OR api_row.rolbypassrls THEN
    RAISE EXCEPTION 'flyer-attendance-test-role-attributes-unsafe'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_test_role_attributes_unsafe';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members membership_row
             WHERE membership_row.roleid=writer_row.oid OR membership_row.member=writer_row.oid) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members membership_row
             WHERE membership_row.roleid=api_row.oid OR membership_row.member=api_row.oid) THEN
    RAISE EXCEPTION 'flyer-attendance-test-role-membership-unexpected'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_test_role_membership_unexpected';
  END IF;
  -- The preceding event-workflow candidate grants the no-login writer only
  -- the reads needed by its security-definer triggers. Check each prerequisite
  -- explicitly before creating any attendance objects.
  IF NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.tournament_events','SELECT') THEN
    RAISE EXCEPTION 'flyer-attendance-writer-event-read-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_writer_event_read_missing';
  END IF;
  IF NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.competition_entries','SELECT') THEN
    RAISE EXCEPTION 'flyer-attendance-writer-entry-read-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_writer_entry_read_missing';
  END IF;
  IF NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.platform_roles','SELECT') THEN
    RAISE EXCEPTION 'flyer-attendance-writer-platform-role-read-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_writer_platform_role_read_missing';
  END IF;
  IF NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.tournament_event_assignments','SELECT') THEN
    RAISE EXCEPTION 'flyer-attendance-writer-event-assignment-read-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_writer_event_assignment_read_missing';
  END IF;
  IF NOT pg_catalog.has_function_privilege('breakdish_flyer_state_writer',
       'public.breakdish_event_has_permission(uuid,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'flyer-attendance-writer-event-permission-function-missing'
      USING ERRCODE='P0001',CONSTRAINT='flyer_attendance_writer_event_permission_function_missing';
  END IF;
END;
$attendance_candidate_preflight$;

CREATE TABLE public.tournament_event_entry_attendance (
  event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  entry_id uuid NOT NULL REFERENCES public.competition_entries(id) ON DELETE RESTRICT,
  attendance_status varchar(16) NOT NULL CHECK (attendance_status IN ('checked_in','no_show','withdrawn')),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  recorded_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(event_id,entry_id)
);
REVOKE ALL ON public.tournament_event_entry_attendance FROM PUBLIC;
GRANT SELECT(event_id,entry_id,attendance_status,reason,recorded_by,recorded_at)
  ON public.tournament_event_entry_attendance TO breakdish_api_runtime_test;
GRANT INSERT(event_id,entry_id,attendance_status,reason,recorded_by)
  ON public.tournament_event_entry_attendance TO breakdish_api_runtime_test;
GRANT UPDATE(attendance_status,reason,recorded_by)
  ON public.tournament_event_entry_attendance TO breakdish_api_runtime_test;

CREATE TABLE public.tournament_event_entry_attendance_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  entry_id uuid NOT NULL REFERENCES public.competition_entries(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  previous_status varchar(16) CHECK (previous_status IS NULL OR previous_status IN ('checked_in','no_show','withdrawn')),
  new_status varchar(16) NOT NULL CHECK (new_status IN ('checked_in','no_show','withdrawn')),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX tournament_event_entry_attendance_events_history
  ON public.tournament_event_entry_attendance_events(event_id,entry_id,occurred_at,id);
REVOKE ALL ON public.tournament_event_entry_attendance_events FROM PUBLIC,breakdish_api_runtime_test;
GRANT SELECT ON public.tournament_event_entry_attendance TO breakdish_flyer_state_writer;

CREATE TRIGGER tournament_event_entry_attendance_events_immutable
  BEFORE UPDATE OR DELETE ON public.tournament_event_entry_attendance_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER tournament_event_entry_attendance_events_no_truncate
  BEFORE TRUNCATE ON public.tournament_event_entry_attendance_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

CREATE FUNCTION public.breakdish_candidate_validate_flyer_attendance() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  event_row public.tournament_events%ROWTYPE;
  entry_row public.competition_entries%ROWTYPE;
  actor_id text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL OR NEW.recorded_by IS DISTINCT FROM actor_id OR
     char_length(btrim(NEW.reason))<10 OR char_length(NEW.reason)>1000 THEN
    RAISE EXCEPTION 'Flyer attendance requires an authenticated event manager and a reason.'
      USING ERRCODE='42501',CONSTRAINT='flyer_attendance_actor_reason';
  END IF;
  IF TG_OP='UPDATE' AND OLD.attendance_status IS NOT DISTINCT FROM NEW.attendance_status AND
     OLD.reason IS NOT DISTINCT FROM NEW.reason THEN
    RAISE EXCEPTION 'A Flyer attendance update must change the recorded status or its reason.'
      USING ERRCODE='55000',CONSTRAINT='flyer_attendance_no_unlogged_update';
  END IF;
  SELECT * INTO event_row FROM public.tournament_events WHERE id=NEW.event_id FOR UPDATE;
  SELECT * INTO entry_row FROM public.competition_entries
   WHERE id=NEW.entry_id AND tournament_event_id=NEW.event_id;
  IF event_row.id IS NULL OR event_row.event_kind<>'flyer' OR event_row.competition_type<>'singles' OR
     event_row.status<>'draft' OR event_row.registration_status<>'closed' OR entry_row.id IS NULL OR
     entry_row.status<>'approved' OR entry_row.event_entry_type<>'singles' OR
     entry_row.event_entrant_identity_kind NOT IN ('registered','guest') OR
     NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') OR
     EXISTS (SELECT 1 FROM public.tournament_event_draws WHERE event_id=NEW.event_id) OR
     EXISTS (SELECT 1 FROM public.tournament_event_eligibility_snapshots WHERE event_id=NEW.event_id) THEN
    RAISE EXCEPTION 'Flyer attendance is limited to approved entrants before draw and eligibility freeze.'
      USING ERRCODE='42501',CONSTRAINT='flyer_attendance_scope';
  END IF;
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_flyer_attendance() FROM PUBLIC;

CREATE FUNCTION public.breakdish_candidate_record_flyer_attendance_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL OR actor_id IS DISTINCT FROM NEW.recorded_by OR
     NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') THEN
    RAISE EXCEPTION 'Flyer attendance history must match the authorized event manager.'
      USING ERRCODE='42501',CONSTRAINT='flyer_attendance_audit_scope';
  END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO public.tournament_event_entry_attendance_events(
      event_id,entry_id,actor_user_id,previous_status,new_status,reason
    ) VALUES (
      NEW.event_id,NEW.entry_id,actor_id,NULL,NEW.attendance_status,NEW.reason
    );
  ELSIF OLD.attendance_status IS DISTINCT FROM NEW.attendance_status OR OLD.reason IS DISTINCT FROM NEW.reason THEN
    INSERT INTO public.tournament_event_entry_attendance_events(
      event_id,entry_id,actor_user_id,previous_status,new_status,reason
    ) VALUES (NEW.event_id,NEW.entry_id,actor_id,OLD.attendance_status,NEW.attendance_status,NEW.reason);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_flyer_attendance_event() FROM PUBLIC;
CREATE TRIGGER tournament_event_entry_attendance_validate
  BEFORE INSERT OR UPDATE ON public.tournament_event_entry_attendance
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_validate_flyer_attendance();
CREATE TRIGGER tournament_event_entry_attendance_audit
  AFTER INSERT OR UPDATE ON public.tournament_event_entry_attendance
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_record_flyer_attendance_event();

CREATE TABLE public.tournament_event_eligibility_snapshots (
  event_id uuid PRIMARY KEY REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  snapshot_version integer NOT NULL CHECK (snapshot_version=1),
  eligible_entry_ids uuid[] NOT NULL,
  created_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON public.tournament_event_eligibility_snapshots FROM PUBLIC;
GRANT SELECT(event_id,snapshot_version,eligible_entry_ids,created_by,reason,created_at)
  ON public.tournament_event_eligibility_snapshots TO breakdish_api_runtime_test;
GRANT INSERT(event_id,snapshot_version,eligible_entry_ids,created_by,reason)
  ON public.tournament_event_eligibility_snapshots TO breakdish_api_runtime_test;

CREATE FUNCTION public.breakdish_candidate_validate_flyer_eligibility_snapshot() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  event_row public.tournament_events%ROWTYPE;
  actor_id text;
  expected_ids uuid[];
  eligible_count integer;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR
     char_length(btrim(NEW.reason))<10 OR char_length(NEW.reason)>1000 OR NEW.snapshot_version<>1 THEN
    RAISE EXCEPTION 'Flyer eligibility snapshot requires an authorized actor, version and reason.'
      USING ERRCODE='42501',CONSTRAINT='flyer_eligibility_snapshot_actor_reason';
  END IF;
  SELECT * INTO event_row FROM public.tournament_events WHERE id=NEW.event_id FOR UPDATE;
  IF event_row.id IS NULL OR event_row.event_kind<>'flyer' OR event_row.competition_type<>'singles' OR
     event_row.status<>'draft' OR event_row.registration_status<>'closed' OR
     NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') OR
     EXISTS (SELECT 1 FROM public.tournament_event_draws WHERE event_id=NEW.event_id) OR
     EXISTS (SELECT 1 FROM public.tournament_event_eligibility_snapshots WHERE event_id=NEW.event_id) THEN
    RAISE EXCEPTION 'Flyer eligibility can be frozen only by an event draw manager before a draw.'
      USING ERRCODE='42501',CONSTRAINT='flyer_eligibility_snapshot_scope';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.competition_entries entry_row
    LEFT JOIN public.tournament_event_entry_attendance attendance_row
      ON attendance_row.event_id=entry_row.tournament_event_id AND attendance_row.entry_id=entry_row.id
    WHERE entry_row.tournament_event_id=NEW.event_id AND entry_row.status IN ('approved','pending')
      AND (entry_row.status='pending' OR attendance_row.attendance_status IS NULL)
  ) THEN
    RAISE EXCEPTION 'Every approved entry requires an attendance decision and all pending entries must be resolved.'
      USING ERRCODE='23514',CONSTRAINT='flyer_eligibility_snapshot_complete_roll';
  END IF;
  SELECT array_agg(entry_row.id ORDER BY entry_row.id),count(*)::integer
    INTO expected_ids,eligible_count
    FROM public.competition_entries entry_row
    JOIN public.tournament_event_entry_attendance attendance_row
      ON attendance_row.event_id=entry_row.tournament_event_id AND attendance_row.entry_id=entry_row.id
   WHERE entry_row.tournament_event_id=NEW.event_id AND entry_row.status='approved'
     AND attendance_row.attendance_status='checked_in';
  IF eligible_count<2 OR NEW.eligible_entry_ids IS DISTINCT FROM expected_ids OR
     cardinality(NEW.eligible_entry_ids)<>eligible_count THEN
    RAISE EXCEPTION 'The frozen eligible-entry list must exactly match the complete checked-in approved roster.'
      USING ERRCODE='23514',CONSTRAINT='flyer_eligibility_snapshot_exact_roster';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_flyer_eligibility_snapshot() FROM PUBLIC;
CREATE TRIGGER tournament_event_eligibility_snapshots_validate
  BEFORE INSERT ON public.tournament_event_eligibility_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_validate_flyer_eligibility_snapshot();
CREATE TRIGGER tournament_event_eligibility_snapshots_immutable
  BEFORE UPDATE OR DELETE ON public.tournament_event_eligibility_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER tournament_event_eligibility_snapshots_no_truncate
  BEFORE TRUNCATE ON public.tournament_event_eligibility_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

-- Only the established no-login writer owns the two scoped security-definer
-- functions. The ephemeral migration executor's SET membership is removed.
DO $attendance_candidate_writer_setup$
DECLARE
  executor_role text := current_user;
BEGIN
  EXECUTE pg_catalog.format('GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
    'breakdish_flyer_state_writer',executor_role);
END;
$attendance_candidate_writer_setup$;
GRANT SELECT ON public.tournament_event_entry_attendance,public.tournament_event_eligibility_snapshots,
  public.tournament_event_draws TO breakdish_flyer_state_writer;
GRANT UPDATE(id) ON public.tournament_events TO breakdish_flyer_state_writer;
GRANT INSERT ON public.tournament_event_entry_attendance_events TO breakdish_flyer_state_writer;
GRANT USAGE,SELECT ON SEQUENCE public.tournament_event_entry_attendance_events_id_seq TO breakdish_flyer_state_writer;
GRANT CREATE ON SCHEMA public TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_validate_flyer_attendance() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_record_flyer_attendance_event() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_validate_flyer_eligibility_snapshot() OWNER TO breakdish_flyer_state_writer;
REVOKE CREATE ON SCHEMA public FROM breakdish_flyer_state_writer;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_flyer_attendance() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_flyer_attendance_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_flyer_eligibility_snapshot() FROM PUBLIC;
DO $attendance_candidate_writer_cleanup$
DECLARE
  unexpected_membership boolean;
BEGIN
  EXECUTE pg_catalog.format('REVOKE %I FROM %I','breakdish_flyer_state_writer',session_user);
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members membership_row
    JOIN pg_catalog.pg_roles member_role ON member_role.oid=membership_row.member
    JOIN pg_catalog.pg_roles writer_role ON writer_role.oid=membership_row.roleid
    WHERE member_role.rolname=session_user AND writer_role.rolname='breakdish_flyer_state_writer'
  ) INTO unexpected_membership;
  IF unexpected_membership OR pg_catalog.has_schema_privilege('breakdish_flyer_state_writer','public','CREATE') THEN
    RAISE EXCEPTION 'Temporary candidate writer membership or schema CREATE privilege was not removed.';
  END IF;
END;
$attendance_candidate_writer_cleanup$;

DO $attendance_candidate_postflight$
DECLARE
  api_oid oid;
  writer_oid oid;
BEGIN
  SELECT oid INTO api_oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test';
  SELECT oid INTO writer_oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer';
  IF api_oid IS NULL OR writer_oid IS NULL OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation_row
    JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation_row.relnamespace
    WHERE schema_row.nspname='public' AND relation_row.relname IN (
      'tournament_event_entry_attendance','tournament_event_entry_attendance_events',
      'tournament_event_eligibility_snapshots'
    ) AND relation_row.relowner IN (api_oid,writer_oid)
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members membership_row
    WHERE membership_row.roleid=api_oid OR membership_row.member=api_oid OR
          membership_row.roleid=writer_oid OR membership_row.member=writer_oid
  ) THEN
    RAISE EXCEPTION 'Flyer attendance runtime or writer role ownership/membership boundary failed.';
  END IF;
  IF NOT pg_catalog.has_table_privilege(writer_oid,'public.tournament_events','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.competition_entries','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.platform_roles','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.tournament_event_assignments','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.tournament_event_draws','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.tournament_event_entry_attendance','SELECT') OR
     NOT pg_catalog.has_table_privilege(writer_oid,'public.tournament_event_eligibility_snapshots','SELECT') OR
     NOT pg_catalog.has_function_privilege(writer_oid,
       'public.breakdish_event_has_permission(uuid,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Flyer attendance trigger writer lacks an exact authorization or state read required by its security-definer functions.';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','DELETE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance_events','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance_events','DELETE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','DELETE') THEN
    RAISE EXCEPTION 'API test role has prohibited attendance-history or snapshot mutation privileges.';
  END IF;
  IF NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','event_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','entry_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','attendance_status','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','reason','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','recorded_by','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','recorded_at','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','event_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','entry_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','attendance_status','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','reason','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','recorded_by','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','attendance_status','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','reason','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_entry_attendance','recorded_by','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','event_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','snapshot_version','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','eligible_entry_ids','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','created_by','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','reason','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','created_at','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','event_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','snapshot_version','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','eligible_entry_ids','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','created_by','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.tournament_event_eligibility_snapshots','reason','INSERT') THEN
    RAISE EXCEPTION 'API test role is missing a required column-level attendance or snapshot privilege.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc function_row
    JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
    WHERE schema_row.nspname='public' AND function_row.proname IN (
      'breakdish_candidate_validate_flyer_attendance',
      'breakdish_candidate_record_flyer_attendance_event',
      'breakdish_candidate_validate_flyer_eligibility_snapshot'
    ) AND (function_row.proowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer') OR
           NOT function_row.prosecdef OR NOT (pg_catalog.array_to_string(function_row.proconfig,';') ~
             '(^|;)search_path=pg_catalog,[[:space:]]*public,[[:space:]]*pg_temp($|;)'))
  ) OR (SELECT count(*) FROM pg_catalog.pg_proc function_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
       WHERE schema_row.nspname='public' AND function_row.proname IN (
         'breakdish_candidate_validate_flyer_attendance',
         'breakdish_candidate_record_flyer_attendance_event',
         'breakdish_candidate_validate_flyer_eligibility_snapshot'
       ))<>3 THEN
    RAISE EXCEPTION 'Flyer attendance SECURITY DEFINER ownership or fixed search_path is incomplete.';
  END IF;
END;
$attendance_candidate_postflight$;
COMMIT;
