-- Disposable-test-only Match Store permission baseline.
-- This is intentionally outside api/migrations: it must never be deployed or
-- used to infer the production DATABASE_URL grant target.
DO $match_runtime_test_target_guard$
DECLARE expected_count integer;
DECLARE expected_last text;
DECLARE actual_count integer;
DECLARE actual_last text;
DECLARE runtime_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' OR
     current_database() NOT IN (
       'breakdish_guest_opponents_test',
       'breakdish_guest_opponents_020_test',
       'breakdish_event_engine_025_test'
     ) THEN
    RAISE EXCEPTION 'Match runtime test baseline rejected an unapproved disposable database or executor.';
  END IF;
  expected_count := CASE current_database()
    WHEN 'breakdish_guest_opponents_test' THEN 19
    WHEN 'breakdish_guest_opponents_020_test' THEN 20
    WHEN 'breakdish_event_engine_025_test' THEN 25
  END;
  expected_last := CASE current_database()
    WHEN 'breakdish_guest_opponents_test' THEN '019_guest_opponents_and_casual_singles'
    WHEN 'breakdish_guest_opponents_020_test' THEN '020_match_venue_audit_noop'
    WHEN 'breakdish_event_engine_025_test' THEN '025_persisted_event_match_queue'
  END;
  SELECT count(*)::integer, (array_agg(name ORDER BY id))[count(*)::integer]
    INTO actual_count, actual_last FROM public.breakdish_app_migrations;
  IF actual_count <> expected_count OR actual_last IS DISTINCT FROM expected_last OR
     EXISTS (SELECT 1 FROM public.breakdish_app_migrations WHERE name IS NULL) THEN
    RAISE EXCEPTION 'Match runtime test baseline rejected an unverified migration ledger.';
  END IF;
  SELECT * INTO runtime_role FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test';
  IF runtime_role.rolname IS NULL OR runtime_role.rolsuper OR runtime_role.rolcreatedb OR
     runtime_role.rolcreaterole OR runtime_role.rolreplication OR runtime_role.rolbypassrls OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=runtime_role.oid OR roleid=runtime_role.oid) OR
     EXISTS (
       SELECT 1 FROM pg_catalog.pg_class object_row
       JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=object_row.relnamespace
       WHERE schema_row.nspname='public' AND object_row.relkind IN ('r','p','v','m')
         AND object_row.relname IN (
           'matches','match_participants','match_doubles_league_sides','match_format_snapshots',
           'match_format_snapshot_frames','match_frames','match_frame_players','match_frame_events',
           'match_confirmations','match_disputes','match_dispute_resolutions','match_audit_events'
         ) AND object_row.relowner=runtime_role.oid
     ) THEN
    RAISE EXCEPTION 'Match runtime test role is missing or violates its non-owner, non-privileged boundary.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN (
      'breakdish_match_audit_writer_test','breakdish_match_correction_writer_test'
    )) THEN
    RAISE EXCEPTION 'Match runtime test writer role already exists; baseline is single-use on a fresh disposable database.';
  END IF;
  IF pg_catalog.has_table_privilege(runtime_role.oid,'public.matches','DELETE') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_frame_players','DELETE') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_frame_events','DELETE') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_format_snapshot_frames','DELETE') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_audit_events','INSERT') OR
     pg_catalog.has_any_column_privilege(runtime_role.oid,'public.match_audit_events','INSERT') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_audit_events','UPDATE') OR
     pg_catalog.has_any_column_privilege(runtime_role.oid,'public.match_audit_events','UPDATE') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_audit_events','DELETE') OR
     pg_catalog.has_table_privilege(runtime_role.oid,'public.match_audit_events','TRUNCATE') THEN
    RAISE EXCEPTION 'Match runtime test role already has prohibited direct delete or audit mutation privileges.';
  END IF;
END
$match_runtime_test_target_guard$;

CREATE ROLE breakdish_match_audit_writer_test
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE breakdish_match_correction_writer_test
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO breakdish_api_runtime_test;

-- The restricted Practice insert may not supply its own timestamps.
-- Keep Migration 016's exact 24-hour bound for all three scenarios.
ALTER TABLE public.practice_invitations
  ALTER COLUMN created_at SET DEFAULT pg_catalog.statement_timestamp(),
  ALTER COLUMN expires_at SET DEFAULT (pg_catalog.statement_timestamp() + interval '24 hours');

