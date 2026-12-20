-- REVIEW-ONLY disposable acceptance candidate. This is deliberately outside
-- api/migrations and is not Migration 026. Do not apply to production or a
-- normal application database. It enables invitation-backed direct
-- Competitive Singles only after the exact Migration 001-025 disposable
-- baseline and test roles have been verified.
--
-- This candidate is intentionally self-rejecting unless run as the isolated
-- postgres executor against breakdish_event_engine_025_test with the exact
-- ordered application migration ledger and expected test roles. It refuses
-- databases containing matches or prior candidate objects. It does not touch
-- services or production systems. In the isolated disposable cluster only, it
-- creates one fixed NOLOGIN function-owner role and candidate objects in public.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $competitive_singles_target_guard$
DECLARE
  migration_names text[];
  tls_active boolean;
  runtime_role pg_catalog.pg_roles%ROWTYPE;
  function_owner pg_catalog.pg_roles%ROWTYPE;
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR
     session_user <> 'postgres' OR current_user <> 'postgres' OR
     current_setting('transaction_read_only') <> 'off' THEN
    RAISE EXCEPTION 'Competitive Singles candidate rejected an unapproved disposable target or executor.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND rolsuper) THEN
    RAISE EXCEPTION 'Competitive Singles candidate requires the disposable PostgreSQL superuser executor.';
  END IF;
  SELECT ssl INTO tls_active FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid();
  IF inet_server_addr() IS NULL OR NOT (
       inet_server_addr() <<= inet '127.0.0.0/8' OR inet_server_addr()=inet '::1'
     ) OR tls_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Competitive Singles candidate requires verified TLS to a loopback-only database listener.';
  END IF;
  IF to_regclass('public.competitive_singles_invitations') IS NOT NULL OR
     to_regclass('public.competitive_singles_invitation_events') IS NOT NULL OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid='public.matches'::regclass
                AND attname='competitive_singles_invitation_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'Competitive Singles candidate found a pre-existing candidate object.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.matches) THEN
    RAISE EXCEPTION 'Competitive Singles candidate requires a fresh disposable match store.';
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
    RAISE EXCEPTION 'Competitive Singles candidate requires the exact ordered Migration 001–025 ledger.';
  END IF;
  SELECT * INTO runtime_role FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test';
  SELECT * INTO function_owner FROM pg_catalog.pg_roles WHERE rolname='breakdish_guest_match_fn_owner';
  IF runtime_role.rolname IS NULL OR runtime_role.rolsuper OR runtime_role.rolcreatedb OR
     runtime_role.rolcreaterole OR runtime_role.rolbypassrls OR NOT runtime_role.rolcanlogin OR
     function_owner.rolname IS NULL OR function_owner.rolcanlogin OR function_owner.rolsuper OR
     function_owner.rolcreatedb OR function_owner.rolcreaterole OR function_owner.rolinherit OR
     function_owner.rolreplication OR function_owner.rolbypassrls OR
     pg_catalog.has_schema_privilege(function_owner.oid,'public','CREATE') OR
     NOT pg_catalog.has_schema_privilege(function_owner.oid,'public','USAGE') THEN
    RAISE EXCEPTION 'Competitive Singles candidate requires the isolated Migration 019 function-owner role with its verified restricted attributes.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=function_owner.oid) THEN
    RAISE EXCEPTION 'Competitive Singles candidate rejected inherited privileges on its private function owner role.';
  END IF;
  -- The required disposable executor is a superuser, and PostgreSQL grants
  -- superusers implicit SET ROLE ability for every role. Check an explicit
  -- membership edge for that executor instead of treating implicit authority
  -- as an unexpected grant; non-superuser memberships are checked below.
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_auth_members membership
       JOIN pg_catalog.pg_roles executor_role ON executor_role.oid=membership.member
       WHERE membership.roleid=function_owner.oid AND executor_role.rolname=current_user
     ) OR
     pg_catalog.pg_has_role(runtime_role.oid,function_owner.oid,'MEMBER') OR
     EXISTS (
       SELECT 1 FROM pg_catalog.pg_roles candidate
        WHERE NOT candidate.rolsuper AND candidate.rolname<>current_user AND candidate.oid<>function_owner.oid
          AND (pg_catalog.pg_has_role(candidate.oid,function_owner.oid,'SET') OR
               pg_catalog.pg_has_role(candidate.oid,function_owner.oid,'USAGE') OR
               (pg_catalog.pg_has_role(candidate.oid,function_owner.oid,'MEMBER WITH ADMIN OPTION')
                AND NOT (candidate.rolname='breakdish_profile_migration_test' AND candidate.rolcreaterole
                  AND candidate.rolcanlogin AND NOT candidate.rolinherit AND NOT candidate.rolcreatedb
                  AND NOT candidate.rolbypassrls AND NOT candidate.rolreplication AND EXISTS (
                    SELECT 1 FROM pg_catalog.pg_auth_members grant_row
                     WHERE grant_row.member=candidate.oid AND grant_row.roleid=function_owner.oid
                       AND grant_row.admin_option AND NOT grant_row.set_option AND NOT grant_row.inherit_option))))
     ) THEN
    RAISE EXCEPTION 'Competitive Singles candidate rejected unexpected authority over the Migration 019 function-owner role.';
  END IF;
  -- Migration 019 retains its two read/audit functions. Only the guard needing
  -- a row lock moves to the isolated owner installed by the correction.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_roles lock_owner
       JOIN pg_catalog.pg_proc guard ON guard.proowner=lock_owner.oid
        WHERE lock_owner.rolname='breakdish_guest_lock_owner_test'
          AND guard.oid='public.breakdish_guard_guest_participant()'::regprocedure
          AND guard.prosecdef AND guard.proconfig=ARRAY['search_path=pg_catalog, public, pg_temp']
          AND NOT (lock_owner.rolcanlogin OR lock_owner.rolsuper OR lock_owner.rolinherit OR
                   lock_owner.rolcreatedb OR lock_owner.rolcreaterole OR lock_owner.rolbypassrls OR lock_owner.rolreplication)
          AND (SELECT count(*) FROM pg_catalog.pg_proc WHERE proowner=lock_owner.oid)=1
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=lock_owner.oid OR roleid=lock_owner.oid)
          AND NOT pg_catalog.has_table_privilege(lock_owner.oid,'public.matches','UPDATE')
          AND pg_catalog.has_column_privilege(lock_owner.oid,'public.matches','id','UPDATE')
     ) OR (SELECT count(*) FROM pg_catalog.pg_proc function_row
       JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
      WHERE schema_row.nspname='public' AND function_row.proowner=function_owner.oid
        AND function_row.proname IN ('breakdish_audit_guest_participant','breakdish_verify_guest_match_identity'))<>2 OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_proc function_row
       JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=function_row.pronamespace
      WHERE function_row.proowner=function_owner.oid AND
        (schema_row.nspname<>'public' OR function_row.proname NOT IN (
          'breakdish_audit_guest_participant','breakdish_verify_guest_match_identity'))) THEN
    RAISE EXCEPTION 'Competitive Singles candidate requires the exact Migration 019 protected-function ownership baseline.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation.relnamespace
    WHERE schema_row.nspname='public'
      AND relation.relname = ANY (ARRAY[
        'matches','match_participants','match_format_snapshots','match_format_snapshot_frames',
        'competitive_singles_invitations','competitive_singles_invitation_events'
      ]::text[])
      AND relation.relowner IN (runtime_role.oid,function_owner.oid)
  ) THEN
    RAISE EXCEPTION 'Competitive Singles candidate rejected a runtime or function-owner role that owns protected match data.';
  END IF;
  IF EXISTS (
    WITH RECURSIVE inherited(roleid) AS (
      SELECT roleid FROM pg_catalog.pg_auth_members WHERE member=runtime_role.oid
      UNION
      SELECT membership.roleid FROM pg_catalog.pg_auth_members membership
      JOIN inherited prior_role ON membership.member=prior_role.roleid
    )
    SELECT 1 FROM inherited JOIN pg_catalog.pg_roles elevated ON elevated.oid=inherited.roleid
     WHERE elevated.rolsuper OR elevated.rolcreatedb OR elevated.rolcreaterole OR elevated.rolbypassrls
  ) THEN
    RAISE EXCEPTION 'Competitive Singles candidate rejected an elevated runtime-role membership.';
  END IF;
  IF EXISTS (
    WITH RECURSIVE inherited(roleid) AS (
      SELECT roleid FROM pg_catalog.pg_auth_members WHERE member=runtime_role.oid
      UNION
      SELECT membership.roleid FROM pg_catalog.pg_auth_members membership
      JOIN inherited prior_role ON membership.member=prior_role.roleid
    )
    SELECT 1 FROM inherited WHERE roleid=function_owner.oid
  ) THEN
    RAISE EXCEPTION 'Competitive Singles candidate rejected runtime membership in its private function owner role.';
  END IF;
