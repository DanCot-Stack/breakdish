-- TEST-ONLY CANDIDATE — NOT A DEPLOYMENT MIGRATION.
-- Applied only by flyer-workflow-candidate.integration.test.js after the guarded
-- local harness verifies the disposable breakdish_event_engine_025_test target.
-- Deliberately stored outside api/migrations and has no active migration number.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $candidate_preflight$
DECLARE names text[];
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR session_user <> 'postgres' THEN
    RAISE EXCEPTION 'Flyer candidate schema is restricted to its exact isolated integration database.';
  END IF;
  SELECT array_agg(name ORDER BY id) INTO names FROM public.breakdish_app_migrations;
  IF names IS DISTINCT FROM ARRAY[
    '001_initial_profiles_and_leagues','002_league_membership_workflow','003_seasons_divisions_teams',
    '004_auditable_team_signings','005_protect_registration_history','006_require_official_start_for_signings',
    '007_match_categories_and_practice_stats','008_doubles_league_match_sides','009_fixture_round_numbers',
    '010_platform_roles','011_backup_super_admin','012_test_only_practice_matches','013_race_to_match_formats',
    '014_versioned_league_standings','015_persisted_tournament_events','016_practice_invitations',
    '017_verified_match_venues','018_super_admin_player_profile_audit','019_guest_opponents_and_casual_singles',
    '020_match_venue_audit_noop','021_event_creator_ownership','022_owner_managed_event_administrators',
    '023_event_fixture_match_link','024_event_table_auto_release','025_persisted_event_match_queue'
  ]::text[] THEN
    RAISE EXCEPTION 'Flyer candidate requires the exact ordered 001–025 migration ledger.';
  END IF;
  IF to_regclass('public.tournament_event_guest_entry_events') IS NOT NULL OR
     to_regclass('public.physical_table_reservations') IS NOT NULL OR
     to_regclass('public.venue_table_metadata_events') IS NOT NULL OR
     to_regclass('public.venue_table_lifecycle_events') IS NOT NULL OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid='public.competition_entries'::regclass
                AND attname='event_entrant_identity_kind' AND NOT attisdropped) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid='public.venue_tables'::regclass
                AND attname IN ('table_label','table_manufacturer','table_model') AND NOT attisdropped) THEN
    RAISE EXCEPTION 'Candidate schema objects already exist; this test-only candidate is one-shot.';
  END IF;
END;
$candidate_preflight$;

-- 025's invoker guard references draw_kind on the parent draw. Migration
-- 015 stores that discriminator on the fixture. Preserve the complete 025
-- transition checks and ACLs, changing only that alias in this disposable DB.
CREATE OR REPLACE FUNCTION public.breakdish_guard_tournament_event_match_queue() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
    DECLARE actor_id text;
            valid_fixture boolean;
            valid_promotion boolean;
            audit_action text;
            audit_reason text;
    BEGIN
      actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
      IF actor_id IS NULL OR NEW.last_changed_by IS DISTINCT FROM actor_id OR
         NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') THEN
        RAISE EXCEPTION 'Event match queue changes require current event-scoped table permission.'
          USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_permission';
      END IF;
      IF TG_OP='INSERT' THEN
        NEW.created_at := clock_timestamp();
        NEW.last_changed_at := NEW.created_at;
        NEW.updated_at := NEW.created_at;
      ELSIF TG_OP='UPDATE' THEN
        NEW.last_changed_at := clock_timestamp();
        NEW.updated_at := NEW.last_changed_at;
        IF NEW.status='promoted' THEN NEW.promoted_at := NEW.last_changed_at; END IF;
        IF NEW.status='cancelled' THEN NEW.cancelled_at := NEW.last_changed_at; END IF;
      END IF;
      IF TG_OP='DELETE' THEN
        RAISE EXCEPTION 'Event queue history is retained; cancel queued work instead.'
          USING ERRCODE='55000',CONSTRAINT='tournament_event_match_queue_immutable';
      ELSIF TG_OP='INSERT' THEN
        IF NEW.status<>'queued' OR NEW.requested_by IS DISTINCT FROM actor_id OR
           NEW.promoted_assignment_id IS NOT NULL OR NEW.promoted_at IS NOT NULL OR
           NEW.cancelled_by IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.cancellation_reason IS NOT NULL OR
           NEW.last_change_reason IS DISTINCT FROM NEW.queue_reason THEN
          RAISE EXCEPTION 'A queue entry must be created by its authenticated table manager in queued state.'
            USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_create';
        END IF;
        SELECT EXISTS (
          SELECT 1 FROM public.matches match_row
          JOIN public.tournament_event_draw_fixtures fixture_row ON fixture_row.match_id=match_row.id
          JOIN public.tournament_event_draws draw_row ON draw_row.id=fixture_row.draw_id
          WHERE match_row.id=NEW.match_id AND match_row.tournament_event_id=NEW.event_id
            AND match_row.match_type='tournament_flyer' AND match_row.status='scheduled'
            AND match_row.started_at IS NULL AND match_row.scheduled_at=NEW.requested_starts_at
            AND draw_row.event_id=NEW.event_id AND draw_row.status='confirmed'
            AND fixture_row.draw_kind IN ('main','plate')
        ) INTO valid_fixture;
        IF NOT valid_fixture THEN
          RAISE EXCEPTION 'Only a confirmed, saved, unstarted event fixture can enter the table queue.'
            USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_fixture';
        END IF;
        audit_action := 'queued';
        audit_reason := NEW.queue_reason;
      ELSE
        IF OLD.status<>'queued' OR NEW.id IS DISTINCT FROM OLD.id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR
           NEW.match_id IS DISTINCT FROM OLD.match_id OR NEW.requested_starts_at IS DISTINCT FROM OLD.requested_starts_at OR
           NEW.requested_ends_at IS DISTINCT FROM OLD.requested_ends_at OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR
           NEW.queue_reason IS DISTINCT FROM OLD.queue_reason OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'A queue entry can only change priority or move once to a terminal state.'
            USING ERRCODE='55000',CONSTRAINT='tournament_event_match_queue_immutable';
        END IF;
        IF NEW.status='queued' AND NEW.priority IS DISTINCT FROM OLD.priority AND
           NEW.promoted_assignment_id IS NOT DISTINCT FROM OLD.promoted_assignment_id AND NEW.promoted_at IS NOT DISTINCT FROM OLD.promoted_at AND
           NEW.cancelled_by IS NOT DISTINCT FROM OLD.cancelled_by AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at AND
           NEW.cancellation_reason IS NOT DISTINCT FROM OLD.cancellation_reason AND NEW.last_change_reason IS NOT NULL AND
           length(pg_catalog.btrim(NEW.last_change_reason)) BETWEEN 10 AND 500 THEN
          audit_action := 'priority_changed'; audit_reason := NEW.last_change_reason;
        ELSIF NEW.status='promoted' AND NEW.priority=OLD.priority AND
           NEW.promoted_at IS NOT NULL AND NEW.cancelled_by IS NULL AND NEW.cancelled_at IS NULL AND NEW.cancellation_reason IS NULL AND
           NEW.last_change_reason IS NOT NULL AND length(pg_catalog.btrim(NEW.last_change_reason)) BETWEEN 10 AND 500 THEN
          SELECT EXISTS (SELECT 1 FROM public.tournament_table_assignments assignment_row
            WHERE assignment_row.id=NEW.promoted_assignment_id AND assignment_row.event_id=NEW.event_id
              AND assignment_row.match_id=NEW.match_id AND assignment_row.status='reserved'
              AND assignment_row.starts_at=NEW.requested_starts_at AND assignment_row.ends_at=NEW.requested_ends_at)
            INTO valid_promotion;
          IF NOT valid_promotion THEN
            RAISE EXCEPTION 'Queue promotion must point to the exact active table reservation for its fixture.'
              USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_promotion';
          END IF;
          audit_action := 'promoted'; audit_reason := NEW.last_change_reason;
        ELSIF NEW.status='cancelled' AND NEW.priority=OLD.priority AND NEW.promoted_assignment_id IS NULL AND NEW.promoted_at IS NULL AND
           NEW.cancelled_by IS NOT DISTINCT FROM actor_id AND NEW.cancelled_at IS NOT NULL AND
           NEW.cancellation_reason IS NOT NULL AND length(pg_catalog.btrim(NEW.cancellation_reason)) BETWEEN 10 AND 500 AND
           NEW.last_change_reason IS NOT DISTINCT FROM NEW.cancellation_reason THEN
          audit_action := 'cancelled'; audit_reason := NEW.cancellation_reason;
        ELSE
          RAISE EXCEPTION 'The requested event queue transition is invalid.'
            USING ERRCODE='23514',CONSTRAINT='tournament_event_match_queue_transition';
        END IF;
      END IF;
      RETURN NEW;
    END $$;

-- A no-login owner writes only the protected reservation/audit projections
-- from fixed SECURITY DEFINER trigger functions. The migration executor does
-- not remain a member of this role after ownership transfers are complete.
DO $candidate_writer_role$
DECLARE executor_role text := current_user;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=executor_role
                  AND (rolsuper OR rolcreaterole)) THEN
    RAISE EXCEPTION 'The isolated candidate requires a superuser or CREATEROLE executor.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer') THEN
    RAISE EXCEPTION 'The isolated candidate found an unexpected pre-existing writer role.';
  END IF;
  EXECUTE 'CREATE ROLE breakdish_flyer_state_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
  EXECUTE pg_catalog.format('GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
    'breakdish_flyer_state_writer',executor_role);
  GRANT USAGE, CREATE ON SCHEMA public TO breakdish_flyer_state_writer;
END;
$candidate_writer_role$;

-- Organizer-entered guest identity is a match/event-scoped label, never an account.
ALTER TABLE public.competition_entries
  ADD COLUMN event_entrant_identity_kind varchar(12) NOT NULL DEFAULT 'registered',
  ADD COLUMN guest_display_name varchar(80),
  ADD COLUMN guest_recording_provenance varchar(32),
  ADD CONSTRAINT competition_entry_identity_kind_check
    CHECK (event_entrant_identity_kind IN ('registered','guest')),
  ADD CONSTRAINT competition_entry_identity_shape_check CHECK (
    (event_entrant_identity_kind='registered' AND guest_display_name IS NULL AND guest_recording_provenance IS NULL) OR
    (event_entrant_identity_kind='guest' AND entry_type='tournament_flyer' AND event_entry_type='singles'
      AND event_team_id IS NULL AND entry_label IS NULL AND guest_display_name IS NOT NULL
      AND guest_recording_provenance='organizer_entered'
      AND guest_display_name=btrim(guest_display_name)
      AND char_length(guest_display_name) BETWEEN 1 AND 80
      AND guest_display_name !~ '[[:cntrl:]]')
  );

CREATE TABLE public.tournament_event_guest_entry_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  entry_id uuid NOT NULL REFERENCES public.competition_entries(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  operation_key uuid NOT NULL,
  action varchar(24) NOT NULL CHECK (action IN ('added','name_corrected','withdrawn')),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  previous_display_name varchar(80),
  new_display_name varchar(80),
  previous_status varchar(24),
  new_status varchar(24),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((action='added' AND previous_display_name IS NULL AND new_display_name IS NOT NULL) OR
         (action='name_corrected' AND previous_display_name IS NOT NULL AND new_display_name IS NOT NULL) OR
         (action='withdrawn' AND previous_display_name IS NOT NULL AND new_display_name=previous_display_name))
);
CREATE UNIQUE INDEX tournament_event_guest_entry_events_operation_key
  ON public.tournament_event_guest_entry_events(event_id,actor_user_id,operation_key);
CREATE INDEX tournament_event_guest_entry_events_history
  ON public.tournament_event_guest_entry_events(event_id,entry_id,occurred_at,id);
REVOKE ALL ON public.tournament_event_guest_entry_events FROM PUBLIC;

CREATE FUNCTION public.breakdish_candidate_append_only() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  RAISE EXCEPTION 'Candidate audit history is append-only.' USING ERRCODE='55000';
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_append_only() FROM PUBLIC;
CREATE TRIGGER tournament_event_guest_entry_events_immutable
  BEFORE UPDATE OR DELETE ON public.tournament_event_guest_entry_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER tournament_event_guest_entry_events_no_truncate
  BEFORE TRUNCATE ON public.tournament_event_guest_entry_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

CREATE FUNCTION public.breakdish_candidate_validate_guest_entry_event() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE entry_row public.competition_entries%ROWTYPE;
 actor_id text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  SELECT * INTO entry_row FROM public.competition_entries
   WHERE id=NEW.entry_id AND tournament_event_id=NEW.event_id FOR KEY SHARE;
  IF NOT FOUND OR entry_row.event_entrant_identity_kind<>'guest' OR
     actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
     NEW.operation_key IS DISTINCT FROM nullif(current_setting('breakdish.guest_entry_operation_key',true),'')::uuid OR
     NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_entries') OR
     NEW.new_display_name IS DISTINCT FROM entry_row.guest_display_name OR
     NEW.new_status IS DISTINCT FROM entry_row.status THEN
    RAISE EXCEPTION 'Guest entrant history must match the saved guest and authorized actor.'
      USING ERRCODE='42501',CONSTRAINT='event_guest_entry_audit_scope';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_guest_entry_event() FROM PUBLIC;
CREATE TRIGGER tournament_event_guest_entry_events_validate
  BEFORE INSERT ON public.tournament_event_guest_entry_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_validate_guest_entry_event();
CREATE FUNCTION public.breakdish_candidate_record_guest_entry_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 action_reason text;
 action_name text;
 operation_key uuid;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  action_reason := nullif(btrim(current_setting('breakdish.guest_entry_action_reason',true)),'');
  operation_key := nullif(current_setting('breakdish.guest_entry_operation_key',true),'')::uuid;
  IF NEW.event_entrant_identity_kind<>'guest' THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN
    action_name := 'added';
  ELSIF NEW.guest_display_name IS DISTINCT FROM OLD.guest_display_name THEN
    action_name := 'name_corrected';
  ELSIF OLD.status IS DISTINCT FROM NEW.status AND NEW.status='withdrawn' THEN
    action_name := 'withdrawn';
  ELSE
    RETURN NEW;
  END IF;
  IF actor_id IS NULL OR action_reason IS NULL OR operation_key IS NULL OR char_length(action_reason)<10 OR char_length(action_reason)>1000 THEN
    RAISE EXCEPTION 'Guest entrant changes require a current actor, a reason and an operation key.'
      USING ERRCODE='42501',CONSTRAINT='event_guest_entry_audit_reason';
  END IF;
  INSERT INTO public.tournament_event_guest_entry_events(
    event_id,entry_id,actor_user_id,operation_key,action,reason,previous_display_name,new_display_name,previous_status,new_status
  ) VALUES (
    NEW.tournament_event_id,NEW.id,actor_id,operation_key,action_name,action_reason,
    CASE WHEN TG_OP='INSERT' THEN NULL ELSE OLD.guest_display_name END,
    NEW.guest_display_name,
    CASE WHEN TG_OP='INSERT' THEN NULL ELSE OLD.status END,
    NEW.status
  );
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_guest_entry_event() FROM PUBLIC;

-- Idempotent replay lookup exposes only the scoped result to the API role.
-- The append-only audit table itself remains unreadable to that role.
CREATE FUNCTION public.breakdish_candidate_resolve_guest_entry_action(
  p_event_id uuid,p_operation_key uuid,p_action text,p_entry_id uuid,p_display_name text,p_reason text
) RETURNS TABLE(result_action text,result_entry_id uuid,result_status text,result_display_name text,same_request boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 audit_row public.tournament_event_guest_entry_events%ROWTYPE;
 authorized boolean;
 payload_matches boolean;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL OR p_event_id IS NULL OR p_operation_key IS NULL THEN
    RAISE EXCEPTION 'A signed-in event manager and valid guest operation key are required.'
      USING ERRCODE='42501',CONSTRAINT='event_guest_action_replay_scope';
  END IF;
  SELECT public.breakdish_event_has_permission(p_event_id,actor_id,'manage_entries') INTO authorized;
  IF authorized IS NOT TRUE THEN
    RAISE EXCEPTION 'The actor cannot resolve guest actions for this event.'
      USING ERRCODE='42501',CONSTRAINT='event_guest_action_replay_scope';
  END IF;
  SELECT * INTO audit_row FROM public.tournament_event_guest_entry_events audit_event
   WHERE audit_event.event_id=p_event_id AND audit_event.actor_user_id=actor_id
     AND audit_event.operation_key=p_operation_key;
  IF NOT FOUND THEN RETURN; END IF;
  payload_matches := CASE audit_row.action
    WHEN 'added' THEN p_action='add' AND p_entry_id IS NULL
      AND audit_row.new_display_name IS NOT DISTINCT FROM p_display_name
      AND audit_row.reason IS NOT DISTINCT FROM p_reason
    WHEN 'name_corrected' THEN p_action='correct_name' AND audit_row.entry_id IS NOT DISTINCT FROM p_entry_id
      AND audit_row.new_display_name IS NOT DISTINCT FROM p_display_name
      AND audit_row.reason IS NOT DISTINCT FROM p_reason
    WHEN 'withdrawn' THEN p_action='withdraw' AND audit_row.entry_id IS NOT DISTINCT FROM p_entry_id
      AND p_display_name IS NULL AND audit_row.reason IS NOT DISTINCT FROM p_reason
    ELSE false END;
  RETURN QUERY SELECT audit_row.action::text,audit_row.entry_id,audit_row.new_status::text,
    audit_row.new_display_name::text,payload_matches;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_resolve_guest_entry_action(uuid,uuid,text,uuid,text,text) FROM PUBLIC;
CREATE TRIGGER competition_entries_guest_candidate_audit
  AFTER INSERT OR UPDATE OF event_entrant_identity_kind,guest_display_name,status ON public.competition_entries
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_record_guest_entry_event();

CREATE FUNCTION public.breakdish_candidate_guard_guest_entry() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE event_row public.tournament_events%ROWTYPE;
 actor_id text;
 changed_name boolean;
 correction_reason text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_OP='UPDATE' AND OLD.event_entrant_identity_kind IS DISTINCT FROM NEW.event_entrant_identity_kind THEN
    RAISE EXCEPTION 'Guest identity kind cannot be changed or linked to an account.'
      USING ERRCODE='55000',CONSTRAINT='event_guest_identity_immutable';
  END IF;
  IF NEW.event_entrant_identity_kind='registered' THEN
    IF NEW.guest_display_name IS NOT NULL OR NEW.guest_recording_provenance IS NOT NULL THEN
      RAISE EXCEPTION 'Registered entries cannot carry guest identity fields.' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO event_row FROM public.tournament_events WHERE id=NEW.tournament_event_id FOR KEY SHARE;
  IF event_row.id IS NULL OR event_row.event_kind<>'flyer' OR event_row.competition_type<>'singles' OR
     NEW.entry_type<>'tournament_flyer' OR NEW.event_entry_type<>'singles' OR
     NEW.event_team_id IS NOT NULL OR NEW.entry_label IS NOT NULL OR
     NEW.guest_recording_provenance<>'organizer_entered' OR
     NEW.guest_display_name IS NULL OR NEW.guest_display_name<>btrim(NEW.guest_display_name) OR
     char_length(NEW.guest_display_name) NOT BETWEEN 1 AND 80 OR
     NEW.guest_display_name ~ '[[:cntrl:]]' OR actor_id IS NULL OR
     NOT public.breakdish_event_has_permission(NEW.tournament_event_id,actor_id,'manage_entries') OR
     EXISTS (SELECT 1 FROM public.competition_entry_participants WHERE entry_id=NEW.id) THEN
    RAISE EXCEPTION 'Guest entrants require an authorized manager and an account-free Singles Flyer entry.'
      USING ERRCODE='42501',CONSTRAINT='event_guest_entry_scope';
  END IF;
  IF TG_OP='INSERT' AND (NEW.created_by IS DISTINCT FROM actor_id OR event_row.status NOT IN ('draft','registration_open')) THEN
    RAISE EXCEPTION 'Guest entries can be created by an authorized manager only before event start.'
      USING ERRCODE='42501',CONSTRAINT='event_guest_entry_create_scope';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF NEW.guest_recording_provenance IS DISTINCT FROM OLD.guest_recording_provenance OR
       NEW.tournament_event_id IS DISTINCT FROM OLD.tournament_event_id OR NEW.id IS DISTINCT FROM OLD.id OR
       NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Guest entrant provenance and event scope are immutable.' USING ERRCODE='55000';
    END IF;
    changed_name := NEW.guest_display_name IS DISTINCT FROM OLD.guest_display_name;
    IF changed_name THEN
      correction_reason := nullif(btrim(current_setting('breakdish.guest_entry_correction_reason',true)),'');
      IF correction_reason IS NULL OR EXISTS (
        SELECT 1 FROM public.tournament_event_draw_entries WHERE entry_id=NEW.id
        UNION ALL
        SELECT 1 FROM public.tournament_event_draw_fixtures
         WHERE side_one_entry_id=NEW.id OR side_two_entry_id=NEW.id
      ) THEN
        RAISE EXCEPTION 'A guest name correction requires a reason and an entrant not yet captured by a draw.'
          USING ERRCODE='55000',CONSTRAINT='event_guest_entry_name_frozen';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_guest_entry() FROM PUBLIC;
CREATE TRIGGER competition_entries_guest_candidate_guard
  BEFORE INSERT OR UPDATE ON public.competition_entries
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_guest_entry();

CREATE FUNCTION public.breakdish_candidate_block_guest_account_link() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.competition_entries
              WHERE id=NEW.entry_id AND event_entrant_identity_kind='guest') THEN
    RAISE EXCEPTION 'An event guest cannot be linked to a registered account.'
      USING ERRCODE='23514',CONSTRAINT='event_guest_no_account_link';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_block_guest_account_link() FROM PUBLIC;