-- Standalone matches use the same projection, statistics and audit checks
-- as league matches. Only expose the joined columns used by those queries.
GRANT SELECT (id,name) ON public.leagues,public.seasons,public.divisions,public.teams
  TO breakdish_api_runtime_test;
GRANT SELECT (league_id,season_id) ON public.team_registrations TO breakdish_api_runtime_test;
GRANT SELECT (league_id,user_id,status,role) ON public.league_memberships TO breakdish_api_runtime_test;

-- Match-store reads and trigger predicates. These are the specific relations
-- needed by authorized Match Store projections and state-transition checks.
GRANT SELECT ON public.matches,public.match_participants,public.match_doubles_league_sides,
  public.match_format_snapshots,public.match_format_snapshot_frames,public.match_frames,
  public.match_frame_players,public.match_frame_events,public.match_confirmations,
  public.match_disputes,public.match_dispute_resolutions,public.match_guest_participants,
  public.match_audit_events,public.money_match_terms,public.money_match_acknowledgements
  TO breakdish_api_runtime_test;
GRANT SELECT ON public.match_scoreboard,public.match_player_statistics,
  public.practice_player_statistics,public.official_competitive_player_statistics
  TO breakdish_api_runtime_test;

-- Column-scoped writes used by the shared Match Store. SELECT(id/frame_number)
-- is paired only where INSERT ... RETURNING reads those values.
GRANT INSERT (match_type,league_id,season_id,division_id,home_team_id,away_team_id,
  tournament_event_id,scheduled_at,venue,created_by,test_only,test_request_key,
  practice_invitation_id,confirmation_mode,round_number) ON public.matches TO breakdish_api_runtime_test;
GRANT SELECT (id) ON public.matches TO breakdish_api_runtime_test;
GRANT UPDATE (status,updated_at,scheduled_at,venue,venue_id,started_at,completed_at,cancelled_at)
  ON public.matches TO breakdish_api_runtime_test;
GRANT INSERT (match_id,user_id,side,team_registration_id,added_by)
  ON public.match_participants TO breakdish_api_runtime_test;
GRANT INSERT (match_id,side,entry_id,assigned_by)
  ON public.match_doubles_league_sides TO breakdish_api_runtime_test;
GRANT INSERT (match_id,template_id,template_version,name,race_to,created_by)
  ON public.match_format_snapshots TO breakdish_api_runtime_test;
GRANT SELECT (id) ON public.match_format_snapshots TO breakdish_api_runtime_test;
GRANT UPDATE (template_id,template_version,name,race_to)
  ON public.match_format_snapshots TO breakdish_api_runtime_test;
GRANT INSERT (snapshot_id,frame_number,frame_type)
  ON public.match_format_snapshot_frames TO breakdish_api_runtime_test;
GRANT SELECT (frame_number) ON public.match_format_snapshot_frames TO breakdish_api_runtime_test;
GRANT INSERT (match_id,snapshot_id,frame_number) ON public.match_frames TO breakdish_api_runtime_test;
GRANT UPDATE (status,outcome_type,winner_side,forfeiting_side,completed_by,completed_at,updated_at)
  ON public.match_frames TO breakdish_api_runtime_test;
GRANT INSERT (match_id,frame_number,side,slot_number,user_id,guest_participant_id,is_bye,selected_by)
  ON public.match_frame_players TO breakdish_api_runtime_test;
GRANT INSERT (match_id,frame_number,user_id,event_type,recorded_by)
  ON public.match_frame_events TO breakdish_api_runtime_test;
GRANT UPDATE (user_id,event_type,recorded_by,recorded_at) ON public.match_frame_events TO breakdish_api_runtime_test;
GRANT INSERT (match_id,side,action,confirmed_by) ON public.match_confirmations TO breakdish_api_runtime_test;
GRANT INSERT (match_id,frame_number,raised_by,reason) ON public.match_disputes TO breakdish_api_runtime_test;
GRANT INSERT (dispute_id,resolved_by,resolution) ON public.match_dispute_resolutions TO breakdish_api_runtime_test;
GRANT SELECT (id) ON public.match_dispute_resolutions TO breakdish_api_runtime_test;
GRANT INSERT (match_id,player_a_id,player_b_id,wager_amount,currency,appointed_admin_id,
  format_snapshot_id,winner_takes_wager,created_by) ON public.money_match_terms TO breakdish_api_runtime_test;