END;
$competitive_singles_target_guard$;

LOCK TABLE public.matches IN ACCESS EXCLUSIVE MODE;

-- Migration 016 limits the API to five Practice insert columns. Both defaults
-- must use the same instant to respect the exact 24-hour upper bound.
ALTER TABLE public.practice_invitations
  ALTER COLUMN created_at SET DEFAULT pg_catalog.statement_timestamp(),
  ALTER COLUMN expires_at SET DEFAULT (pg_catalog.statement_timestamp() + interval '24 hours');

CREATE TABLE public.competitive_singles_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  opponent_user_id text REFERENCES public."user"(id) ON DELETE RESTRICT,
  token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest)=32),
  status varchar(32) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted_pending_creator','declined','cancelled','expired','consumed')),
  format_name varchar(120) NOT NULL CHECK (length(trim(format_name)) BETWEEN 1 AND 120),
  race_to smallint NOT NULL CHECK (race_to BETWEEN 1 AND 250),
  frames jsonb NOT NULL CHECK (jsonb_typeof(frames)='array' AND jsonb_array_length(frames) BETWEEN 1 AND 499),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '24 hours'),
  accepted_at timestamptz,
  declined_at timestamptz,
  cancelled_at timestamptz,
  expired_at timestamptz,
  consumed_at timestamptz,
  match_id uuid UNIQUE REFERENCES public.matches(id) ON DELETE RESTRICT,
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '24 hours'),
  CHECK (jsonb_array_length(frames)=(2*race_to-1)),
  CHECK (opponent_user_id IS NULL OR opponent_user_id<>creator_user_id),
  CHECK (
    (status='pending' AND opponent_user_id IS NULL AND accepted_at IS NULL AND declined_at IS NULL
      AND cancelled_at IS NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
    OR (status='accepted_pending_creator' AND opponent_user_id IS NOT NULL AND accepted_at IS NOT NULL
      AND declined_at IS NULL AND cancelled_at IS NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
    OR (status='declined' AND opponent_user_id IS NOT NULL AND accepted_at IS NULL AND declined_at IS NOT NULL
      AND cancelled_at IS NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
    OR (status='cancelled' AND cancelled_at IS NOT NULL AND expired_at IS NULL AND consumed_at IS NULL AND match_id IS NULL)
    OR (status='expired' AND expired_at IS NOT NULL AND consumed_at IS NULL AND match_id IS NULL)
    OR (status='consumed' AND opponent_user_id IS NOT NULL AND accepted_at IS NOT NULL
      AND consumed_at IS NOT NULL AND match_id IS NOT NULL)
  )
);
CREATE INDEX competitive_singles_invitations_creator_recent
  ON public.competitive_singles_invitations(creator_user_id,created_at DESC);
CREATE INDEX competitive_singles_invitations_opponent_recent
  ON public.competitive_singles_invitations(opponent_user_id,created_at DESC)
  WHERE opponent_user_id IS NOT NULL;

ALTER TABLE public.matches
  ADD COLUMN competitive_singles_invitation_id uuid UNIQUE
    REFERENCES public.competitive_singles_invitations(id) ON DELETE RESTRICT;
ALTER TABLE public.matches DROP CONSTRAINT matches_match_type_check;
ALTER TABLE public.matches ADD CONSTRAINT matches_match_type_check
  CHECK (match_type IN ('team_league','singles_league','doubles_league','tournament_flyer',
    'money_match','practice','casual_singles','competitive_singles'));
ALTER TABLE public.matches DROP CONSTRAINT matches_casual_category_scope_check;
ALTER TABLE public.matches ADD CONSTRAINT matches_casual_category_scope_check CHECK (
  (match_type='team_league' AND league_id IS NOT NULL AND season_id IS NOT NULL
    AND home_team_id IS NOT NULL AND away_team_id IS NOT NULL AND tournament_event_id IS NULL)
  OR (match_type IN ('singles_league','doubles_league') AND league_id IS NOT NULL AND season_id IS NOT NULL
    AND home_team_id IS NULL AND away_team_id IS NULL AND tournament_event_id IS NULL)
  OR (match_type='tournament_flyer' AND tournament_event_id IS NOT NULL AND league_id IS NULL
    AND season_id IS NULL AND division_id IS NULL AND home_team_id IS NULL AND away_team_id IS NULL)
  OR (match_type IN ('money_match','practice','casual_singles','competitive_singles')
    AND league_id IS NULL AND season_id IS NULL AND division_id IS NULL AND tournament_event_id IS NULL
    AND home_team_id IS NULL AND away_team_id IS NULL)
);
ALTER TABLE public.matches ADD CONSTRAINT matches_competitive_singles_invitation_scope CHECK (
  (match_type='competitive_singles' AND competitive_singles_invitation_id IS NOT NULL
    AND test_only=false AND confirmation_mode='both_sides')
  OR (match_type<>'competitive_singles' AND competitive_singles_invitation_id IS NULL)
);

CREATE TABLE public.competitive_singles_invitation_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invitation_id uuid NOT NULL REFERENCES public.competitive_singles_invitations(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
  event_type varchar(32) NOT NULL CHECK (event_type IN
    ('issued','accepted','declined','cancelled','expired','confirmed_and_created')),
  previous_status varchar(32),
  new_status varchar(32) NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(invitation_id,new_status)
);
CREATE INDEX competitive_singles_invitation_events_timeline
  ON public.competitive_singles_invitation_events(invitation_id,occurred_at,id);

CREATE FUNCTION public.breakdish_competitive_singles_audit_append_only() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  RAISE EXCEPTION 'Competitive Singles invitation audit history is append-only.' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER competitive_singles_invitation_events_append_only
  BEFORE UPDATE OR DELETE ON public.competitive_singles_invitation_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_competitive_singles_audit_append_only();
CREATE TRIGGER competitive_singles_invitation_events_no_truncate
  BEFORE TRUNCATE ON public.competitive_singles_invitation_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_competitive_singles_audit_append_only();

CREATE FUNCTION public.breakdish_guard_competitive_singles_invitation() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text := nullif(current_setting('breakdish.actor_user_id',true),'');
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Competitive Singles invitation history cannot be deleted.' USING ERRCODE='55000';
  END IF;
  IF actor_id IS NULL THEN
    RAISE EXCEPTION 'Competitive Singles invitation changes require an authenticated actor.'
      USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_actor_required';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.creator_user_id IS DISTINCT FROM actor_id OR NEW.status<>'pending' OR
       NEW.opponent_user_id IS NOT NULL OR NEW.match_id IS NOT NULL THEN
      RAISE EXCEPTION 'A challenge must be issued by its authenticated creator.'
        USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_creator_required';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(NEW.frames) WITH ORDINALITY frame_row(value,ordinality)
       WHERE jsonb_typeof(frame_row.value)<>'object' OR
         CASE WHEN frame_row.value->>'frameNumber' ~ '^[1-9][0-9]*$'
           THEN (frame_row.value->>'frameNumber')::integer<>frame_row.ordinality
           ELSE true END OR
         frame_row.value->>'type'<>'singles'
    ) THEN
      RAISE EXCEPTION 'Competitive Singles invitations require a contiguous persisted Singles frame format.'
        USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_frame_format';
    END IF;
    NEW.updated_at:=NEW.created_at;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id,NEW.creator_user_id,NEW.token_digest,NEW.format_name,NEW.race_to,NEW.frames,NEW.created_at,NEW.expires_at)
       IS DISTINCT FROM
     ROW(OLD.id,OLD.creator_user_id,OLD.token_digest,OLD.format_name,OLD.race_to,OLD.frames,OLD.created_at,OLD.expires_at) THEN
    RAISE EXCEPTION 'Challenge identity, token and agreed format are immutable.' USING ERRCODE='55000';
  END IF;
  IF NEW.opponent_user_id IS DISTINCT FROM OLD.opponent_user_id AND NOT
     (OLD.status='pending' AND NEW.status IN ('accepted_pending_creator','declined')
       AND NEW.opponent_user_id IS NOT NULL AND actor_id=NEW.opponent_user_id) THEN
    RAISE EXCEPTION 'Only the invited player can set their identity by responding.'
      USING ERRCODE='55000',CONSTRAINT='competitive_singles_invitation_opponent_immutable';
  END IF;
  IF NEW.status=OLD.status THEN
    RAISE EXCEPTION 'Challenges can only change through a valid lifecycle transition.'
      USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_transition';
  END IF;
  IF OLD.status='pending' AND NEW.status IN ('accepted_pending_creator','declined') THEN
    IF actor_id IS NULL OR NEW.opponent_user_id IS DISTINCT FROM actor_id OR actor_id=OLD.creator_user_id THEN
      RAISE EXCEPTION 'Only the invited registered player can accept or decline this challenge.'
        USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_response_actor';
    END IF;
    IF NEW.status='accepted_pending_creator' THEN
      NEW.accepted_at:=clock_timestamp();
      NEW.declined_at:=NULL;
    ELSE
      NEW.declined_at:=clock_timestamp();
      NEW.accepted_at:=NULL;
    END IF;
  ELSIF OLD.status IN ('pending','accepted_pending_creator') AND NEW.status='cancelled' THEN
    IF actor_id IS DISTINCT FROM OLD.creator_user_id THEN
      RAISE EXCEPTION 'Only the challenge creator can cancel an outstanding challenge.'
        USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_cancel_actor';
    END IF;
    NEW.cancelled_at:=clock_timestamp();
  ELSIF OLD.status IN ('pending','accepted_pending_creator') AND NEW.status='expired' THEN
    IF OLD.expires_at>clock_timestamp() OR
       (actor_id IS DISTINCT FROM OLD.creator_user_id AND actor_id IS DISTINCT FROM OLD.opponent_user_id) THEN
      RAISE EXCEPTION 'Only a participant can expire a challenge after its database expiry time.'
        USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_expiry_actor';
    END IF;
    NEW.expired_at:=clock_timestamp();
  ELSIF OLD.status='accepted_pending_creator' AND NEW.status='consumed' THEN
    IF actor_id IS DISTINCT FROM OLD.creator_user_id OR NEW.match_id IS NULL OR
       NEW.opponent_user_id IS NULL OR EXISTS (
         SELECT 1 FROM public.matches m WHERE m.id=NEW.match_id
           AND m.match_type='competitive_singles'
           AND m.competitive_singles_invitation_id=NEW.id
           AND m.created_by=OLD.creator_user_id
       ) IS NOT TRUE THEN
      RAISE EXCEPTION 'Only the creator can consume an accepted challenge for its linked match.'
        USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_consume_actor';
    END IF;
    NEW.consumed_at:=clock_timestamp();
  ELSE
    RAISE EXCEPTION 'Invalid Competitive Singles challenge state transition.'
      USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_transition';
  END IF;
  NEW.updated_at:=clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER competitive_singles_invitations_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.competitive_singles_invitations
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_guard_competitive_singles_invitation();

