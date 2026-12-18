const API_ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const VENUE_AUDIT_FUNCTION_OWNER = "breakdish_profile_fn_owner";

function configuredApiRole() {
  const role = process.env.API_DATABASE_ROLE?.trim();
  if (!role || !API_ROLE_PATTERN.test(role)) {
    throw new Error("Migration 020 requires a valid API_DATABASE_ROLE for its audit-write boundary checks.");
  }
  return {
    literal: `'${role.replaceAll("'", "''")}'`
  };
}

const REQUIRED_AUDIT_COLUMNS = ["match_id", "old_venue_id", "new_venue_id", "actor_user_id", "reason"];

const DOWN_SQL = `
  DO $migration_020_forward_only$ BEGIN
    RAISE EXCEPTION 'Migration 020 is forward-only; use a separately reviewed forward repair.';
  END $migration_020_forward_only$;
`;

export const up = (pgm) => {
  const { literal: apiRoleLiteral } = configuredApiRole();
  const requiredColumnsSql = REQUIRED_AUDIT_COLUMNS.map((column) => `'${column}'`).join(", ");

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 020_venue_audit_owner_transfer */
    DO $migration_020_venue_audit_owner_transfer$ DECLARE
      function_owner_oid oid;
      target_owner_oid oid;
      audit_table_owner_oid oid;
      current_role_oid oid;
      current_role_is_superuser boolean;
      target_owner_is_safe boolean;
      owner_admin boolean;
      owner_set boolean;
      owner_inherit boolean;
    BEGIN
      SELECT proc.proowner INTO function_owner_oid
        FROM pg_catalog.pg_proc AS proc
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid=proc.pronamespace
       WHERE schema.nspname='public' AND proc.proname='breakdish_record_match_venue_mapping'
         AND pg_catalog.pg_get_function_identity_arguments(proc.oid)='';
      SELECT oid, NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
             AND NOT rolreplication AND NOT rolbypassrls
        INTO target_owner_oid, target_owner_is_safe
        FROM pg_catalog.pg_roles WHERE rolname='${VENUE_AUDIT_FUNCTION_OWNER}';
      SELECT relation.relowner INTO audit_table_owner_oid
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid=relation.relnamespace
       WHERE schema.nspname='public' AND relation.relname='match_venue_mapping_events'
         AND relation.relkind IN ('r','p');
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname=current_user;
      SELECT coalesce(bool_or(membership.admin_option),false),
             coalesce(bool_or(membership.set_option),false),
             coalesce(bool_or(membership.inherit_option),false)
        INTO owner_admin, owner_set, owner_inherit
        FROM pg_catalog.pg_auth_members AS membership
       WHERE membership.roleid=target_owner_oid AND membership.member=current_role_oid;

      IF function_owner_oid IS NULL OR target_owner_oid IS NULL OR audit_table_owner_oid IS NULL OR
         target_owner_is_safe IS DISTINCT FROM true OR target_owner_oid=audit_table_owner_oid OR
         pg_catalog.has_schema_privilege(target_owner_oid,'public','CREATE') THEN
        RAISE EXCEPTION 'Migration 020 requires the existing safe NOLOGIN function owner, venue-audit table, and distinct ownership boundary.';
      END IF;

      IF function_owner_oid <> target_owner_oid THEN
        IF NOT current_role_is_superuser AND (
          function_owner_oid <> current_role_oid OR owner_admin IS DISTINCT FROM true OR
          owner_set IS DISTINCT FROM false OR owner_inherit IS DISTINCT FROM false OR
          NOT pg_catalog.has_schema_privilege(current_role_oid,'public','CREATE WITH GRANT OPTION')
        ) THEN
          RAISE EXCEPTION 'Migration 020 cannot safely transfer the legacy venue-audit function owner under the current executor.';
        END IF;

        EXECUTE pg_catalog.format('GRANT CREATE ON SCHEMA public TO %I','${VENUE_AUDIT_FUNCTION_OWNER}');
        IF NOT current_role_is_superuser THEN
          EXECUTE pg_catalog.format(
            'GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
            '${VENUE_AUDIT_FUNCTION_OWNER}',current_user
          );
        END IF;
        EXECUTE pg_catalog.format(
          'ALTER FUNCTION public.breakdish_record_match_venue_mapping() OWNER TO %I',
          '${VENUE_AUDIT_FUNCTION_OWNER}'
        );
        EXECUTE pg_catalog.format('REVOKE CREATE ON SCHEMA public FROM %I','${VENUE_AUDIT_FUNCTION_OWNER}');
        IF NOT current_role_is_superuser THEN
          EXECUTE pg_catalog.format(
            'GRANT %I TO %I WITH SET FALSE, INHERIT FALSE',
            '${VENUE_AUDIT_FUNCTION_OWNER}',current_user
          );
        END IF;
      END IF;
    END $migration_020_venue_audit_owner_transfer$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 020_venue_mapping_audit_preflight */
    DO $migration_020_venue_audit_preflight$ DECLARE
      venue_audit_function_oid oid;
      venue_audit_function_owner_oid oid;
      venue_audit_function_owner_name name;
      target_function_owner_oid oid;
      target_function_owner_safe boolean;
      venue_audit_table_oid oid;
      venue_audit_table_owner_oid oid;
      current_role_oid oid;
      current_role_is_superuser boolean;
      function_is_security_definer boolean;
      function_owner_admin boolean;
      function_owner_set boolean;
      function_owner_inherit boolean;
      api_role_oid oid;
      missing_required_insert boolean;
    BEGIN
      SELECT proc.oid, proc.proowner, owner_role.rolname, proc.prosecdef
        INTO venue_audit_function_oid, venue_audit_function_owner_oid,
             venue_audit_function_owner_name, function_is_security_definer
        FROM pg_catalog.pg_proc AS proc
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = proc.pronamespace
        JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = proc.proowner
       WHERE schema.nspname = 'public'
         AND proc.proname = 'breakdish_record_match_venue_mapping'
         AND pg_catalog.pg_get_function_identity_arguments(proc.oid) = '';
      SELECT relation.oid, relation.relowner
        INTO venue_audit_table_oid, venue_audit_table_owner_oid
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = relation.relnamespace
       WHERE schema.nspname = 'public' AND relation.relname = 'match_venue_mapping_events'
         AND relation.relkind IN ('r','p');
      SELECT oid, rolsuper INTO current_role_oid, current_role_is_superuser
        FROM pg_catalog.pg_roles WHERE rolname = current_user;
      SELECT oid INTO api_role_oid FROM pg_catalog.pg_roles WHERE rolname = ${apiRoleLiteral};
      SELECT oid, NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
             AND NOT rolreplication AND NOT rolbypassrls
        INTO target_function_owner_oid, target_function_owner_safe
        FROM pg_catalog.pg_roles WHERE rolname = '${VENUE_AUDIT_FUNCTION_OWNER}';

      SELECT coalesce(bool_or(membership.admin_option), false),
             coalesce(bool_or(membership.set_option), false),
             coalesce(bool_or(membership.inherit_option), false)
        INTO function_owner_admin, function_owner_set, function_owner_inherit
        FROM pg_catalog.pg_auth_members AS membership
       WHERE membership.roleid = target_function_owner_oid
         AND membership.member = current_role_oid;

      IF venue_audit_function_oid IS NULL OR venue_audit_table_oid IS NULL OR api_role_oid IS NULL OR
         target_function_owner_oid IS NULL OR target_function_owner_safe IS DISTINCT FROM true OR
         function_is_security_definer IS DISTINCT FROM true OR
         NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc AS proc
            WHERE proc.oid = venue_audit_function_oid
              AND proc.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
         ) THEN
        RAISE EXCEPTION 'Migration 020 requires the existing SECURITY DEFINER venue-audit function, hardened search_path, audit table, and configured API role.';
      END IF;
      IF venue_audit_function_owner_oid = venue_audit_table_owner_oid OR
         pg_catalog.has_schema_privilege(venue_audit_function_owner_oid, 'public', 'CREATE') THEN
        RAISE EXCEPTION 'Migration 020 requires the dedicated function owner to remain distinct from the audit-table owner and without public-schema CREATE.';
      END IF;
      IF NOT current_role_is_superuser AND (
        function_owner_admin IS DISTINCT FROM true OR
        function_owner_set IS DISTINCT FROM false OR
        function_owner_inherit IS DISTINCT FROM false OR
        NOT pg_catalog.has_schema_privilege(current_role_oid, 'public', 'CREATE WITH GRANT OPTION')
      ) THEN
        RAISE EXCEPTION 'Migration 020 requires the Migration 018 administrator membership and grant authority to temporarily SET the existing function owner.';
      END IF;
      IF api_role_oid = venue_audit_function_owner_oid OR api_role_oid = venue_audit_table_owner_oid OR
         pg_catalog.pg_has_role(api_role_oid, venue_audit_function_owner_oid, 'MEMBER') THEN
        RAISE EXCEPTION 'Migration 020 refuses an API role that owns or inherits venue-audit function-owner or table privileges.';
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_class AS relation
        CROSS JOIN LATERAL pg_catalog.aclexplode(
          coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
        ) AS acl
        WHERE relation.oid = venue_audit_table_oid AND acl.grantee = 0
          AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
      ) OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute AS attribute
        CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
        WHERE attribute.attrelid = venue_audit_table_oid AND attribute.attnum > 0
          AND NOT attribute.attisdropped AND acl.grantee = 0
          AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','REFERENCES')
      ) THEN
        RAISE EXCEPTION 'Migration 020 refuses PUBLIC write privileges on the venue-audit table.';
      END IF;
      IF (
        SELECT count(*) FROM pg_catalog.pg_trigger AS trigger_row
         WHERE trigger_row.tgrelid = venue_audit_table_oid
           AND NOT trigger_row.tgisinternal AND trigger_row.tgenabled = 'O'
           AND trigger_row.tgname IN ('match_venue_mapping_events_immutable', 'match_venue_mapping_events_no_truncate')
      ) <> 2 OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
         WHERE constraint_row.conrelid = venue_audit_table_oid
           AND constraint_row.conname = 'match_venue_mapping_events_check'
           AND constraint_row.convalidated
      ) OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
         WHERE constraint_row.conrelid = venue_audit_table_oid
           AND constraint_row.conname = 'match_venue_mapping_events_reason_check'
           AND constraint_row.convalidated
      ) OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
         WHERE trigger_row.tgrelid = 'public.matches'::regclass
           AND trigger_row.tgname = 'matches_venue_mapping_guard'
           AND trigger_row.tgenabled = 'O' AND NOT trigger_row.tgisinternal
           AND trigger_row.tgfoid = 'public.breakdish_guard_match_venue_mapping()'::regprocedure
      ) OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
         WHERE trigger_row.tgrelid = 'public.matches'::regclass
           AND trigger_row.tgname = 'matches_venue_mapping_audit'
           AND trigger_row.tgenabled = 'O' AND NOT trigger_row.tgisinternal
           AND trigger_row.tgfoid = venue_audit_function_oid
      ) THEN
        RAISE EXCEPTION 'Migration 020 requires the existing venue guard/audit triggers, validated history constraints, and enabled append-only triggers.';
      END IF;
      IF pg_catalog.has_table_privilege(api_role_oid, venue_audit_table_oid, 'INSERT') OR
         pg_catalog.has_any_column_privilege(api_role_oid, venue_audit_table_oid, 'INSERT') OR
         pg_catalog.has_table_privilege(api_role_oid, venue_audit_table_oid, 'UPDATE') OR
         pg_catalog.has_any_column_privilege(api_role_oid, venue_audit_table_oid, 'UPDATE') OR
         pg_catalog.has_table_privilege(api_role_oid, venue_audit_table_oid, 'DELETE') OR
         pg_catalog.has_table_privilege(api_role_oid, venue_audit_table_oid, 'TRUNCATE') OR
         pg_catalog.has_table_privilege(api_role_oid, venue_audit_table_oid, 'REFERENCES') OR
         pg_catalog.has_table_privilege(api_role_oid, venue_audit_table_oid, 'TRIGGER') OR
         pg_catalog.has_any_column_privilege(api_role_oid, venue_audit_table_oid, 'REFERENCES') OR
         pg_catalog.pg_has_role(api_role_oid, venue_audit_function_owner_oid, 'MEMBER') THEN
        RAISE EXCEPTION 'Migration 020 requires the API runtime role to have no direct or inherited venue-audit write access.';
      END IF;

      IF venue_audit_function_owner_oid <> venue_audit_table_owner_oid AND (
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'SELECT') OR
        pg_catalog.has_any_column_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'SELECT') OR
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'INSERT') OR
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute AS attribute
           WHERE attribute.attrelid = venue_audit_table_oid AND attribute.attnum > 0
             AND NOT attribute.attisdropped
             AND attribute.attname NOT IN (${requiredColumnsSql})
             AND pg_catalog.has_column_privilege(
               venue_audit_function_owner_oid, venue_audit_table_oid, attribute.attname, 'INSERT'
             )
        ) OR
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'UPDATE') OR
        pg_catalog.has_any_column_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'UPDATE') OR
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'DELETE') OR
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'TRUNCATE') OR
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'REFERENCES') OR
        pg_catalog.has_any_column_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'REFERENCES') OR
        pg_catalog.has_table_privilege(venue_audit_function_owner_oid, venue_audit_table_oid, 'TRIGGER')
      ) THEN
        RAISE EXCEPTION 'Migration 020 requires a non-owner SECURITY DEFINER role to have only the required venue-audit column INSERT capability.';
      END IF;

      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.unnest(ARRAY[${requiredColumnsSql}]::text[]) AS required(column_name)
        WHERE NOT pg_catalog.has_column_privilege(
          venue_audit_function_owner_oid, venue_audit_table_oid, required.column_name, 'INSERT'
        )
      ) INTO missing_required_insert;
      IF missing_required_insert THEN
        IF NOT current_role_is_superuser AND EXISTS (
          SELECT 1 FROM pg_catalog.unnest(ARRAY[${requiredColumnsSql}]::text[]) AS required(column_name)
          WHERE NOT pg_catalog.has_column_privilege(
            current_role_oid, venue_audit_table_oid, required.column_name, 'INSERT WITH GRANT OPTION'
          )
        ) THEN
          RAISE EXCEPTION 'Migration 020 cannot safely establish the exact venue-audit column INSERT grant for its function owner.';
        END IF;
        EXECUTE pg_catalog.format(
          'GRANT INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason) ON TABLE public.match_venue_mapping_events TO %I',
          venue_audit_function_owner_name
        );
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_catalog.unnest(ARRAY[${requiredColumnsSql}]::text[]) AS required(column_name)
        WHERE NOT pg_catalog.has_column_privilege(
          venue_audit_function_owner_oid, venue_audit_table_oid, required.column_name, 'INSERT'
        )
      ) THEN
        RAISE EXCEPTION 'Migration 020 could not verify the venue-audit function owner column INSERT capability.';
      END IF;

      -- CREATE OR REPLACE preserves the existing owner and ACL. Keep that
      -- owner identity within this migration transaction for a postcondition.
      PERFORM pg_catalog.set_config(
        'breakdish.migration_020_venue_audit_owner_oid', venue_audit_function_owner_oid::text, true
      );
    END $migration_020_venue_audit_preflight$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 020_venue_audit_owner_prepare */
    DO $migration_020_venue_audit_owner_prepare$ BEGIN
      IF NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
        EXECUTE pg_catalog.format(
          'GRANT %I TO %I WITH SET TRUE, INHERIT FALSE',
          '${VENUE_AUDIT_FUNCTION_OWNER}', current_user
        );
      END IF;
      EXECUTE pg_catalog.format(
        'GRANT CREATE ON SCHEMA public TO %I', '${VENUE_AUDIT_FUNCTION_OWNER}'
      );
    END $migration_020_venue_audit_owner_prepare$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 020_venue_mapping_audit_noop */
    SET LOCAL ROLE ${VENUE_AUDIT_FUNCTION_OWNER};
    CREATE OR REPLACE FUNCTION public.breakdish_record_match_venue_mapping() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    DECLARE
      actor_id text;
      reason_text text;
    BEGIN
      IF TG_OP = 'UPDATE' AND NEW.venue_id IS NOT DISTINCT FROM OLD.venue_id THEN
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT' AND NEW.venue_id IS NULL THEN
        RETURN NULL;
      END IF;

      actor_id := nullif(pg_catalog.current_setting('breakdish.actor_user_id', true), '');
      reason_text := nullif(pg_catalog.current_setting('breakdish.venue_mapping_reason', true), '');
      IF actor_id IS NULL OR reason_text IS NULL OR pg_catalog.char_length(pg_catalog.btrim(reason_text)) = 0 OR
         pg_catalog.char_length(reason_text) > 1000 THEN
        RAISE EXCEPTION 'A verified actor and non-empty reason are required for a venue mapping audit event.'
          USING ERRCODE = '23514', CONSTRAINT = 'match_venue_mapping_actor_reason_required';
      END IF;

      INSERT INTO public.match_venue_mapping_events(
        match_id, old_venue_id, new_venue_id, actor_user_id, reason
      ) VALUES (
        NEW.id,
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.venue_id END,
        NEW.venue_id,
        actor_id,
        reason_text
      );
      RETURN NULL;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.breakdish_record_match_venue_mapping() FROM PUBLIC;
    RESET ROLE;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 020_venue_audit_owner_restore */
    DO $migration_020_venue_audit_owner_restore$ BEGIN
      EXECUTE pg_catalog.format(
        'REVOKE CREATE ON SCHEMA public FROM %I', '${VENUE_AUDIT_FUNCTION_OWNER}'
      );
      IF NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
        EXECUTE pg_catalog.format(
          'GRANT %I TO %I WITH SET FALSE, INHERIT FALSE',
          '${VENUE_AUDIT_FUNCTION_OWNER}', current_user
        );
      END IF;
    END $migration_020_venue_audit_owner_restore$;
  `);

  pgm.sql(`
    /* BREAK_DISH_MIGRATION_STEP: 020_venue_mapping_audit_postflight */
    DO $migration_020_venue_audit_postflight$ DECLARE
      expected_owner_oid oid;
      actual_owner_oid oid;
      actual_table_owner_oid oid;
      function_oid oid;
      table_oid oid;
      api_role_oid oid;
      function_owner_admin boolean;
      function_owner_set boolean;
      function_owner_inherit boolean;
    BEGIN
      expected_owner_oid := nullif(
        pg_catalog.current_setting('breakdish.migration_020_venue_audit_owner_oid', true), ''
      )::oid;
      SELECT proc.oid, proc.proowner INTO function_oid, actual_owner_oid
        FROM pg_catalog.pg_proc AS proc
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = proc.pronamespace
       WHERE schema.nspname = 'public' AND proc.proname = 'breakdish_record_match_venue_mapping'
         AND pg_catalog.pg_get_function_identity_arguments(proc.oid) = '';
      SELECT relation.oid, relation.relowner INTO table_oid, actual_table_owner_oid
        FROM pg_catalog.pg_class AS relation
        JOIN pg_catalog.pg_namespace AS schema ON schema.oid = relation.relnamespace
       WHERE schema.nspname = 'public' AND relation.relname = 'match_venue_mapping_events'
         AND relation.relkind IN ('r','p');
      SELECT oid INTO api_role_oid FROM pg_catalog.pg_roles WHERE rolname = ${apiRoleLiteral};
      SELECT coalesce(bool_or(membership.admin_option), false),
             coalesce(bool_or(membership.set_option), false),
             coalesce(bool_or(membership.inherit_option), false)
        INTO function_owner_admin, function_owner_set, function_owner_inherit
        FROM pg_catalog.pg_auth_members AS membership
       WHERE membership.roleid = actual_owner_oid
         AND membership.member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user);

      IF expected_owner_oid IS NULL OR actual_owner_oid IS DISTINCT FROM expected_owner_oid OR
         actual_owner_oid = actual_table_owner_oid OR
         api_role_oid IS NULL OR
         NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc AS proc
            WHERE proc.oid = function_oid AND proc.prosecdef
              AND proc.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
         ) OR
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_proc AS proc
           CROSS JOIN LATERAL pg_catalog.aclexplode(
             coalesce(proc.proacl, pg_catalog.acldefault('f', proc.proowner))
           ) AS acl
           WHERE proc.oid = function_oid AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
         ) OR
         pg_catalog.has_table_privilege(api_role_oid, table_oid, 'INSERT') OR
         pg_catalog.has_any_column_privilege(api_role_oid, table_oid, 'INSERT') OR
         pg_catalog.has_table_privilege(api_role_oid, table_oid, 'UPDATE') OR
         pg_catalog.has_any_column_privilege(api_role_oid, table_oid, 'UPDATE') OR
         pg_catalog.has_table_privilege(api_role_oid, table_oid, 'DELETE') OR
         pg_catalog.has_table_privilege(api_role_oid, table_oid, 'TRUNCATE') OR
         pg_catalog.has_table_privilege(api_role_oid, table_oid, 'REFERENCES') OR
         pg_catalog.has_table_privilege(api_role_oid, table_oid, 'TRIGGER') OR
         pg_catalog.has_any_column_privilege(api_role_oid, table_oid, 'REFERENCES') OR
         pg_catalog.has_schema_privilege(actual_owner_oid, 'public', 'CREATE') OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'SELECT') OR
         pg_catalog.has_any_column_privilege(actual_owner_oid, table_oid, 'SELECT') OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'INSERT') OR
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute AS attribute
            WHERE attribute.attrelid = table_oid AND attribute.attnum > 0
              AND NOT attribute.attisdropped
              AND attribute.attname NOT IN (${requiredColumnsSql})
              AND pg_catalog.has_column_privilege(actual_owner_oid, table_oid, attribute.attname, 'INSERT')
         ) OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'UPDATE') OR
         pg_catalog.has_any_column_privilege(actual_owner_oid, table_oid, 'UPDATE') OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'DELETE') OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'TRUNCATE') OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'REFERENCES') OR
         pg_catalog.has_any_column_privilege(actual_owner_oid, table_oid, 'REFERENCES') OR
         pg_catalog.has_table_privilege(actual_owner_oid, table_oid, 'TRIGGER') OR
         EXISTS (
           SELECT 1 FROM pg_catalog.unnest(ARRAY[${requiredColumnsSql}]::text[]) AS required(column_name)
            WHERE NOT pg_catalog.has_column_privilege(
              actual_owner_oid, table_oid, required.column_name, 'INSERT'
            )
         ) OR
         (NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AND
           (function_owner_admin IS DISTINCT FROM true OR function_owner_set IS DISTINCT FROM false OR
            function_owner_inherit IS DISTINCT FROM false)) OR
         (SELECT count(*) FROM pg_catalog.pg_trigger AS trigger_row
           WHERE trigger_row.tgrelid = table_oid AND NOT trigger_row.tgisinternal
             AND trigger_row.tgenabled = 'O'
             AND trigger_row.tgname IN ('match_venue_mapping_events_immutable', 'match_venue_mapping_events_no_truncate')) <> 2 OR
         NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
            WHERE constraint_row.conrelid = table_oid
              AND constraint_row.conname = 'match_venue_mapping_events_check'
              AND constraint_row.convalidated
         ) OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
            WHERE constraint_row.conrelid = table_oid
              AND constraint_row.conname = 'match_venue_mapping_events_reason_check'
              AND constraint_row.convalidated
         ) OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
            WHERE trigger_row.tgrelid = 'public.matches'::regclass
              AND trigger_row.tgname = 'matches_venue_mapping_guard'
              AND trigger_row.tgenabled = 'O' AND NOT trigger_row.tgisinternal
              AND trigger_row.tgfoid = 'public.breakdish_guard_match_venue_mapping()'::regprocedure
         ) OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
            WHERE trigger_row.tgrelid = 'public.matches'::regclass
              AND trigger_row.tgname = 'matches_venue_mapping_audit'
              AND trigger_row.tgenabled = 'O' AND NOT trigger_row.tgisinternal
              AND trigger_row.tgfoid = function_oid
         ) THEN
        RAISE EXCEPTION 'Migration 020 failed its venue-audit owner, SECURITY DEFINER, search_path, PUBLIC EXECUTE, or API write-boundary verification.';
      END IF;
    END $migration_020_venue_audit_postflight$;
  `);
};

export const down = (pgm) => {
  pgm.sql(DOWN_SQL);
};

export const migrationSource = Object.freeze({ down: DOWN_SQL });