GRANT INSERT (match_id,acknowledgement_type,acknowledged_by) ON public.money_match_acknowledgements TO breakdish_api_runtime_test;

-- Dedicated SECURITY DEFINER audit writer. Its read access is limited to the
-- two parent keys needed by audit triggers; runtime has SELECT-only history.
GRANT SELECT (id,match_id) ON public.match_format_snapshots,public.match_disputes
  TO breakdish_match_audit_writer_test;
GRANT INSERT (match_id,frame_number,actor_user_id,action_type,previous_value,new_value)
  ON public.match_audit_events TO breakdish_match_audit_writer_test;
GRANT USAGE,SELECT ON SEQUENCE public.match_audit_events_id_seq TO breakdish_match_audit_writer_test;

CREATE OR REPLACE FUNCTION public.breakdish_match_audit_row() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
DECLARE action_name text;
DECLARE match_key uuid;
DECLARE frame_key smallint;
DECLARE previous_value jsonb;
DECLARE new_value jsonb;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR TG_TABLE_NAME NOT IN (
      'matches','match_participants','match_format_snapshots','match_format_snapshot_frames',
      'match_frames','match_frame_players','match_frame_events','match_confirmations','match_disputes'
    ) OR TG_OP NOT IN ('INSERT','UPDATE','DELETE') THEN
    RAISE EXCEPTION 'Unsupported match audit trigger context.' USING ERRCODE='23514';
  END IF;

  actor_id := nullif(current_setting('breakdish.actor_user_id',true),'');
  IF TG_TABLE_NAME='matches' THEN
    IF TG_OP='INSERT' THEN actor_id:=coalesce(actor_id,NEW.created_by); END IF;
  ELSIF TG_TABLE_NAME='match_participants' THEN
    IF TG_OP IN ('INSERT','UPDATE') THEN
      IF NEW.added_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Participant changes must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='match_frame_players' THEN
    IF TG_OP IN ('INSERT','UPDATE') THEN
      IF NEW.selected_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Player selections must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='match_frames' THEN
    IF TG_OP IN ('INSERT','UPDATE') THEN
      IF NEW.status='completed' AND NEW.completed_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Frame results must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='match_frame_events' THEN
    IF TG_OP IN ('INSERT','UPDATE') THEN
      IF NEW.recorded_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Frame events must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='match_confirmations' THEN
    IF TG_OP='INSERT' THEN
      IF NEW.confirmed_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Confirmations must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='match_disputes' THEN
    IF TG_OP='INSERT' THEN
      IF NEW.raised_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Disputes must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME='match_format_snapshots' THEN
    IF TG_OP='INSERT' THEN
      IF NEW.created_by IS DISTINCT FROM actor_id THEN
        RAISE EXCEPTION 'Format snapshots must be attributed to the authenticated audit actor.' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  IF actor_id IS NULL THEN RAISE EXCEPTION 'A match action requires an authenticated audit actor.' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='matches' AND TG_OP='INSERT' THEN
    IF NEW.created_by IS DISTINCT FROM actor_id THEN
      RAISE EXCEPTION 'The match creator must match the authenticated audit actor.' USING ERRCODE='23514';
    END IF;
  END IF;

  action_name:=nullif(current_setting('breakdish.audit_action',true),'');
  IF TG_TABLE_NAME='matches' THEN
    IF TG_OP='DELETE' THEN match_key:=OLD.id; ELSE match_key:=NEW.id; END IF;
  ELSIF TG_TABLE_NAME='match_format_snapshots' THEN
    IF TG_OP='DELETE' THEN match_key:=OLD.match_id; ELSE match_key:=NEW.match_id; END IF;
  ELSIF TG_TABLE_NAME='match_format_snapshot_frames' THEN
    IF TG_OP='DELETE' THEN
      SELECT match_id INTO match_key FROM public.match_format_snapshots WHERE id=OLD.snapshot_id;
    ELSE
      SELECT match_id INTO match_key FROM public.match_format_snapshots WHERE id=NEW.snapshot_id;
    END IF;
  ELSE
    IF TG_OP='DELETE' THEN match_key:=OLD.match_id; ELSE match_key:=NEW.match_id; END IF;
  END IF;
  IF TG_TABLE_NAME IN ('match_frames','match_frame_players','match_frame_events','match_format_snapshot_frames') THEN
    IF TG_OP='DELETE' THEN frame_key:=OLD.frame_number; ELSE frame_key:=NEW.frame_number; END IF;
  ELSIF TG_TABLE_NAME='match_disputes' THEN
    IF TG_OP='DELETE' THEN frame_key:=OLD.frame_number; ELSE frame_key:=NEW.frame_number; END IF;
  END IF;

  IF action_name IS NULL THEN
    IF TG_TABLE_NAME='matches' THEN
      IF TG_OP='INSERT' THEN action_name:='match_created';
      ELSIF TG_OP='DELETE' THEN action_name:='match_deleted';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='awaiting_confirmation' THEN action_name:='awaiting_confirmation';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='completed' THEN action_name:='match_finalized';
      ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status='disputed' THEN action_name:='match_disputed';
      ELSE action_name:='match_changed'; END IF;
    ELSIF TG_TABLE_NAME='match_format_snapshots' THEN action_name:='format_snapshot_changed';
    ELSIF TG_TABLE_NAME='match_format_snapshot_frames' THEN action_name:='format_snapshot_frame_changed';
    ELSIF TG_TABLE_NAME='match_participants' THEN action_name:='match_participant_changed';
    ELSIF TG_TABLE_NAME='match_frame_players' THEN action_name:='player_selection_changed';
    ELSIF TG_TABLE_NAME='match_frames' THEN
      IF TG_OP='DELETE' THEN action_name:='match_frame_changed';
      ELSIF NEW.status='completed' THEN action_name:='frame_result_entered';
      ELSE action_name:='match_frame_changed'; END IF;
    ELSIF TG_TABLE_NAME='match_frame_events' THEN action_name:='frame_decoration_changed';
    ELSIF TG_TABLE_NAME='match_confirmations' AND TG_OP='INSERT' THEN action_name:='confirmation_'||NEW.action;
    ELSIF TG_TABLE_NAME='match_disputes' THEN action_name:='dispute_raised';
    ELSE action_name:='match_changed'; END IF;
  END IF;

  IF TG_OP='INSERT' THEN
    new_value:=to_jsonb(NEW);
  ELSIF TG_OP='UPDATE' THEN
    previous_value:=to_jsonb(OLD);
    new_value:=to_jsonb(NEW);
  ELSE
    previous_value:=to_jsonb(OLD);
  END IF;
  INSERT INTO public.match_audit_events(match_id,frame_number,actor_user_id,action_type,previous_value,new_value)
    VALUES(match_key,frame_key,actor_id,action_name,previous_value,new_value);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE FUNCTION public.breakdish_audit_dispute_resolution() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