CREATE FUNCTION public.breakdish_record_competitive_singles_invitation_event() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text := nullif(current_setting('breakdish.actor_user_id',true),'');
  previous_state text := CASE WHEN TG_OP='INSERT' THEN NULL ELSE OLD.status END;
  action_name text;
BEGIN
  action_name:=CASE NEW.status
    WHEN 'pending' THEN 'issued'
    WHEN 'accepted_pending_creator' THEN 'accepted'
    WHEN 'declined' THEN 'declined'
    WHEN 'cancelled' THEN 'cancelled'
    WHEN 'expired' THEN 'expired'
    WHEN 'consumed' THEN 'confirmed_and_created'
  END;
  IF action_name IS NULL OR actor_id IS NULL OR
     (NEW.status='pending' AND actor_id IS DISTINCT FROM NEW.creator_user_id) OR
     (NEW.status IN ('accepted_pending_creator','declined') AND actor_id IS DISTINCT FROM NEW.opponent_user_id) OR
     (NEW.status IN ('cancelled','consumed') AND actor_id IS DISTINCT FROM NEW.creator_user_id) OR
     (NEW.status='expired' AND actor_id IS DISTINCT FROM OLD.creator_user_id AND actor_id IS DISTINCT FROM OLD.opponent_user_id) THEN
    RAISE EXCEPTION 'Competitive Singles invitation audit actor does not match its lifecycle action.'
      USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_audit_actor';
  END IF;
  INSERT INTO public.competitive_singles_invitation_events
    (invitation_id,actor_user_id,event_type,previous_status,new_status)
  VALUES(NEW.id,actor_id,action_name,previous_state,NEW.status);
  RETURN NEW;
