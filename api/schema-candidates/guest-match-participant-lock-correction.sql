-- Disposable acceptance candidate only. This file is outside api/migrations
-- and must never be used against production or a normal application database.
--
-- Migration 019's SECURITY DEFINER trigger uses FOR KEY SHARE on matches.
-- That lock is compatible with a concurrent non-key update to created_by and
-- therefore does not serialize creator attribution. Use FOR UPDATE to serialize
-- parent-row changes while immutable guest identity is checked. The trigger
-- reads only id, created_by, match_type, confirmation_mode, and started_at;
-- its read privilege covers those columns alone. PostgreSQL also requires UPDATE on at
-- least one column for a locking SELECT, so a dedicated NOLOGIN owner receives
-- only UPDATE(id), the immutable primary key. It cannot change attribution or
-- any match data.
DO $guest_match_participant_lock_candidate_guard$
DECLARE
  expected_count integer;
  expected_last text;
  actual_count integer;
  actual_last text;
  owner_row pg_catalog.pg_roles%ROWTYPE;
  owner_oid oid;
  runtime_role_oid oid;
  existing_function pg_catalog.pg_proc%ROWTYPE;
  existing_definition text;
  normalized_existing_definition text;
BEGIN
  IF session_user <> 'postgres' OR current_user <> 'postgres' OR
     current_database() NOT IN (
       'breakdish_guest_opponents_test',
       'breakdish_guest_opponents_020_test',
       'breakdish_event_engine_025_test'
     ) THEN
    RAISE EXCEPTION 'Guest-match lock candidate rejected an unapproved disposable database or executor.';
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
    RAISE EXCEPTION 'Guest-match lock candidate rejected an unverified migration ledger.';
  END IF;

  SELECT * INTO owner_row FROM pg_catalog.pg_roles
   WHERE rolname='breakdish_guest_match_fn_owner';
  owner_oid := owner_row.oid;
  SELECT oid INTO runtime_role_oid FROM pg_catalog.pg_roles
   WHERE rolname='breakdish_api_runtime_test';
  IF owner_oid IS NULL OR owner_row.rolcanlogin OR owner_row.rolsuper OR owner_row.rolcreatedb OR
     owner_row.rolcreaterole OR owner_row.rolinherit OR owner_row.rolreplication OR owner_row.rolbypassrls OR
     runtime_role_oid IS NULL OR
     pg_catalog.has_schema_privilege(owner_oid,'public','CREATE') OR
     -- 019 gives its shared deferred verifier a table read. That is not
     -- the owner that will receive the key-column locking privilege.
     NOT pg_catalog.has_table_privilege(owner_oid,'public.matches','SELECT') OR
     NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
       CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) acl
       WHERE c.oid='public.matches'::regclass AND acl.grantee=owner_oid
         AND acl.privilege_type='SELECT' AND NOT acl.is_grantable) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='breakdish_guest_lock_owner_test') OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','UPDATE') OR
     pg_catalog.has_any_column_privilege(owner_oid,'public.matches','UPDATE') OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','DELETE') OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','TRUNCATE') OR
     pg_catalog.has_column_privilege(runtime_role_oid,'public.matches','created_by','UPDATE') OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner=owner_oid) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspowner=owner_oid) OR
     (SELECT count(*) FROM pg_catalog.pg_proc p
       WHERE p.proowner=owner_oid AND p.proname IN (
         'breakdish_guard_guest_participant',
         'breakdish_audit_guest_participant',
         'breakdish_verify_guest_match_identity'
       )) <> 3 OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
       WHERE m.member=owner_oid OR
         (m.roleid=owner_oid AND (m.set_option OR m.inherit_option))) THEN
    RAISE EXCEPTION 'Guest-match lock candidate rejected the isolated function-owner role boundary.';
  END IF;

  SELECT p.* INTO existing_function
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname='breakdish_guard_guest_participant'
     AND pg_catalog.pg_get_function_identity_arguments(p.oid)='';
  IF existing_function.oid IS NULL OR existing_function.proowner <> owner_oid OR
     NOT existing_function.prosecdef OR
     pg_catalog.array_to_string(existing_function.proconfig,';') <> 'search_path=pg_catalog, public, pg_temp' THEN
    RAISE EXCEPTION 'Guest-match lock candidate rejected an unexpected trigger function owner or hardening configuration.';
  END IF;
  existing_definition := lower(pg_catalog.pg_get_functiondef(existing_function.oid));
  normalized_existing_definition := pg_catalog.regexp_replace(existing_definition,'[[:space:]]+',' ','g');
  IF position('for key share' IN existing_definition)=0 OR
     position('actor_id is distinct from match_row.created_by' IN existing_definition)=0 OR
     position('new.recorded_by is distinct from match_row.created_by' IN existing_definition)=0 OR
     position('if tg_op = ''delete'' then raise exception ''guest identity history cannot be deleted.''' IN normalized_existing_definition)=0 OR
     position('match_row.match_type not in (''practice'', ''casual_singles'') or match_row.confirmation_mode <> ''owner_attestation'' or new.side not in (1, 2)' IN normalized_existing_definition)=0 OR
     position('new.id is distinct from old.id or new.match_id is distinct from old.match_id or new.side is distinct from old.side' IN normalized_existing_definition)=0 OR
     position('correction_reason := nullif(btrim(current_setting(''breakdish.guest_name_correction_reason'', true)), '''')' IN normalized_existing_definition)=0 OR
     position('current_setting(''breakdish.allow_admin_amendment'', true) is distinct from ''on'' or correction_reason is null' IN normalized_existing_definition)=0 THEN
    RAISE EXCEPTION 'Guest-match lock candidate rejected an unexpected pre-correction function definition.';
  END IF;
END;
$guest_match_participant_lock_candidate_guard$;

CREATE ROLE breakdish_guest_lock_owner_test
  NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO breakdish_guest_lock_owner_test;
DO $guest_lock_isolation$
DECLARE owner_oid oid := 'breakdish_guest_lock_owner_test'::regrole;
BEGIN
  IF pg_catalog.has_table_privilege(owner_oid,'public.matches','SELECT') OR
     pg_catalog.has_any_column_privilege(owner_oid,'public.matches','SELECT') OR
     pg_catalog.has_any_column_privilege(owner_oid,'public.matches','UPDATE') OR
     pg_catalog.has_schema_privilege(owner_oid,'public','CREATE') OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=owner_oid OR roleid=owner_oid) THEN
    RAISE EXCEPTION 'Guest row lock owner must start without inherited access or members.';
  END IF;
END;
$guest_lock_isolation$;

-- The guard reads only the parent identity/mode/start fields it evaluates.
-- Keep read authority column-scoped; the separate immutable id UPDATE grant
-- exists solely because PostgreSQL requires UPDATE on at least one column for
-- SELECT ... FOR UPDATE.
GRANT SELECT (id,created_by,match_type,confirmation_mode,started_at)
  ON public.matches TO breakdish_guest_lock_owner_test;
GRANT UPDATE (id) ON public.matches TO breakdish_guest_lock_owner_test;

-- Prove that PostgreSQL accepts the same row-locking SELECT shape used by the
-- trigger while executing as the non-login trigger owner. The predicate returns
-- no rows, so this acquires no row locks; it catches ACL mismatches during the
-- guarded disposable setup instead of during a later guest-participant INSERT.
SET LOCAL ROLE breakdish_guest_lock_owner_test;
SELECT id,created_by,match_type,confirmation_mode,started_at
  FROM public.matches WHERE false FOR UPDATE;
RESET ROLE;

CREATE OR REPLACE FUNCTION public.breakdish_guard_guest_participant() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE actor_id text;
        match_row record;
        correction_reason text;
BEGIN
  actor_id := nullif(current_setting('breakdish.actor_user_id', true), '');
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Guest identity history cannot be deleted.' USING ERRCODE = '55000';
  END IF;
  SELECT id,created_by,match_type,confirmation_mode,started_at
    INTO match_row FROM public.matches WHERE id = NEW.match_id FOR UPDATE;
  IF NOT FOUND OR actor_id IS DISTINCT FROM match_row.created_by OR NEW.recorded_by IS DISTINCT FROM match_row.created_by THEN
    RAISE EXCEPTION 'A guest opponent must be recorded by the authenticated match creator.' USING ERRCODE = '42501', CONSTRAINT = 'match_guest_recorded_by_creator';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF match_row.match_type NOT IN ('practice', 'casual_singles') OR match_row.confirmation_mode <> 'owner_attestation'
       OR NEW.side NOT IN (1, 2) THEN
      RAISE EXCEPTION 'Guest identity is allowed only for an owner-attested Casual Singles or Practice match.' USING ERRCODE = '23514', CONSTRAINT = 'match_guest_mode_scope';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.match_id IS DISTINCT FROM OLD.match_id
     OR NEW.side IS DISTINCT FROM OLD.side OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'Guest identity provenance and match side are immutable.' USING ERRCODE = '55000';
  END IF;
  IF NEW.display_name IS DISTINCT FROM OLD.display_name AND match_row.started_at IS NOT NULL THEN
    correction_reason := nullif(btrim(current_setting('breakdish.guest_name_correction_reason', true)), '');
    IF current_setting('breakdish.allow_admin_amendment', true) IS DISTINCT FROM 'on' OR correction_reason IS NULL THEN
      RAISE EXCEPTION 'A guest name can change after match start only through a reasoned audited correction.' USING ERRCODE = '42501', CONSTRAINT = 'match_guest_name_correction_audited';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdish_guard_guest_participant() FROM PUBLIC;
ALTER FUNCTION public.breakdish_guard_guest_participant() OWNER TO breakdish_guest_lock_owner_test;

DO $guest_match_participant_lock_candidate_postflight$
DECLARE
  candidate_function pg_catalog.pg_proc%ROWTYPE;
  owner_oid oid;
  runtime_role_oid oid;
  definition text;
BEGIN
  SELECT oid INTO owner_oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_guest_lock_owner_test'
    AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls);
  SELECT oid INTO runtime_role_oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test';
  SELECT p.* INTO candidate_function
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname='breakdish_guard_guest_participant'
     AND pg_catalog.pg_get_function_identity_arguments(p.oid)='';
  definition := pg_catalog.regexp_replace(lower(pg_catalog.pg_get_functiondef(candidate_function.oid)), '[[:space:],]+', ' ', 'g');
  IF owner_oid IS NULL OR candidate_function.oid IS NULL OR candidate_function.proowner <> owner_oid OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=owner_oid OR roleid=owner_oid) OR
     (SELECT count(*) FROM pg_catalog.pg_proc WHERE proowner=owner_oid)<>1 OR
     pg_catalog.has_schema_privilege(owner_oid,'public','CREATE') OR
     pg_catalog.has_any_column_privilege('breakdish_guest_match_fn_owner','public.matches','UPDATE') OR
     NOT candidate_function.prosecdef OR
     pg_catalog.array_to_string(candidate_function.proconfig,';') <> 'search_path=pg_catalog, public, pg_temp' OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','SELECT') OR
     NOT pg_catalog.has_column_privilege(owner_oid,'public.matches','id','SELECT') OR
     NOT pg_catalog.has_column_privilege(owner_oid,'public.matches','created_by','SELECT') OR
     NOT pg_catalog.has_column_privilege(owner_oid,'public.matches','match_type','SELECT') OR
     NOT pg_catalog.has_column_privilege(owner_oid,'public.matches','confirmation_mode','SELECT') OR
     NOT pg_catalog.has_column_privilege(owner_oid,'public.matches','started_at','SELECT') OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid='public.matches'::regclass AND a.attnum>0 AND NOT a.attisdropped
         AND a.attname NOT IN ('id','created_by','match_type','confirmation_mode','started_at') AND
         pg_catalog.has_column_privilege(owner_oid,'public.matches',a.attname,'SELECT')) OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','UPDATE') OR
     NOT pg_catalog.has_column_privilege(owner_oid,'public.matches','id','UPDATE') OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid='public.matches'::regclass AND a.attnum>0 AND NOT a.attisdropped
         AND a.attname<>'id' AND
         pg_catalog.has_column_privilege(owner_oid,'public.matches',a.attname,'UPDATE')) OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','DELETE') OR
     pg_catalog.has_table_privilege(owner_oid,'public.matches','TRUNCATE') OR
     runtime_role_oid IS NULL OR
     pg_catalog.has_column_privilege(runtime_role_oid,'public.matches','created_by','UPDATE') OR
     position('select id created_by match_type confirmation_mode started_at into match_row from public.matches where id = new.match_id for update' IN definition)=0 OR
     position('actor_id is distinct from match_row.created_by' IN definition)=0 OR
     position('new.recorded_by is distinct from match_row.created_by' IN definition)=0 OR
     position('guest identity history cannot be deleted' IN definition)=0 OR
     position('new.id is distinct from old.id or new.match_id is distinct from old.match_id' IN definition)=0 OR
     position('guest_name_correction_reason' IN definition)=0 OR
     position('breakdish.allow_admin_amendment' IN definition)=0 THEN
    RAISE EXCEPTION 'Guest-match lock candidate failed its owner, security-definer or creator-provenance postflight.';
  END IF;
END;
$guest_match_participant_lock_candidate_postflight$;