DECLARE match_key uuid;
BEGIN
  actor_id:=nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL THEN RAISE EXCEPTION 'A dispute resolution requires an authenticated audit actor.' USING ERRCODE='23514'; END IF;
  SELECT match_id INTO match_key FROM public.match_disputes WHERE id=NEW.dispute_id;
  INSERT INTO public.match_audit_events(match_id,actor_user_id,action_type,previous_value,new_value)
    VALUES(match_key,actor_id,'dispute_resolved',NULL,to_jsonb(NEW));
  RETURN NEW;
END
$$;
CREATE OR REPLACE FUNCTION public.breakdish_audit_money_match_row() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
DECLARE action_name text;
BEGIN
  actor_id:=nullif(current_setting('breakdish.actor_user_id',true),'');
  IF actor_id IS NULL THEN RAISE EXCEPTION 'A Money Match action requires an authenticated audit actor.' USING ERRCODE='23514'; END IF;
  action_name:=CASE WHEN TG_TABLE_NAME='money_match_terms' THEN 'money_terms_recorded' ELSE 'money_terms_acknowledged' END;
  INSERT INTO public.match_audit_events(match_id,actor_user_id,action_type,previous_value,new_value)
    VALUES(NEW.match_id,actor_id,action_name,NULL,to_jsonb(NEW));
  RETURN NEW;