END;
$$;
CREATE TRIGGER competitive_singles_invitations_record_audit
  AFTER INSERT OR UPDATE ON public.competitive_singles_invitations
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_record_competitive_singles_invitation_event();

CREATE FUNCTION public.breakdish_guard_competitive_singles_match_invitation() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  actor_id text := nullif(current_setting('breakdish.actor_user_id',true),'');
  invite record;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.competitive_singles_invitation_id IS DISTINCT FROM OLD.competitive_singles_invitation_id THEN
      RAISE EXCEPTION 'Competitive Singles invitation linkage is immutable.'
        USING ERRCODE='55000',CONSTRAINT='match_competitive_singles_invitation_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.match_type<>'competitive_singles' THEN
    IF NEW.competitive_singles_invitation_id IS NOT NULL THEN
      RAISE EXCEPTION 'Only a Competitive Singles match may consume that invitation.'
        USING ERRCODE='23514',CONSTRAINT='match_competitive_singles_invitation_scope';
    END IF;
    RETURN NEW;
  END IF;
  IF actor_id IS NULL OR NEW.created_by IS DISTINCT FROM actor_id OR NEW.test_only OR
     NEW.competitive_singles_invitation_id IS NULL OR NEW.practice_invitation_id IS NOT NULL OR
     NEW.confirmation_mode<>'both_sides' THEN
    RAISE EXCEPTION 'A Competitive Singles match requires its authenticated, accepted player challenge.'
      USING ERRCODE='23514',CONSTRAINT='match_competitive_singles_invitation_required';
  END IF;
  -- The restricted creator session already holds the status-update privilege
  -- needed for this lock. The audit owner must never receive invitation UPDATE.
  SELECT creator_user_id,opponent_user_id,status,expires_at INTO invite FROM public.competitive_singles_invitations
   WHERE id=NEW.competitive_singles_invitation_id FOR UPDATE;
  IF NOT FOUND OR invite.creator_user_id IS DISTINCT FROM actor_id OR
     invite.status<>'accepted_pending_creator' OR invite.expires_at<=clock_timestamp() OR
     invite.opponent_user_id IS NULL OR invite.opponent_user_id=actor_id THEN
    RAISE EXCEPTION 'The Competitive Singles challenge is not valid for match creation.'
      USING ERRCODE='23514',CONSTRAINT='match_competitive_singles_invitation_invalid';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER matches_competitive_singles_invitation_guard
  BEFORE INSERT OR UPDATE OF competitive_singles_invitation_id ON public.matches
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_guard_competitive_singles_match_invitation();

