-- REVIEW-ONLY disposable acceptance candidate. This file is outside
-- api/migrations and must not be applied to production or any normal database.
-- It widens only the frame-event type contract needed to persist the already
-- implemented One-Visit Clearance result. No role, grant, trigger, function,
-- existing frame or migration-ledger row is changed.
--
-- Execution requires a fresh owner authorization for a guarded disposable DB
-- acceptance run. Migration 026 is not created by this candidate.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- Check target and migration identity before taking a table lock. A mismatched
-- target exits before this candidate touches application relations.
DO $one_visit_clearance_target_guard$
DECLARE
  migration_names text[];
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR
     session_user <> 'postgres' OR current_user <> 'postgres' OR
     current_setting('transaction_read_only') <> 'off' THEN
    RAISE EXCEPTION 'One-Visit Clearance candidate rejected an unapproved disposable target or executor.';
  END IF;
  SELECT array_agg(name ORDER BY id) INTO migration_names
    FROM public.breakdish_app_migrations;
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
    RAISE EXCEPTION 'One-Visit Clearance candidate requires the exact ordered migration ledger 001–025.';
  END IF;
END;
$one_visit_clearance_target_guard$;

LOCK TABLE public.match_frame_events IN ACCESS EXCLUSIVE MODE;

DO $one_visit_clearance_preflight$
DECLARE
  migration_names text[];
  event_type_format text;
  event_type_constraint_count integer;
  event_type_constraint_definition text;
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR
     session_user <> 'postgres' OR current_user <> 'postgres' OR
     current_setting('transaction_read_only') <> 'off' THEN
    RAISE EXCEPTION 'One-Visit Clearance candidate rejected an unapproved disposable target or executor.';
  END IF;

  SELECT array_agg(name ORDER BY id) INTO migration_names
    FROM public.breakdish_app_migrations;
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
    RAISE EXCEPTION 'One-Visit Clearance candidate requires the exact ordered migration ledger 001–025.';
  END IF;

  IF to_regclass('public.match_frame_events') IS NULL THEN
    RAISE EXCEPTION 'One-Visit Clearance candidate requires the Migration 007 frame-event table.';
  END IF;
  SELECT pg_catalog.format_type(a.atttypid, a.atttypmod)
    INTO event_type_format
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.match_frame_events'::regclass
     AND a.attname = 'event_type' AND NOT a.attisdropped;
  IF event_type_format <> 'character varying(16)' THEN
    RAISE EXCEPTION 'One-Visit Clearance candidate rejected an unexpected frame-event column definition.';
  END IF;

  SELECT count(*)::integer, max(pg_catalog.pg_get_constraintdef(c.oid, true))
    INTO event_type_constraint_count, event_type_constraint_definition
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.match_frame_events'::regclass
     AND c.conname = 'match_frame_events_event_type_check' AND c.contype = 'c';
  IF event_type_constraint_count <> 1 OR
     event_type_constraint_definition IS NULL OR
     position('dish' IN lower(event_type_constraint_definition)) = 0 OR
     position('counter_dish' IN lower(event_type_constraint_definition)) = 0 OR
     position('one_visit_clearance' IN lower(event_type_constraint_definition)) > 0 OR
     EXISTS (SELECT 1 FROM public.match_frame_events
              WHERE event_type NOT IN ('dish', 'counter_dish')) THEN
    RAISE EXCEPTION 'One-Visit Clearance candidate rejected an unexpected frame-event constraint or row state.';
  END IF;
END;
$one_visit_clearance_preflight$;

-- Migration 012 counts dish and counter_dish with e.event_type. PostgreSQL
-- rejects ALTER TYPE while a rewrite rule reads that column (0A000).
-- Keep the view OID, grants, owner and its two dependent aggregate views.
-- The empty signature is transaction-local and never committed to readers.
DO $check_statistics_dependency$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_depend d
      JOIN pg_catalog.pg_rewrite r ON r.oid=d.objid
      JOIN pg_catalog.pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
     WHERE d.classid='pg_catalog.pg_rewrite'::regclass AND d.refclassid='pg_catalog.pg_class'::regclass
       AND r.ev_class='public.match_player_statistics'::regclass AND r.rulename='_RETURN'
       AND d.refobjid='public.match_frame_events'::regclass AND a.attname='event_type'
  ) THEN RAISE EXCEPTION 'Missing Migration 012 frame statistics dependency.'; END IF;
END;
$check_statistics_dependency$;
CREATE OR REPLACE VIEW public.match_player_statistics AS
  SELECT NULL::text AS user_id, NULL::varchar(24) AS match_type, NULL::boolean AS is_official,
    NULL::integer AS matches_played, NULL::integer AS matches_won, NULL::integer AS matches_lost,
    NULL::bigint AS frames_played, NULL::bigint AS frames_won, NULL::bigint AS frames_lost,
    NULL::bigint AS dishes, NULL::bigint AS counter_dishes, NULL::numeric AS win_percentage
  WHERE false;
ALTER TABLE public.match_frame_events
  DROP CONSTRAINT match_frame_events_event_type_check;
ALTER TABLE public.match_frame_events
  ALTER COLUMN event_type TYPE varchar(32);
ALTER TABLE public.match_frame_events
  ADD CONSTRAINT match_frame_events_event_type_check
  CHECK (event_type IN ('dish', 'counter_dish', 'one_visit_clearance'));