END
$$;
ALTER FUNCTION public.breakdish_match_audit_row() OWNER TO breakdish_match_audit_writer_test;
ALTER FUNCTION public.breakdish_audit_dispute_resolution() OWNER TO breakdish_match_audit_writer_test;
ALTER FUNCTION public.breakdish_audit_money_match_row() OWNER TO breakdish_match_audit_writer_test;
REVOKE ALL ON FUNCTION public.breakdish_match_audit_row() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_audit_dispute_resolution() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_audit_money_match_row() FROM PUBLIC;

-- Scoped correction functions are the only route in this candidate for
-- correction DELETEs. Authorization remains in Match Store before execution;
-- each function additionally requires a transaction actor/action and a fixed
-- row scope, and the delete triggers append the existing immutable audit.
GRANT SELECT (match_id,frame_number,side) ON public.match_frame_players
  TO breakdish_match_correction_writer_test;
GRANT DELETE ON public.match_frame_players TO breakdish_match_correction_writer_test;
GRANT SELECT (match_id,frame_number) ON public.match_frame_events
  TO breakdish_match_correction_writer_test;
GRANT DELETE ON public.match_frame_events TO breakdish_match_correction_writer_test;
GRANT SELECT (id,match_id) ON public.match_format_snapshots
  TO breakdish_match_correction_writer_test;
GRANT SELECT (snapshot_id,frame_number) ON public.match_format_snapshot_frames
  TO breakdish_match_correction_writer_test;
GRANT DELETE ON public.match_format_snapshot_frames TO breakdish_match_correction_writer_test;

-- Migration 007's invoker trigger locks and checks the parent on snapshot
-- correction. Only the NOLOGIN holder of the static DELETE routines can
-- exercise this lock. No API UPDATE access to the parent identity.
GRANT SELECT (id,status,started_at), UPDATE (id) ON public.matches TO breakdish_match_correction_writer_test;
GRANT SELECT (match_id,status) ON public.match_frames TO breakdish_match_correction_writer_test;