CREATE FUNCTION public.breakdish_verify_competitive_singles_match_invitation() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  invite record;
  invite_found boolean;
  participant_count integer;
  snapshot record;
  snapshot_found boolean;
  snapshot_frame_count integer;
BEGIN
  IF NEW.match_type<>'competitive_singles' THEN RETURN NULL; END IF;
  SELECT creator_user_id,opponent_user_id,race_to,format_name,frames INTO invite FROM public.competitive_singles_invitations
   WHERE id=NEW.competitive_singles_invitation_id AND status='consumed' AND match_id=NEW.id;
  invite_found:=FOUND;
  SELECT count(*)::integer INTO participant_count FROM public.match_participants WHERE match_id=NEW.id;
  SELECT race_to,name INTO snapshot FROM public.match_format_snapshots WHERE match_id=NEW.id;
  snapshot_found:=FOUND;
  SELECT count(*)::integer INTO snapshot_frame_count
    FROM public.match_format_snapshot_frames frame_row
    JOIN public.match_format_snapshots snapshot_row ON snapshot_row.id=frame_row.snapshot_id
   WHERE snapshot_row.match_id=NEW.id;
  IF NOT invite_found OR NOT snapshot_found THEN
    RAISE EXCEPTION 'A Competitive Singles match must contain its accepted invitation and persisted format snapshot.'
      USING ERRCODE='23514',CONSTRAINT='match_competitive_singles_invitation_participants';
  END IF;
  IF invite.creator_user_id IS DISTINCT FROM NEW.created_by OR
     participant_count<>2 OR
     NOT EXISTS (SELECT 1 FROM public.match_participants WHERE match_id=NEW.id AND user_id=invite.creator_user_id AND side=1) OR
     NOT EXISTS (SELECT 1 FROM public.match_participants WHERE match_id=NEW.id AND user_id=invite.opponent_user_id AND side=2) OR
      invite.opponent_user_id=invite.creator_user_id OR
     snapshot.race_to IS DISTINCT FROM invite.race_to OR snapshot.name IS DISTINCT FROM invite.format_name OR
     snapshot_frame_count<>jsonb_array_length(invite.frames) OR EXISTS (
       SELECT 1
         FROM jsonb_array_elements(invite.frames) WITH ORDINALITY expected_frame(value,ordinality)
         FULL JOIN (
           SELECT frame_row.frame_number,frame_row.frame_type
             FROM public.match_format_snapshot_frames frame_row
             JOIN public.match_format_snapshots snapshot_row ON snapshot_row.id=frame_row.snapshot_id
            WHERE snapshot_row.match_id=NEW.id
         ) actual_frame ON actual_frame.frame_number=expected_frame.ordinality
        WHERE actual_frame.frame_number IS NULL OR
          (expected_frame.value->>'frameNumber')::integer IS DISTINCT FROM actual_frame.frame_number OR
          expected_frame.value->>'type' IS DISTINCT FROM actual_frame.frame_type
     ) THEN
    RAISE EXCEPTION 'A Competitive Singles match must contain exactly its two consenting invitation participants.'
      USING ERRCODE='23514',CONSTRAINT='match_competitive_singles_invitation_participants';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER matches_competitive_singles_invitation_consistency
  AFTER INSERT ON public.matches DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_verify_competitive_singles_match_invitation();

