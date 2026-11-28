const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const PROFILE_FUNCTION_OWNER = "breakdish_profile_fn_owner";

function configuredProfileApiRole() {
  const role = process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE?.trim();
  if (!role || !API_ROLE_PATTERN.test(role)) {
    throw new Error("Migration 018 requires a valid SUPER_ADMIN_PROFILE_DATABASE_ROLE for its isolated function grant.");
  }
  return {
    identifier: `"${role.replaceAll('"', '""')}"`,
    literal: `'${role.replaceAll("'", "''")}'`
  };
}

export const up = (pgm) => {
  const { identifier: apiRole, literal: apiRoleLiteral } = configuredProfileApiRole();
  const functionOwnerLiteral = `'${PROFILE_FUNCTION_OWNER}'`;
  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_executor_preflight */
    DO $migration_018_role$ DECLARE
      api_role_oid oid;
      api_role_is_superuser boolean;
      api_role_can_login boolean;
      api_role_can_create_roles boolean;
      api_role_can_create_databases boolean;
      api_role_can_replicate boolean;
      api_role_can_bypass_rls boolean;
      migration_role_is_superuser boolean;
      migration_role_can_create_roles boolean;
      migration_role_oid oid;
      public_schema_owner oid;
      required_owner_count integer;
    BEGIN
      SELECT oid, rolsuper, rolcanlogin, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
        INTO api_role_oid, api_role_is_superuser, api_role_can_login,
             api_role_can_create_roles, api_role_can_create_databases, api_role_can_replicate, api_role_can_bypass_rls
        FROM pg_catalog.pg_roles WHERE rolname = ${apiRoleLiteral};
      SELECT oid, rolsuper, rolcreaterole INTO migration_role_oid,
             migration_role_is_superuser, migration_role_can_create_roles
        FROM pg_catalog.pg_roles WHERE rolname = current_user;
      IF api_role_oid IS NULL OR api_role_oid = migration_role_oid OR NOT api_role_can_login OR
         api_role_is_superuser OR api_role_can_create_roles OR api_role_can_create_databases OR
         api_role_can_replicate OR api_role_can_bypass_rls OR
         EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = api_role_oid) THEN
        RAISE EXCEPTION 'Migration 018 requires a distinct, isolated, least-privilege login role for profile functions.';
      END IF;
      IF NOT migration_role_is_superuser AND NOT migration_role_can_create_roles THEN
        RAISE EXCEPTION 'Migration 018 requires CREATEROLE or superuser to create its isolated NOLOGIN function owner.';
      END IF;
      IF current_setting('server_version_num')::integer < 160000 THEN
        RAISE EXCEPTION 'Migration 018 requires PostgreSQL 16 or newer for explicit role-membership SET isolation.';
      END IF;
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${functionOwnerLiteral}) THEN
        RAISE EXCEPTION 'Migration 018 function-owner role already exists; refusing to reuse an unverified role.';
      END IF;
      SELECT nspowner INTO public_schema_owner FROM pg_catalog.pg_namespace WHERE nspname = 'public';
      IF public_schema_owner IS NULL OR
          (NOT migration_role_is_superuser AND
           NOT pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE WITH GRANT OPTION')) THEN
        RAISE EXCEPTION 'Migration 018 requires the migration executor to create objects and grant the isolated function owner CREATE in the public schema.';
      END IF;
      IF EXISTS (
        SELECT 1
          FROM pg_catalog.pg_namespace AS schema
          CROSS JOIN LATERAL pg_catalog.aclexplode(
            coalesce(schema.nspacl, pg_catalog.acldefault('n', schema.nspowner))
          ) AS acl
         WHERE schema.nspname = 'public' AND acl.grantee = 0 AND acl.privilege_type = 'CREATE'
      ) THEN
        RAISE EXCEPTION 'Migration 018 refuses a public schema where PUBLIC can CREATE, because migration 017 functions search public.';
      END IF;
      IF EXISTS (
        SELECT 1
          FROM pg_catalog.pg_roles AS candidate
         WHERE NOT candidate.rolsuper
           AND candidate.rolname <> current_user
           AND pg_catalog.has_schema_privilege(candidate.oid, 'public', 'CREATE')
      ) THEN
        RAISE EXCEPTION 'Migration 018 refuses public-schema CREATE access for any non-superuser role other than the verified migration executor, because migration 017 functions search public.';
      END IF;
      SELECT count(DISTINCT relation.relname)::integer INTO required_owner_count
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = relation.relnamespace
       WHERE schema.nspname = 'public'
         AND relation.relname IN ('user', 'player_profiles', 'platform_roles', 'breakdish_app_migrations')
         AND relation.relkind IN ('r','p')
         AND relation.relowner = migration_role_oid;
      IF required_owner_count <> 4 THEN
        RAISE EXCEPTION 'Migration 018 requires the migration executor to own the account, profile, platform-role and migration-ledger tables so it can grant the isolated function owner only the required columns.';
      END IF;
      IF (
        SELECT count(*) FROM pg_catalog.pg_proc AS proc
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = proc.pronamespace
        WHERE schema.nspname = 'public'
          AND proc.proname IN (
            'breakdish_guard_venue_location_verification',
            'breakdish_guard_match_venue_mapping',
            'breakdish_record_match_venue_mapping'
          )
          AND proc.prosecdef
          AND proc.proowner = migration_role_oid
          AND proc.proconfig @> ARRAY['search_path=pg_catalog, public']::text[]
      ) <> 3 THEN
        RAISE EXCEPTION 'Migration 018 requires the migration executor to own the exact three migration-017 SECURITY DEFINER functions before safely placing pg_temp last in their search paths.';
      END IF;
      IF pg_catalog.has_schema_privilege(${apiRoleLiteral}, 'public', 'CREATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'SELECT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'INSERT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'UPDATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'DELETE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'TRUNCATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'REFERENCES') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.player_profiles', 'TRIGGER') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'SELECT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'INSERT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'UPDATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'DELETE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'TRUNCATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'REFERENCES') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.platform_roles', 'TRIGGER') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'SELECT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'INSERT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'UPDATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'DELETE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'TRUNCATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'REFERENCES') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public."user"', 'TRIGGER') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.player_profiles', 'SELECT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.player_profiles', 'INSERT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.player_profiles', 'UPDATE') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.player_profiles', 'REFERENCES') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.platform_roles', 'SELECT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.platform_roles', 'INSERT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.platform_roles', 'UPDATE') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.platform_roles', 'REFERENCES') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public."user"', 'SELECT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public."user"', 'INSERT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public."user"', 'UPDATE') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public."user"', 'REFERENCES') OR
         EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = api_role_oid) THEN
        RAISE EXCEPTION 'The dedicated profile API role already has direct access to protected account or profile data.';
      END IF;
    END $migration_018_role$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_owner_role_setup */
    CREATE ROLE ${PROFILE_FUNCTION_OWNER}
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;

    DO $migration_018_function_owner_membership$ BEGIN
      -- PostgreSQL 16 implicitly grants the CREATEROLE creator ADMIN on the
      -- new role, with SET disabled. Do not re-grant ADMIN to that grantor:
      -- PostgreSQL rejects that operation with SQLSTATE 0LP01. Add only the
      -- temporary SET path required to transfer function ownership.
      EXECUTE pg_catalog.format(
        'GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
        ${functionOwnerLiteral}, current_user
      );
      IF NOT pg_catalog.pg_has_role(current_user, ${functionOwnerLiteral}, 'SET') THEN
        RAISE EXCEPTION 'Migration 018 could not establish the temporary migration-owner SET membership required for secure function ownership.';
      END IF;
    END $migration_018_function_owner_membership$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_harden_017_functions */
    -- Migration 017's SECURITY DEFINER functions include public but omitted
    -- pg_temp. PostgreSQL can search the implicit temp schema first for relation
    -- names unless pg_temp is explicitly placed last. This forward-only
    -- hardening leaves migration 017 history untouched.
    ALTER FUNCTION public.breakdish_guard_venue_location_verification()
      SET search_path = pg_catalog, public, pg_temp;
    ALTER FUNCTION public.breakdish_guard_match_venue_mapping()
      SET search_path = pg_catalog, public, pg_temp;
    ALTER FUNCTION public.breakdish_record_match_venue_mapping()
      SET search_path = pg_catalog, public, pg_temp;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_audit_table_and_acl */
    CREATE TABLE public.super_admin_player_profile_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      actor_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
      target_user_id text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
      action varchar(32) NOT NULL CHECK (action = 'profile_updated'),
      changed_fields text[] NOT NULL CHECK (
        cardinality(changed_fields) BETWEEN 1 AND 3 AND
        changed_fields <@ ARRAY['display_name','location','biography']::text[]
      ),
      occurred_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
    );
    CREATE INDEX super_admin_player_profile_events_target_time
      ON public.super_admin_player_profile_events(target_user_id, occurred_at DESC, id DESC);
    REVOKE ALL ON TABLE public.super_admin_player_profile_events FROM PUBLIC;
    REVOKE ALL ON SEQUENCE public.super_admin_player_profile_events_id_seq FROM PUBLIC;
    REVOKE ALL ON TABLE public.super_admin_player_profile_events FROM ${apiRole};
    REVOKE ALL ON SEQUENCE public.super_admin_player_profile_events_id_seq FROM ${apiRole};

    DO $migration_018_effective_acl$ BEGIN
      IF pg_catalog.pg_has_role(${apiRoleLiteral}, ${functionOwnerLiteral}, 'MEMBER') THEN
        RAISE EXCEPTION 'API_DATABASE_ROLE must not be a member of the profile-function owner role.';
      END IF;
      IF pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'SELECT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'INSERT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'UPDATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'DELETE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'TRUNCATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'REFERENCES') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'TRIGGER') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'SELECT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'INSERT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'UPDATE') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'REFERENCES') OR
         pg_catalog.has_sequence_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events_id_seq', 'USAGE') OR
         pg_catalog.has_sequence_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events_id_seq', 'SELECT') OR
         pg_catalog.has_sequence_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events_id_seq', 'UPDATE') THEN
        RAISE EXCEPTION 'API_DATABASE_ROLE has inherited direct access to the profile audit table or identity sequence.';
      END IF;
    END $migration_018_effective_acl$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_audit_guard_trigger */
    GRANT SELECT (user_id, role) ON public.platform_roles TO ${PROFILE_FUNCTION_OWNER};
    GRANT SELECT (user_id, display_name, location, biography, updated_at),
          UPDATE (display_name, location, biography, updated_at)
      ON public.player_profiles TO ${PROFILE_FUNCTION_OWNER};
    GRANT INSERT (actor_user_id, target_user_id, action, changed_fields)
      ON public.super_admin_player_profile_events TO ${PROFILE_FUNCTION_OWNER};
    GRANT USAGE, SELECT ON SEQUENCE public.super_admin_player_profile_events_id_seq
      TO ${PROFILE_FUNCTION_OWNER};
    GRANT USAGE, CREATE ON SCHEMA public TO ${PROFILE_FUNCTION_OWNER};

    CREATE FUNCTION public.breakdish_super_admin_player_profile_events_guard() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    DECLARE actor_id text;
    BEGIN
      actor_id := nullif(pg_catalog.current_setting('breakdish.actor_user_id', true), '');
      IF actor_id IS NULL OR NEW.actor_user_id IS DISTINCT FROM actor_id OR NOT EXISTS (
        SELECT 1 FROM public.platform_roles
         WHERE user_id = actor_id AND role = 'super_admin'
      ) THEN
        RAISE EXCEPTION 'Player profile administration requires a verified Super Admin actor.'
          USING ERRCODE = '23514', CONSTRAINT = 'super_admin_player_profile_actor_required';
      END IF;
      RETURN NEW;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_super_admin_player_profile_events_guard() FROM PUBLIC;
    CREATE TRIGGER super_admin_player_profile_events_guard
      BEFORE INSERT ON public.super_admin_player_profile_events
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_super_admin_player_profile_events_guard();
    -- CREATE TRIGGER requires the migration executor to hold EXECUTE on the
    -- trigger function. Create the trigger while the executor still owns it,
    -- then transfer ownership to the isolated NOLOGIN role.
    ALTER FUNCTION public.breakdish_super_admin_player_profile_events_guard() OWNER TO ${PROFILE_FUNCTION_OWNER};
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_append_only_triggers */
    CREATE FUNCTION public.breakdish_super_admin_player_profile_events_append_only() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      RAISE EXCEPTION 'Super Admin player profile history is append-only.'
        USING ERRCODE = '55000', CONSTRAINT = 'super_admin_player_profile_events_append_only';
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_super_admin_player_profile_events_append_only() FROM PUBLIC;
    CREATE TRIGGER super_admin_player_profile_events_immutable
      BEFORE UPDATE OR DELETE ON public.super_admin_player_profile_events
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_super_admin_player_profile_events_append_only();
    CREATE TRIGGER super_admin_player_profile_events_no_truncate
      BEFORE TRUNCATE ON public.super_admin_player_profile_events
      FOR EACH STATEMENT EXECUTE FUNCTION public.breakdish_super_admin_player_profile_events_append_only();
    ALTER FUNCTION public.breakdish_super_admin_player_profile_events_append_only() OWNER TO ${PROFILE_FUNCTION_OWNER};
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_profile_reader */
    CREATE FUNCTION public.breakdish_read_super_admin_player_profile(
      p_actor_user_id text, p_target_user_id text
    ) RETURNS TABLE(display_name varchar, location varchar, biography varchar, updated_at timestamptz)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128 OR
         p_target_user_id IS NULL OR length(p_target_user_id) NOT BETWEEN 1 AND 128 THEN
        RAISE EXCEPTION 'A valid actor and target account are required.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_account_id';
      END IF;
      -- Migration 011 makes Super Admin assignments immutable/removal-protected;
      -- the read check needs only column SELECT and does not request a row lock.
      IF NOT EXISTS (SELECT 1 FROM public.platform_roles
        WHERE user_id = p_actor_user_id AND role = 'super_admin') THEN
        RAISE EXCEPTION 'Only the BREAK DISH Super Admin can view player profile details.'
          USING ERRCODE = '42501', CONSTRAINT = 'super_admin_player_profile_role_required';
      END IF;
      RETURN QUERY
        SELECT profile.display_name, profile.location, profile.biography, profile.updated_at
          FROM public.player_profiles AS profile
         WHERE profile.user_id = p_target_user_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The player profile could not be found.'
          USING ERRCODE = 'P0002', CONSTRAINT = 'super_admin_player_profile_not_found';
      END IF;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_read_super_admin_player_profile(text,text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.breakdish_read_super_admin_player_profile(text,text) TO ${apiRole};
    -- Preserve the narrow API EXECUTE grant before transferring ownership;
    -- the migration executor deliberately does not inherit owner privileges.
    ALTER FUNCTION public.breakdish_read_super_admin_player_profile(text,text) OWNER TO ${PROFILE_FUNCTION_OWNER};
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_profile_writer */
    CREATE FUNCTION public.breakdish_update_super_admin_player_profile(
      p_actor_user_id text, p_target_user_id text, p_profile jsonb
    ) RETURNS TABLE(display_name varchar, location varchar, biography varchar, updated_at timestamptz)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      v_fields text[] := ARRAY[]::text[];
      v_display_name varchar(80);
      v_location varchar(120);
      v_biography varchar(500);
      v_updated_at timestamptz;
    BEGIN
      IF p_actor_user_id IS NULL OR length(p_actor_user_id) NOT BETWEEN 1 AND 128 OR
         p_target_user_id IS NULL OR length(p_target_user_id) NOT BETWEEN 1 AND 128 THEN
        RAISE EXCEPTION 'A valid actor and target account are required.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_account_id';
      END IF;
      IF p_profile IS NULL OR pg_catalog.jsonb_typeof(p_profile) IS DISTINCT FROM 'object' OR
         p_profile = '{}'::jsonb OR EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_object_keys(p_profile) AS submitted(key)
            WHERE key NOT IN ('displayName','location','biography')
         ) THEN
        RAISE EXCEPTION 'Only display name, location and biography may be edited.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_fields';
      END IF;
      IF p_profile ? 'displayName' AND (
        pg_catalog.jsonb_typeof(p_profile->'displayName') IS DISTINCT FROM 'string' OR
        pg_catalog.char_length(pg_catalog.btrim(p_profile->>'displayName')) NOT BETWEEN 1 AND 80
      ) THEN
        RAISE EXCEPTION 'Display name must contain 1 to 80 characters.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_display_name';
      END IF;
      IF p_profile ? 'location' AND pg_catalog.jsonb_typeof(p_profile->'location') NOT IN ('string','null') THEN
        RAISE EXCEPTION 'Location must be text or null.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_location';
      END IF;
      IF p_profile ? 'location' AND pg_catalog.char_length(pg_catalog.btrim(coalesce(p_profile->>'location',''))) > 120 THEN
        RAISE EXCEPTION 'Location must be 120 characters or fewer.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_location';
      END IF;
      IF p_profile ? 'biography' AND pg_catalog.jsonb_typeof(p_profile->'biography') NOT IN ('string','null') THEN
        RAISE EXCEPTION 'Biography must be text or null.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_biography';
      END IF;
      IF p_profile ? 'biography' AND pg_catalog.char_length(pg_catalog.btrim(coalesce(p_profile->>'biography',''))) > 500 THEN
        RAISE EXCEPTION 'Biography must be 500 characters or fewer.'
          USING ERRCODE = '22023', CONSTRAINT = 'super_admin_player_profile_biography';
      END IF;

      IF NOT EXISTS (SELECT 1 FROM public.platform_roles
        WHERE user_id = p_actor_user_id AND role = 'super_admin') THEN
        RAISE EXCEPTION 'Only the BREAK DISH Super Admin can edit player profiles.'
          USING ERRCODE = '42501', CONSTRAINT = 'super_admin_player_profile_role_required';
      END IF;

      PERFORM pg_catalog.set_config('breakdish.actor_user_id', p_actor_user_id, true);
      UPDATE public.player_profiles AS profile SET
        display_name = CASE WHEN p_profile ? 'displayName' THEN pg_catalog.btrim(p_profile->>'displayName') ELSE profile.display_name END,
        location = CASE WHEN p_profile ? 'location' THEN nullif(pg_catalog.btrim(p_profile->>'location'), '') ELSE profile.location END,
        biography = CASE WHEN p_profile ? 'biography' THEN nullif(pg_catalog.btrim(p_profile->>'biography'), '') ELSE profile.biography END,
        updated_at = pg_catalog.clock_timestamp()
       WHERE profile.user_id = p_target_user_id
       RETURNING profile.display_name, profile.location, profile.biography, profile.updated_at
       INTO v_display_name, v_location, v_biography, v_updated_at;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The player profile could not be found.'
          USING ERRCODE = 'P0002', CONSTRAINT = 'super_admin_player_profile_not_found';
      END IF;

      IF p_profile ? 'displayName' THEN v_fields := pg_catalog.array_append(v_fields, 'display_name'); END IF;
      IF p_profile ? 'location' THEN v_fields := pg_catalog.array_append(v_fields, 'location'); END IF;
      IF p_profile ? 'biography' THEN v_fields := pg_catalog.array_append(v_fields, 'biography'); END IF;
      INSERT INTO public.super_admin_player_profile_events(actor_user_id,target_user_id,action,changed_fields)
        VALUES(p_actor_user_id,p_target_user_id,'profile_updated',v_fields);
      RETURN QUERY SELECT v_display_name, v_location, v_biography, v_updated_at;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_update_super_admin_player_profile(text,text,jsonb) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.breakdish_update_super_admin_player_profile(text,text,jsonb) TO ${apiRole};
    ALTER FUNCTION public.breakdish_update_super_admin_player_profile(text,text,jsonb) OWNER TO ${PROFILE_FUNCTION_OWNER};
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 018_final_owner_isolation */
    DO $migration_018_owner_isolation$ DECLARE
      owner_role_oid oid;
      owner_is_safe boolean;
      migration_role_oid oid;
      migration_role_is_superuser boolean;
      owner_membership_set boolean;
      owner_membership_inherit boolean;
      owner_membership_admin boolean;
    BEGIN
      SELECT oid, NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
             AND NOT rolreplication AND NOT rolbypassrls
        INTO owner_role_oid, owner_is_safe
        FROM pg_catalog.pg_roles WHERE rolname = ${functionOwnerLiteral};
      SELECT oid, rolsuper INTO migration_role_oid, migration_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname = current_user;
      EXECUTE pg_catalog.format(
        'GRANT %I TO %I WITH SET FALSE, INHERIT FALSE',
        ${functionOwnerLiteral}, current_user
      );
      -- PostgreSQL 16 gives a non-superuser CREATEROLE creator an ADMIN
      -- membership that is not revocable by that creator. That trusted
      -- migration administrator can add a new SET/INHERIT membership later;
      -- keep its current memberships non-inheriting and non-SETtable and do
      -- not describe this owner as isolated from the database administrator.
      SELECT coalesce(bool_or(set_option), false),
             coalesce(bool_or(inherit_option), false),
             coalesce(bool_or(admin_option), false)
        INTO owner_membership_set, owner_membership_inherit, owner_membership_admin
        FROM pg_catalog.pg_auth_members
       WHERE roleid = owner_role_oid AND member = migration_role_oid;
      IF owner_role_oid IS NULL OR owner_is_safe IS DISTINCT FROM true OR
         owner_membership_set IS DISTINCT FROM false OR
         owner_membership_inherit IS DISTINCT FROM false OR
         (NOT migration_role_is_superuser AND owner_membership_admin IS DISTINCT FROM true) OR
         pg_catalog.pg_has_role(${apiRoleLiteral}, owner_role_oid, 'MEMBER') OR
         pg_catalog.has_schema_privilege(${apiRoleLiteral}, 'public', 'CREATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'SELECT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'INSERT') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'UPDATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'DELETE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'TRUNCATE') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'REFERENCES') OR
         pg_catalog.has_table_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'TRIGGER') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'SELECT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'INSERT') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'UPDATE') OR
         pg_catalog.has_any_column_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events', 'REFERENCES') OR
         pg_catalog.has_sequence_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events_id_seq', 'USAGE') OR
         pg_catalog.has_sequence_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events_id_seq', 'SELECT') OR
         pg_catalog.has_sequence_privilege(${apiRoleLiteral}, 'public.super_admin_player_profile_events_id_seq', 'UPDATE') THEN
        RAISE EXCEPTION 'Migration 018 could not establish the exact isolated function-owner and profile API grants.';
      END IF;
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles AS candidate
         WHERE NOT candidate.rolsuper AND candidate.oid <> migration_role_oid
           -- pg_has_role(role, same_role, privilege) is true by identity;
           -- the NOLOGIN owner is not an external principal or membership leak.
           AND candidate.oid <> owner_role_oid
           AND (
             pg_catalog.pg_has_role(candidate.oid, owner_role_oid, 'SET') OR
             pg_catalog.pg_has_role(candidate.oid, owner_role_oid, 'USAGE') OR
             pg_catalog.pg_has_role(candidate.oid, owner_role_oid, 'MEMBER WITH ADMIN OPTION')
           )
      ) THEN
        RAISE EXCEPTION 'Migration 018 found an unexpected non-superuser with SET, inherited-use, or ADMIN authority over the function owner.';
      END IF;
    END $migration_018_owner_isolation$;

    REVOKE CREATE ON SCHEMA public FROM ${PROFILE_FUNCTION_OWNER};
  `);
};

export const down = (pgm) => {
  const { identifier: apiRole } = configuredProfileApiRole();
  const functionOwnerLiteral = `'${PROFILE_FUNCTION_OWNER}'`;
  pgm.sql(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM public.super_admin_player_profile_events) THEN
        RAISE EXCEPTION 'Cannot roll back migration 018 after a Super Admin profile edit has been audited.';
      END IF;
    END $$;
    DO $migration_018_down_owner_access$ DECLARE
      function_owner_oid oid;
      migration_role_oid oid;
      migration_role_is_superuser boolean;
      migration_role_can_create_roles boolean;
      has_admin_option boolean;
    BEGIN
      SELECT oid, rolsuper, rolcreaterole INTO migration_role_oid,
             migration_role_is_superuser, migration_role_can_create_roles
        FROM pg_catalog.pg_roles WHERE rolname = current_user;
      SELECT oid INTO function_owner_oid FROM pg_catalog.pg_roles WHERE rolname = ${PROFILE_FUNCTION_OWNER};
      SELECT coalesce(bool_or(admin_option), false) INTO has_admin_option FROM pg_catalog.pg_auth_members
       WHERE roleid = function_owner_oid AND member = migration_role_oid;
      IF function_owner_oid IS NULL OR
         NOT migration_role_is_superuser AND
           (NOT migration_role_can_create_roles OR has_admin_option IS DISTINCT FROM true) THEN
        RAISE EXCEPTION 'Migration 018 rollback requires the original CREATEROLE executor with its isolated-owner ADMIN membership or a superuser.';
      END IF;
      EXECUTE pg_catalog.format(
        'GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
        ${functionOwnerLiteral}, current_user
      );
    END $migration_018_down_owner_access$;
    DROP TRIGGER super_admin_player_profile_events_no_truncate ON public.super_admin_player_profile_events;
    DROP TRIGGER super_admin_player_profile_events_immutable ON public.super_admin_player_profile_events;
    DROP TRIGGER super_admin_player_profile_events_guard ON public.super_admin_player_profile_events;
    SET LOCAL ROLE ${PROFILE_FUNCTION_OWNER};
    REVOKE EXECUTE ON FUNCTION public.breakdish_read_super_admin_player_profile(text,text) FROM ${apiRole};
    REVOKE EXECUTE ON FUNCTION public.breakdish_update_super_admin_player_profile(text,text,jsonb) FROM ${apiRole};
    DROP FUNCTION public.breakdish_read_super_admin_player_profile(text,text);
    DROP FUNCTION public.breakdish_update_super_admin_player_profile(text,text,jsonb);
    DROP FUNCTION public.breakdish_super_admin_player_profile_events_append_only();
    DROP FUNCTION public.breakdish_super_admin_player_profile_events_guard();
    RESET ROLE;
    REVOKE INSERT (actor_user_id, target_user_id, action, changed_fields)
      ON public.super_admin_player_profile_events FROM ${PROFILE_FUNCTION_OWNER};
    REVOKE USAGE, SELECT ON SEQUENCE public.super_admin_player_profile_events_id_seq
      FROM ${PROFILE_FUNCTION_OWNER};
    DROP TABLE public.super_admin_player_profile_events;
    REVOKE SELECT (user_id, role) ON public.platform_roles FROM ${PROFILE_FUNCTION_OWNER};
    REVOKE SELECT (user_id, display_name, location, biography, updated_at),
            UPDATE (display_name, location, biography, updated_at)
      ON public.player_profiles FROM ${PROFILE_FUNCTION_OWNER};
    REVOKE USAGE, CREATE ON SCHEMA public FROM ${PROFILE_FUNCTION_OWNER};
    DROP ROLE ${PROFILE_FUNCTION_OWNER};
    ALTER FUNCTION public.breakdish_guard_venue_location_verification()
      SET search_path = pg_catalog, public;
    ALTER FUNCTION public.breakdish_guard_match_venue_mapping()
      SET search_path = pg_catalog, public;
    ALTER FUNCTION public.breakdish_record_match_venue_mapping()
      SET search_path = pg_catalog, public;
  `);
};