CREATE FUNCTION public.breakdish_delete_match_frame_players(p_match uuid,p_frame smallint,p_side smallint)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
DECLARE action_name text;
DECLARE affected integer;
BEGIN
  actor_id:=nullif(current_setting('breakdish.actor_user_id',true),'');
  action_name:=nullif(current_setting('breakdish.audit_action',true),'');
  IF actor_id IS NULL OR action_name IS NULL OR action_name NOT IN ('player_selection_changed','admin_amendment') OR p_side NOT IN (1,2) THEN
    RAISE EXCEPTION 'Authorized match correction context is required.' USING ERRCODE='42501';
  END IF;
  DELETE FROM public.match_frame_players WHERE match_id=p_match AND frame_number=p_frame AND side=p_side;
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END
$$;
CREATE FUNCTION public.breakdish_delete_match_frame_event(p_match uuid,p_frame smallint)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
DECLARE action_name text;
DECLARE affected integer;
BEGIN
  actor_id:=nullif(current_setting('breakdish.actor_user_id',true),'');
  action_name:=nullif(current_setting('breakdish.audit_action',true),'');
  IF actor_id IS NULL OR action_name IS NULL OR action_name NOT IN (
      'frame_decoration_changed','frame_result_entered','frame_result_changed','bye_entered','admin_amendment'
    ) THEN RAISE EXCEPTION 'Authorized match correction context is required.' USING ERRCODE='42501'; END IF;
  DELETE FROM public.match_frame_events WHERE match_id=p_match AND frame_number=p_frame;
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END
$$;
CREATE FUNCTION public.breakdish_delete_match_snapshot_frames(p_match uuid,p_snapshot uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actor_id text;
DECLARE action_name text;
DECLARE affected integer;
BEGIN
  actor_id:=nullif(current_setting('breakdish.actor_user_id',true),'');
  action_name:=nullif(current_setting('breakdish.audit_action',true),'');
  IF actor_id IS NULL OR action_name IS DISTINCT FROM 'format_snapshot_changed' OR NOT EXISTS (
      SELECT 1 FROM public.match_format_snapshots WHERE id=p_snapshot AND match_id=p_match
    ) THEN RAISE EXCEPTION 'Authorized snapshot correction context is required.' USING ERRCODE='42501'; END IF;
  DELETE FROM public.match_format_snapshot_frames WHERE snapshot_id=p_snapshot;
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END
$$;
ALTER FUNCTION public.breakdish_delete_match_frame_players(uuid,smallint,smallint) OWNER TO breakdish_match_correction_writer_test;
ALTER FUNCTION public.breakdish_delete_match_frame_event(uuid,smallint) OWNER TO breakdish_match_correction_writer_test;
ALTER FUNCTION public.breakdish_delete_match_snapshot_frames(uuid,uuid) OWNER TO breakdish_match_correction_writer_test;
REVOKE ALL ON FUNCTION public.breakdish_delete_match_frame_players(uuid,smallint,smallint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_delete_match_frame_event(uuid,smallint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_delete_match_snapshot_frames(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_delete_match_frame_players(uuid,smallint,smallint),
  public.breakdish_delete_match_frame_event(uuid,smallint),
  public.breakdish_delete_match_snapshot_frames(uuid,uuid) TO breakdish_api_runtime_test;

-- Defense-in-depth assertions: no direct API writes to audit history and no
-- direct correction DELETE remains after installing the scoped function path.
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON public.match_audit_events FROM breakdish_api_runtime_test;
REVOKE DELETE ON public.match_frame_players,public.match_frame_events,
  public.match_format_snapshot_frames FROM breakdish_api_runtime_test;
REVOKE TRUNCATE ON public.matches,public.match_participants,public.match_doubles_league_sides,
  public.match_format_snapshots,public.match_format_snapshot_frames,public.match_frames,
  public.match_frame_players,public.match_frame_events,public.match_confirmations,
  public.match_disputes,public.match_dispute_resolutions,public.match_audit_events
  FROM breakdish_api_runtime_test;

DO $match_runtime_test_postflight$
BEGIN
  IF pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_audit_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_audit_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','TRUNCATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_frame_players','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_frame_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_format_snapshot_frames','DELETE') THEN
    RAISE EXCEPTION 'Match runtime test postflight found direct audit or correction mutation rights.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc f JOIN pg_catalog.pg_namespace n ON n.oid=f.pronamespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=f.proowner
    WHERE n.nspname='public' AND f.proname IN (
      'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row',
      'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event','breakdish_delete_match_snapshot_frames'
    ) AND (NOT f.prosecdef OR owner_role.rolcanlogin OR owner_role.rolsuper OR owner_role.rolcreatedb OR
           owner_role.rolcreaterole OR owner_role.rolreplication OR owner_role.rolbypassrls OR
           pg_catalog.array_to_string(f.proconfig,';') NOT LIKE '%search_path=pg_catalog, public, pg_temp%' OR
           owner_role.rolname IS DISTINCT FROM CASE
             WHEN f.proname IN ('breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row')
               THEN 'breakdish_match_audit_writer_test'
             ELSE 'breakdish_match_correction_writer_test' END)
  ) THEN RAISE EXCEPTION 'Match runtime test function ownership or hardened execution context is invalid.'; END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname IN ('breakdish_match_audit_writer_test','breakdish_match_correction_writer_test')
      AND (role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb OR role_row.rolcreaterole OR
           role_row.rolreplication OR role_row.rolbypassrls OR role_row.rolinherit OR
           pg_catalog.has_schema_privilege(role_row.rolname,'public','CREATE') OR
           EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members membership_row
                   WHERE membership_row.member=role_row.oid OR membership_row.roleid=role_row.oid))
  ) THEN RAISE EXCEPTION 'A test writer role is login-capable, privileged, a member, or able to create schema objects.'; END IF;
  IF pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','INSERT') THEN
    RAISE EXCEPTION 'Permission baseline failed: audit-writer table-wide INSERT is prohibited.' USING ERRCODE='P0001';
  END IF;
  IF NOT pg_catalog.has_any_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','match_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','frame_number','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','actor_user_id','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','action_type','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','previous_value','INSERT') OR
     NOT pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','new_value','INSERT') THEN
    RAISE EXCEPTION 'Permission baseline failed: audit-writer required INSERT columns are missing.' USING ERRCODE='P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute column_row
    WHERE column_row.attrelid='public.match_audit_events'::regclass
      AND column_row.attnum > 0 AND NOT column_row.attisdropped
      AND column_row.attname NOT IN ('match_id','frame_number','actor_user_id','action_type','previous_value','new_value')
      AND pg_catalog.has_column_privilege('breakdish_match_audit_writer_test',
        'public.match_audit_events',column_row.attname,'INSERT')
  ) THEN
    RAISE EXCEPTION 'Permission baseline failed: audit-writer has an unexpected INSERT column.' USING ERRCODE='P0001';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','TRUNCATE') THEN
    RAISE EXCEPTION 'Permission baseline failed: audit-writer has prohibited mutation privileges.' USING ERRCODE='P0001';
  END IF;
  IF NOT pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.matches','id','UPDATE')
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute c
        WHERE c.attrelid='public.matches'::regclass AND c.attnum>0 AND NOT c.attisdropped
          AND c.attname<>'id' AND pg_catalog.has_column_privilege(
            'breakdish_match_correction_writer_test','public.matches',c.attname,'UPDATE')
     ) OR pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.matches','id','UPDATE') THEN
    RAISE EXCEPTION 'Snapshot correction lock permission is not isolated.';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','UPDATE') OR
     NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','DELETE') THEN
    RAISE EXCEPTION 'Permission baseline failed: correction-writer match-frame-player permissions are invalid.' USING ERRCODE='P0001';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','UPDATE') OR
     NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','DELETE') THEN
    RAISE EXCEPTION 'Permission baseline failed: correction-writer frame-event permissions are invalid.' USING ERRCODE='P0001';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','UPDATE') OR
     NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','DELETE') THEN
    RAISE EXCEPTION 'Permission baseline failed: correction-writer snapshot-frame permissions are invalid.' USING ERRCODE='P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc f JOIN pg_catalog.pg_namespace n ON n.oid=f.pronamespace
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(f.proacl,pg_catalog.acldefault('f',f.proowner))) acl
    WHERE n.nspname='public' AND f.proname IN (
      'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row',
      'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event','breakdish_delete_match_snapshot_frames'
    ) AND acl.grantee=0 AND acl.privilege_type='EXECUTE'
  ) THEN RAISE EXCEPTION 'Test-only security-definer functions remain executable by PUBLIC.'; END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc f JOIN pg_catalog.pg_namespace n ON n.oid=f.pronamespace
      WHERE n.nspname='public' AND f.proname IN (
        'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row',
        'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event','breakdish_delete_match_snapshot_frames'
      )) <> 6 THEN
    RAISE EXCEPTION 'Match runtime test function registration is incomplete.';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger trigger_row
      JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
      JOIN pg_catalog.pg_class table_row ON table_row.oid=trigger_row.tgrelid
      JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=table_row.relnamespace
      WHERE schema_row.nspname='public' AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled='O'
        AND function_row.proname='breakdish_match_audit_row') <> 9 OR
     (SELECT count(*) FROM pg_catalog.pg_trigger trigger_row
      JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
      JOIN pg_catalog.pg_class table_row ON table_row.oid=trigger_row.tgrelid
      JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=table_row.relnamespace
      WHERE schema_row.nspname='public' AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled='O'
        AND function_row.proname='breakdish_audit_dispute_resolution') <> 1 OR
     (SELECT count(*) FROM pg_catalog.pg_trigger trigger_row
      JOIN pg_catalog.pg_proc function_row ON function_row.oid=trigger_row.tgfoid
      JOIN pg_catalog.pg_class table_row ON table_row.oid=trigger_row.tgrelid
      JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=table_row.relnamespace
      WHERE schema_row.nspname='public' AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled='O'
        AND function_row.proname='breakdish_audit_money_match_row') <> 2 THEN
    RAISE EXCEPTION 'Match audit trigger registration or enablement changed unexpectedly.';
  END IF;
  IF NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_delete_match_frame_players(uuid,smallint,smallint)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_delete_match_frame_event(uuid,smallint)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_delete_match_snapshot_frames(uuid,uuid)','EXECUTE') THEN
    RAISE EXCEPTION 'The runtime role is missing an explicitly scoped correction function grant.';
  END IF;
END
$match_runtime_test_postflight$;