CREATE FUNCTION public.breakdish_verify_competitive_singles_invitation_audit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  expected_action text;
  actor_id text := nullif(current_setting('breakdish.actor_user_id',true),'');
BEGIN
  expected_action:=CASE NEW.status
    WHEN 'pending' THEN 'issued'
    WHEN 'accepted_pending_creator' THEN 'accepted'
    WHEN 'declined' THEN 'declined'
    WHEN 'cancelled' THEN 'cancelled'
    WHEN 'expired' THEN 'expired'
    WHEN 'consumed' THEN 'confirmed_and_created'
  END;
  IF expected_action IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.competitive_singles_invitation_events
     WHERE invitation_id=NEW.id AND new_status=NEW.status
       AND event_type=expected_action AND actor_user_id=actor_id
  ) THEN
    RAISE EXCEPTION 'Every Competitive Singles invitation transition requires its append-only audit event.'
      USING ERRCODE='23514',CONSTRAINT='competitive_singles_invitation_audit_required';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER competitive_singles_invitations_transition_audited
  AFTER INSERT OR UPDATE ON public.competitive_singles_invitations DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_verify_competitive_singles_invitation_audit();

REVOKE ALL ON public.competitive_singles_invitations, public.competitive_singles_invitation_events FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.competitive_singles_invitation_events_id_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_competitive_singles_audit_append_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_guard_competitive_singles_invitation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_record_competitive_singles_invitation_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_guard_competitive_singles_match_invitation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_verify_competitive_singles_match_invitation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.breakdish_verify_competitive_singles_invitation_audit() FROM PUBLIC;