CREATE TRIGGER competition_entry_participants_no_guest_link
  BEFORE INSERT OR UPDATE ON public.competition_entry_participants
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_block_guest_account_link();

-- Persist the exact entrant identity assigned to each saved event fixture side.
-- API resolution still obtains source winners through the existing draw engine;
-- the database independently verifies event, draw, fixture, entry and actor scope.
CREATE TABLE public.match_event_entry_sides (
  match_id uuid NOT NULL REFERENCES public.matches(id) ON DELETE RESTRICT,
  event_id uuid NOT NULL REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  draw_id uuid NOT NULL,
  draw_fixture_id uuid NOT NULL,
  side smallint NOT NULL CHECK (side IN (1,2)),
  entry_id uuid NOT NULL REFERENCES public.competition_entries(id) ON DELETE RESTRICT,
  created_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(match_id,side),
  UNIQUE(draw_fixture_id,side),
  UNIQUE(match_id,side,entry_id),
  FOREIGN KEY(draw_fixture_id,draw_id)
    REFERENCES public.tournament_event_draw_fixtures(id,draw_id) ON DELETE RESTRICT
);
REVOKE ALL ON public.match_event_entry_sides FROM PUBLIC;
-- The isolated API runtime needs only the immutable side keys for match
-- projections and narrowly scoped creation of a confirmed fixture's two sides.
-- The row trigger checks the authenticated actor, event authority and fixture
-- identity; runtime receives no UPDATE or DELETE capability.
GRANT SELECT(match_id,event_id,draw_id,draw_fixture_id,side,entry_id),
      INSERT(match_id,event_id,draw_id,draw_fixture_id,side,entry_id,created_by)
  ON public.match_event_entry_sides TO breakdish_api_runtime_test;
CREATE FUNCTION public.breakdish_candidate_guard_event_match_entry_side() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 fixture_row record;
 entry_event uuid;
 entry_kind text;
 entry_status text;
 direct_entry uuid;
 source_id uuid;
 source_outcome text;
 source_valid boolean := false;
 plate_bye_source uuid;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  SELECT f.draw_kind,f.round_number,f.side_one_entry_id,f.side_two_entry_id,f.match_id,d.event_id,d.status AS draw_status,
         f.side_one_source_fixture_id,f.side_two_source_fixture_id,f.side_one_source_outcome,f.side_two_source_outcome,
         d.plate_enabled,d.plate_qualifying_round
    INTO fixture_row
    FROM public.tournament_event_draw_fixtures f
    JOIN public.tournament_event_draws d ON d.id=f.draw_id
   WHERE f.id=NEW.draw_fixture_id AND f.draw_id=NEW.draw_id FOR KEY SHARE OF f,d;
  SELECT tournament_event_id,event_entrant_identity_kind,status
    INTO entry_event,entry_kind,entry_status FROM public.competition_entries WHERE id=NEW.entry_id FOR KEY SHARE;
  direct_entry := CASE NEW.side WHEN 1 THEN fixture_row.side_one_entry_id ELSE fixture_row.side_two_entry_id END;
  source_id := CASE NEW.side WHEN 1 THEN fixture_row.side_one_source_fixture_id ELSE fixture_row.side_two_source_fixture_id END;
  source_outcome := CASE NEW.side WHEN 1 THEN fixture_row.side_one_source_outcome ELSE fixture_row.side_two_source_outcome END;
  -- The immutable Main roster also supplies the generated Plate. A roster
  -- membership alone cannot qualify a player for a downstream fixture.
  IF direct_entry IS NOT NULL THEN
    source_valid := fixture_row.draw_kind='main' AND source_id IS NULL AND direct_entry=NEW.entry_id;
  ELSIF source_id IS NOT NULL THEN
    -- For an uneven Plate only, a first-round bye has one Main loser
    -- source and no match. It cannot introduce a new qualifier.
    IF fixture_row.draw_kind='plate' AND fixture_row.round_number=2 AND source_outcome='winner' THEN
      SELECT coalesce(bye.side_one_source_fixture_id,bye.side_two_source_fixture_id)
        INTO plate_bye_source FROM public.tournament_event_draw_fixtures bye
        WHERE bye.id=source_id AND bye.draw_id=NEW.draw_id AND bye.draw_kind='plate'
          AND bye.round_number=1 AND bye.match_id IS NULL
          AND bye.side_one_entry_id IS NULL AND bye.side_two_entry_id IS NULL
          AND num_nonnulls(bye.side_one_source_fixture_id,bye.side_two_source_fixture_id)=1
          AND coalesce(bye.side_one_source_outcome,bye.side_two_source_outcome)='loser';
      IF plate_bye_source IS NOT NULL THEN
        source_id := plate_bye_source;
        source_outcome := 'loser';
      END IF;
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM public.tournament_event_draw_fixtures src
      LEFT JOIN public.matches prior ON prior.id=src.match_id
      LEFT JOIN public.match_scoreboard score ON score.match_id=prior.id
      WHERE src.draw_id=NEW.draw_id AND src.id=source_id
        AND ((source_outcome='winner' AND src.draw_kind=fixture_row.draw_kind
              AND src.round_number+1=fixture_row.round_number)
          OR (source_outcome='loser' AND fixture_row.draw_kind='plate' AND src.draw_kind='main'
              AND fixture_row.plate_enabled AND fixture_row.plate_qualifying_round=1
              AND src.round_number=1 AND (fixture_row.round_number=1 OR plate_bye_source IS NOT NULL)))
        AND (
          (src.match_id IS NULL AND source_outcome='winner' AND src.draw_kind='main'
            AND src.round_number=1 AND src.side_one_source_fixture_id IS NULL AND src.side_two_source_fixture_id IS NULL
            AND num_nonnulls(src.side_one_entry_id,src.side_two_entry_id)=1
            AND coalesce(src.side_one_entry_id,src.side_two_entry_id)=NEW.entry_id)
          OR (prior.status='completed' AND prior.match_type='tournament_flyer' AND prior.tournament_event_id=NEW.event_id
              AND score.winner_side IN (1,2) AND EXISTS (
                SELECT 1 FROM public.match_event_entry_sides saved
                 WHERE saved.match_id=prior.id AND saved.event_id=NEW.event_id AND saved.draw_id=NEW.draw_id
                   AND saved.draw_fixture_id=src.id AND saved.entry_id=NEW.entry_id
                   AND saved.side=CASE source_outcome WHEN 'winner' THEN score.winner_side ELSE 3-score.winner_side END
              ))
        )
    ) INTO source_valid;
  END IF;
  IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR
     NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_draw') OR
     fixture_row.draw_status IS DISTINCT FROM 'confirmed' OR fixture_row.event_id IS DISTINCT FROM NEW.event_id OR
     fixture_row.match_id IS DISTINCT FROM NEW.match_id OR
     entry_event IS DISTINCT FROM NEW.event_id OR entry_status IS DISTINCT FROM 'approved' OR
     NOT EXISTS (SELECT 1 FROM public.tournament_event_draw_entries de
                  WHERE de.draw_id=NEW.draw_id AND de.entry_id=NEW.entry_id AND de.draw_kind='main') OR
     source_valid IS DISTINCT FROM true OR
     NOT EXISTS (SELECT 1 FROM public.matches m WHERE m.id=NEW.match_id AND m.tournament_event_id=NEW.event_id
                   AND m.match_type='tournament_flyer' AND m.created_by=actor_id AND m.status='scheduled') THEN
    RAISE EXCEPTION 'Fixture side identity must match an authorized, confirmed event fixture and approved draw entry.'
      USING ERRCODE='42501',CONSTRAINT='match_event_entry_side_scope';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_event_match_entry_side() FROM PUBLIC;
CREATE TRIGGER match_event_entry_sides_guard
  BEFORE INSERT ON public.match_event_entry_sides
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_event_match_entry_side();
CREATE TRIGGER match_event_entry_sides_immutable
  BEFORE UPDATE OR DELETE ON public.match_event_entry_sides
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER match_event_entry_sides_no_truncate
  BEFORE TRUNCATE ON public.match_event_entry_sides
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

