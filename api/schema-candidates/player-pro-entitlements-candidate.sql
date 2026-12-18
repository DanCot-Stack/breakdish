-- REVIEW CANDIDATE ONLY. This file is outside api/migrations and is not applied
-- by the migration runner. Do not execute against any database until the owner
-- approves an isolated disposable test run and the runtime-role grant target is verified.
-- No billing, payment confirmation, purchase activation, or production grant is implemented.

DO $player_pro_candidate_preflight$
DECLARE migration_names text[];
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR
     session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Player Pro candidate is restricted to the exact isolated DB-01–04 acceptance database.';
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
    RAISE EXCEPTION 'Player Pro candidate requires the exact ordered migration ledger 001–025.';
  END IF;
  IF to_regclass('public.player_membership_entitlement_grants') IS NOT NULL OR
     to_regclass('public.player_membership_entitlement_revocations') IS NOT NULL OR
     to_regclass('public.player_flyer_allowance_events') IS NOT NULL OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_player_pro_writer') THEN
    RAISE EXCEPTION 'Player Pro candidate objects or writer role already exist; candidate application is one-shot.';
  END IF;
END;
$player_pro_candidate_preflight$;

CREATE TABLE public.player_membership_entitlement_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public."user" (id) ON DELETE RESTRICT,
  product_key varchar(40) NOT NULL CHECK (product_key = 'player_pro'),
  source varchar(24) NOT NULL CHECK (source IN ('purchase', 'complimentary', 'promotion', 'owner_grant', 'test')),
  environment_scope varchar(16) NOT NULL CHECK (environment_scope IN ('production', 'test')),
  duration_months smallint NOT NULL,
  starts_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  granted_by text NOT NULL REFERENCES public."user" (id) ON DELETE RESTRICT,
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) > 0),
  source_reference varchar(160),
  idempotency_key varchar(160) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT player_pro_grant_time_order CHECK (expires_at > starts_at),
  -- Keep the persisted date window authoritative to the purchased or awarded
  -- calendar-month term, using the same UTC month-end clamp as the writer.
  CONSTRAINT player_pro_grant_duration_matches_dates CHECK (
    expires_at = ((starts_at AT TIME ZONE 'UTC') + (duration_months * INTERVAL '1 month')) AT TIME ZONE 'UTC'
  ),
  -- Approved purchase terms are one calendar month or one year. Complimentary,
  -- promotion, owner-grant and synthetic test awards retain their approved
  -- 3/6/12/18-month terms. No purchase writer or payment activation is added.
  CONSTRAINT player_pro_grant_duration_by_source CHECK (
    (source = 'purchase' AND duration_months IN (1, 12)) OR
    (source IN ('complimentary', 'promotion', 'owner_grant', 'test') AND duration_months IN (3, 6, 12, 18))
  ),
  CONSTRAINT player_pro_test_scope CHECK ((source = 'test') = (environment_scope = 'test')),
  CONSTRAINT player_pro_grant_idempotency UNIQUE (environment_scope, idempotency_key),
  -- Composite keys let dependent rows prove scope and account ownership in SQL.
  CONSTRAINT player_pro_grant_scope_id UNIQUE (environment_scope, id),
  CONSTRAINT player_pro_grant_scope_identity UNIQUE (environment_scope, id, user_id)
);

CREATE INDEX player_pro_grants_user_window
  ON public.player_membership_entitlement_grants (environment_scope, user_id, starts_at, expires_at);

CREATE TABLE public.player_membership_entitlement_revocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entitlement_id uuid NOT NULL UNIQUE,
  environment_scope varchar(16) NOT NULL CHECK (environment_scope IN ('production', 'test')),
  revoked_by text NOT NULL REFERENCES public."user" (id) ON DELETE RESTRICT,
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) > 0),
  idempotency_key varchar(160) NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT player_pro_revocation_idempotency UNIQUE (environment_scope, idempotency_key),
  CONSTRAINT player_pro_revocation_grant_scope
    FOREIGN KEY (environment_scope, entitlement_id)
    REFERENCES public.player_membership_entitlement_grants (environment_scope, id) ON DELETE RESTRICT
);

CREATE INDEX player_pro_revocations_scope ON public.player_membership_entitlement_revocations (environment_scope, entitlement_id);

