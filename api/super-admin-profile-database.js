import { Pool } from "pg";

const PROFILE_FUNCTION_OWNER = "breakdish_profile_fn_owner";
const ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u;
const ALLOWED_PROFILE_QUERIES = new Set([
  "SELECT * FROM public.breakdish_read_super_admin_player_profile($1, $2)",
  "SELECT * FROM public.breakdish_update_super_admin_player_profile($1, $2, $3::jsonb)"
]);

const IDENTITY_AND_GRANTS_SQL = `
  SELECT
    session_user::text AS session_role,
    current_user::text AS effective_role,
    expected_role.rolcanlogin,
    expected_role.rolinherit,
    expected_role.rolsuper,
    expected_role.rolcreatedb,
    expected_role.rolcreaterole,
    expected_role.rolreplication,
    expected_role.rolbypassrls,
    pg_catalog.has_function_privilege(current_user,
      pg_catalog.to_regprocedure('public.breakdish_read_super_admin_player_profile(text,text)'), 'EXECUTE')
      AS can_read_profile_function,
    pg_catalog.has_function_privilege(current_user,
      pg_catalog.to_regprocedure('public.breakdish_update_super_admin_player_profile(text,text,jsonb)'), 'EXECUTE')
      AS can_update_profile_function,
    pg_catalog.pg_has_role(current_user, $2, 'MEMBER') AS is_function_owner_member,
    pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_in_public,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'SELECT') AS can_select_profiles,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'INSERT') AS can_insert_profiles,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'UPDATE') AS can_update_profiles,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'DELETE') AS can_delete_profiles,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'TRUNCATE') AS can_truncate_profiles,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'REFERENCES') AS can_reference_profiles,
    pg_catalog.has_table_privilege(current_user, 'public.player_profiles', 'TRIGGER') AS can_trigger_profiles,
    pg_catalog.has_any_column_privilege(current_user, 'public.player_profiles', 'SELECT') AS can_select_profile_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.player_profiles', 'INSERT') AS can_insert_profile_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.player_profiles', 'UPDATE') AS can_update_profile_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.player_profiles', 'REFERENCES') AS can_reference_profile_columns,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'SELECT') AS can_select_platform_roles,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'INSERT') AS can_insert_platform_roles,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'UPDATE') AS can_update_platform_roles,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'DELETE') AS can_delete_platform_roles,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'TRUNCATE') AS can_truncate_platform_roles,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'REFERENCES') AS can_reference_platform_roles,
    pg_catalog.has_table_privilege(current_user, 'public.platform_roles', 'TRIGGER') AS can_trigger_platform_roles,
    pg_catalog.has_any_column_privilege(current_user, 'public.platform_roles', 'SELECT') AS can_select_platform_role_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.platform_roles', 'INSERT') AS can_insert_platform_role_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.platform_roles', 'UPDATE') AS can_update_platform_role_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.platform_roles', 'REFERENCES') AS can_reference_platform_role_columns,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'SELECT') AS can_select_accounts,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'INSERT') AS can_insert_accounts,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'UPDATE') AS can_update_accounts,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'DELETE') AS can_delete_accounts,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'TRUNCATE') AS can_truncate_accounts,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'REFERENCES') AS can_reference_accounts,
    pg_catalog.has_table_privilege(current_user, 'public."user"', 'TRIGGER') AS can_trigger_accounts,
    pg_catalog.has_any_column_privilege(current_user, 'public."user"', 'SELECT') AS can_select_account_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public."user"', 'INSERT') AS can_insert_account_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public."user"', 'UPDATE') AS can_update_account_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public."user"', 'REFERENCES') AS can_reference_account_columns,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'SELECT') AS can_select_audit,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'INSERT') AS can_insert_audit,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'UPDATE') AS can_update_audit,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'DELETE') AS can_delete_audit,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'TRUNCATE') AS can_truncate_audit,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'REFERENCES') AS can_reference_audit,
    pg_catalog.has_table_privilege(current_user, 'public.super_admin_player_profile_events', 'TRIGGER') AS can_trigger_audit,
    pg_catalog.has_any_column_privilege(current_user, 'public.super_admin_player_profile_events', 'SELECT') AS can_select_audit_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.super_admin_player_profile_events', 'INSERT') AS can_insert_audit_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.super_admin_player_profile_events', 'UPDATE') AS can_update_audit_columns,
    pg_catalog.has_any_column_privilege(current_user, 'public.super_admin_player_profile_events', 'REFERENCES') AS can_reference_audit_columns,
    pg_catalog.has_sequence_privilege(current_user, 'public.super_admin_player_profile_events_id_seq', 'USAGE') AS can_use_audit_sequence,
    pg_catalog.has_sequence_privilege(current_user, 'public.super_admin_player_profile_events_id_seq', 'UPDATE') AS can_update_audit_sequence,
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles AS owner_role
       WHERE owner_role.rolname = $2
         AND NOT owner_role.rolcanlogin
         AND NOT owner_role.rolsuper
         AND NOT owner_role.rolcreatedb
         AND NOT owner_role.rolcreaterole
         AND NOT owner_role.rolinherit
         AND NOT owner_role.rolreplication
         AND NOT owner_role.rolbypassrls
    ) AS function_owner_is_restricted,
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS proc
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = proc.proowner
       WHERE proc.oid = pg_catalog.to_regprocedure('public.breakdish_read_super_admin_player_profile(text,text)')
         AND proc.prosecdef
         AND owner_role.rolname = $2
         AND proc.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']::text[]
    ) AS read_function_is_restricted_definer,
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS proc
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = proc.proowner
       WHERE proc.oid = pg_catalog.to_regprocedure('public.breakdish_update_super_admin_player_profile(text,text,jsonb)')
         AND proc.prosecdef
         AND owner_role.rolname = $2
         AND proc.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']::text[]
    ) AS update_function_is_restricted_definer,
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles AS owner_role
       WHERE owner_role.rolname = $2
         AND pg_catalog.has_schema_privilege(owner_role.oid, 'public', 'USAGE')
         AND NOT pg_catalog.has_schema_privilege(owner_role.oid, 'public', 'CREATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'SELECT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'INSERT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'UPDATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'DELETE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'TRUNCATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'REFERENCES')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.player_profiles', 'TRIGGER')
         AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute AS column_info
            WHERE column_info.attrelid = 'public.player_profiles'::pg_catalog.regclass
              AND column_info.attnum > 0 AND NOT column_info.attisdropped
              AND (
                pg_catalog.has_column_privilege(owner_role.oid, 'public.player_profiles', column_info.attname, 'SELECT')
                  IS DISTINCT FROM (column_info.attname = ANY(ARRAY['user_id','display_name','location','biography','updated_at']::name[]))
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.player_profiles', column_info.attname, 'UPDATE')
                  IS DISTINCT FROM (column_info.attname = ANY(ARRAY['display_name','location','biography','updated_at']::name[]))
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.player_profiles', column_info.attname, 'INSERT')
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.player_profiles', column_info.attname, 'REFERENCES')
              )
         )
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'SELECT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'INSERT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'UPDATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'DELETE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'TRUNCATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'REFERENCES')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public."user"', 'TRIGGER')
         AND NOT pg_catalog.has_any_column_privilege(owner_role.oid, 'public."user"', 'SELECT')
         AND NOT pg_catalog.has_any_column_privilege(owner_role.oid, 'public."user"', 'INSERT')
         AND NOT pg_catalog.has_any_column_privilege(owner_role.oid, 'public."user"', 'UPDATE')
         AND NOT pg_catalog.has_any_column_privilege(owner_role.oid, 'public."user"', 'REFERENCES')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'SELECT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'INSERT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'UPDATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'DELETE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'TRUNCATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'REFERENCES')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.platform_roles', 'TRIGGER')
         AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute AS column_info
            WHERE column_info.attrelid = 'public.platform_roles'::pg_catalog.regclass
              AND column_info.attnum > 0 AND NOT column_info.attisdropped
              AND (
                pg_catalog.has_column_privilege(owner_role.oid, 'public.platform_roles', column_info.attname, 'SELECT')
                  IS DISTINCT FROM (column_info.attname = ANY(ARRAY['user_id','role']::name[]))
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.platform_roles', column_info.attname, 'INSERT')
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.platform_roles', column_info.attname, 'UPDATE')
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.platform_roles', column_info.attname, 'REFERENCES')
              )
         )
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.super_admin_player_profile_events', 'SELECT')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.super_admin_player_profile_events', 'UPDATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.super_admin_player_profile_events', 'DELETE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.super_admin_player_profile_events', 'TRUNCATE')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.super_admin_player_profile_events', 'REFERENCES')
         AND NOT pg_catalog.has_table_privilege(owner_role.oid, 'public.super_admin_player_profile_events', 'TRIGGER')
         AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute AS column_info
            WHERE column_info.attrelid = 'public.super_admin_player_profile_events'::pg_catalog.regclass
              AND column_info.attnum > 0 AND NOT column_info.attisdropped
              AND (
                pg_catalog.has_column_privilege(owner_role.oid, 'public.super_admin_player_profile_events', column_info.attname, 'INSERT')
                  IS DISTINCT FROM (column_info.attname = ANY(ARRAY['actor_user_id','target_user_id','action','changed_fields']::name[]))
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.super_admin_player_profile_events', column_info.attname, 'SELECT')
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.super_admin_player_profile_events', column_info.attname, 'UPDATE')
                OR pg_catalog.has_column_privilege(owner_role.oid, 'public.super_admin_player_profile_events', column_info.attname, 'REFERENCES')
              )
         )
         AND pg_catalog.has_sequence_privilege(owner_role.oid, 'public.super_admin_player_profile_events_id_seq', 'USAGE')
         AND pg_catalog.has_sequence_privilege(owner_role.oid, 'public.super_admin_player_profile_events_id_seq', 'SELECT')
         AND NOT pg_catalog.has_sequence_privilege(owner_role.oid, 'public.super_admin_player_profile_events_id_seq', 'UPDATE')
    ) AS function_owner_privileges_exact
    FROM pg_catalog.pg_roles AS expected_role
   WHERE expected_role.rolname = $1
`;