ALTER FUNCTION public.breakdish_guard_competitive_singles_invitation() OWNER TO breakdish_guest_match_fn_owner;
ALTER FUNCTION public.breakdish_record_competitive_singles_invitation_event() OWNER TO breakdish_guest_match_fn_owner;
ALTER FUNCTION public.breakdish_guard_competitive_singles_match_invitation() OWNER TO breakdish_guest_match_fn_owner;
ALTER FUNCTION public.breakdish_verify_competitive_singles_match_invitation() OWNER TO breakdish_guest_match_fn_owner;
ALTER FUNCTION public.breakdish_verify_competitive_singles_invitation_audit() OWNER TO breakdish_guest_match_fn_owner;

GRANT SELECT (id,creator_user_id,opponent_user_id,status,format_name,race_to,frames,expires_at,match_id)
  ON public.competitive_singles_invitations TO breakdish_guest_match_fn_owner;
GRANT SELECT (invitation_id,actor_user_id,event_type,new_status)
  ON public.competitive_singles_invitation_events TO breakdish_guest_match_fn_owner;
GRANT INSERT (invitation_id,actor_user_id,event_type,previous_status,new_status)
  ON public.competitive_singles_invitation_events TO breakdish_guest_match_fn_owner;
GRANT USAGE,SELECT ON SEQUENCE public.competitive_singles_invitation_events_id_seq TO breakdish_guest_match_fn_owner;
GRANT SELECT (id,match_type,competitive_singles_invitation_id,created_by)
  ON public.matches TO breakdish_guest_match_fn_owner;
GRANT SELECT (match_id,user_id,side) ON public.match_participants TO breakdish_guest_match_fn_owner;
GRANT SELECT (id,match_id,race_to,name) ON public.match_format_snapshots TO breakdish_guest_match_fn_owner;
GRANT SELECT (snapshot_id,frame_number,frame_type) ON public.match_format_snapshot_frames TO breakdish_guest_match_fn_owner;
GRANT USAGE ON SCHEMA public TO breakdish_guest_match_fn_owner;

GRANT SELECT (id,creator_user_id,opponent_user_id,token_digest,status,format_name,race_to,frames,
  created_at,updated_at,expires_at,accepted_at,declined_at,cancelled_at,expired_at,consumed_at,match_id)
  ON public.competitive_singles_invitations TO breakdish_api_runtime_test;
GRANT INSERT (creator_user_id,token_digest,format_name,race_to,frames,created_at,expires_at)
  ON public.competitive_singles_invitations TO breakdish_api_runtime_test;
GRANT UPDATE (opponent_user_id,status,match_id)
  ON public.competitive_singles_invitations TO breakdish_api_runtime_test;
GRANT INSERT (competitive_singles_invitation_id) ON public.matches TO breakdish_api_runtime_test;