CREATE TABLE public.player_flyer_allowance_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public."user" (id) ON DELETE RESTRICT,
  entitlement_id uuid,
  environment_scope varchar(16) NOT NULL CHECK (environment_scope IN ('production', 'test')),
  event_type varchar(16) NOT NULL CHECK (event_type IN ('grant', 'reserve', 'consume', 'release', 'adjust')),
  source varchar(24) NOT NULL CHECK (source IN ('purchase', 'complimentary', 'promotion', 'owner_grant', 'test')),
  quantity integer NOT NULL,
  reservation_key varchar(160),
  actor_user_id text NOT NULL REFERENCES public."user" (id) ON DELETE RESTRICT,
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) > 0),
  source_reference varchar(160),
  idempotency_key varchar(160) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT player_flyer_allowance_test_scope CHECK ((source = 'test') = (environment_scope = 'test')),
  CONSTRAINT player_flyer_allowance_quantity_semantics CHECK (
    (event_type = 'adjust' AND quantity <> 0) OR
    (event_type <> 'adjust' AND quantity > 0)
  ),
  CONSTRAINT player_flyer_allowance_grant_identity
    FOREIGN KEY (environment_scope, entitlement_id, user_id)
    REFERENCES public.player_membership_entitlement_grants (environment_scope, id, user_id) ON DELETE RESTRICT,
  CONSTRAINT player_flyer_reservation_key CHECK (
    (event_type IN ('reserve', 'consume', 'release') AND reservation_key IS NOT NULL AND length(btrim(reservation_key)) > 0)
    OR (event_type IN ('grant', 'adjust') AND reservation_key IS NULL)
  ),
  CONSTRAINT player_flyer_allowance_idempotency UNIQUE (environment_scope, idempotency_key)
);

CREATE INDEX player_flyer_allowance_user_history
  ON public.player_flyer_allowance_events (environment_scope, user_id, created_at, id);
CREATE INDEX player_flyer_allowance_reservation
  ON public.player_flyer_allowance_events (environment_scope, reservation_key)
  WHERE reservation_key IS NOT NULL;

CREATE OR REPLACE FUNCTION public.breakdish_player_pro_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Player Pro entitlement history is append-only.'
    USING ERRCODE = '55000', CONSTRAINT = 'player_pro_ledger_append_only';
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_player_pro_ledger_append_only() FROM PUBLIC;

CREATE TRIGGER player_pro_grants_append_only
  BEFORE UPDATE OR DELETE ON public.player_membership_entitlement_grants
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_player_pro_ledger_append_only();
CREATE TRIGGER player_pro_grants_no_truncate
  BEFORE TRUNCATE ON public.player_membership_entitlement_grants
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_player_pro_ledger_append_only();
CREATE TRIGGER player_pro_revocations_append_only
  BEFORE UPDATE OR DELETE ON public.player_membership_entitlement_revocations
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_player_pro_ledger_append_only();
CREATE TRIGGER player_pro_revocations_no_truncate
  BEFORE TRUNCATE ON public.player_membership_entitlement_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_player_pro_ledger_append_only();
CREATE TRIGGER player_flyer_allowance_append_only
  BEFORE UPDATE OR DELETE ON public.player_flyer_allowance_events
  FOR EACH ROW EXECUTE FUNCTION public.breakdish_player_pro_ledger_append_only();
CREATE TRIGGER player_flyer_allowance_no_truncate
  BEFORE TRUNCATE ON public.player_flyer_allowance_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_player_pro_ledger_append_only();

-- The isolated acceptance runtime receives EXECUTE only on these bounded
-- functions. It receives no direct entitlement-ledger privileges. This remains
-- a disposable candidate; it is not a production migration or grant approval.