export class SuperAdminProfileDatabaseError extends Error {
  constructor(message = "The restricted player-profile database connection is unavailable.", category = "super-admin-profile-db-verification-failed") {
    super(message);
    this.name = "SuperAdminProfileDatabaseError";
    this.category = PROFILE_DATABASE_FAILURE_CATEGORIES.has(category)
      ? category
      : "super-admin-profile-db-verification-failed";
  }
}

const PROFILE_DATABASE_FAILURE_CATEGORIES = new Set([
  "super-admin-profile-db-configuration-invalid",
  "super-admin-profile-db-query-not-allowed",
  "super-admin-profile-db-tls-unverified",
  "super-admin-profile-db-connection-failed",
  "super-admin-profile-db-authentication-failed",
  "super-admin-profile-db-permission-denied",
  "super-admin-profile-db-session-role-mismatch",
  "super-admin-profile-db-effective-role-mismatch",
  "super-admin-profile-db-role-attributes-mismatch",
  "super-admin-profile-db-function-execute-missing",
  "super-admin-profile-db-function-owner-isolation-failed",
  "super-admin-profile-db-prohibited-direct-privilege",
  "super-admin-profile-db-function-authorization-denied",
  "super-admin-profile-db-query-failed",
  "super-admin-profile-db-verification-failed"
]);