ALTER TABLE public.match_frame_players ADD COLUMN event_entry_id uuid;
GRANT INSERT(event_entry_id) ON public.match_frame_players TO breakdish_api_runtime_test;
ALTER TABLE public.match_frame_players DROP CONSTRAINT match_frame_players_identity_check;
ALTER TABLE public.match_frame_players ADD CONSTRAINT match_frame_players_identity_check CHECK (
  (user_id IS NOT NULL AND guest_participant_id IS NULL AND event_entry_id IS NULL AND is_bye=false) OR
  (user_id IS NULL AND guest_participant_id IS NOT NULL AND event_entry_id IS NULL AND is_bye=false) OR
  (user_id IS NULL AND guest_participant_id IS NULL AND event_entry_id IS NOT NULL AND is_bye=false) OR
  (user_id IS NULL AND guest_participant_id IS NULL AND event_entry_id IS NULL AND is_bye=true)
);
ALTER TABLE public.match_frame_players ADD CONSTRAINT match_frame_players_event_entry_fk
  FOREIGN KEY(match_id,side,event_entry_id)
  REFERENCES public.match_event_entry_sides(match_id,side,entry_id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX match_frame_players_one_event_entry_per_frame
  ON public.match_frame_players(match_id,frame_number,event_entry_id) WHERE event_entry_id IS NOT NULL;

CREATE FUNCTION public.breakdish_candidate_validate_frame_guest_identity() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE match_type text;
 match_event uuid;
 entry_kind text;
 bye_count integer;
 event_guest_count integer;
BEGIN
  SELECT m.match_type,m.tournament_event_id INTO match_type,match_event FROM public.matches m WHERE m.id=NEW.match_id;
  IF NEW.event_entry_id IS NOT NULL THEN
    SELECT ce.event_entrant_identity_kind INTO entry_kind
      FROM public.match_event_entry_sides s JOIN public.competition_entries ce ON ce.id=s.entry_id
     WHERE s.match_id=NEW.match_id AND s.side=NEW.side AND s.entry_id=NEW.event_entry_id
       AND s.event_id=match_event;
    IF match_type IS DISTINCT FROM 'tournament_flyer' OR entry_kind IS DISTINCT FROM 'guest' OR NEW.is_bye THEN
      RAISE EXCEPTION 'Event guest frame identity must match a saved guest Flyer fixture side.'
        USING ERRCODE='23514',CONSTRAINT='match_frame_event_guest_scope';
    END IF;
  END IF;
  SELECT count(*) FILTER (WHERE is_bye),count(*) FILTER (WHERE event_entry_id IS NOT NULL)
    INTO bye_count,event_guest_count FROM public.match_frame_players
   WHERE match_id=NEW.match_id AND frame_number=NEW.frame_number AND side=NEW.side;
  IF (NEW.is_bye AND event_guest_count>0) OR (NEW.event_entry_id IS NOT NULL AND bye_count>0) THEN
    RAISE EXCEPTION 'An event guest and a Bye cannot occupy the same match side.'
      USING ERRCODE='23514',CONSTRAINT='match_frame_event_guest_bye_exclusive';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_frame_guest_identity() FROM PUBLIC;
CREATE TRIGGER match_frame_players_event_guest_guard
  BEFORE INSERT OR UPDATE ON public.match_frame_players
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_validate_frame_guest_identity();

-- Stable physical identity: existing UUIDs are retained; legacy numeric records
-- receive labels, while new free-text labels use a conservative case/space key.
ALTER TABLE public.venue_tables
  ADD COLUMN table_label varchar(80),
  ADD COLUMN table_label_normalized varchar(80),
  ADD COLUMN table_manufacturer varchar(120),
  ADD COLUMN table_model varchar(120);
UPDATE public.venue_tables SET table_label=table_number::text,
  table_label_normalized=lower(table_number::text);
ALTER TABLE public.venue_tables ALTER COLUMN table_label SET NOT NULL;
ALTER TABLE public.venue_tables ALTER COLUMN table_number DROP NOT NULL;
ALTER TABLE public.venue_tables
  ADD CONSTRAINT venue_tables_label_valid CHECK (
    char_length(btrim(table_label)) BETWEEN 1 AND 80 AND table_label !~ '[[:cntrl:]]' AND
    table_label_normalized=lower(regexp_replace(btrim(table_label),'[[:space:]]+',' ','g'))
  );
CREATE UNIQUE INDEX venue_tables_venue_label_unique
  ON public.venue_tables(venue_id,table_label_normalized);
ALTER TABLE public.venue_tables
  ADD CONSTRAINT venue_tables_manufacturer_valid CHECK (
    table_manufacturer IS NULL OR
    (table_manufacturer=btrim(table_manufacturer) AND char_length(table_manufacturer) BETWEEN 1 AND 120 AND table_manufacturer !~ '[[:cntrl:]]')
  ),
  ADD CONSTRAINT venue_tables_model_valid CHECK (
    table_model IS NULL OR
    (table_model=btrim(table_model) AND char_length(table_model) BETWEEN 1 AND 120 AND table_model !~ '[[:cntrl:]]')
  );

CREATE TABLE public.venue_table_metadata_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  venue_table_id uuid NOT NULL REFERENCES public.venue_tables(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  old_manufacturer varchar(120),
  new_manufacturer varchar(120),
  old_model varchar(120),
  new_model varchar(120),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (old_manufacturer IS DISTINCT FROM new_manufacturer OR old_model IS DISTINCT FROM new_model)
);
REVOKE ALL ON public.venue_table_metadata_events FROM PUBLIC;
CREATE TRIGGER venue_table_metadata_events_immutable
  BEFORE UPDATE OR DELETE ON public.venue_table_metadata_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER venue_table_metadata_events_no_truncate
  BEFORE TRUNCATE ON public.venue_table_metadata_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

CREATE TABLE public.venue_table_lifecycle_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  venue_table_id uuid NOT NULL REFERENCES public.venue_tables(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  action varchar(16) NOT NULL CHECK (action IN ('registered','deactivated')),
  table_number integer,
  table_label varchar(80) NOT NULL,
  table_type varchar(24),
  table_manufacturer varchar(120),
  table_model varchar(120),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON public.venue_table_lifecycle_events FROM PUBLIC;
CREATE TRIGGER venue_table_lifecycle_events_immutable
  BEFORE UPDATE OR DELETE ON public.venue_table_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER venue_table_lifecycle_events_no_truncate
  BEFORE TRUNCATE ON public.venue_table_lifecycle_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

CREATE TABLE public.venue_table_inventory_settings (
  venue_id uuid PRIMARY KEY REFERENCES public.venues(id) ON DELETE RESTRICT,
  mode varchar(16) NOT NULL DEFAULT 'multi_table' CHECK (mode IN ('single_table','multi_table')),
  updated_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.venue_table_inventory_mode_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  venue_id uuid NOT NULL REFERENCES public.venues(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  old_mode varchar(16) NOT NULL CHECK (old_mode IN ('single_table','multi_table')),
  new_mode varchar(16) NOT NULL CHECK (new_mode IN ('single_table','multi_table')),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (old_mode<>new_mode)
);
INSERT INTO public.venue_table_inventory_settings(venue_id,mode,updated_by)
  SELECT id,'multi_table',submitted_by FROM public.venues;
REVOKE ALL ON public.venue_table_inventory_settings,public.venue_table_inventory_mode_events FROM PUBLIC;
CREATE TRIGGER venue_table_inventory_mode_events_immutable
  BEFORE UPDATE OR DELETE ON public.venue_table_inventory_mode_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER venue_table_inventory_mode_events_no_truncate
  BEFORE TRUNCATE ON public.venue_table_inventory_mode_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

CREATE FUNCTION public.breakdish_candidate_guard_inventory_mode() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 active_count integer;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_OP='DELETE' OR actor_id IS NULL OR NEW.updated_by IS DISTINCT FROM actor_id OR
     (TG_OP='UPDATE' AND NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin')) OR
     (TG_OP='INSERT' AND NOT (NEW.mode='multi_table' AND EXISTS (
       SELECT 1 FROM public.venues WHERE id=NEW.venue_id AND submitted_by=actor_id
     )) AND NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin')) THEN
    RAISE EXCEPTION 'Venue table modes require an authenticated Super Admin and are retained.'
      USING ERRCODE='42501',CONSTRAINT='venue_table_inventory_mode_authority';
  END IF;
  PERFORM 1 FROM public.venues WHERE id=NEW.venue_id FOR UPDATE;
  IF TG_OP='UPDATE' AND (NEW.venue_id IS DISTINCT FROM OLD.venue_id OR NEW.updated_at<OLD.updated_at) THEN
    RAISE EXCEPTION 'Venue table mode identity cannot change.' USING ERRCODE='55000';
  END IF;
  IF NEW.mode='single_table' THEN
    SELECT count(*)::integer INTO active_count FROM public.venue_tables WHERE venue_id=NEW.venue_id AND active;
    IF active_count<>1 THEN
      RAISE EXCEPTION 'A single-table venue must have exactly one active physical table.'
        USING ERRCODE='23514',CONSTRAINT='venue_single_table_inventory_count';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_inventory_mode() FROM PUBLIC;
CREATE TRIGGER venue_table_inventory_settings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.venue_table_inventory_settings
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_inventory_mode();
CREATE FUNCTION public.breakdish_candidate_validate_inventory_event() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 current_mode text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  SELECT mode INTO current_mode FROM public.venue_table_inventory_settings WHERE venue_id=NEW.venue_id;
  IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR
     NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin') OR
     NEW.new_mode IS DISTINCT FROM current_mode OR NEW.old_mode=NEW.new_mode THEN
    RAISE EXCEPTION 'Venue inventory history must reflect an authorized saved mode change.'
      USING ERRCODE='42501',CONSTRAINT='venue_inventory_event_scope';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_validate_inventory_event() FROM PUBLIC;
CREATE TRIGGER venue_table_inventory_mode_events_validate
  BEFORE INSERT ON public.venue_table_inventory_mode_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_validate_inventory_event();
CREATE FUNCTION public.breakdish_candidate_record_inventory_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 action_reason text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  action_reason := nullif(btrim(current_setting('breakdish.venue_table_reason',true)),'');
  IF NEW.mode IS DISTINCT FROM OLD.mode THEN
    IF actor_id IS NULL OR NEW.updated_by IS DISTINCT FROM actor_id OR action_reason IS NULL OR
       char_length(action_reason)<10 OR char_length(action_reason)>1000 THEN
      RAISE EXCEPTION 'Venue inventory mode changes require an authorized actor and reason.'
        USING ERRCODE='42501',CONSTRAINT='venue_inventory_event_reason';
    END IF;
    INSERT INTO public.venue_table_inventory_mode_events(
      venue_id,actor_user_id,old_mode,new_mode,reason
    ) VALUES(NEW.venue_id,actor_id,OLD.mode,NEW.mode,action_reason);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_inventory_event() FROM PUBLIC;
CREATE TRIGGER venue_table_inventory_settings_audit
  AFTER UPDATE OF mode ON public.venue_table_inventory_settings
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_record_inventory_event();
CREATE FUNCTION public.breakdish_candidate_set_venue_table_inventory_mode(
  venue_key uuid, selected_mode text, action_reason text
) RETURNS TABLE(venue_id uuid, mode varchar(16))
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 why text;
 current_mode text;
 verified_status text;
 active_count integer;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  why := nullif(btrim(action_reason),'');
  IF actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin'
  ) THEN
    RAISE EXCEPTION 'Venue table modes require a verified Super Admin.'
      USING ERRCODE='42501',CONSTRAINT='venue_table_inventory_mode_authority';
  END IF;
  IF selected_mode NOT IN ('multi_table','single_table') OR why IS NULL OR
     char_length(why) NOT BETWEEN 10 AND 1000 OR why ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Choose a valid venue table mode and provide a reason of 10 to 1,000 visible characters.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_inventory_mode_input';
  END IF;
  SELECT verification_status INTO verified_status FROM public.venues WHERE id=venue_key FOR UPDATE;
  IF NOT FOUND OR verified_status<>'verified' THEN
    RAISE EXCEPTION 'Only verified venues can have managed physical table inventory.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_inventory_mode_venue';
  END IF;
  SELECT settings.mode INTO current_mode
    FROM public.venue_table_inventory_settings AS settings WHERE settings.venue_id=venue_key FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venue table inventory settings were not found.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_inventory_mode_settings';
  END IF;
  IF current_mode=selected_mode THEN
    RAISE EXCEPTION 'The venue already uses the selected table inventory mode.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_inventory_mode_noop';
  END IF;
  IF selected_mode='single_table' THEN
    SELECT count(*)::integer INTO active_count FROM public.venue_tables AS vt WHERE vt.venue_id=venue_key AND vt.active;
    IF active_count<>1 THEN
      RAISE EXCEPTION 'A single-table venue must have exactly one active physical table.'
        USING ERRCODE='23514',CONSTRAINT='venue_single_table_inventory_count';
    END IF;
  END IF;
  PERFORM set_config('breakdish.venue_table_reason',why,true);
  RETURN QUERY UPDATE public.venue_table_inventory_settings AS settings
    SET mode=selected_mode,updated_by=actor_id,updated_at=clock_timestamp()
    WHERE settings.venue_id=venue_key RETURNING settings.venue_id,settings.mode;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_set_venue_table_inventory_mode(uuid,text,text) FROM PUBLIC;
CREATE FUNCTION public.breakdish_candidate_seed_venue_inventory() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  INSERT INTO public.venue_table_inventory_settings(venue_id,mode,updated_by)
    VALUES(NEW.id,'multi_table',NEW.submitted_by);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_seed_venue_inventory() FROM PUBLIC;
CREATE TRIGGER venues_candidate_default_inventory
  AFTER INSERT ON public.venues
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_seed_venue_inventory();

CREATE FUNCTION public.breakdish_candidate_guard_table_label() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 inventory_mode text;
 active_count integer;
 canonical_label text;
 action_reason text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Physical table identities are retained.' USING ERRCODE='55000'; END IF;
  IF TG_OP='UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.venue_id IS DISTINCT FROM OLD.venue_id OR
     NEW.table_number IS DISTINCT FROM OLD.table_number OR NEW.table_label IS DISTINCT FROM OLD.table_label OR
     NEW.table_label_normalized IS DISTINCT FROM OLD.table_label_normalized OR
     NEW.table_type IS DISTINCT FROM OLD.table_type OR NEW.created_by IS DISTINCT FROM OLD.created_by OR
     NEW.created_at IS DISTINCT FROM OLD.created_at OR OLD.active IS NOT TRUE OR
     (NEW.active IS DISTINCT FROM OLD.active AND NEW.active IS NOT FALSE)) THEN
    RAISE EXCEPTION 'A physical table label cannot be rewritten; deactivate it and record a new identity.' USING ERRCODE='55000';
  END IF;
  IF TG_OP='INSERT' THEN
    IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR
       NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
      RAISE EXCEPTION 'Physical table registration requires a Super Admin.' USING ERRCODE='42501';
    END IF;
    action_reason := nullif(btrim(current_setting('breakdish.venue_table_reason',true)),'');
    IF action_reason IS NULL OR char_length(action_reason) NOT BETWEEN 10 AND 1000 OR action_reason ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Physical table registration requires a valid reason.'
        USING ERRCODE='23514',CONSTRAINT='venue_table_registration_reason';
    END IF;
    PERFORM 1 FROM public.venues WHERE id=NEW.venue_id FOR UPDATE;
    SELECT mode INTO inventory_mode FROM public.venue_table_inventory_settings WHERE venue_id=NEW.venue_id FOR UPDATE;
    SELECT count(*)::integer INTO active_count FROM public.venue_tables WHERE venue_id=NEW.venue_id AND active;
    IF inventory_mode='single_table' AND active_count>=1 THEN
      RAISE EXCEPTION 'A single-table venue cannot register another active physical table.' USING ERRCODE='23514';
    END IF;
    canonical_label := regexp_replace(btrim(NEW.table_label),'[[:space:]]+',' ','g');
    IF canonical_label='' OR char_length(canonical_label)>80 OR canonical_label ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Physical table label must contain 1 to 80 visible characters.' USING ERRCODE='23514';
    END IF;
    IF NEW.table_number IS NOT NULL AND canonical_label IS DISTINCT FROM NEW.table_number::text THEN
      RAISE EXCEPTION 'Numeric tables must retain their canonical numeric label.' USING ERRCODE='23514';
    END IF;
    NEW.table_label := canonical_label;
    NEW.table_label_normalized := lower(canonical_label);
    NEW.table_manufacturer := nullif(btrim(NEW.table_manufacturer),'');
    NEW.table_model := nullif(btrim(NEW.table_model),'');
    IF (NEW.table_manufacturer IS NOT NULL AND (char_length(NEW.table_manufacturer)>120 OR NEW.table_manufacturer ~ '[[:cntrl:]]')) OR
       (NEW.table_model IS NOT NULL AND (char_length(NEW.table_model)>120 OR NEW.table_model ~ '[[:cntrl:]]')) THEN
      RAISE EXCEPTION 'Physical table manufacturer and model must be at most 120 visible characters.'
        USING ERRCODE='23514',CONSTRAINT='venue_table_metadata_valid';
    END IF;
  ELSIF TG_OP='UPDATE' AND NEW.active IS DISTINCT FROM OLD.active THEN
    IF actor_id IS NULL OR
       NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
      RAISE EXCEPTION 'Physical table inventory changes require a verified Super Admin.'
        USING ERRCODE='42501',CONSTRAINT='venue_table_inventory_authority';
    END IF;
    action_reason := nullif(btrim(current_setting('breakdish.venue_table_reason',true)),'');
    IF action_reason IS NULL OR char_length(action_reason) NOT BETWEEN 10 AND 1000 OR action_reason ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Physical table deactivation requires a valid reason.'
        USING ERRCODE='23514',CONSTRAINT='venue_table_deactivation_reason';
    END IF;
    IF NEW.table_manufacturer IS DISTINCT FROM OLD.table_manufacturer OR NEW.table_model IS DISTINCT FROM OLD.table_model THEN
      RAISE EXCEPTION 'Deactivate a physical table separately from metadata corrections.' USING ERRCODE='55000';
    END IF;
    IF NEW.active IS FALSE AND EXISTS (
      SELECT 1 FROM public.physical_table_reservations
       WHERE venue_table_id=OLD.id AND status='reserved'
    ) THEN
      RAISE EXCEPTION 'A table with an active shared reservation cannot be deactivated.'
        USING ERRCODE='23514',CONSTRAINT='venue_table_active_reservation';
    END IF;
    SELECT mode INTO inventory_mode FROM public.venue_table_inventory_settings WHERE venue_id=NEW.venue_id FOR UPDATE;
    IF inventory_mode='single_table' AND NEW.active IS FALSE THEN
      SELECT count(*)::integer INTO active_count FROM public.venue_tables WHERE venue_id=NEW.venue_id AND active;
      IF active_count<=1 THEN RAISE EXCEPTION 'A single-table venue must retain its one active physical table.' USING ERRCODE='23514'; END IF;
    END IF;
  ELSIF TG_OP='UPDATE' AND (
    NEW.table_manufacturer IS DISTINCT FROM OLD.table_manufacturer OR NEW.table_model IS DISTINCT FROM OLD.table_model
  ) THEN
    IF actor_id IS NULL OR
       NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
      RAISE EXCEPTION 'Physical table metadata corrections require a verified Super Admin.'
        USING ERRCODE='42501',CONSTRAINT='venue_table_metadata_authority';
    END IF;
    IF nullif(btrim(current_setting('breakdish.venue_table_reason',true)),'') IS NULL OR
       char_length(btrim(current_setting('breakdish.venue_table_reason',true))) NOT BETWEEN 10 AND 1000 THEN
      RAISE EXCEPTION 'Physical table metadata corrections require a reason.'
        USING ERRCODE='23514',CONSTRAINT='venue_table_metadata_reason';
    END IF;
    NEW.table_manufacturer := nullif(btrim(NEW.table_manufacturer),'');
    NEW.table_model := nullif(btrim(NEW.table_model),'');
    IF (NEW.table_manufacturer IS NOT NULL AND (char_length(NEW.table_manufacturer)>120 OR NEW.table_manufacturer ~ '[[:cntrl:]]')) OR
       (NEW.table_model IS NOT NULL AND (char_length(NEW.table_model)>120 OR NEW.table_model ~ '[[:cntrl:]]')) THEN
      RAISE EXCEPTION 'Physical table manufacturer and model must be at most 120 visible characters.'
        USING ERRCODE='23514',CONSTRAINT='venue_table_metadata_valid';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_table_label() FROM PUBLIC;
CREATE TRIGGER venue_tables_candidate_identity_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.venue_tables
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_table_label();

-- 015 grants broad table writes. Retain its validation on every original
-- field, but let the dedicated metadata guard handle metadata-only changes.
CREATE OR REPLACE TRIGGER venue_tables_guard
  BEFORE INSERT OR UPDATE OF id,venue_id,table_number,table_type,active,created_by,created_at OR DELETE
  ON public.venue_tables FOR EACH ROW EXECUTE FUNCTION public.breakdish_guard_venue_table();
-- PostgreSQL 16 requires one UPDATE column for SELECT ... FOR UPDATE/SHARE,
-- including the lock in 024. Reject even an id=id write at statement level.
CREATE TRIGGER venue_tables_lock_key_immutable
  BEFORE UPDATE OF id ON public.venue_tables
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();
REVOKE INSERT,UPDATE ON public.venue_tables FROM breakdish_api_runtime_test;
GRANT UPDATE(id) ON public.venue_tables TO breakdish_api_runtime_test;
GRANT SELECT(venue_id,mode) ON public.venue_table_inventory_settings TO breakdish_api_runtime_test;

CREATE FUNCTION public.breakdish_candidate_record_table_metadata() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 action_reason text;
BEGIN
  IF NEW.table_manufacturer IS DISTINCT FROM OLD.table_manufacturer OR NEW.table_model IS DISTINCT FROM OLD.table_model THEN
    actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
    action_reason := nullif(btrim(current_setting('breakdish.venue_table_reason',true)),'');
    IF actor_id IS NULL OR action_reason IS NULL THEN
      RAISE EXCEPTION 'Physical table metadata history requires an authorized actor and reason.'
        USING ERRCODE='42501',CONSTRAINT='venue_table_metadata_history';
    END IF;
    INSERT INTO public.venue_table_metadata_events(
      venue_table_id,actor_user_id,old_manufacturer,new_manufacturer,old_model,new_model,reason
    ) VALUES(NEW.id,actor_id,OLD.table_manufacturer,NEW.table_manufacturer,OLD.table_model,NEW.table_model,action_reason);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_table_metadata() FROM PUBLIC;
CREATE TRIGGER venue_tables_metadata_audit
  AFTER UPDATE OF table_manufacturer,table_model ON public.venue_tables
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_record_table_metadata();

CREATE FUNCTION public.breakdish_candidate_record_table_lifecycle_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 action_reason text;
 action_name text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  action_reason := nullif(btrim(current_setting('breakdish.venue_table_reason',true)),'');
  IF TG_OP='INSERT' THEN
    action_name := 'registered';
    IF NEW.created_by IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'Physical table registration history must match its creator.'
        USING ERRCODE='42501',CONSTRAINT='venue_table_registration_history';
    END IF;
  ELSIF TG_OP='UPDATE' AND OLD.active IS TRUE AND NEW.active IS FALSE THEN
    action_name := 'deactivated';
  ELSE
    RETURN NEW;
  END IF;
  IF actor_id IS NULL OR action_reason IS NULL OR char_length(action_reason) NOT BETWEEN 10 AND 1000 OR
     action_reason ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Physical table inventory history requires the authorized actor and a valid reason.'
      USING ERRCODE='42501',CONSTRAINT='venue_table_lifecycle_history';
  END IF;
  INSERT INTO public.venue_table_lifecycle_events(
    venue_table_id,actor_user_id,action,table_number,table_label,table_type,table_manufacturer,table_model,reason
  ) VALUES(NEW.id,actor_id,action_name,NEW.table_number,NEW.table_label,NEW.table_type,
    NEW.table_manufacturer,NEW.table_model,action_reason);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_table_lifecycle_event() FROM PUBLIC;
CREATE TRIGGER venue_tables_lifecycle_audit
  AFTER INSERT OR UPDATE OF active ON public.venue_tables
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_record_table_lifecycle_event();

-- Table metadata edits run through one narrow database-owned operation. The
-- web runtime receives no direct UPDATE rights on venue_tables or INSERT
-- rights on the immutable audit table. A separately reviewed runtime grant is
-- required before this candidate can be used by an application database.
CREATE FUNCTION public.breakdish_candidate_update_venue_table_metadata(
  venue_key uuid, table_key uuid, manufacturer_value text, model_value text, action_reason text
) RETURNS TABLE(id uuid, venue_id uuid, table_manufacturer varchar(120), table_model varchar(120))
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 why text;
 manufacturer_clean text;
 model_clean text;
 existing_manufacturer text;
 existing_model text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  why := nullif(btrim(action_reason),'');
  manufacturer_clean := nullif(btrim(manufacturer_value),'');
  model_clean := nullif(btrim(model_value),'');
  IF actor_id IS NULL OR
     NOT EXISTS (SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin') THEN
    RAISE EXCEPTION 'Physical table metadata corrections require a verified Super Admin.'
      USING ERRCODE='42501',CONSTRAINT='venue_table_metadata_authority';
  END IF;
  IF why IS NULL OR char_length(why) NOT BETWEEN 10 AND 1000 OR why ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Physical table metadata corrections require a valid reason.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_metadata_reason';
  END IF;
  IF (manufacturer_clean IS NOT NULL AND (char_length(manufacturer_clean)>120 OR manufacturer_clean ~ '[[:cntrl:]]')) OR
     (model_clean IS NOT NULL AND (char_length(model_clean)>120 OR model_clean ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'Physical table manufacturer and model must be at most 120 visible characters.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_metadata_valid';
  END IF;
  SELECT target.table_manufacturer,target.table_model
    INTO existing_manufacturer,existing_model
    FROM public.venue_tables AS target
    WHERE target.id=table_key AND target.venue_id=venue_key AND target.active
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active physical table was found for this venue.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_metadata_target';
  END IF;
  IF existing_manufacturer IS NOT DISTINCT FROM manufacturer_clean AND
     existing_model IS NOT DISTINCT FROM model_clean THEN
    RAISE EXCEPTION 'No physical table metadata changes were supplied.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_metadata_noop';
  END IF;
  PERFORM set_config('breakdish.venue_table_reason',why,true);
  RETURN QUERY
    UPDATE public.venue_tables AS target
       SET table_manufacturer=manufacturer_clean,table_model=model_clean
     WHERE target.id=table_key AND target.venue_id=venue_key AND target.active
     RETURNING target.id,target.venue_id,target.table_manufacturer,target.table_model;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_update_venue_table_metadata(uuid,uuid,text,text,text) FROM PUBLIC;

CREATE FUNCTION public.breakdish_candidate_register_venue_table(
  venue_key uuid, table_number_value integer, table_label_value text, table_type_value text,
  manufacturer_value text, model_value text, action_reason text
) RETURNS TABLE(id uuid, venue_id uuid, table_number integer, table_label varchar(80), table_type varchar(24),
                table_manufacturer varchar(120), table_model varchar(120), active boolean, created_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 why text;
 venue_status text;
 inventory_mode text;
 active_count integer;
 canonical_label text;
 type_clean text;
 manufacturer_clean text;
 model_clean text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  why := nullif(btrim(action_reason),'');
  canonical_label := regexp_replace(btrim(coalesce(table_label_value,'')),'[[:space:]]+',' ','g');
  type_clean := nullif(btrim(table_type_value),'');
  manufacturer_clean := nullif(btrim(manufacturer_value),'');
  model_clean := nullif(btrim(model_value),'');
  IF actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin'
  ) THEN
    RAISE EXCEPTION 'Physical table registration requires a verified Super Admin.'
      USING ERRCODE='42501',CONSTRAINT='venue_table_inventory_authority';
  END IF;
  IF why IS NULL OR char_length(why) NOT BETWEEN 10 AND 1000 OR why ~ '[[:cntrl:]]' OR
     canonical_label='' OR char_length(canonical_label)>80 OR canonical_label ~ '[[:cntrl:]]' OR
     (table_number_value IS NOT NULL AND (table_number_value<1 OR table_number_value>10000 OR canonical_label IS DISTINCT FROM table_number_value::text)) OR
     (type_clean IS NOT NULL AND (char_length(type_clean)>24 OR type_clean ~ '[[:cntrl:]]')) OR
     (manufacturer_clean IS NOT NULL AND (char_length(manufacturer_clean)>120 OR manufacturer_clean ~ '[[:cntrl:]]')) OR
     (model_clean IS NOT NULL AND (char_length(model_clean)>120 OR model_clean ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'Physical table identity, optional details or reason are invalid.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_registration_input';
  END IF;
  SELECT v.verification_status INTO venue_status FROM public.venues AS v WHERE v.id=venue_key FOR UPDATE;
  IF NOT FOUND OR venue_status<>'verified' THEN
    RAISE EXCEPTION 'Only verified venues can receive physical table inventory.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_registration_venue';
  END IF;
  SELECT settings.mode INTO inventory_mode
    FROM public.venue_table_inventory_settings AS settings WHERE settings.venue_id=venue_key FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venue table inventory settings were not found.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_registration_settings';
  END IF;
  SELECT count(*)::integer INTO active_count FROM public.venue_tables AS vt WHERE vt.venue_id=venue_key AND vt.active;
  IF inventory_mode='single_table' AND active_count>0 THEN
    RAISE EXCEPTION 'This venue is configured with exactly one physical table.'
      USING ERRCODE='23514',CONSTRAINT='venue_single_table_inventory_count';
  END IF;
  PERFORM set_config('breakdish.venue_table_reason',why,true);
  RETURN QUERY INSERT INTO public.venue_tables(
    venue_id,table_number,table_label,table_label_normalized,table_type,table_manufacturer,table_model,created_by
  ) VALUES(venue_key,table_number_value,canonical_label,lower(canonical_label),type_clean,manufacturer_clean,model_clean,actor_id)
  RETURNING venue_tables.id,venue_tables.venue_id,venue_tables.table_number,venue_tables.table_label,
    venue_tables.table_type,venue_tables.table_manufacturer,venue_tables.table_model,venue_tables.active,venue_tables.created_at;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_register_venue_table(uuid,integer,text,text,text,text,text) FROM PUBLIC;

CREATE FUNCTION public.breakdish_candidate_deactivate_venue_table(
  venue_key uuid, table_key uuid, action_reason text
) RETURNS TABLE(id uuid, venue_id uuid, table_number integer, table_label varchar(80), active boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 why text;
 venue_status text;
 inventory_mode text;
 target_active boolean;
 active_count integer;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  why := nullif(btrim(action_reason),'');
  IF actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles WHERE user_id=actor_id AND role='super_admin'
  ) THEN
    RAISE EXCEPTION 'Physical table inventory changes require a verified Super Admin.'
      USING ERRCODE='42501',CONSTRAINT='venue_table_inventory_authority';
  END IF;
  IF why IS NULL OR char_length(why) NOT BETWEEN 10 AND 1000 OR why ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Physical table deactivation requires a valid reason.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_deactivation_reason';
  END IF;
  SELECT v.verification_status INTO venue_status FROM public.venues AS v WHERE v.id=venue_key FOR UPDATE;
  IF NOT FOUND OR venue_status<>'verified' THEN
    RAISE EXCEPTION 'Only verified venues can have managed physical table inventory.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_deactivation_venue';
  END IF;
  SELECT settings.mode INTO inventory_mode
    FROM public.venue_table_inventory_settings AS settings WHERE settings.venue_id=venue_key FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Venue table inventory settings were not found.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_deactivation_settings';
  END IF;
  SELECT target.active INTO target_active FROM public.venue_tables AS target
    WHERE target.id=table_key AND target.venue_id=venue_key FOR UPDATE;
  IF NOT FOUND OR target_active IS NOT TRUE THEN
    RAISE EXCEPTION 'No active physical table was found for this venue.'
      USING ERRCODE='23503',CONSTRAINT='venue_table_deactivation_target';
  END IF;
  IF EXISTS (SELECT 1 FROM public.physical_table_reservations
      WHERE venue_table_id=table_key AND status='reserved') THEN
    RAISE EXCEPTION 'A table with an active shared reservation cannot be deactivated.'
      USING ERRCODE='23514',CONSTRAINT='venue_table_active_reservation';
  END IF;
  IF inventory_mode='single_table' THEN
    SELECT count(*)::integer INTO active_count FROM public.venue_tables AS vt WHERE vt.venue_id=venue_key AND vt.active;
    IF active_count<=1 THEN
      RAISE EXCEPTION 'A single-table venue must retain its one active physical table.'
        USING ERRCODE='23514',CONSTRAINT='venue_single_table_inventory_count';
    END IF;
  END IF;
  PERFORM set_config('breakdish.venue_table_reason',why,true);
  RETURN QUERY UPDATE public.venue_tables AS target SET active=false
    WHERE target.id=table_key AND target.venue_id=venue_key
    RETURNING target.id,target.venue_id,target.table_number,target.table_label,target.active;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_deactivate_venue_table(uuid,uuid,text) FROM PUBLIC;

-- The shared reservation relation covers event and league bookings. A lock on
-- the canonical venue-table row serializes table conflicts. Sorted transaction-
-- scoped player advisory locks serialize the same player across different tables.
CREATE TABLE public.physical_table_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id uuid NOT NULL REFERENCES public.matches(id) ON DELETE RESTRICT,
  venue_table_id uuid NOT NULL REFERENCES public.venue_tables(id) ON DELETE RESTRICT,
  event_id uuid REFERENCES public.tournament_events(id) ON DELETE RESTRICT,
  league_id uuid REFERENCES public.leagues(id) ON DELETE RESTRICT,
  source_event_assignment_id uuid UNIQUE REFERENCES public.tournament_table_assignments(id) ON DELETE RESTRICT,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','released','completed','cancelled')),
  assigned_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_by text REFERENCES public."user"(id) ON DELETE RESTRICT,
  released_at timestamptz,
  release_reason varchar(1000),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 10 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (ends_at>starts_at),
  CHECK ((event_id IS NOT NULL) <> (league_id IS NOT NULL)),
  CHECK ((status='reserved' AND released_by IS NULL AND released_at IS NULL AND release_reason IS NULL) OR
         (status<>'reserved' AND released_by IS NOT NULL AND released_at IS NOT NULL
           AND release_reason IS NOT NULL AND char_length(btrim(release_reason))>=10))
);
CREATE UNIQUE INDEX physical_table_reservations_one_active_match
  ON public.physical_table_reservations(match_id) WHERE status='reserved';
CREATE INDEX physical_table_reservations_table_window
  ON public.physical_table_reservations(venue_table_id,starts_at,ends_at) WHERE status='reserved';
CREATE INDEX physical_table_reservations_event_window
  ON public.physical_table_reservations(event_id,starts_at,ends_at) WHERE status='reserved';
CREATE INDEX physical_table_reservations_league_window
  ON public.physical_table_reservations(league_id,starts_at,ends_at) WHERE status='reserved';

CREATE TABLE public.physical_table_reservation_players (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reservation_id uuid NOT NULL REFERENCES public.physical_table_reservations(id) ON DELETE RESTRICT,
  user_id text REFERENCES public."user"(id) ON DELETE RESTRICT,
  event_entry_id uuid REFERENCES public.competition_entries(id) ON DELETE RESTRICT,
  CHECK ((user_id IS NOT NULL AND event_entry_id IS NULL) OR
         (user_id IS NULL AND event_entry_id IS NOT NULL))
);
CREATE UNIQUE INDEX physical_table_reservation_players_registered_unique
  ON public.physical_table_reservation_players(reservation_id,user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX physical_table_reservation_players_event_entry_unique
  ON public.physical_table_reservation_players(reservation_id,event_entry_id) WHERE event_entry_id IS NOT NULL;
CREATE INDEX physical_table_reservation_players_user ON public.physical_table_reservation_players(user_id,reservation_id) WHERE user_id IS NOT NULL;
CREATE INDEX physical_table_reservation_players_event_entry ON public.physical_table_reservation_players(event_entry_id,reservation_id) WHERE event_entry_id IS NOT NULL;
CREATE TABLE public.physical_table_reservation_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reservation_id uuid NOT NULL REFERENCES public.physical_table_reservations(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  action varchar(36) NOT NULL CHECK (action IN ('reserved','released','completed','cancelled','legacy_event_imported')),
  reason varchar(1000) NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX physical_table_reservation_events_history
  ON public.physical_table_reservation_events(reservation_id,occurred_at,id);
REVOKE ALL ON public.physical_table_reservations,public.physical_table_reservation_players,
  public.physical_table_reservation_events FROM PUBLIC;
CREATE TRIGGER physical_table_reservation_players_immutable
  BEFORE UPDATE OR DELETE ON public.physical_table_reservation_players
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER physical_table_reservation_players_no_truncate
  BEFORE TRUNCATE ON public.physical_table_reservation_players
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER physical_table_reservation_events_immutable
  BEFORE UPDATE OR DELETE ON public.physical_table_reservation_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_append_only();
CREATE TRIGGER physical_table_reservation_events_no_truncate
  BEFORE TRUNCATE ON public.physical_table_reservation_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_candidate_append_only();

CREATE FUNCTION public.breakdish_candidate_guard_reservation() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 match_row public.matches%ROWTYPE;
 table_row record;
 player_row record;
 conflict_found boolean;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_OP='DELETE' OR actor_id IS NULL THEN
    RAISE EXCEPTION 'Physical reservations are retained and require an authenticated actor.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.status<>'reserved' OR NEW.status NOT IN ('released','completed','cancelled') OR
       NEW.id IS DISTINCT FROM OLD.id OR NEW.match_id IS DISTINCT FROM OLD.match_id OR
       NEW.venue_table_id IS DISTINCT FROM OLD.venue_table_id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR
       NEW.league_id IS DISTINCT FROM OLD.league_id OR NEW.source_event_assignment_id IS DISTINCT FROM OLD.source_event_assignment_id OR
       NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.ends_at IS DISTINCT FROM OLD.ends_at OR
       NEW.assigned_by IS DISTINCT FROM OLD.assigned_by OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at OR
       NEW.reason IS DISTINCT FROM OLD.reason OR NEW.released_by IS DISTINCT FROM actor_id OR
       NEW.released_at IS NULL OR char_length(btrim(NEW.release_reason))<10 THEN
      RAISE EXCEPTION 'Reservations may only be released through a reasoned, attributed state change.'
        USING ERRCODE='55000',CONSTRAINT='physical_table_reservation_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.assigned_by IS DISTINCT FROM actor_id THEN
    RAISE EXCEPTION 'Reservation actor must match the authenticated organizer.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=NEW.match_id FOR SHARE;
  IF NOT FOUND OR match_row.status<>'scheduled' OR match_row.scheduled_at IS DISTINCT FROM NEW.starts_at OR
     (NEW.event_id IS NOT NULL AND match_row.tournament_event_id IS DISTINCT FROM NEW.event_id) OR
     (NEW.league_id IS NOT NULL AND match_row.league_id IS DISTINCT FROM NEW.league_id) THEN
    RAISE EXCEPTION 'Reservation must match a scheduled event or league fixture and its saved start time.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reservation_match_scope';
  END IF;
  IF NEW.event_id IS NOT NULL AND NOT public.breakdish_event_has_permission(NEW.event_id,actor_id,'manage_tables') THEN
    RAISE EXCEPTION 'Event table reservations require event-scoped table management permission.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  ELSIF NEW.league_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.league_memberships
     WHERE league_id=NEW.league_id AND user_id=actor_id AND status='active' AND role IN ('owner','administrator')
  ) THEN
    RAISE EXCEPTION 'League table reservations require active league management permission.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  SELECT t.id,t.venue_id,t.active,v.verification_status INTO table_row
    FROM public.venue_tables t JOIN public.venues v ON v.id=t.venue_id
   WHERE t.id=NEW.venue_table_id FOR UPDATE OF t;
  IF NOT FOUND OR table_row.active IS NOT TRUE OR table_row.verification_status<>'verified' OR
     (NEW.league_id IS NOT NULL AND match_row.venue_id IS DISTINCT FROM table_row.venue_id) OR
     (NEW.event_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.tournament_event_venues event_venue_row
         JOIN public.tournament_events event_row ON event_row.id=event_venue_row.event_id
        WHERE event_venue_row.event_id=NEW.event_id AND event_venue_row.venue_id=table_row.venue_id
          AND jsonb_typeof(event_row.rules_snapshot->'availableTableIds')='array'
          AND (event_row.rules_snapshot->'availableTableIds') ? table_row.id::text
     )) THEN
    RAISE EXCEPTION 'Reservation requires an active physical table explicitly selected for this event at a verified linked venue.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reservation_venue_scope';
  END IF;
  FOR player_row IN
    SELECT identity.identity_kind,identity.identity_value
      FROM (
        SELECT 'registered'::text AS identity_kind,participant.user_id::text AS identity_value
          FROM public.match_participants participant WHERE participant.match_id=NEW.match_id
        UNION
        SELECT 'event_guest'::text,side_row.entry_id::text
          FROM public.match_event_entry_sides side_row
          JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
         WHERE side_row.match_id=NEW.match_id AND entry_row.event_entrant_identity_kind='guest'
      ) identity
     ORDER BY identity.identity_kind,identity.identity_value
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('breakdish-reserved-'||player_row.identity_kind||':'||player_row.identity_value,0)
    );
  END LOOP;
  SELECT EXISTS (
    SELECT 1 FROM public.physical_table_reservations r
     WHERE r.status='reserved' AND r.id IS DISTINCT FROM NEW.id
       AND r.starts_at<NEW.ends_at AND NEW.starts_at<r.ends_at
        AND (r.venue_table_id=NEW.venue_table_id OR EXISTS (
          SELECT 1 FROM public.physical_table_reservation_players rp
           WHERE rp.reservation_id=r.id AND (
             (rp.user_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM public.match_participants candidate_player
                WHERE candidate_player.match_id=NEW.match_id AND candidate_player.user_id=rp.user_id
             )) OR
             (rp.event_entry_id IS NOT NULL AND EXISTS (
               SELECT 1 FROM public.match_event_entry_sides candidate_guest
                JOIN public.competition_entries candidate_entry ON candidate_entry.id=candidate_guest.entry_id
                WHERE candidate_guest.match_id=NEW.match_id AND candidate_guest.entry_id=rp.event_entry_id
                  AND candidate_entry.event_entrant_identity_kind='guest'
             ))
           )
        ))
  ) INTO conflict_found;
  IF conflict_found THEN
    RAISE EXCEPTION 'A physical table or registered player is already reserved during this interval.'
      USING ERRCODE='23P01',CONSTRAINT='physical_table_reservation_overlap';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_reservation() FROM PUBLIC;
CREATE TRIGGER physical_table_reservations_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.physical_table_reservations
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_reservation();

-- Keep an active booking aligned with the fixture it protects.  Every table
-- booking is created against a saved match start and canonical venue; changing
-- either while the reservation is active would make the global overlap ledger
-- stale and could permit a real table clash.  The no-login writer can inspect
-- the protected ledger, while application roles cannot query it directly.
CREATE FUNCTION public.breakdish_candidate_guard_reserved_match_schedule() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF (NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at OR NEW.venue_id IS DISTINCT FROM OLD.venue_id)
     AND EXISTS (
       SELECT 1 FROM public.physical_table_reservations reservation_row
        WHERE reservation_row.match_id=OLD.id AND reservation_row.status='reserved'
     ) THEN
    RAISE EXCEPTION 'Release or reassign the physical table before changing this fixture schedule or venue.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reserved_match_schedule';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_reserved_match_schedule() FROM PUBLIC;
CREATE TRIGGER matches_reserved_schedule_guard
  BEFORE UPDATE OF scheduled_at,venue_id ON public.matches
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_reserved_match_schedule();

CREATE FUNCTION public.breakdish_candidate_reservation_audit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 action_name text;
 reason_text text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_OP='INSERT' THEN
    action_name := CASE WHEN NEW.source_event_assignment_id IS NULL THEN 'reserved' ELSE 'legacy_event_imported' END;
    reason_text := NEW.reason;
  ELSE
    action_name := NEW.status;
    reason_text := NEW.release_reason;
  END IF;
  IF actor_id IS NULL OR (TG_OP='INSERT' AND NEW.assigned_by IS DISTINCT FROM actor_id) OR
     (TG_OP='UPDATE' AND NEW.released_by IS DISTINCT FROM actor_id) THEN
    RAISE EXCEPTION 'Reservation history must identify the current authenticated actor.' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.physical_table_reservation_events(reservation_id,actor_user_id,action,reason)
    VALUES(CASE WHEN TG_OP='INSERT' THEN NEW.id ELSE OLD.id END,actor_id,action_name,reason_text);
  IF TG_OP='INSERT' THEN
    INSERT INTO public.physical_table_reservation_players(reservation_id,user_id)
      SELECT NEW.id,user_id FROM public.match_participants WHERE match_id=NEW.match_id
      ON CONFLICT DO NOTHING;
    INSERT INTO public.physical_table_reservation_players(reservation_id,event_entry_id)
      SELECT NEW.id,side_row.entry_id
        FROM public.match_event_entry_sides side_row
        JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
       WHERE side_row.match_id=NEW.match_id AND entry_row.event_entrant_identity_kind='guest'
      ON CONFLICT DO NOTHING;
    RETURN NEW;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_reservation_audit() FROM PUBLIC;

-- Reject an unreconcilable legacy reservation state before the backfill.
DO $candidate_reservation_backfill_preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.tournament_table_assignments a
     WHERE a.status='reserved' AND NOT EXISTS (
       SELECT 1 FROM public.matches m JOIN public.venue_tables t ON t.id=a.venue_table_id
       JOIN public.venues v ON v.id=t.venue_id JOIN public.tournament_event_venues ev
         ON ev.event_id=a.event_id AND ev.venue_id=a.venue_id
       WHERE m.id=a.match_id AND m.tournament_event_id=a.event_id AND m.status='scheduled'
         AND m.scheduled_at=a.starts_at AND t.active AND v.verification_status='verified'
     )
  ) THEN RAISE EXCEPTION 'Existing active Flyer table bookings cannot be reconciled to verified scheduled matches.'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.tournament_table_assignments a
    JOIN public.tournament_table_assignments b ON a.id<b.id AND a.status='reserved' AND b.status='reserved'
      AND a.venue_table_id=b.venue_table_id AND a.starts_at<b.ends_at AND b.starts_at<a.ends_at
  ) THEN RAISE EXCEPTION 'Existing event table reservations contain an unresolved physical-table conflict.'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.tournament_table_assignments a
    JOIN public.tournament_table_assignments b ON a.id<b.id AND a.status='reserved' AND b.status='reserved'
      AND a.starts_at<b.ends_at AND b.starts_at<a.ends_at
    JOIN public.match_participants ap ON ap.match_id=a.match_id
    JOIN public.match_participants bp ON bp.match_id=b.match_id AND bp.user_id=ap.user_id
  ) THEN RAISE EXCEPTION 'Existing event table reservations contain a registered-player overlap that cannot be safely imported.'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.tournament_table_assignments a
    JOIN public.tournament_table_assignments b ON a.id<b.id AND a.status='reserved' AND b.status='reserved'
      AND a.starts_at<b.ends_at AND b.starts_at<a.ends_at
    JOIN public.match_event_entry_sides a_side ON a_side.match_id=a.match_id
    JOIN public.match_event_entry_sides b_side ON b_side.match_id=b.match_id AND b_side.entry_id=a_side.entry_id
    JOIN public.competition_entries guest_entry ON guest_entry.id=a_side.entry_id
      AND guest_entry.event_entrant_identity_kind='guest'
  ) THEN RAISE EXCEPTION 'Existing event table reservations contain an event-guest overlap that cannot be safely imported.'; END IF;
END;
$candidate_reservation_backfill_preflight$;
INSERT INTO public.physical_table_reservations
  (match_id,venue_table_id,event_id,source_event_assignment_id,starts_at,ends_at,status,assigned_by,
   assigned_at,reason,created_at,released_by,released_at,release_reason)
SELECT a.match_id,a.venue_table_id,a.event_id,a.id,a.starts_at,a.ends_at,
       CASE a.status WHEN 'reserved' THEN 'reserved' ELSE 'released' END,
       a.assigned_by,a.assigned_at,
       'Imported from verified legacy event table assignment.',a.assigned_at,
       a.released_by,a.released_at,a.release_reason
  FROM public.tournament_table_assignments a
 WHERE a.status='reserved';
INSERT INTO public.physical_table_reservation_players(reservation_id,user_id)
SELECT r.id,p.user_id FROM public.physical_table_reservations r
JOIN public.match_participants p ON p.match_id=r.match_id
ON CONFLICT DO NOTHING;
INSERT INTO public.physical_table_reservation_players(reservation_id,event_entry_id)
SELECT r.id,s.entry_id FROM public.physical_table_reservations r
JOIN public.match_event_entry_sides s ON s.match_id=r.match_id
JOIN public.competition_entries e ON e.id=s.entry_id AND e.event_entrant_identity_kind='guest'
ON CONFLICT DO NOTHING;
INSERT INTO public.physical_table_reservation_events(reservation_id,actor_user_id,action,reason)
SELECT id,assigned_by,'legacy_event_imported','Imported existing verified event table reservation.'
  FROM public.physical_table_reservations;

CREATE TRIGGER physical_table_reservations_audit
  AFTER INSERT OR UPDATE OF status ON public.physical_table_reservations
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_reservation_audit();

-- The API runtime receives only these scoped league operations, never direct
-- reservation-ledger writes. Actor identity comes from the transaction-local
-- authenticated context established by Match Store.
CREATE FUNCTION public.breakdish_candidate_assign_league_table(
  p_match_id uuid,p_venue_table_id uuid,p_starts_at timestamptz,p_ends_at timestamptz,p_reason text
) RETURNS TABLE(reservation_id uuid,match_id uuid,venue_table_id uuid,league_id uuid,
  starts_at timestamptz,ends_at timestamptz,status varchar,assigned_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  match_row public.matches%ROWTYPE;
  reservation_row public.physical_table_reservations%ROWTYPE;
  reason_text text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  reason_text := nullif(btrim(p_reason),'');
  IF actor_id IS NULL THEN
    RAISE EXCEPTION 'A signed-in league administrator is required.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  IF p_starts_at IS NULL OR p_ends_at IS NULL OR p_ends_at<=p_starts_at OR
     reason_text IS NULL OR char_length(reason_text) NOT BETWEEN 10 AND 1000 OR reason_text ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'A valid table interval and reason are required.' USING ERRCODE='23514';
  END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=p_match_id FOR UPDATE;
  IF NOT FOUND OR match_row.league_id IS NULL OR match_row.tournament_event_id IS NOT NULL OR
     match_row.match_type NOT IN ('team_league','singles_league','doubles_league') THEN
    RAISE EXCEPTION 'This scheduled league fixture could not be found.' USING ERRCODE='23503';
  END IF;
  IF match_row.status<>'scheduled' OR match_row.started_at IS NOT NULL OR
     match_row.scheduled_at IS DISTINCT FROM p_starts_at THEN
    RAISE EXCEPTION 'Only an unstarted fixture may be assigned a table, and the booking must match its saved start time.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reservation_match_scope';
  END IF;
  INSERT INTO public.physical_table_reservations
    (match_id,venue_table_id,league_id,starts_at,ends_at,assigned_by,reason)
  VALUES (match_row.id,p_venue_table_id,match_row.league_id,p_starts_at,p_ends_at,actor_id,reason_text)
  RETURNING * INTO reservation_row;
  RETURN QUERY SELECT reservation_row.id,reservation_row.match_id,reservation_row.venue_table_id,
    reservation_row.league_id,reservation_row.starts_at,reservation_row.ends_at,
    reservation_row.status,reservation_row.assigned_at;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_assign_league_table(uuid,uuid,timestamptz,timestamptz,text) FROM PUBLIC;

CREATE FUNCTION public.breakdish_candidate_release_league_table(p_match_id uuid,p_reason text)
  RETURNS TABLE(reservation_id uuid,match_id uuid,venue_table_id uuid,league_id uuid,
    starts_at timestamptz,ends_at timestamptz,status varchar,released_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  reservation_row public.physical_table_reservations%ROWTYPE;
  reason_text text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  reason_text := nullif(btrim(p_reason),'');
  IF actor_id IS NULL THEN
    RAISE EXCEPTION 'A signed-in league administrator is required.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  IF reason_text IS NULL OR char_length(reason_text) NOT BETWEEN 10 AND 1000 OR reason_text ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'A visible reason is required to release a table booking.' USING ERRCODE='23514';
  END IF;
  SELECT reservation_source.* INTO reservation_row FROM public.physical_table_reservations reservation_source
   WHERE reservation_source.match_id=p_match_id AND reservation_source.status='reserved'
     AND reservation_source.event_id IS NULL AND reservation_source.league_id IS NOT NULL
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.league_memberships
     WHERE league_id=reservation_row.league_id AND user_id=actor_id
       AND status='active' AND role IN ('owner','administrator')
  ) THEN
    RAISE EXCEPTION 'Only an active league owner or administrator may release this booking.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  UPDATE public.physical_table_reservations
     SET status='released',released_by=actor_id,released_at=clock_timestamp(),release_reason=reason_text
   WHERE id=reservation_row.id
  RETURNING * INTO reservation_row;
  RETURN QUERY SELECT reservation_row.id,reservation_row.match_id,reservation_row.venue_table_id,
    reservation_row.league_id,reservation_row.starts_at,reservation_row.ends_at,
    reservation_row.status,reservation_row.released_at;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_release_league_table(uuid,text) FROM PUBLIC;

-- A completed league match closes its active reservation as completed rather
-- than as a manual release. The finalizing participant or league organizer is
-- checked again inside the transaction before the append-only history update.
CREATE FUNCTION public.breakdish_candidate_complete_league_table(p_match_id uuid,p_reason text)
  RETURNS TABLE(reservation_id uuid,match_id uuid,venue_table_id uuid,league_id uuid,
    starts_at timestamptz,ends_at timestamptz,status varchar,completed_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  match_row public.matches%ROWTYPE;
  reservation_row public.physical_table_reservations%ROWTYPE;
  reason_text text;
  actor_is_authorized boolean;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  reason_text := nullif(btrim(p_reason),'');
  IF actor_id IS NULL THEN
    RAISE EXCEPTION 'An authorized match finalizer is required.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  IF reason_text IS NULL OR char_length(reason_text) NOT BETWEEN 10 AND 1000 OR reason_text ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'A visible reason is required to complete a table booking.' USING ERRCODE='23514';
  END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=p_match_id FOR UPDATE;
  IF NOT FOUND OR match_row.league_id IS NULL OR match_row.tournament_event_id IS NOT NULL OR
     match_row.match_type NOT IN ('team_league','singles_league','doubles_league') OR
     match_row.status<>'completed' OR match_row.test_only IS TRUE OR match_row.is_official IS NOT TRUE THEN
    RAISE EXCEPTION 'Only a completed official league match can complete its table booking.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reservation_match_scope';
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public.match_participants participant_row
     WHERE participant_row.match_id=match_row.id AND participant_row.user_id=actor_id
    UNION ALL
    SELECT 1 FROM public.league_memberships membership_row
     WHERE membership_row.league_id=match_row.league_id AND membership_row.user_id=actor_id
       AND membership_row.status='active' AND membership_row.role IN ('owner','administrator')
    UNION ALL
    SELECT 1 FROM public.team_registrations registration_row
     JOIN public.league_memberships membership_row
       ON membership_row.league_id=registration_row.league_id AND membership_row.user_id=registration_row.user_id
     WHERE match_row.match_type='team_league' AND registration_row.league_id=match_row.league_id
       AND registration_row.season_id=match_row.season_id AND registration_row.user_id=actor_id
       AND registration_row.team_id IN (match_row.home_team_id,match_row.away_team_id)
       AND registration_row.ended_at IS NULL AND membership_row.status='active'
  ) INTO actor_is_authorized;
  IF actor_is_authorized IS NOT TRUE THEN
    RAISE EXCEPTION 'Only a match participant or authorized league organizer may complete this booking.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  SELECT reservation_source.* INTO reservation_row FROM public.physical_table_reservations reservation_source
   WHERE reservation_source.match_id=match_row.id AND reservation_source.status='reserved'
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF reservation_row.league_id IS DISTINCT FROM match_row.league_id OR reservation_row.event_id IS NOT NULL THEN
    RAISE EXCEPTION 'The active reservation does not belong to this league fixture.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reservation_match_scope';
  END IF;
  UPDATE public.physical_table_reservations
     SET status='completed',released_by=actor_id,released_at=clock_timestamp(),release_reason=reason_text
   WHERE id=reservation_row.id
  RETURNING * INTO reservation_row;
  RETURN QUERY SELECT reservation_row.id,reservation_row.match_id,reservation_row.venue_table_id,
    reservation_row.league_id,reservation_row.starts_at,reservation_row.ends_at,
    reservation_row.status,reservation_row.released_at;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_complete_league_table(uuid,text) FROM PUBLIC;

-- League managers can map only an unstarted league fixture to a currently
-- verified venue. The existing audit trigger records the authenticated actor
-- and reason; the SECURITY DEFINER boundary keeps the API's venue_id column
-- grant out of direct application code.
CREATE FUNCTION public.breakdish_candidate_map_league_venue(p_match_id uuid,p_venue_id uuid,p_reason text)
  RETURNS TABLE(match_id uuid,venue_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  reason_text text;
  match_row public.matches%ROWTYPE;
  manager_role text;
  location_status text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  reason_text := nullif(btrim(p_reason),'');
  IF actor_id IS NULL OR reason_text IS NULL OR char_length(reason_text) NOT BETWEEN 10 AND 1000 OR reason_text ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'An authenticated league manager and a visible mapping reason are required.'
      USING ERRCODE='42501',CONSTRAINT='match_venue_mapping_authority';
  END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=p_match_id FOR UPDATE;
  IF NOT FOUND OR match_row.league_id IS NULL OR match_row.tournament_event_id IS NOT NULL OR
     match_row.match_type NOT IN ('team_league','singles_league','doubles_league') OR
     match_row.status<>'scheduled' OR match_row.started_at IS NOT NULL OR
     match_row.is_official IS NOT TRUE OR match_row.test_only IS TRUE THEN
    RAISE EXCEPTION 'Only an unstarted official league fixture can be assigned a canonical venue.'
      USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_league_scope';
  END IF;
  SELECT membership_row.role INTO manager_role FROM public.league_memberships membership_row
   WHERE membership_row.league_id=match_row.league_id AND membership_row.user_id=actor_id
     AND membership_row.status='active' AND membership_row.role IN ('owner','administrator')
   FOR SHARE;
  IF manager_role IS NULL THEN
    RAISE EXCEPTION 'Only an active league owner or administrator may map this fixture venue.'
      USING ERRCODE='42501',CONSTRAINT='match_venue_mapping_authority';
  END IF;
  IF EXISTS (SELECT 1 FROM public.physical_table_reservations reservation_row
      WHERE reservation_row.match_id=match_row.id AND reservation_row.status='reserved') THEN
    RAISE EXCEPTION 'Release or reassign the active table booking before changing the fixture venue.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reserved_match_schedule';
  END IF;
  SELECT latest.status INTO location_status FROM public.venues venue_row
    JOIN LATERAL (SELECT status FROM public.venue_location_verification_events
      WHERE venue_id=venue_row.id ORDER BY id DESC LIMIT 1) latest ON true
   WHERE venue_row.id=p_venue_id AND venue_row.verification_status='verified';
  IF location_status IS DISTINCT FROM 'verified' THEN
    RAISE EXCEPTION 'A league fixture can only use a currently verified venue.'
      USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_location_verified';
  END IF;
  PERFORM pg_catalog.set_config('breakdish.allow_admin_amendment','on',true);
  PERFORM pg_catalog.set_config('breakdish.audit_action','venue_mapped',true);
  PERFORM pg_catalog.set_config('breakdish.venue_mapping_reason',reason_text,true);
  UPDATE public.matches AS target SET venue_id=p_venue_id,updated_at=clock_timestamp()
   WHERE target.id=match_row.id RETURNING target.id,target.venue_id INTO match_id,venue_id;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_map_league_venue(uuid,uuid,text) FROM PUBLIC;

-- This projection returns only verified venue-table identities free for the
-- requested interval. It does not expose other matches, player identities, or
-- reservation history. The assignment writer remains authoritative under
-- concurrency; a conflict after this read is rejected by its exclusion guard.
CREATE FUNCTION public.breakdish_candidate_list_available_league_tables(
  p_match_id uuid,p_starts_at timestamptz,p_ends_at timestamptz
) RETURNS TABLE(venue_table_id uuid,table_number integer,table_label varchar,
  table_manufacturer varchar,table_model varchar)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  match_row public.matches%ROWTYPE;
  manager_role text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL OR p_starts_at IS NULL OR p_ends_at IS NULL OR p_ends_at<=p_starts_at THEN
    RAISE EXCEPTION 'An authenticated manager and a valid table-booking interval are required.'
      USING ERRCODE='22023',CONSTRAINT='physical_table_availability_input';
  END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=p_match_id;
  IF NOT FOUND OR match_row.league_id IS NULL OR match_row.tournament_event_id IS NOT NULL OR
     match_row.match_type NOT IN ('team_league','singles_league','doubles_league') OR
     match_row.status<>'scheduled' OR match_row.started_at IS NOT NULL OR
     match_row.venue_id IS NULL OR match_row.scheduled_at IS DISTINCT FROM p_starts_at OR
     match_row.is_official IS NOT TRUE OR match_row.test_only IS TRUE THEN
    RAISE EXCEPTION 'Table availability requires a saved unstarted league fixture, canonical venue, and matching start time.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_availability_match_scope';
  END IF;
  SELECT membership_row.role INTO manager_role FROM public.league_memberships membership_row
   WHERE membership_row.league_id=match_row.league_id AND membership_row.user_id=actor_id
     AND membership_row.status='active' AND membership_row.role IN ('owner','administrator')
   FOR SHARE;
  IF manager_role IS NULL THEN
    RAISE EXCEPTION 'Only an active league owner or administrator may view available tables.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  RETURN QUERY
    SELECT table_row.id,table_row.table_number,table_row.table_label,
           table_row.table_manufacturer,table_row.table_model
      FROM public.venue_tables table_row
      JOIN public.venues venue_row ON venue_row.id=table_row.venue_id
      JOIN LATERAL (SELECT verification_row.status FROM public.venue_location_verification_events verification_row
        WHERE verification_row.venue_id=venue_row.id ORDER BY verification_row.id DESC LIMIT 1) location_row ON true
     WHERE table_row.venue_id=match_row.venue_id AND table_row.active
       AND venue_row.verification_status='verified' AND location_row.status='verified'
       AND NOT EXISTS (
         SELECT 1 FROM public.physical_table_reservations reservation_row
          WHERE reservation_row.status='reserved' AND reservation_row.match_id<>match_row.id
            AND reservation_row.starts_at<p_ends_at AND p_starts_at<reservation_row.ends_at
            AND (reservation_row.venue_table_id=table_row.id OR EXISTS (
              SELECT 1 FROM public.physical_table_reservation_players reservation_player
               JOIN public.match_participants fixture_player
                 ON fixture_player.match_id=match_row.id AND fixture_player.user_id=reservation_player.user_id
              WHERE reservation_player.reservation_id=reservation_row.id
            ))
       )
     ORDER BY coalesce(table_row.table_label,table_row.table_number::text),table_row.id;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_list_available_league_tables(uuid,timestamptz,timestamptz) FROM PUBLIC;

-- Return only the active booking for the authorized manager's own saved
-- fixture. The API runtime never receives direct access to the shared ledger.
CREATE FUNCTION public.breakdish_candidate_get_league_table_booking(p_match_id uuid)
  RETURNS TABLE(reservation_id uuid,venue_table_id uuid,venue_id uuid,table_number integer,
    table_label varchar(80),table_manufacturer varchar(120),table_model varchar(120),
    starts_at timestamptz,ends_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  match_row public.matches%ROWTYPE;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL THEN
    RAISE EXCEPTION 'A signed-in league administrator is required.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=p_match_id;
  IF NOT FOUND OR match_row.league_id IS NULL OR match_row.tournament_event_id IS NOT NULL OR
     match_row.match_type NOT IN ('team_league','singles_league','doubles_league') OR
     match_row.status<>'scheduled' OR match_row.started_at IS NOT NULL OR
     match_row.is_official IS NOT TRUE OR match_row.test_only IS TRUE THEN
    RAISE EXCEPTION 'Only an unstarted official league fixture can expose its table booking.'
      USING ERRCODE='23514',CONSTRAINT='physical_table_reservation_match_scope';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.league_memberships membership_row
     WHERE membership_row.league_id=match_row.league_id AND membership_row.user_id=actor_id
       AND membership_row.status='active' AND membership_row.role IN ('owner','administrator')
  ) THEN
    RAISE EXCEPTION 'Only an active league owner or administrator may view this table booking.'
      USING ERRCODE='42501',CONSTRAINT='physical_table_reservation_authority';
  END IF;
  RETURN QUERY
    SELECT reservation_row.id,reservation_row.venue_table_id,table_row.venue_id,
           table_row.table_number,table_row.table_label,table_row.table_manufacturer,
           table_row.table_model,reservation_row.starts_at,reservation_row.ends_at
      FROM public.physical_table_reservations reservation_row
      JOIN public.venue_tables table_row ON table_row.id=reservation_row.venue_table_id
     WHERE reservation_row.match_id=match_row.id AND reservation_row.league_id=match_row.league_id
       AND reservation_row.event_id IS NULL AND reservation_row.status='reserved';
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_get_league_table_booking(uuid) FROM PUBLIC;

CREATE FUNCTION public.breakdish_candidate_sync_event_table_assignment() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'reserved' THEN
      RAISE EXCEPTION 'Only an active event table assignment can create a shared reservation.'
        USING ERRCODE='23514',CONSTRAINT='event_assignment_reservation_status';
    END IF;
    INSERT INTO public.physical_table_reservations
      (match_id,venue_table_id,event_id,source_event_assignment_id,starts_at,ends_at,assigned_by,reason)
    VALUES(NEW.match_id,NEW.venue_table_id,NEW.event_id,NEW.id,NEW.starts_at,NEW.ends_at,NEW.assigned_by,
      'Mirrored from an authorized persisted Flyer table assignment.');
    RETURN NEW;
  END IF;
  IF OLD.status='reserved' AND NEW.status='released' THEN
    UPDATE public.physical_table_reservations
       SET status='released',released_by=NEW.released_by,released_at=NEW.released_at,release_reason=NEW.release_reason
     WHERE source_event_assignment_id=OLD.id AND status='reserved';
    IF NOT FOUND THEN RAISE EXCEPTION 'The shared reservation for this event table assignment is missing.' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_sync_event_table_assignment() FROM PUBLIC;

-- Exact no-login trigger-writer rights. No runtime/API role receives direct
-- mutation rights on the protected reservation or append-only event tables.
GRANT SELECT ON public.matches,public.venues,public.venue_tables,public.tournament_events,
  public.tournament_event_assignments,public.tournament_event_draws,public.tournament_event_draw_fixtures,
  public.tournament_event_venues,public.tournament_table_assignments,public.match_participants,
  public.competition_entries,public.tournament_event_draw_entries,public.platform_roles,
  public.venue_table_inventory_settings,public.match_event_entry_sides,public.match_format_snapshots,
  public.league_memberships,public.team_registrations,
  public.match_format_snapshot_frames,public.match_frame_players,public.competition_entry_participants
  TO breakdish_flyer_state_writer;
GRANT SELECT ON public.venue_location_verification_events TO breakdish_flyer_state_writer;
GRANT SELECT(match_id,winner_side) ON public.match_scoreboard TO breakdish_flyer_state_writer;
GRANT SELECT ON public.tournament_event_guest_entry_events TO breakdish_flyer_state_writer;
-- Row locks in the event-side trigger run as this non-login writer. These
-- key-column UPDATE grants satisfy PostgreSQL's SELECT FOR KEY SHARE privilege
-- check; the function never updates those identifiers and API has no such grant.
GRANT UPDATE(id) ON public.matches,public.venue_tables,public.venues,
  public.tournament_event_draw_fixtures,public.tournament_event_draws,public.competition_entries
  TO breakdish_flyer_state_writer;
-- The manager venue/availability routines lock active membership rows with
-- FOR SHARE so concurrent role revocation waits until the authorized action
-- commits. PostgreSQL requires UPDATE privilege for row locks; only the
-- membership key column is granted, and no candidate routine changes it.
GRANT UPDATE(id) ON public.league_memberships TO breakdish_flyer_state_writer;
GRANT UPDATE(venue_id,updated_at) ON public.matches TO breakdish_flyer_state_writer;
GRANT INSERT ON public.venue_table_inventory_settings TO breakdish_flyer_state_writer;
GRANT SELECT,INSERT,UPDATE ON public.physical_table_reservations TO breakdish_flyer_state_writer;
GRANT SELECT ON public.league_memberships TO breakdish_flyer_state_writer;
GRANT SELECT,INSERT ON public.physical_table_reservation_players TO breakdish_flyer_state_writer;
GRANT USAGE,SELECT ON SEQUENCE public.physical_table_reservation_players_id_seq TO breakdish_flyer_state_writer;
GRANT INSERT ON public.physical_table_reservation_events TO breakdish_flyer_state_writer;
GRANT USAGE,SELECT ON SEQUENCE public.physical_table_reservation_events_id_seq TO breakdish_flyer_state_writer;
GRANT INSERT ON public.tournament_event_guest_entry_events,public.venue_table_inventory_mode_events
  TO breakdish_flyer_state_writer;
GRANT USAGE,SELECT ON SEQUENCE public.tournament_event_guest_entry_events_id_seq,
  public.venue_table_inventory_mode_events_id_seq,public.venue_table_metadata_events_id_seq
  TO breakdish_flyer_state_writer;
GRANT INSERT ON public.venue_table_metadata_events TO breakdish_flyer_state_writer;
GRANT INSERT ON public.venue_table_lifecycle_events TO breakdish_flyer_state_writer;
GRANT USAGE,SELECT ON SEQUENCE public.venue_table_lifecycle_events_id_seq TO breakdish_flyer_state_writer;
GRANT INSERT ON public.venue_tables TO breakdish_flyer_state_writer;
-- The original 015 audit trigger runs as the caller of the table write.
REVOKE INSERT ON public.venue_table_events FROM breakdish_api_runtime_test;
GRANT INSERT(venue_table_id,actor_user_id,action,reason) ON public.venue_table_events TO breakdish_flyer_state_writer;
GRANT UPDATE(active,table_manufacturer,table_model) ON public.venue_tables TO breakdish_flyer_state_writer;
GRANT UPDATE(mode,updated_by,updated_at) ON public.venue_table_inventory_settings TO breakdish_flyer_state_writer;
GRANT EXECUTE ON FUNCTION public.breakdish_event_has_permission(uuid,text,text)
  TO breakdish_flyer_state_writer;

-- Migration 017 originally limited all canonical match venue mapping to a
-- Super Admin. Preserve that authority while adding a narrowly scoped path for
-- active owners/administrators of unstarted official league fixtures.
CREATE OR REPLACE FUNCTION public.breakdish_guard_match_venue_mapping() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text;
  reason_text text;
  is_super_admin boolean;
  is_league_manager boolean;
  location_status text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.venue_id IS NOT DISTINCT FROM OLD.venue_id THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND NEW.venue_id IS NULL THEN RETURN NEW; END IF;
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  reason_text := nullif(current_setting('breakdish.venue_mapping_reason',true),'');
  IF actor_id IS NULL OR reason_text IS NULL OR char_length(reason_text)>1000 THEN
    RAISE EXCEPTION 'A signed-in administrator and a reason are required for venue mapping.'
      USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_super_admin';
  END IF;
  SELECT EXISTS (SELECT 1 FROM public.platform_roles role_row
    WHERE role_row.user_id=actor_id AND role_row.role='super_admin') INTO is_super_admin;
  IF NEW.venue_id IS NULL THEN
    IF is_super_admin IS NOT TRUE THEN
      RAISE EXCEPTION 'Only a Super Admin may remove a canonical venue mapping.'
        USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_super_admin';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.match_type NOT IN ('team_league','singles_league','doubles_league') OR
     NEW.is_official IS NOT TRUE OR NEW.test_only IS TRUE THEN
    RAISE EXCEPTION 'Only an official competitive league fixture may map to a venue.'
      USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_public_match';
  END IF;
  IF is_super_admin IS NOT TRUE THEN
    SELECT EXISTS (SELECT 1 FROM public.league_memberships membership_row
      WHERE membership_row.league_id=NEW.league_id AND membership_row.user_id=actor_id
        AND membership_row.status='active' AND membership_row.role IN ('owner','administrator'))
      INTO is_league_manager;
    IF is_league_manager IS NOT TRUE OR NEW.status<>'scheduled' OR NEW.started_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only an active league manager may map an unstarted league fixture.'
        USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_super_admin';
    END IF;
  END IF;
  SELECT latest.status INTO location_status FROM public.venues venue_row
    JOIN LATERAL (SELECT verification_row.status FROM public.venue_location_verification_events verification_row
      WHERE verification_row.venue_id=venue_row.id ORDER BY verification_row.id DESC LIMIT 1) latest ON true
   WHERE venue_row.id=NEW.venue_id AND venue_row.verification_status='verified';
  IF location_status IS DISTINCT FROM 'verified' THEN
    RAISE EXCEPTION 'A match can only map to a venue with current verified public coordinates.'
      USING ERRCODE='23514',CONSTRAINT='match_venue_mapping_location_verified';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.breakdish_candidate_seed_venue_inventory() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_sync_event_table_assignment() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_reservation_audit() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_record_guest_entry_event() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_resolve_guest_entry_action(uuid,uuid,text,uuid,text,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_record_inventory_event() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_update_venue_table_metadata(uuid,uuid,text,text,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_record_table_lifecycle_event() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_set_venue_table_inventory_mode(uuid,text,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_register_venue_table(uuid,integer,text,text,text,text,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_deactivate_venue_table(uuid,uuid,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_guard_event_match_entry_side() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_guard_reserved_match_schedule() OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_assign_league_table(uuid,uuid,timestamptz,timestamptz,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_release_league_table(uuid,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_complete_league_table(uuid,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_map_league_venue(uuid,uuid,text) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_list_available_league_tables(uuid,timestamptz,timestamptz) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_candidate_get_league_table_booking(uuid) OWNER TO breakdish_flyer_state_writer;
ALTER FUNCTION public.breakdish_guard_match_venue_mapping() OWNER TO breakdish_flyer_state_writer;
REVOKE ALL ON FUNCTION public.breakdish_candidate_seed_venue_inventory() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_sync_event_table_assignment() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_reservation_audit() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_guest_entry_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_resolve_guest_entry_action(uuid,uuid,text,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_inventory_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_update_venue_table_metadata(uuid,uuid,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_record_table_lifecycle_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_set_venue_table_inventory_mode(uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_register_venue_table(uuid,integer,text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_deactivate_venue_table(uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_event_match_entry_side() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_reserved_match_schedule() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_assign_league_table(uuid,uuid,timestamptz,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_release_league_table(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_complete_league_table(uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_map_league_venue(uuid,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_list_available_league_tables(uuid,timestamptz,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_candidate_get_league_table_booking(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_guard_match_venue_mapping() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_candidate_update_venue_table_metadata(uuid,uuid,text,text,text),
  public.breakdish_candidate_resolve_guest_entry_action(uuid,uuid,text,uuid,text,text),
  public.breakdish_candidate_set_venue_table_inventory_mode(uuid,text,text),
  public.breakdish_candidate_register_venue_table(uuid,integer,text,text,text,text,text),
  public.breakdish_candidate_deactivate_venue_table(uuid,uuid,text),
  public.breakdish_candidate_assign_league_table(uuid,uuid,timestamptz,timestamptz,text),
  public.breakdish_candidate_release_league_table(uuid,text),
  public.breakdish_candidate_complete_league_table(uuid,text),
  public.breakdish_candidate_map_league_venue(uuid,uuid,text),
  public.breakdish_candidate_list_available_league_tables(uuid,timestamptz,timestamptz),
  public.breakdish_candidate_get_league_table_booking(uuid)
  TO breakdish_api_runtime_test;
CREATE TRIGGER tournament_table_assignments_shared_reservation
  AFTER INSERT OR UPDATE OF status ON public.tournament_table_assignments
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_sync_event_table_assignment();

-- Private Shadow Flyers are immutable in classification and cannot be
-- published. Their matches are excluded from official statistics by the
-- established is_official projection, not by frontend filtering.
ALTER TABLE public.tournament_events
  ADD COLUMN event_mode varchar(16) NOT NULL DEFAULT 'official',
  ADD CONSTRAINT tournament_events_mode_allowed CHECK (event_mode IN ('official','shadow_test'));
CREATE FUNCTION public.breakdish_candidate_guard_event_mode() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF NEW.event_mode NOT IN ('official','shadow_test') OR
     (TG_OP='UPDATE' AND NEW.event_mode IS DISTINCT FROM OLD.event_mode) THEN
    RAISE EXCEPTION 'Event mode is immutable after creation.' USING ERRCODE='55000';
  END IF;
  IF NEW.event_mode='shadow_test' AND
     (NEW.event_kind<>'flyer' OR NEW.competition_type<>'singles' OR NEW.publication_status<>'unpublished') THEN
    RAISE EXCEPTION 'A Shadow Flyer must be a private unpublished Singles Flyer.' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_guard_event_mode() FROM PUBLIC;
CREATE TRIGGER tournament_events_mode_guard
  BEFORE INSERT OR UPDATE OF event_mode,event_kind,competition_type,publication_status ON public.tournament_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_guard_event_mode();

CREATE OR REPLACE FUNCTION public.breakdish_set_match_official() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  NEW.is_official := NEW.match_type NOT IN ('practice','casual_singles') AND NOT EXISTS (
    SELECT 1 FROM public.tournament_events event_row
     WHERE event_row.id=NEW.tournament_event_id AND event_row.event_mode='shadow_test'
  );
  RETURN NEW;
END;
$$;

-- Migration 007's varchar(20) cannot store the 27-character event mode.
-- Extend it within this transaction only, before enabling either new check.
DO $attestation_width$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='matches' AND column_name='confirmation_mode'
      AND data_type='character varying' AND character_maximum_length=20 AND is_nullable='NO') THEN
    RAISE EXCEPTION 'Unexpected match confirmation column before Flyer setup.';
  END IF;
END;
$attestation_width$;
ALTER TABLE public.matches ALTER COLUMN confirmation_mode TYPE varchar(32);
ALTER TABLE public.matches DROP CONSTRAINT matches_confirmation_mode_check;
ALTER TABLE public.matches ADD CONSTRAINT matches_confirmation_mode_check
  CHECK (confirmation_mode IN ('both_sides','owner_attestation','event_organizer_attestation'));
ALTER TABLE public.matches ADD CONSTRAINT matches_event_organizer_attestation_scope_check
  CHECK (confirmation_mode<>'event_organizer_attestation' OR
    (match_type='tournament_flyer' AND tournament_event_id IS NOT NULL AND test_only=false));

CREATE OR REPLACE FUNCTION public.breakdish_validate_frame_completion() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE match_row public.matches%ROWTYPE;
 frame_type text;
 side_one_players integer;
 side_two_players integer;
 side_one_byes integer;
 side_two_byes integer;
 expected_slots integer;
BEGIN
  IF NEW.status<>'completed' THEN RETURN NEW; END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=NEW.match_id FOR KEY SHARE;
  IF match_row.status IN ('completed','cancelled') AND current_setting('breakdish.allow_admin_amendment',true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'Final frame results require an audited administrator amendment.' USING ERRCODE='23514';
  END IF;
  SELECT snapshot_frame.frame_type INTO frame_type
    FROM public.match_format_snapshot_frames snapshot_frame
    JOIN public.match_format_snapshots snapshot_row ON snapshot_row.id=snapshot_frame.snapshot_id
   WHERE snapshot_row.match_id=NEW.match_id AND snapshot_frame.frame_number=NEW.frame_number;
  expected_slots := CASE frame_type WHEN 'singles' THEN 1 ELSE 2 END;
  SELECT count(*) FILTER (WHERE side=1 AND (user_id IS NOT NULL OR guest_participant_id IS NOT NULL OR event_entry_id IS NOT NULL)),
         count(*) FILTER (WHERE side=2 AND (user_id IS NOT NULL OR guest_participant_id IS NOT NULL OR event_entry_id IS NOT NULL)),
         count(*) FILTER (WHERE side=1 AND is_bye),count(*) FILTER (WHERE side=2 AND is_bye)
    INTO side_one_players,side_two_players,side_one_byes,side_two_byes
    FROM public.match_frame_players WHERE match_id=NEW.match_id AND frame_number=NEW.frame_number;
  IF NEW.outcome_type='played' AND
     (side_one_players<>expected_slots OR side_two_players<>expected_slots OR side_one_byes>0 OR side_two_byes>0) THEN
    RAISE EXCEPTION 'Played frames require the full player or event entrant selection on both sides.'
      USING ERRCODE='23514',CONSTRAINT='match_frame_players_required';
  END IF;
  IF NEW.outcome_type='bye' AND NOT (
     (side_one_byes=expected_slots AND side_two_players=expected_slots AND side_two_byes=0 AND NEW.winner_side=2) OR
     (side_two_byes=expected_slots AND side_one_players=expected_slots AND side_one_byes=0 AND NEW.winner_side=1)) THEN
    RAISE EXCEPTION 'Bye frames require a complete Bye side and a valid opposing player or pair.' USING ERRCODE='23514',CONSTRAINT='match_frame_bye_valid';
  END IF;
  IF NEW.outcome_type='forfeit' AND (side_one_byes>0 OR side_two_byes>0) THEN
    RAISE EXCEPTION 'Forfeit frames do not also record Bye slots.' USING ERRCODE='23514';
  END IF;
  IF NEW.outcome_type IN ('bye','forfeit') AND EXISTS (
    SELECT 1 FROM public.match_frame_events WHERE match_id=NEW.match_id AND frame_number=NEW.frame_number) THEN
    RAISE EXCEPTION 'Bye and forfeit frames cannot receive Dish or Counter Dish events.' USING ERRCODE='23514',CONSTRAINT='match_frame_no_decoration_on_bye';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.breakdish_validate_confirmation() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE match_row public.matches%ROWTYPE;
 expected_team uuid;
 latest_action text;
 event_authorized boolean;
BEGIN
  SELECT * INTO match_row FROM public.matches WHERE id=NEW.match_id FOR KEY SHARE;
  IF match_row.status NOT IN ('awaiting_confirmation','disputed') THEN
    RAISE EXCEPTION 'A result can only be confirmed while awaiting confirmation or under dispute.' USING ERRCODE='23514';
  END IF;
  IF NEW.action='confirmed' AND match_row.status='disputed' THEN
    RAISE EXCEPTION 'A side can confirm only after the dispute has been resolved.' USING ERRCODE='23514';
  END IF;
  IF match_row.confirmation_mode='event_organizer_attestation' THEN
    SELECT (match_row.created_by=NEW.confirmed_by OR
       public.breakdish_event_has_permission(match_row.tournament_event_id,NEW.confirmed_by,'manage_draw') OR
       public.breakdish_event_has_permission(match_row.tournament_event_id,NEW.confirmed_by,'manage_disputes'))
      INTO event_authorized;
    IF NEW.side<>1 OR event_authorized IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Only an authorized event organiser may attest a guest result on side one.' USING ERRCODE='42501',CONSTRAINT='match_confirmation_own_side';
    END IF;
  ELSIF match_row.match_type='team_league' THEN
    expected_team := CASE NEW.side WHEN 1 THEN match_row.home_team_id ELSE match_row.away_team_id END;
    IF NOT EXISTS (SELECT 1 FROM public.team_memberships WHERE team_id=expected_team AND user_id=NEW.confirmed_by AND role='captain' AND status='active')
       AND NOT EXISTS (SELECT 1 FROM public.league_memberships WHERE league_id=match_row.league_id AND user_id=NEW.confirmed_by AND role IN ('owner','administrator') AND status='active') THEN
      RAISE EXCEPTION 'A team captain or league administrator may confirm for this side.' USING ERRCODE='23514',CONSTRAINT='match_confirmation_own_side';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.match_participants WHERE match_id=NEW.match_id AND user_id=NEW.confirmed_by AND side=NEW.side) THEN
    RAISE EXCEPTION 'A player may only confirm for their recorded side.' USING ERRCODE='23514',CONSTRAINT='match_confirmation_own_side';
  END IF;
  IF match_row.confirmation_mode<>'event_organizer_attestation' AND EXISTS (
    SELECT 1 FROM public.match_confirmations WHERE match_id=NEW.match_id AND confirmed_by=NEW.confirmed_by AND side<>NEW.side) THEN
    RAISE EXCEPTION 'One user cannot confirm both sides of a match.' USING ERRCODE='23514',CONSTRAINT='match_confirmation_distinct_users';
  END IF;
  SELECT action INTO latest_action FROM public.match_confirmations
   WHERE match_id=NEW.match_id AND side=NEW.side ORDER BY occurred_at DESC,id DESC LIMIT 1;
  IF NEW.action='confirmed' AND latest_action='confirmed' THEN
    RAISE EXCEPTION 'This side has already confirmed; retract it before confirming again.' USING ERRCODE='23514';
  ELSIF NEW.action='retracted' AND latest_action IS DISTINCT FROM 'confirmed' THEN
    RAISE EXCEPTION 'There is no current side confirmation to retract.' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.breakdish_validate_dispute() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE match_row public.matches%ROWTYPE;
 event_authorized boolean := false;
BEGIN
  SELECT * INTO match_row FROM public.matches WHERE id=NEW.match_id FOR UPDATE;
  IF match_row.status NOT IN ('awaiting_confirmation','disputed') THEN
    RAISE EXCEPTION 'A result can only be disputed after its frames are complete.' USING ERRCODE='23514';
  END IF;
  IF match_row.confirmation_mode='event_organizer_attestation' THEN
    event_authorized := match_row.created_by=NEW.raised_by OR
      public.breakdish_event_has_permission(match_row.tournament_event_id,NEW.raised_by,'manage_disputes');
  ELSE
    event_authorized := EXISTS (SELECT 1 FROM public.match_participants WHERE match_id=NEW.match_id AND user_id=NEW.raised_by);
  END IF;
  IF NOT event_authorized THEN
    RAISE EXCEPTION 'Only a recorded participant or authorized event result manager may dispute this result.' USING ERRCODE='42501';
  END IF;
  UPDATE public.matches SET status='disputed',updated_at=now() WHERE id=NEW.match_id AND status='awaiting_confirmation';
  RETURN NEW;
END;
$$;

-- Migration 007's existing resolution trigger admits only the immutable event
-- creator. Migration 022's manage_disputes assignment is the narrowly scoped
-- operational authority for an assigned event dispute manager, so the
-- candidate forward override must recognize that permission while retaining
-- the existing league, Money Match and standalone owner boundaries.
CREATE OR REPLACE FUNCTION public.breakdish_resolve_dispute() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE unresolved integer;
 match_row public.matches%ROWTYPE;
 authorized boolean := false;
BEGIN
  SELECT match_record.* INTO match_row
    FROM public.matches match_record
    JOIN public.match_disputes dispute_record ON dispute_record.match_id=match_record.id
   WHERE dispute_record.id=NEW.dispute_id
   FOR UPDATE OF match_record;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The disputed match could not be found.' USING ERRCODE='23503';
  END IF;
  IF match_row.league_id IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM public.league_memberships
      WHERE league_id=match_row.league_id AND user_id=NEW.resolved_by
        AND status='active' AND role IN ('owner','administrator')) INTO authorized;
  ELSIF match_row.tournament_event_id IS NOT NULL THEN
    authorized := match_row.created_by=NEW.resolved_by OR
      public.breakdish_event_has_permission(match_row.tournament_event_id,NEW.resolved_by,'manage_disputes');
  ELSIF match_row.match_type='money_match' THEN
    SELECT EXISTS (SELECT 1 FROM public.money_match_terms
      WHERE match_id=match_row.id AND appointed_admin_id=NEW.resolved_by) INTO authorized;
  ELSE
    authorized := match_row.created_by=NEW.resolved_by;
  END IF;
  IF NOT authorized THEN
    RAISE EXCEPTION 'Only an authorized competition administrator or organiser may resolve this dispute.'
      USING ERRCODE='42501',CONSTRAINT='match_dispute_resolution_permission';
  END IF;
  SELECT count(*) INTO unresolved FROM public.match_disputes dispute_record
   WHERE dispute_record.match_id=match_row.id AND dispute_record.id<>NEW.dispute_id
     AND NOT EXISTS (SELECT 1 FROM public.match_dispute_resolutions resolution_row
       WHERE resolution_row.dispute_id=dispute_record.id);
  IF unresolved=0 THEN
    UPDATE public.matches SET status='awaiting_confirmation',updated_at=now()
     WHERE id=match_row.id AND status='disputed';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_resolve_dispute() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.breakdish_match_state_transition() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE frame_count integer;
 complete_count integer;
 confirmation_count integer;
 open_dispute_count integer;
 latest_resolution timestamptz;
 latest_score_change timestamptz;
 money_ack_count integer;
 race_target smallint;
 side_one_wins integer;
 side_two_wins integer;
 owner_side smallint;
 attestation_ok boolean := false;
 allowed_race_reopen boolean := coalesce(current_setting('breakdish.allow_race_reopen',true)='on',false);
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT ((OLD.status='scheduled' AND NEW.status IN ('in_progress','cancelled')) OR
      (OLD.status='in_progress' AND NEW.status IN ('awaiting_confirmation','cancelled')) OR
      (OLD.status='awaiting_confirmation' AND NEW.status IN ('disputed','completed','cancelled')) OR
      (OLD.status='disputed' AND NEW.status IN ('awaiting_confirmation','cancelled')) OR
      (OLD.status='disputed' AND NEW.status='in_progress' AND allowed_race_reopen)) THEN
      RAISE EXCEPTION 'Invalid match state transition.' USING ERRCODE='23514',CONSTRAINT='matches_status_transition';
    END IF;
    IF NEW.status='in_progress' THEN NEW.started_at:=coalesce(NEW.started_at,clock_timestamp()); END IF;
    IF NEW.status IN ('in_progress','awaiting_confirmation','disputed','completed') AND NOT EXISTS (
      SELECT 1 FROM public.match_format_snapshots s JOIN public.match_format_snapshot_frames sf ON sf.snapshot_id=s.id WHERE s.match_id=NEW.id) THEN
      RAISE EXCEPTION 'A match requires a non-empty format snapshot before it starts.' USING ERRCODE='23514',CONSTRAINT='matches_format_snapshot_required';
    END IF;
    IF NEW.status='cancelled' THEN NEW.cancelled_at:=coalesce(NEW.cancelled_at,clock_timestamp()); ELSE NEW.cancelled_at:=NULL; END IF;
    SELECT race_to INTO race_target FROM public.match_format_snapshots WHERE match_id=NEW.id;
    IF NEW.status IN ('awaiting_confirmation','completed') AND race_target IS NOT NULL THEN
      SELECT count(*) FILTER (WHERE winner_side=1)::integer,count(*) FILTER (WHERE winner_side=2)::integer
        INTO side_one_wins,side_two_wins FROM public.match_frames WHERE match_id=NEW.id AND status='completed';
      IF (CASE WHEN side_one_wins>=race_target THEN 1 ELSE 0 END)+(CASE WHEN side_two_wins>=race_target THEN 1 ELSE 0 END)<>1 THEN
        RAISE EXCEPTION 'Exactly one side must reach the configured Race-to target.' USING ERRCODE='23514',CONSTRAINT='matches_race_target_required';
      END IF;
    ELSIF NEW.status='in_progress' AND OLD.status='disputed' AND allowed_race_reopen THEN
      SELECT race_to INTO race_target FROM public.match_format_snapshots WHERE match_id=NEW.id;
      SELECT count(*) FILTER (WHERE winner_side=1)::integer,count(*) FILTER (WHERE winner_side=2)::integer
        INTO side_one_wins,side_two_wins FROM public.match_frames WHERE match_id=NEW.id AND status='completed';
      IF race_target IS NULL OR side_one_wins>=race_target OR side_two_wins>=race_target THEN
        RAISE EXCEPTION 'A Race-to match can reopen only when no side has reached its target.' USING ERRCODE='23514',CONSTRAINT='matches_race_reopen_target';
      END IF;
    END IF;
    IF NEW.status='completed' THEN
      NEW.completed_at:=coalesce(NEW.completed_at,clock_timestamp());
      SELECT count(*),count(*) FILTER (WHERE status='completed') INTO frame_count,complete_count FROM public.match_frames WHERE match_id=NEW.id;
      IF frame_count=0 OR (race_target IS NULL AND complete_count<>frame_count) THEN
        RAISE EXCEPTION 'Every frame must be complete before finalization.' USING ERRCODE='23514',CONSTRAINT='matches_all_frames_complete';
      END IF;
      SELECT count(*) INTO open_dispute_count FROM public.match_disputes d WHERE d.match_id=NEW.id
        AND NOT EXISTS (SELECT 1 FROM public.match_dispute_resolutions r WHERE r.dispute_id=d.id);
      IF open_dispute_count>0 THEN RAISE EXCEPTION 'A disputed match cannot be finalized.' USING ERRCODE='23514',CONSTRAINT='matches_no_open_dispute'; END IF;
      SELECT max(r.created_at) INTO latest_resolution FROM public.match_dispute_resolutions r
        JOIN public.match_disputes d ON d.id=r.dispute_id WHERE d.match_id=NEW.id;
      SELECT max(occurred_at) INTO latest_score_change FROM public.match_audit_events
        WHERE match_id=NEW.id AND action_type IN ('frame_result_entered','player_selection_changed','frame_decoration_changed','bye_entered','frame_result_changed','admin_amendment','guest_name_updated','guest_name_corrected');
      WITH latest AS (SELECT DISTINCT ON (side) side,action,confirmed_by,occurred_at FROM public.match_confirmations WHERE match_id=NEW.id ORDER BY side,occurred_at DESC,id DESC)
      SELECT count(*) INTO confirmation_count FROM latest WHERE action='confirmed'
        AND (latest_resolution IS NULL OR occurred_at>latest_resolution)
        AND (latest_score_change IS NULL OR occurred_at>latest_score_change);
      IF NEW.confirmation_mode='event_organizer_attestation' THEN
        SELECT EXISTS (
          SELECT 1 FROM (SELECT DISTINCT ON (side) side,action,confirmed_by,occurred_at FROM public.match_confirmations WHERE match_id=NEW.id ORDER BY side,occurred_at DESC,id DESC) current_confirmation
          WHERE side=1 AND action='confirmed' AND
            (current_confirmation.confirmed_by=NEW.created_by OR
             public.breakdish_event_has_permission(NEW.tournament_event_id,current_confirmation.confirmed_by,'manage_draw') OR
             public.breakdish_event_has_permission(NEW.tournament_event_id,current_confirmation.confirmed_by,'manage_disputes')) AND
            (latest_resolution IS NULL OR occurred_at>latest_resolution) AND
            (latest_score_change IS NULL OR occurred_at>latest_score_change)
        ) INTO attestation_ok;
        IF confirmation_count<>1 OR NOT attestation_ok THEN
          RAISE EXCEPTION 'An authorized event organiser must attest the result after its latest score change or dispute resolution.' USING ERRCODE='23514',CONSTRAINT='matches_event_organizer_attestation_required';
        END IF;
      ELSIF NEW.confirmation_mode='owner_attestation' THEN
        SELECT side INTO owner_side FROM public.match_participants WHERE match_id=NEW.id AND user_id=NEW.created_by;
        IF owner_side IS NULL OR confirmation_count<>1 OR NOT EXISTS (
          SELECT 1 FROM (SELECT DISTINCT ON (side) side,action,confirmed_by,occurred_at FROM public.match_confirmations WHERE match_id=NEW.id ORDER BY side,occurred_at DESC,id DESC) latest_owner
          WHERE side=owner_side AND action='confirmed' AND confirmed_by=NEW.created_by AND
            (latest_resolution IS NULL OR occurred_at>latest_resolution) AND
            (latest_score_change IS NULL OR occurred_at>latest_score_change)
        ) THEN RAISE EXCEPTION 'A guest match requires one current result attestation from its registered creator after the latest score change.' USING ERRCODE='23514',CONSTRAINT='matches_owner_attestation_required'; END IF;
      ELSIF confirmation_count<2 THEN
        RAISE EXCEPTION 'Both sides must confirm after the most recent dispute resolution.' USING ERRCODE='23514',CONSTRAINT='matches_both_sides_confirmed';
      END IF;
      IF NEW.match_type='money_match' THEN
        SELECT count(DISTINCT acknowledgement_type) INTO money_ack_count FROM public.money_match_acknowledgements WHERE match_id=NEW.id AND acknowledgement_type IN ('player_a_terms','player_b_terms','admin_role','admin_stake_confirmed','player_a_winner_takes_wager','player_b_winner_takes_wager','player_a_result','player_b_result','admin_final_confirmation');
        IF money_ack_count<9 THEN RAISE EXCEPTION 'Money Match terms, stake acknowledgement and result confirmations must be complete.' USING ERRCODE='23514',CONSTRAINT='money_match_acknowledgements_complete'; END IF;
      END IF;
    ELSE NEW.completed_at:=NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.breakdish_candidate_verify_event_guest_match() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE match_key uuid;
 match_row public.matches%ROWTYPE;
 side_count integer;
 guest_count integer;
 entry_count integer;
 race_target integer;
 frame_count integer;
BEGIN
  IF TG_TABLE_NAME='matches' THEN match_key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  ELSE match_key:=CASE WHEN TG_OP='DELETE' THEN OLD.match_id ELSE NEW.match_id END; END IF;
  SELECT * INTO match_row FROM public.matches WHERE id=match_key;
  IF NOT FOUND OR match_row.confirmation_mode<>'event_organizer_attestation' THEN RETURN NULL; END IF;
  SELECT count(*)::integer,count(*) FILTER (WHERE entry_row.event_entrant_identity_kind='guest')::integer
    INTO side_count,guest_count
    FROM public.match_event_entry_sides side_row JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
   WHERE side_row.match_id=match_key AND side_row.event_id=match_row.tournament_event_id;
  SELECT count(DISTINCT entry_id)::integer INTO entry_count FROM public.match_event_entry_sides WHERE match_id=match_key;
  SELECT race_to INTO race_target FROM public.match_format_snapshots WHERE match_id=match_key;
  SELECT count(*)::integer INTO frame_count FROM public.match_format_snapshot_frames snapshot_frame
    JOIN public.match_format_snapshots snapshot_row ON snapshot_row.id=snapshot_frame.snapshot_id
   WHERE snapshot_row.match_id=match_key AND snapshot_frame.frame_type='singles';
  IF match_row.match_type<>'tournament_flyer' OR match_row.tournament_event_id IS NULL OR match_row.test_only OR
     side_count<>2 OR entry_count<>2 OR guest_count<1 OR race_target IS NULL OR
     frame_count<>(2*race_target-1) OR EXISTS (
       SELECT 1 FROM public.match_format_snapshot_frames sf JOIN public.match_format_snapshots fs ON fs.id=sf.snapshot_id
        WHERE fs.match_id=match_key AND sf.frame_type<>'singles'
     ) OR EXISTS (
       SELECT 1 FROM public.match_event_entry_sides WHERE match_id=match_key GROUP BY draw_id,draw_fixture_id HAVING count(*)<>2
     ) OR EXISTS (
       SELECT 1 FROM public.match_event_entry_sides side_row JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
        WHERE side_row.match_id=match_key AND (entry_row.tournament_event_id<>match_row.tournament_event_id OR entry_row.status<>'approved')
     ) OR EXISTS (
       SELECT 1
         FROM public.match_format_snapshot_frames snapshot_frame
         JOIN public.match_format_snapshots snapshot_row ON snapshot_row.id=snapshot_frame.snapshot_id
         CROSS JOIN (VALUES(1),(2)) AS expected_side(side)
         LEFT JOIN public.match_event_entry_sides side_row
           ON side_row.match_id=match_key AND side_row.side=expected_side.side
         LEFT JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
         LEFT JOIN LATERAL (
           SELECT count(*)::integer AS participant_count,min(participant.user_id) AS user_id
             FROM public.competition_entry_participants participant
            WHERE participant.entry_id=entry_row.id
         ) registered_identity ON true
         LEFT JOIN public.match_frame_players frame_player
           ON frame_player.match_id=match_key AND frame_player.frame_number=snapshot_frame.frame_number
          AND frame_player.side=expected_side.side AND frame_player.slot_number=1
        WHERE snapshot_row.match_id=match_key AND (
          snapshot_frame.frame_type<>'singles' OR side_row.entry_id IS NULL OR entry_row.id IS NULL OR
          frame_player.match_id IS NULL OR frame_player.is_bye OR
          (entry_row.event_entrant_identity_kind='guest' AND
            (registered_identity.participant_count<>0 OR frame_player.event_entry_id IS DISTINCT FROM entry_row.id OR
             frame_player.user_id IS NOT NULL OR frame_player.guest_participant_id IS NOT NULL)) OR
          (entry_row.event_entrant_identity_kind='registered' AND
            (registered_identity.participant_count<>1 OR frame_player.user_id IS DISTINCT FROM registered_identity.user_id OR
             frame_player.event_entry_id IS NOT NULL OR frame_player.guest_participant_id IS NOT NULL))
        )
     ) OR (SELECT count(*) FROM public.match_participants participant WHERE participant.match_id=match_key)<>
          (SELECT count(*) FROM public.match_event_entry_sides side_row
            JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
            JOIN public.competition_entry_participants registered_row ON registered_row.entry_id=entry_row.id
           WHERE side_row.match_id=match_key AND entry_row.event_entrant_identity_kind='registered') OR EXISTS (
       SELECT 1 FROM public.match_participants participant
        WHERE participant.match_id=match_key AND NOT EXISTS (
          SELECT 1 FROM public.match_event_entry_sides side_row
          JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
          JOIN public.competition_entry_participants registered_row ON registered_row.entry_id=entry_row.id
          WHERE side_row.match_id=match_key AND entry_row.event_entrant_identity_kind='registered'
            AND side_row.side=participant.side AND registered_row.user_id=participant.user_id
        )
     ) OR EXISTS (
       SELECT 1 FROM public.match_event_entry_sides side_row
       JOIN public.competition_entries entry_row ON entry_row.id=side_row.entry_id
       JOIN public.competition_entry_participants registered_row ON registered_row.entry_id=entry_row.id
       WHERE side_row.match_id=match_key AND entry_row.event_entrant_identity_kind='registered'
         AND NOT EXISTS (SELECT 1 FROM public.match_participants participant
           WHERE participant.match_id=match_key AND participant.side=side_row.side AND participant.user_id=registered_row.user_id)
     ) OR EXISTS (
       SELECT 1 FROM public.match_frame_players player_row
        WHERE player_row.match_id=match_key AND NOT EXISTS (
          SELECT 1 FROM public.match_format_snapshot_frames snapshot_frame
          JOIN public.match_format_snapshots snapshot_row ON snapshot_row.id=snapshot_frame.snapshot_id
          JOIN public.match_event_entry_sides side_row
            ON side_row.match_id=match_key AND side_row.side=player_row.side
          WHERE snapshot_row.match_id=match_key AND snapshot_frame.frame_number=player_row.frame_number
            AND snapshot_frame.frame_type='singles' AND player_row.slot_number=1
        )
     ) THEN
    RAISE EXCEPTION 'Organizer-attested event matches require two approved persisted event entrants, at least one guest, and exact Race-to-Frames identities.' USING ERRCODE='23514',CONSTRAINT='event_guest_match_identity';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_candidate_verify_event_guest_match() FROM PUBLIC;
ALTER FUNCTION public.breakdish_candidate_verify_event_guest_match() OWNER TO breakdish_flyer_state_writer;
CREATE CONSTRAINT TRIGGER matches_candidate_event_guest_identity
  AFTER INSERT OR UPDATE ON public.matches DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_verify_event_guest_match();
CREATE CONSTRAINT TRIGGER match_event_entry_sides_candidate_identity
  AFTER INSERT OR UPDATE OR DELETE ON public.match_event_entry_sides DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_verify_event_guest_match();
CREATE CONSTRAINT TRIGGER match_frame_players_candidate_event_guest_identity
  AFTER INSERT OR UPDATE OR DELETE ON public.match_frame_players DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_verify_event_guest_match();
CREATE CONSTRAINT TRIGGER match_participants_candidate_event_guest_identity
  AFTER INSERT OR UPDATE OR DELETE ON public.match_participants DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_candidate_verify_event_guest_match();

REVOKE CREATE ON SCHEMA public FROM breakdish_flyer_state_writer;
DO $candidate_writer_membership_cleanup$
BEGIN
  EXECUTE pg_catalog.format('REVOKE %I FROM %I', 'breakdish_flyer_state_writer',session_user);
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members membership_row
    JOIN pg_catalog.pg_roles member_role ON member_role.oid=membership_row.member
    JOIN pg_catalog.pg_roles target_role ON target_role.oid=membership_row.roleid
    WHERE member_role.rolname=session_user AND target_role.rolname='breakdish_flyer_state_writer'
  ) THEN RAISE EXCEPTION 'Candidate writer SET membership was not restored after ownership transfer.'; END IF;
END;
$candidate_writer_membership_cleanup$;

-- Completed official Flyer frame corrections carry an operator-entered reason
-- in the append-only match audit value. Existing audit attribution and
-- append-only triggers remain in place. This capability marker lets the API
-- keep correction controls hidden until the candidate/future migration has
-- installed this audited behavior.
GRANT SELECT (id,match_type,tournament_event_id,is_official,test_only,status)
  ON public.matches TO breakdish_match_audit_writer_test;

CREATE OR REPLACE FUNCTION public.breakdish_match_audit_row() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
 action_name text;
 match_key uuid;
 frame_key smallint;
 correction_reason text;
 next_value jsonb;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_TABLE_NAME NOT IN (
      'matches','match_participants','match_format_snapshots','match_format_snapshot_frames',
      'match_frames','match_frame_players','match_frame_events','match_confirmations','match_disputes'
    ) OR TG_OP NOT IN ('INSERT','UPDATE','DELETE') THEN
    RAISE EXCEPTION 'Unsupported match audit trigger context.' USING ERRCODE='23514';
  END IF;
  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_TABLE_NAME='matches' AND TG_OP='INSERT' THEN actor_id:=coalesce(actor_id,NEW.created_by); END IF;
  IF actor_id IS NULL THEN RAISE EXCEPTION 'A match action requires an authenticated audit actor.' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='matches' THEN
    IF TG_OP='INSERT' AND NEW.created_by<>actor_id THEN RAISE EXCEPTION 'The match creator must match the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_participants' THEN
    IF NEW.added_by<>actor_id THEN RAISE EXCEPTION 'Participant changes must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_frame_players' THEN
    IF NEW.selected_by<>actor_id THEN RAISE EXCEPTION 'Player selections must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_frames' THEN
    IF TG_OP<>'DELETE' AND NEW.status='completed' AND NEW.completed_by<>actor_id THEN RAISE EXCEPTION 'Frame results must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_frame_events' THEN
    IF NEW.recorded_by<>actor_id THEN RAISE EXCEPTION 'Frame events must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_confirmations' THEN
    IF NEW.confirmed_by<>actor_id THEN RAISE EXCEPTION 'Confirmations must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_disputes' THEN
    IF NEW.raised_by<>actor_id THEN RAISE EXCEPTION 'Disputes must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='match_format_snapshots' THEN
    IF TG_OP='INSERT' AND NEW.created_by<>actor_id THEN RAISE EXCEPTION 'Format snapshots must be attributed to the authenticated audit actor.' USING ERRCODE='23514'; END IF;
  END IF;
  action_name:=nullif(current_setting('breakdish.audit_action',true),'');
  IF TG_TABLE_NAME='matches' THEN
    match_key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  ELSIF TG_TABLE_NAME='match_format_snapshots' THEN
    match_key:=CASE WHEN TG_OP='DELETE' THEN OLD.match_id ELSE NEW.match_id END;
  ELSIF TG_TABLE_NAME='match_format_snapshot_frames' THEN
    SELECT match_id INTO match_key FROM public.match_format_snapshots
     WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.snapshot_id ELSE NEW.snapshot_id END;
  ELSE
    match_key:=CASE WHEN TG_OP='DELETE' THEN OLD.match_id ELSE NEW.match_id END;
  END IF;
  IF TG_TABLE_NAME IN ('match_frames','match_frame_players','match_frame_events','match_format_snapshot_frames') THEN
    frame_key:=CASE WHEN TG_OP='DELETE' THEN OLD.frame_number ELSE NEW.frame_number END;
  ELSIF TG_TABLE_NAME='match_disputes' THEN
    frame_key:=CASE WHEN TG_OP='DELETE' THEN OLD.frame_number ELSE NEW.frame_number END;
  END IF;
  IF action_name IS NULL THEN
    IF TG_TABLE_NAME='matches' THEN
      IF TG_OP='INSERT' THEN action_name:='match_created';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='awaiting_confirmation' THEN action_name:='awaiting_confirmation';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='completed' THEN action_name:='match_finalized';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='disputed' THEN action_name:='match_disputed';
      ELSE action_name:='match_changed'; END IF;
    ELSIF TG_TABLE_NAME='match_format_snapshots' THEN action_name:='format_snapshot_changed';
    ELSIF TG_TABLE_NAME='match_format_snapshot_frames' THEN action_name:='format_snapshot_frame_changed';
    ELSIF TG_TABLE_NAME='match_participants' THEN action_name:='match_participant_changed';
    ELSIF TG_TABLE_NAME='match_frame_players' THEN action_name:='player_selection_changed';
    ELSIF TG_TABLE_NAME='match_frames' THEN
      IF TG_OP<>'DELETE' AND NEW.status='completed' THEN action_name:='frame_result_entered'; ELSE action_name:='match_frame_changed'; END IF;
    ELSIF TG_TABLE_NAME='match_frame_events' THEN action_name:='frame_decoration_changed';
    ELSIF TG_TABLE_NAME='match_confirmations' THEN action_name:='confirmation_'||NEW.action;
    ELSIF TG_TABLE_NAME='match_disputes' THEN action_name:='dispute_raised';
    ELSE action_name:='match_changed'; END IF;
  END IF;
  -- Only bind frame-specific fields once the shared trigger is on a frame.
  IF TG_TABLE_NAME='match_frames' AND TG_OP='UPDATE' THEN
    IF OLD.status='completed' AND NEW.status='completed' AND
       ROW(OLD.outcome_type,OLD.winner_side,OLD.forfeiting_side) IS DISTINCT FROM ROW(NEW.outcome_type,NEW.winner_side,NEW.forfeiting_side) AND
       EXISTS (SELECT 1 FROM public.matches event_match WHERE event_match.id=NEW.match_id
          AND event_match.match_type='tournament_flyer' AND event_match.tournament_event_id IS NOT NULL
          AND event_match.is_official IS TRUE AND event_match.test_only IS FALSE
          AND event_match.status IN ('completed','disputed')) THEN
      correction_reason:=nullif(btrim(current_setting('breakdish.score_correction_reason',true)),'');
      IF action_name NOT IN ('admin_amendment','frame_result_changed') OR correction_reason IS NULL OR char_length(correction_reason)>1000 THEN
        RAISE EXCEPTION 'A completed official Flyer frame correction requires an authorized audited action and a reason.'
          USING ERRCODE='23514',CONSTRAINT='flyer_frame_correction_reason_required';
      END IF;
    END IF;
  END IF;
  next_value:=CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) ELSE NULL END;
  IF correction_reason IS NOT NULL THEN
    next_value:=next_value||jsonb_build_object('correction_reason',correction_reason);
  END IF;
  INSERT INTO public.match_audit_events(match_id,frame_number,actor_user_id,action_type,previous_value,new_value)
  VALUES(match_key,frame_key,actor_id,action_name,
    CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) ELSE NULL END,next_value);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.breakdish_reasoned_frame_correction_capability() RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$ SELECT true $$;
REVOKE ALL ON FUNCTION public.breakdish_reasoned_frame_correction_capability() FROM PUBLIC;

-- Runtime receives only the side-key read/insert columns and event-entry frame
-- identity insertion required by the isolated shared Match Store. Direct
-- reservation, venue-table and audit mutation remains unavailable.
DO $candidate_postflight$
DECLARE writer_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO writer_role FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer';
  IF pg_catalog.to_regprocedure('public.breakdish_reasoned_frame_correction_capability()') IS NULL THEN
    RAISE EXCEPTION 'Candidate reasoned Flyer frame correction audit capability is missing.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc function_row
    JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
    JOIN pg_catalog.pg_roles owner_row ON owner_row.oid=function_row.proowner
    WHERE schema_row.nspname='public'
      AND function_row.oid=pg_catalog.to_regprocedure('public.breakdish_match_audit_row()')
      AND function_row.prosecdef
      AND owner_row.rolname='breakdish_match_audit_writer_test'
      AND pg_catalog.array_to_string(function_row.proconfig,';') ~
        '(^|;)search_path=pg_catalog,[[:space:]]*public,[[:space:]]*pg_temp($|;)'
  ) THEN
    RAISE EXCEPTION 'Candidate match audit trigger lost its restricted SECURITY DEFINER owner or search path.';
  END IF;
  IF writer_role.rolname IS NULL OR writer_role.rolcanlogin OR writer_role.rolsuper OR writer_role.rolcreatedb OR
     writer_role.rolcreaterole OR writer_role.rolreplication OR writer_role.rolbypassrls OR writer_role.rolinherit THEN
    RAISE EXCEPTION 'Candidate writer role does not meet its no-login least-privilege boundary.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members membership_row
    JOIN pg_catalog.pg_roles member_role ON member_role.oid=membership_row.member
    WHERE membership_row.roleid=writer_role.oid OR membership_row.member=writer_role.oid
  ) THEN RAISE EXCEPTION 'Candidate writer has unexpected role membership.'; END IF;
  IF pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','SELECT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','SELECT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_players','SELECT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','SELECT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_mode_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_mode_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_mode_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_metadata_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_metadata_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_metadata_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_lifecycle_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_lifecycle_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_lifecycle_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_tables','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_tables','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_tables','DELETE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.venue_tables','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.venue_table_events','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_tables','id','UPDATE') OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid='public.venue_tables'::regclass
       AND a.attnum>0 AND NOT a.attisdropped AND a.attname<>'id'
       AND pg_catalog.has_column_privilege('breakdish_api_runtime_test',a.attrelid,a.attnum,'UPDATE')) OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.league_memberships','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.league_memberships','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','SELECT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','DELETE') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','match_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','event_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','draw_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','draw_fixture_id','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','side','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','entry_id','SELECT') OR
     pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','created_by','SELECT') OR
     pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','created_at','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','match_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','event_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','draw_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','draw_fixture_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','side','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','entry_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','created_by','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_event_entry_sides','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.match_frame_players','event_entry_id','INSERT') OR
     pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_tables','table_manufacturer','UPDATE') OR
     pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_tables','table_model','UPDATE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_update_venue_table_metadata(uuid,uuid,text,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_resolve_guest_entry_action(uuid,uuid,text,uuid,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_set_venue_table_inventory_mode(uuid,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_register_venue_table(uuid,integer,text,text,text,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_deactivate_venue_table(uuid,uuid,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_assign_league_table(uuid,uuid,timestamptz,timestamptz,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_release_league_table(uuid,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_complete_league_table(uuid,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_map_league_venue(uuid,uuid,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_list_available_league_tables(uuid,timestamptz,timestamptz)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
       'public.breakdish_candidate_get_league_table_booking(uuid)','EXECUTE') THEN
    RAISE EXCEPTION 'Candidate schema must deny direct table and audit mutation while exposing only the required scoped table operations to the API runtime role.';
  END IF;
  IF NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_table_metadata_events','INSERT') OR
     NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_table_lifecycle_events','INSERT') OR
     NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.league_memberships','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.league_memberships','id','UPDATE') OR
     NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.team_registrations','SELECT') OR
     NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_location_verification_events','SELECT') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.matches','venue_id','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.matches','updated_at','UPDATE') OR
     NOT pg_catalog.has_sequence_privilege('breakdish_flyer_state_writer','public.venue_table_metadata_events_id_seq','USAGE') OR
     NOT pg_catalog.has_sequence_privilege('breakdish_flyer_state_writer','public.venue_table_lifecycle_events_id_seq','USAGE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.tournament_event_draw_fixtures','id','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.tournament_event_draws','id','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.competition_entries','id','UPDATE') OR
     NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_tables','INSERT') OR
     EXISTS (SELECT 1 FROM unnest(ARRAY['venue_table_id','actor_user_id','action','reason']) AS c(col)
       WHERE NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_events',c.col,'INSERT')) OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_tables','active','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_tables','table_manufacturer','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_tables','table_model','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_inventory_settings','mode','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_inventory_settings','updated_by','UPDATE') OR
     NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_inventory_settings','updated_at','UPDATE') THEN
    RAISE EXCEPTION 'Candidate table-inventory audit writer privileges are incomplete.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc function_row
    JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
    WHERE schema_row.nspname='public' AND function_row.proname IN (
      'breakdish_candidate_seed_venue_inventory','breakdish_candidate_sync_event_table_assignment',
      'breakdish_candidate_record_guest_entry_event','breakdish_candidate_resolve_guest_entry_action','breakdish_candidate_record_inventory_event',
      'breakdish_candidate_update_venue_table_metadata','breakdish_candidate_record_table_lifecycle_event',
      'breakdish_candidate_set_venue_table_inventory_mode','breakdish_candidate_register_venue_table',
      'breakdish_candidate_deactivate_venue_table',
      'breakdish_candidate_reservation_audit','breakdish_candidate_verify_event_guest_match',
      'breakdish_candidate_guard_event_match_entry_side','breakdish_candidate_guard_reserved_match_schedule',
      'breakdish_candidate_assign_league_table','breakdish_candidate_release_league_table',
      'breakdish_candidate_complete_league_table','breakdish_candidate_map_league_venue',
      'breakdish_candidate_list_available_league_tables','breakdish_candidate_get_league_table_booking',
      'breakdish_guard_match_venue_mapping'
    ) AND (function_row.proowner<>writer_role.oid OR NOT function_row.prosecdef OR
           NOT (pg_catalog.array_to_string(function_row.proconfig,';') ~
             '(^|;)search_path=pg_catalog,[[:space:]]*public,[[:space:]]*pg_temp($|;)'))
  ) OR (SELECT count(*) FROM pg_catalog.pg_proc function_row
        JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
       WHERE schema_row.nspname='public' AND function_row.proname IN (
         'breakdish_candidate_seed_venue_inventory','breakdish_candidate_sync_event_table_assignment',
          'breakdish_candidate_record_guest_entry_event','breakdish_candidate_resolve_guest_entry_action','breakdish_candidate_record_inventory_event',
          'breakdish_candidate_update_venue_table_metadata','breakdish_candidate_record_table_lifecycle_event',
          'breakdish_candidate_set_venue_table_inventory_mode','breakdish_candidate_register_venue_table',
          'breakdish_candidate_deactivate_venue_table',
          'breakdish_candidate_reservation_audit','breakdish_candidate_verify_event_guest_match',
          'breakdish_candidate_guard_event_match_entry_side','breakdish_candidate_guard_reserved_match_schedule',
          'breakdish_candidate_assign_league_table','breakdish_candidate_release_league_table',
          'breakdish_candidate_complete_league_table','breakdish_candidate_map_league_venue',
          'breakdish_candidate_list_available_league_tables','breakdish_candidate_get_league_table_booking',
          'breakdish_guard_match_venue_mapping'
        ))<>21 THEN
    RAISE EXCEPTION 'Candidate SECURITY DEFINER writer ownership or hardened search_path is incomplete.';
  END IF;
END;
$candidate_postflight$;
COMMIT;