DO $player_pro_candidate_permissions$
DECLARE runtime_row record;
BEGIN
  IF current_database() <> 'breakdish_event_engine_025_test' OR
     session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Player Pro candidate permissions require the exact isolated DB-01–04 database.';
  END IF;
  SELECT * INTO runtime_row FROM pg_catalog.pg_roles
   WHERE rolname='breakdish_api_runtime_test';
  IF NOT FOUND OR runtime_row.rolcanlogin IS DISTINCT FROM true OR runtime_row.rolsuper OR
     runtime_row.rolcreatedb OR runtime_row.rolcreaterole OR runtime_row.rolreplication OR
     runtime_row.rolbypassrls OR runtime_row.rolinherit OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members
              WHERE member=runtime_row.oid OR roleid=runtime_row.oid) THEN
    RAISE EXCEPTION 'Player Pro candidate requires the verified isolated non-privileged runtime role.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_player_pro_writer') THEN
    RAISE EXCEPTION 'Player Pro candidate writer role already exists; this candidate is one-shot.';
  END IF;
  EXECUTE 'CREATE ROLE breakdish_player_pro_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
  EXECUTE 'GRANT USAGE, CREATE ON SCHEMA public TO breakdish_player_pro_writer';
  EXECUTE 'GRANT SELECT (id) ON public."user" TO breakdish_player_pro_writer';
  EXECUTE 'GRANT SELECT (user_id,role) ON public.platform_roles TO breakdish_player_pro_writer';
  EXECUTE 'GRANT SELECT ON public.player_membership_entitlement_grants, public.player_membership_entitlement_revocations TO breakdish_player_pro_writer';
  EXECUTE 'GRANT SELECT ON public.player_flyer_allowance_events TO breakdish_player_pro_writer';
  EXECUTE 'GRANT INSERT ON public.player_membership_entitlement_grants, public.player_membership_entitlement_revocations TO breakdish_player_pro_writer';
END;
$player_pro_candidate_permissions$;