function validConfiguration(connectionString, expectedRole) {
  if (typeof expectedRole !== "string" || !ROLE_PATTERN.test(expectedRole) ||
      typeof connectionString !== "string" || !connectionString.trim()) return false;
  try {
    const url = new URL(connectionString);
    return url.protocol === "postgresql:" &&
      decodeURIComponent(url.username) === expectedRole &&
      url.searchParams.get("sslmode") === "verify-full" &&
      !url.searchParams.has("options") &&
      !url.searchParams.has("role");
  } catch {
    return false;
  }
}

function queryText(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
}

const DENIED_PRIVILEGE_FIELDS = [
  "can_create_in_public",
  "can_select_profiles", "can_insert_profiles", "can_update_profiles", "can_delete_profiles", "can_truncate_profiles",
  "can_reference_profiles", "can_trigger_profiles",
  "can_select_profile_columns", "can_insert_profile_columns", "can_update_profile_columns", "can_reference_profile_columns",
  "can_select_platform_roles", "can_insert_platform_roles", "can_update_platform_roles", "can_delete_platform_roles",
  "can_truncate_platform_roles", "can_reference_platform_roles", "can_trigger_platform_roles",
  "can_select_platform_role_columns", "can_insert_platform_role_columns", "can_update_platform_role_columns",
  "can_reference_platform_role_columns",
  "can_select_accounts", "can_insert_accounts", "can_update_accounts", "can_delete_accounts", "can_truncate_accounts",
  "can_reference_accounts", "can_trigger_accounts",
  "can_select_account_columns", "can_insert_account_columns", "can_update_account_columns", "can_reference_account_columns",
  "can_select_audit", "can_insert_audit", "can_update_audit", "can_delete_audit", "can_truncate_audit",
  "can_reference_audit", "can_trigger_audit",
  "can_select_audit_columns", "can_insert_audit_columns", "can_update_audit_columns", "can_reference_audit_columns",
  "can_use_audit_sequence", "can_update_audit_sequence", "is_function_owner_member"
];