DO $competitive_singles_privilege_postflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('id','SELECT'),('creator_user_id','SELECT'),('opponent_user_id','SELECT'),('token_digest','SELECT'),
      ('status','SELECT'),('format_name','SELECT'),('race_to','SELECT'),('frames','SELECT'),
      ('created_at','SELECT'),('updated_at','SELECT'),('expires_at','SELECT'),('accepted_at','SELECT'),
      ('declined_at','SELECT'),('cancelled_at','SELECT'),('expired_at','SELECT'),('consumed_at','SELECT'),('match_id','SELECT'),
      ('creator_user_id','INSERT'),('token_digest','INSERT'),('format_name','INSERT'),('race_to','INSERT'),
      ('frames','INSERT'),('created_at','INSERT'),('expires_at','INSERT'),
      ('opponent_user_id','UPDATE'),('status','UPDATE'),('match_id','UPDATE')
    ) AS required(column_name,privilege_name)
    WHERE NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitations',column_name,privilege_name)
  ) OR EXISTS (
    SELECT 1 FROM (VALUES
      ('public.competitive_singles_invitations','id','SELECT'),
      ('public.competitive_singles_invitations','creator_user_id','SELECT'),
      ('public.competitive_singles_invitations','opponent_user_id','SELECT'),
      ('public.competitive_singles_invitations','status','SELECT'),
      ('public.competitive_singles_invitations','format_name','SELECT'),
      ('public.competitive_singles_invitations','race_to','SELECT'),
      ('public.competitive_singles_invitations','frames','SELECT'),
      ('public.competitive_singles_invitations','expires_at','SELECT'),
      ('public.competitive_singles_invitations','match_id','SELECT'),
      ('public.competitive_singles_invitation_events','invitation_id','SELECT'),
      ('public.competitive_singles_invitation_events','actor_user_id','SELECT'),
      ('public.competitive_singles_invitation_events','event_type','SELECT'),
      ('public.competitive_singles_invitation_events','new_status','SELECT'),
      ('public.competitive_singles_invitation_events','invitation_id','INSERT'),
      ('public.competitive_singles_invitation_events','actor_user_id','INSERT'),
      ('public.competitive_singles_invitation_events','event_type','INSERT'),
      ('public.competitive_singles_invitation_events','previous_status','INSERT'),
      ('public.competitive_singles_invitation_events','new_status','INSERT'),
      ('public.matches','id','SELECT'),('public.matches','match_type','SELECT'),
      ('public.matches','competitive_singles_invitation_id','SELECT'),('public.matches','created_by','SELECT'),
      ('public.match_participants','match_id','SELECT'),('public.match_participants','user_id','SELECT'),
      ('public.match_participants','side','SELECT'),
      ('public.match_format_snapshots','id','SELECT'),('public.match_format_snapshots','match_id','SELECT'),
      ('public.match_format_snapshots','race_to','SELECT'),('public.match_format_snapshots','name','SELECT'),
      ('public.match_format_snapshot_frames','snapshot_id','SELECT'),
      ('public.match_format_snapshot_frames','frame_number','SELECT'),
      ('public.match_format_snapshot_frames','frame_type','SELECT')
    ) AS required(relation_name,column_name,privilege_name)
    WHERE NOT pg_catalog.has_column_privilege('breakdish_guest_match_fn_owner',
      relation_name,column_name,privilege_name)
  ) OR NOT pg_catalog.has_schema_privilege('breakdish_guest_match_fn_owner','public','USAGE') OR
     NOT pg_catalog.has_sequence_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitation_events_id_seq','USAGE') OR
     NOT pg_catalog.has_sequence_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitation_events_id_seq','SELECT')
    OR pg_catalog.has_column_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitations','status','INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitations','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitations','TRUNCATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events','SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events','TRUNCATE') OR
     pg_catalog.has_sequence_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events_id_seq','USAGE') OR
     pg_catalog.has_sequence_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events_id_seq','SELECT') OR
     pg_catalog.has_sequence_privilege('breakdish_api_runtime_test',
      'public.competitive_singles_invitation_events_id_seq','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitations','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitations','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitations','DELETE') OR
     pg_catalog.has_any_column_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitation_events','UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitation_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_guest_match_fn_owner',
      'public.competitive_singles_invitation_events','TRUNCATE') OR
     EXISTS (
       SELECT 1 FROM pg_catalog.pg_class relation
       JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation.relnamespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(
         relation.relacl,pg_catalog.acldefault(CASE WHEN relation.relkind='S' THEN 'S'::"char" ELSE 'r'::"char" END,relation.relowner))) grant_row
       WHERE schema_row.nspname='public'
         AND relation.relname IN ('competitive_singles_invitations','competitive_singles_invitation_events','competitive_singles_invitation_events_id_seq')
         AND grant_row.grantee=0
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute attribute
       JOIN pg_catalog.pg_class relation ON relation.oid=attribute.attrelid
       JOIN pg_catalog.pg_namespace schema_row ON schema_row.oid=relation.relnamespace
       CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) grant_row
       WHERE schema_row.nspname='public'
         AND relation.relname IN ('competitive_singles_invitations','competitive_singles_invitation_events')
         AND attribute.attnum>0 AND NOT attribute.attisdropped AND attribute.attacl IS NOT NULL
         AND grant_row.grantee=0
     ) THEN
    RAISE EXCEPTION 'Competitive Singles candidate failed its effective privilege postflight.';
  END IF;
END;
$competitive_singles_privilege_postflight$;

COMMIT;