CREATE FUNCTION public.breakdish_player_pro_membership(
  p_user_id text, p_environment_scope text
) RETURNS TABLE(
  id uuid, user_id text, product_key varchar, source varchar,
  environment_scope varchar, duration_months smallint, starts_at timestamptz, expires_at timestamptz,
  revoked boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 OR
     p_environment_scope IS DISTINCT FROM 'test' THEN
    RAISE EXCEPTION 'A valid player and membership scope are required.'
      USING ERRCODE='22023', CONSTRAINT='player_pro_membership_scope_invalid';
  END IF;
  RETURN QUERY
    SELECT grant_row.id, grant_row.user_id, grant_row.product_key, grant_row.source,
           grant_row.environment_scope, grant_row.duration_months, grant_row.starts_at, grant_row.expires_at,
           (revocation.id IS NOT NULL)
      FROM public.player_membership_entitlement_grants AS grant_row
      LEFT JOIN public.player_membership_entitlement_revocations AS revocation
        ON revocation.entitlement_id=grant_row.id
       AND revocation.environment_scope=grant_row.environment_scope
     WHERE grant_row.user_id=p_user_id
       AND grant_row.environment_scope=p_environment_scope
       AND grant_row.product_key='player_pro'
     ORDER BY grant_row.starts_at,grant_row.id;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_player_pro_membership(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_player_pro_membership(text,text) TO breakdish_api_runtime_test;
ALTER FUNCTION public.breakdish_player_pro_membership(text,text) OWNER TO breakdish_player_pro_writer;

-- Audit detail is exposed through a distinct Super Admin-checked function;
-- the normal player projection never returns grant/revocation actors or reasons.
CREATE FUNCTION public.breakdish_player_pro_membership_admin(
  p_user_id text, p_admin_user_id text, p_environment_scope text
) RETURNS TABLE(
  id uuid, user_id text, product_key varchar, source varchar,
  environment_scope varchar, duration_months smallint, source_reference varchar,
  starts_at timestamptz, expires_at timestamptz,
  granted_by text, grant_reason varchar, revoked boolean,
  revoked_by text, revocation_reason varchar, revoked_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 OR
     p_admin_user_id IS NULL OR length(p_admin_user_id) NOT BETWEEN 1 AND 128 OR
     p_user_id ~ '[[:cntrl:]]' OR p_admin_user_id ~ '[[:cntrl:]]' OR
     p_environment_scope IS DISTINCT FROM 'test' THEN
    RAISE EXCEPTION 'The Player Pro administration request is invalid.'
      USING ERRCODE='22023', CONSTRAINT='player_pro_admin_request_invalid';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_roles AS platform_role
                  WHERE platform_role.user_id=p_admin_user_id AND platform_role.role='super_admin') THEN
    RAISE EXCEPTION 'Only an authorised Super Admin can read Player Pro audit history.'
      USING ERRCODE='42501', CONSTRAINT='player_pro_super_admin_required';
  END IF;
  RETURN QUERY
    SELECT grant_row.id,grant_row.user_id,grant_row.product_key,grant_row.source,
           grant_row.environment_scope,grant_row.duration_months,grant_row.source_reference,
           grant_row.starts_at,grant_row.expires_at,
           grant_row.granted_by,grant_row.reason,(revocation.id IS NOT NULL),
           revocation.revoked_by,revocation.reason,revocation.revoked_at
      FROM public.player_membership_entitlement_grants AS grant_row
      LEFT JOIN public.player_membership_entitlement_revocations AS revocation
        ON revocation.entitlement_id=grant_row.id
       AND revocation.environment_scope=grant_row.environment_scope
     WHERE grant_row.user_id=p_user_id
       AND grant_row.environment_scope=p_environment_scope
       AND grant_row.product_key='player_pro'
     ORDER BY grant_row.starts_at,grant_row.id;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_player_pro_membership_admin(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_player_pro_membership_admin(text,text,text) TO breakdish_api_runtime_test;
ALTER FUNCTION public.breakdish_player_pro_membership_admin(text,text,text) OWNER TO breakdish_player_pro_writer;

CREATE FUNCTION public.breakdish_player_pro_grant_months(
  p_user_id text, p_duration_months smallint, p_granted_by text,
  p_reason text, p_source_reference text, p_idempotency_key text, p_environment_scope text
) RETURNS TABLE(
  id uuid, user_id text, product_key varchar, source varchar,
  environment_scope varchar, duration_months smallint, source_reference varchar,
  granted_by text, reason varchar,
  starts_at timestamptz, expires_at timestamptz, created boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_source varchar(24);
  v_prior public.player_membership_entitlement_grants%ROWTYPE;
  v_starts_at timestamptz;
  v_expires_at timestamptz;
  v_latest_expiry timestamptz;
  v_row public.player_membership_entitlement_grants%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 OR
     p_duration_months IS NULL OR p_duration_months NOT IN (3,6,12,18) OR
     p_granted_by IS NULL OR length(p_granted_by) NOT BETWEEN 1 AND 128 OR
     p_user_id ~ '[[:cntrl:]]' OR p_granted_by ~ '[[:cntrl:]]' OR
     p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500 OR p_reason ~ '[[:cntrl:]]' OR
     (p_source_reference IS NOT NULL AND
       (length(btrim(p_source_reference)) NOT BETWEEN 1 AND 160 OR p_source_reference ~ '[[:cntrl:]]')) OR
     p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) NOT BETWEEN 1 AND 160 OR p_idempotency_key ~ '[[:cntrl:]]' OR
     p_environment_scope IS DISTINCT FROM 'test' THEN
    RAISE EXCEPTION 'The Player Pro grant request is invalid.'
      USING ERRCODE='22023', CONSTRAINT='player_pro_grant_request_invalid';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_roles AS platform_role
                  WHERE platform_role.user_id=p_granted_by AND platform_role.role='super_admin') THEN
    RAISE EXCEPTION 'Only an authorised Super Admin can grant Player Pro.'
      USING ERRCODE='42501', CONSTRAINT='player_pro_super_admin_required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public."user" AS account WHERE account.id=p_user_id) THEN
    RAISE EXCEPTION 'The selected player account does not exist.'
      USING ERRCODE='P0002', CONSTRAINT='player_pro_account_missing';
  END IF;
  v_source := 'test';
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'breakdish:player-pro:'||p_environment_scope||':'||p_user_id,0));

  SELECT grant_row.* INTO v_prior FROM public.player_membership_entitlement_grants AS grant_row
   WHERE grant_row.environment_scope=p_environment_scope AND grant_row.idempotency_key=btrim(p_idempotency_key);
  IF FOUND THEN
    IF v_prior.user_id IS DISTINCT FROM p_user_id OR v_prior.duration_months IS DISTINCT FROM p_duration_months OR
       v_prior.granted_by IS DISTINCT FROM p_granted_by OR
       v_prior.source_reference IS DISTINCT FROM nullif(btrim(p_source_reference),'') OR
       v_prior.reason IS DISTINCT FROM btrim(p_reason) OR v_prior.source IS DISTINCT FROM v_source OR
       v_prior.product_key IS DISTINCT FROM 'player_pro' THEN
      RAISE EXCEPTION 'The Player Pro idempotency key conflicts with another request.'
        USING ERRCODE='23505', CONSTRAINT='player_pro_grant_idempotency_conflict';
    END IF;
    RETURN QUERY SELECT v_prior.id,v_prior.user_id,v_prior.product_key,v_prior.source,
      v_prior.environment_scope,v_prior.duration_months,v_prior.source_reference,v_prior.granted_by,v_prior.reason,
      v_prior.starts_at,v_prior.expires_at,false;
    RETURN;
  END IF;

  SELECT pg_catalog.max(grant_row.expires_at)
    INTO v_latest_expiry
    FROM public.player_membership_entitlement_grants AS grant_row
    LEFT JOIN public.player_membership_entitlement_revocations AS revocation
      ON revocation.entitlement_id=grant_row.id
     AND revocation.environment_scope=grant_row.environment_scope
   WHERE grant_row.user_id=p_user_id AND grant_row.product_key='player_pro'
     AND grant_row.environment_scope=p_environment_scope AND revocation.id IS NULL
     AND grant_row.expires_at>v_now;
  v_starts_at := CASE WHEN v_latest_expiry IS NULL OR v_latest_expiry<v_now THEN v_now ELSE v_latest_expiry END;
  v_expires_at := ((v_starts_at AT TIME ZONE 'UTC') + (p_duration_months * INTERVAL '1 month')) AT TIME ZONE 'UTC';
  INSERT INTO public.player_membership_entitlement_grants(
    user_id,product_key,source,environment_scope,duration_months,source_reference,starts_at,expires_at,
    granted_by,reason,idempotency_key
  ) VALUES(p_user_id,'player_pro',v_source,p_environment_scope,p_duration_months,
           nullif(btrim(p_source_reference),''),v_starts_at,v_expires_at,
           p_granted_by,btrim(p_reason),btrim(p_idempotency_key))
    RETURNING * INTO v_row;
  RETURN QUERY SELECT v_row.id,v_row.user_id,v_row.product_key,v_row.source,
    v_row.environment_scope,v_row.duration_months,v_row.source_reference,v_row.granted_by,v_row.reason,
    v_row.starts_at,v_row.expires_at,true;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_player_pro_grant_months(text,smallint,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_player_pro_grant_months(text,smallint,text,text,text,text,text) TO breakdish_api_runtime_test;
ALTER FUNCTION public.breakdish_player_pro_grant_months(text,smallint,text,text,text,text,text) OWNER TO breakdish_player_pro_writer;

CREATE FUNCTION public.breakdish_player_pro_revoke(
  p_user_id text, p_entitlement_id uuid, p_revoked_by text,
  p_reason text, p_idempotency_key text, p_environment_scope text
) RETURNS TABLE(
  id uuid, entitlement_id uuid, environment_scope varchar,
  revoked_by text, reason varchar, revoked_at timestamptz, created boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  v_prior record;
  v_revocation public.player_membership_entitlement_revocations%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 OR
     p_entitlement_id IS NULL OR p_revoked_by IS NULL OR length(p_revoked_by) NOT BETWEEN 1 AND 128 OR
     p_user_id ~ '[[:cntrl:]]' OR p_revoked_by ~ '[[:cntrl:]]' OR
     p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500 OR p_reason ~ '[[:cntrl:]]' OR
     p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) NOT BETWEEN 1 AND 160 OR p_idempotency_key ~ '[[:cntrl:]]' OR
     p_environment_scope IS DISTINCT FROM 'test' THEN
    RAISE EXCEPTION 'The Player Pro revocation request is invalid.'
      USING ERRCODE='22023', CONSTRAINT='player_pro_revoke_request_invalid';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_roles AS platform_role
                  WHERE platform_role.user_id=p_revoked_by AND platform_role.role='super_admin') THEN
    RAISE EXCEPTION 'Only an authorised Super Admin can revoke Player Pro.'
      USING ERRCODE='42501', CONSTRAINT='player_pro_super_admin_required';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'breakdish:player-pro:'||p_environment_scope||':'||p_user_id,0));
  SELECT revocation.*,grant_row.user_id INTO v_prior
    FROM public.player_membership_entitlement_revocations AS revocation
    JOIN public.player_membership_entitlement_grants AS grant_row
      ON grant_row.id=revocation.entitlement_id
     AND grant_row.environment_scope=revocation.environment_scope
   WHERE revocation.environment_scope=p_environment_scope
     AND revocation.idempotency_key=btrim(p_idempotency_key);
  IF FOUND THEN
    IF v_prior.user_id IS DISTINCT FROM p_user_id OR v_prior.entitlement_id IS DISTINCT FROM p_entitlement_id OR
       v_prior.revoked_by IS DISTINCT FROM p_revoked_by OR v_prior.reason IS DISTINCT FROM btrim(p_reason) THEN
      RAISE EXCEPTION 'The Player Pro revocation idempotency key conflicts with another request.'
        USING ERRCODE='23505', CONSTRAINT='player_pro_revoke_idempotency_conflict';
    END IF;
    RETURN QUERY SELECT v_prior.id,v_prior.entitlement_id,v_prior.environment_scope,
      v_prior.revoked_by,v_prior.reason,v_prior.revoked_at,false;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.player_membership_entitlement_grants AS grant_row
      WHERE grant_row.id=p_entitlement_id AND grant_row.user_id=p_user_id AND grant_row.product_key='player_pro'
        AND grant_row.environment_scope=p_environment_scope) THEN
    RAISE EXCEPTION 'The selected Player Pro membership does not exist for this account.'
      USING ERRCODE='P0002', CONSTRAINT='player_pro_entitlement_missing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.player_membership_entitlement_revocations AS revocation
      WHERE revocation.entitlement_id=p_entitlement_id AND revocation.environment_scope=p_environment_scope) THEN
    RAISE EXCEPTION 'This Player Pro membership has already been revoked.'
      USING ERRCODE='23505', CONSTRAINT='player_pro_entitlement_already_revoked';
  END IF;
  INSERT INTO public.player_membership_entitlement_revocations(
    entitlement_id,environment_scope,revoked_by,reason,idempotency_key
  ) VALUES(p_entitlement_id,p_environment_scope,p_revoked_by,btrim(p_reason),btrim(p_idempotency_key))
    RETURNING * INTO v_revocation;
  RETURN QUERY SELECT v_revocation.id,v_revocation.entitlement_id,v_revocation.environment_scope,
    v_revocation.revoked_by,v_revocation.reason,v_revocation.revoked_at,true;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_player_pro_revoke(text,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_player_pro_revoke(text,uuid,text,text,text,text) TO breakdish_api_runtime_test;
ALTER FUNCTION public.breakdish_player_pro_revoke(text,uuid,text,text,text,text) OWNER TO breakdish_player_pro_writer;

-- Player-facing allowance is an aggregate only. The API role gets no direct
-- ledger access; malformed, overspent or over-released reservations fail closed.
CREATE FUNCTION public.breakdish_player_flyer_allowance(
  p_user_id text, p_environment_scope text
) RETURNS TABLE(
  granted bigint, adjustments bigint, consumed bigint,
  reserved bigint, available bigint, ledger_consistent boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 OR
     p_user_id ~ '[[:cntrl:]]' OR p_environment_scope IS DISTINCT FROM 'test' THEN
    RAISE EXCEPTION 'A valid player and allowance scope are required.'
      USING ERRCODE='22023', CONSTRAINT='player_flyer_allowance_scope_invalid';
  END IF;
  RETURN QUERY
    WITH scoped AS (
      SELECT event_row.id,event_row.event_type,event_row.quantity,
             event_row.reservation_key,event_row.created_at
        FROM public.player_flyer_allowance_events AS event_row
       WHERE event_row.user_id=p_user_id
         AND event_row.environment_scope=p_environment_scope
    ), reservation_balances AS (
      SELECT reservation_key,id,created_at,
        sum(CASE WHEN event_type='reserve' THEN quantity ELSE -quantity END)
          OVER (PARTITION BY reservation_key ORDER BY created_at,id
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_quantity
        FROM scoped
       WHERE event_type IN ('reserve','release','consume')
    ), running_reservations AS (
      SELECT reservation_key,running_quantity,
        min(running_quantity) OVER (PARTITION BY reservation_key) AS minimum_quantity,
        row_number() OVER (PARTITION BY reservation_key ORDER BY created_at DESC,id DESC) AS reverse_ordinal
        FROM reservation_balances
    ), reservation_check AS (
      SELECT coalesce(bool_and(minimum_quantity >= 0),true) AS valid,
             coalesce(sum(running_quantity) FILTER (WHERE reverse_ordinal=1),0)::bigint AS reserved
        FROM running_reservations
    ), totals AS (
      SELECT coalesce(sum(quantity) FILTER (WHERE event_type='grant'),0)::bigint AS granted,
             coalesce(sum(quantity) FILTER (WHERE event_type='adjust'),0)::bigint AS adjustments,
             coalesce(sum(quantity) FILTER (WHERE event_type='consume'),0)::bigint AS consumed
        FROM scoped
    )
    SELECT totals.granted,totals.adjustments,totals.consumed,
           reservation_check.reserved,
           CASE WHEN reservation_check.valid AND
             totals.granted+totals.adjustments-totals.consumed-reservation_check.reserved >= 0
             THEN totals.granted+totals.adjustments-totals.consumed-reservation_check.reserved
             ELSE NULL END::bigint,
           reservation_check.valid AND
             totals.granted+totals.adjustments-totals.consumed-reservation_check.reserved >= 0
      FROM totals CROSS JOIN reservation_check;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_player_flyer_allowance(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.breakdish_player_flyer_allowance(text,text) TO breakdish_api_runtime_test;
ALTER FUNCTION public.breakdish_player_flyer_allowance(text,text) OWNER TO breakdish_player_pro_writer;

REVOKE CREATE ON SCHEMA public FROM breakdish_player_pro_writer;
REVOKE ALL ON public.player_membership_entitlement_grants,
  public.player_membership_entitlement_revocations,
  public.player_flyer_allowance_events FROM PUBLIC,breakdish_api_runtime_test;

DO $player_pro_candidate_permission_postflight$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname='breakdish_player_pro_writer' AND
      (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication OR rolbypassrls)) OR
     pg_catalog.has_schema_privilege('breakdish_player_pro_writer','public','CREATE') OR
     NOT pg_catalog.has_table_privilege('breakdish_player_pro_writer','public.player_flyer_allowance_events','SELECT') OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members
       WHERE roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_player_pro_writer')
          OR member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_player_pro_writer')) OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_grants','SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_grants','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_grants','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_grants','REFERENCES') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_grants','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_grants','TRUNCATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_revocations','SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_revocations','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_revocations','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_revocations','REFERENCES') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_revocations','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.player_membership_entitlement_revocations','TRUNCATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_flyer_allowance_events','SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_flyer_allowance_events','INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_flyer_allowance_events','UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.player_flyer_allowance_events','REFERENCES') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.player_flyer_allowance_events','DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.player_flyer_allowance_events','TRUNCATE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test','public.breakdish_player_pro_membership(text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test','public.breakdish_player_pro_membership_admin(text,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test','public.breakdish_player_pro_grant_months(text,smallint,text,text,text,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test','public.breakdish_player_pro_revoke(text,uuid,text,text,text,text)','EXECUTE') OR
     NOT pg_catalog.has_function_privilege('breakdish_api_runtime_test','public.breakdish_player_flyer_allowance(text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Player Pro candidate runtime permissions failed the least-privilege postflight.';
  END IF;
  IF EXISTS (SELECT 1
      FROM pg_catalog.pg_proc proc
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=proc.pronamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(proc.proacl) acl
     WHERE namespace.nspname='public' AND proc.proname IN (
       'breakdish_player_pro_membership','breakdish_player_pro_membership_admin',
       'breakdish_player_pro_grant_months','breakdish_player_pro_revoke',
       'breakdish_player_flyer_allowance')
       AND acl.grantee=0 AND acl.privilege_type='EXECUTE') THEN
    RAISE EXCEPTION 'Player Pro candidate functions must not remain executable by PUBLIC.';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_proc proc
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=proc.pronamespace
      WHERE namespace.nspname='public' AND proc.proname IN (
        'breakdish_player_pro_membership','breakdish_player_pro_membership_admin',
        'breakdish_player_pro_grant_months','breakdish_player_pro_revoke',
        'breakdish_player_flyer_allowance')
        AND proc.prosecdef AND proc.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']) <> 5 OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_proc proc
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid=proc.pronamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=proc.proowner
      WHERE namespace.nspname='public' AND proc.proname IN (
        'breakdish_player_pro_membership','breakdish_player_pro_membership_admin',
        'breakdish_player_pro_grant_months','breakdish_player_pro_revoke',
        'breakdish_player_flyer_allowance')
        AND owner_role.rolname <> 'breakdish_player_pro_writer') THEN
    RAISE EXCEPTION 'Player Pro candidate function ownership or hardened search_path is incomplete.';
  END IF;
END;
$player_pro_candidate_permission_postflight$;