function verifyIdentityAndGrants(row, expectedRole) {
  if (!row) throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-verification-failed");
  if (row.session_role !== expectedRole) {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-session-role-mismatch");
  }
  if (row.effective_role !== expectedRole) {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-effective-role-mismatch");
  }
  if (row.rolcanlogin !== true || row.rolinherit !== false || row.rolsuper !== false || row.rolcreatedb !== false ||
      row.rolcreaterole !== false || row.rolreplication !== false || row.rolbypassrls !== false) {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-role-attributes-mismatch");
  }
  if (row.can_read_profile_function !== true || row.can_update_profile_function !== true) {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-function-execute-missing");
  }
  if (row.is_function_owner_member !== false || row.function_owner_is_restricted !== true ||
      row.read_function_is_restricted_definer !== true || row.update_function_is_restricted_definer !== true ||
      row.function_owner_privileges_exact !== true) {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-function-owner-isolation-failed");
  }
  if (DENIED_PRIVILEGE_FIELDS.some((field) => row[field] !== false)) {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-prohibited-direct-privilege");
  }
}

function sanitizedDatabaseFailure(error, stage) {
  if (error instanceof SuperAdminProfileDatabaseError) return error;
  const code = typeof error?.code === "string" ? error.code : "";
  let category = "super-admin-profile-db-query-failed";
  if (/^(?:ERR_TLS|SELF_SIGNED|UNABLE_TO_VERIFY|CERT_|DEPTH_ZERO)/u.test(code)) {
    category = "super-admin-profile-db-tls-unverified";
  } else if (/^28/u.test(code)) {
    category = "super-admin-profile-db-authentication-failed";
  } else if (code === "42501") {
    category = stage === "profile-function" ? "super-admin-profile-db-function-authorization-denied"
      : "super-admin-profile-db-permission-denied";
  } else if (/^08/u.test(code) || /^(?:ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/u.test(code)) {
    category = "super-admin-profile-db-connection-failed";
  }
  const safe = new SuperAdminProfileDatabaseError(undefined, category);
  if (/^[0-9A-Z]{5}$/u.test(code)) safe.code = code;
  return safe;
}

/**
 * Dedicated query adapter for migration-018 profile functions. It refuses a
 * shared/fallback URL, enforces TLS certificate verification, checks the
 * authenticated and effective role on the exact checked-out connection, and
 * exposes only the two approved SECURITY DEFINER calls.
 */
export function createVerifiedSuperAdminProfileDatabase({
  connectionString,
  expectedRole,
  poolFactory = (options) => new Pool(options)
} = {}) {
  if (!validConfiguration(connectionString, expectedRole)) {
    throw new SuperAdminProfileDatabaseError(
      "The restricted player-profile database configuration is missing or invalid.",
      "super-admin-profile-db-configuration-invalid"
    );
  }
  let pool;
  try {
    pool = poolFactory({
      connectionString,
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
      application_name: "breakdish-super-admin-profile"
    });
  } catch {
    throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-connection-failed");
  }

  async function verifyClient(client) {
    const stream = client.connection?.stream;
    if (stream?.encrypted !== true || stream?.authorized !== true) {
      throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-tls-unverified");
    }
    let identity;
    try {
      identity = await client.query(IDENTITY_AND_GRANTS_SQL, [expectedRole, PROFILE_FUNCTION_OWNER]);
    } catch (error) {
      throw sanitizedDatabaseFailure(error, "identity-check");
    }
    verifyIdentityAndGrants(identity.rows[0], expectedRole);
  }

  async function withVerifiedClient(stage, operation) {
    let client;
    try {
      client = await pool.connect();
      await verifyClient(client);
      return await operation(client);
    } catch (error) {
      throw sanitizedDatabaseFailure(error, stage);
    } finally {
      client?.release();
    }
  }

  return {
    async verify() {
      await withVerifiedClient("identity-check", async () => ({ verified: true }));
      return { verified: true };
    },
    async query(sql, values = []) {
      const safeSql = queryText(sql);
      if (!ALLOWED_PROFILE_QUERIES.has(safeSql)) {
        throw new SuperAdminProfileDatabaseError(
          "The restricted player-profile connection permits only approved profile functions.",
          "super-admin-profile-db-query-not-allowed"
        );
      }
      return withVerifiedClient("profile-function", (client) => client.query(safeSql, values));
    },
    async end() {
      if (!pool) return;
      const closing = pool;
      pool = undefined;
      try { await closing.end(); } catch {
        throw new SuperAdminProfileDatabaseError(undefined, "super-admin-profile-db-connection-failed");
      }
    }
  };
}

export function createConfiguredSuperAdminProfileDatabase(env = process.env, options = {}) {
  return createVerifiedSuperAdminProfileDatabase({
    connectionString: env.SUPER_ADMIN_PROFILE_DATABASE_URL,
    expectedRole: env.SUPER_ADMIN_PROFILE_DATABASE_ROLE,
    ...options
  });
}