-- Restore the exact Migration 012 projection under the fixed search path.
CREATE OR REPLACE VIEW public.match_player_statistics AS
    WITH frame_totals AS (
      SELECT fp.match_id, fp.user_id,
        count(*) FILTER (WHERE fp.user_id IS NOT NULL AND f.status = 'completed')::integer AS frames_played,
        count(*) FILTER (WHERE fp.user_id IS NOT NULL AND f.status = 'completed' AND f.winner_side = fp.side)::integer AS frames_won,
        count(*) FILTER (WHERE fp.user_id IS NOT NULL AND f.status = 'completed' AND f.winner_side <> fp.side)::integer AS frames_lost,
        count(*) FILTER (WHERE fp.user_id IS NOT NULL AND f.status = 'completed' AND f.winner_side = fp.side AND e.event_type = 'dish')::integer AS dishes,
        count(*) FILTER (WHERE fp.user_id IS NOT NULL AND f.status = 'completed' AND f.winner_side = fp.side AND e.event_type = 'counter_dish')::integer AS counter_dishes
      FROM match_frame_players fp JOIN match_frames f USING (match_id, frame_number)
      LEFT JOIN match_frame_events e ON e.match_id = fp.match_id AND e.frame_number = fp.frame_number AND e.user_id = fp.user_id
      WHERE fp.user_id IS NOT NULL GROUP BY fp.match_id, fp.user_id
    ), player_rows AS (
      SELECT mp.match_id, mp.user_id, mp.side, m.match_type, m.is_official, m.status,
        (m.status = 'completed') AS match_completed,
        CASE WHEN m.status = 'completed' AND coalesce(ft.frames_played, 0) > 0 THEN sb.winner_side = mp.side END AS match_won,
        CASE WHEN m.status = 'completed' AND coalesce(ft.frames_played, 0) > 0 THEN sb.winner_side IS NOT NULL AND sb.winner_side <> mp.side END AS match_lost,
        coalesce(ft.frames_played, 0) AS frames_played, coalesce(ft.frames_won, 0) AS frames_won,
        coalesce(ft.frames_lost, 0) AS frames_lost, coalesce(ft.dishes, 0) AS dishes,
        coalesce(ft.counter_dishes, 0) AS counter_dishes
      FROM match_participants mp JOIN matches m ON m.id = mp.match_id AND m.test_only = false
      JOIN match_scoreboard sb ON sb.match_id = m.id
      LEFT JOIN frame_totals ft ON ft.match_id = mp.match_id AND ft.user_id = mp.user_id
    )
    SELECT user_id, match_type, is_official,
      count(*) FILTER (WHERE match_completed AND frames_played > 0)::integer AS matches_played,
      count(*) FILTER (WHERE match_won)::integer AS matches_won,
      count(*) FILTER (WHERE match_lost)::integer AS matches_lost,
      coalesce(sum(frames_played) FILTER (WHERE match_completed), 0)::bigint AS frames_played,
      coalesce(sum(frames_won) FILTER (WHERE match_completed), 0)::bigint AS frames_won,
      coalesce(sum(frames_lost) FILTER (WHERE match_completed), 0)::bigint AS frames_lost,
      coalesce(sum(dishes) FILTER (WHERE match_completed), 0)::bigint AS dishes,
      coalesce(sum(counter_dishes) FILTER (WHERE match_completed), 0)::bigint AS counter_dishes,
      round(100.0 * count(*) FILTER (WHERE match_won) /
        nullif(count(*) FILTER (WHERE match_completed AND frames_played > 0), 0), 2) AS win_percentage
    FROM player_rows GROUP BY user_id, match_type, is_official;

DO $one_visit_clearance_postcondition$
DECLARE
  event_type_format text;
  event_type_constraint_definition text;
BEGIN
  SELECT pg_catalog.format_type(a.atttypid, a.atttypmod)
    INTO event_type_format
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.match_frame_events'::regclass
     AND a.attname = 'event_type' AND NOT a.attisdropped;
  SELECT pg_catalog.pg_get_constraintdef(c.oid, true)
    INTO event_type_constraint_definition
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.match_frame_events'::regclass
     AND c.conname = 'match_frame_events_event_type_check' AND c.contype = 'c';
  IF event_type_format <> 'character varying(32)' OR
     event_type_constraint_definition IS NULL OR
     position('dish' IN lower(event_type_constraint_definition)) = 0 OR
     position('counter_dish' IN lower(event_type_constraint_definition)) = 0 OR
     position('one_visit_clearance' IN lower(event_type_constraint_definition)) = 0 THEN
    RAISE EXCEPTION 'One-Visit Clearance candidate postcondition failed; the transaction must roll back.';
  END IF;
END;
$one_visit_clearance_postcondition$;

DO $verify_statistics_restored$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_rewrite r ON r.oid=d.objid
      JOIN pg_catalog.pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
     WHERE d.classid='pg_catalog.pg_rewrite'::regclass AND d.refclassid='pg_catalog.pg_class'::regclass
       AND r.ev_class='public.match_player_statistics'::regclass AND r.rulename='_RETURN'
       AND d.refobjid='public.match_frame_events'::regclass AND a.attname='event_type'
  ) THEN RAISE EXCEPTION 'Frame statistics dependency was not restored.'; END IF;
END;
$verify_statistics_restored$;
COMMIT;
