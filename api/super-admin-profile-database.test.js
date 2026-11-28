import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createConfiguredSuperAdminProfileDatabase,
  createVerifiedSuperAdminProfileDatabase,
  SuperAdminProfileDatabaseError
} from "./super-admin-profile-database.js";

const role = "breakdish_profile_api_test";
const connectionString = `postgresql://${role}:synthetic-only@127.0.0.1:55432/breakdish_profile_audit_test?sslmode=verify-full&sslrootcert=C%3A%5Csynthetic%5Ctest-ca.crt`;

function verifiedIdentity(overrides = {}) {
  return {
    session_role: role,
    effective_role: role,
    rolcanlogin: true,
    rolinherit: false,
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolreplication: false,
    rolbypassrls: false,
    can_read_profile_function: true,
    can_update_profile_function: true,
    is_function_owner_member: false,
    can_create_in_public: false,
    can_select_profiles: false,
    can_insert_profiles: false,
    can_update_profiles: false,
    can_delete_profiles: false,
    can_truncate_profiles: false,
    can_reference_profiles: false,
    can_trigger_profiles: false,
    can_select_profile_columns: false,
    can_insert_profile_columns: false,
    can_update_profile_columns: false,
    can_reference_profile_columns: false,
    can_select_platform_roles: false,
    can_insert_platform_roles: false,
    can_update_platform_roles: false,
    can_delete_platform_roles: false,
    can_truncate_platform_roles: false,
    can_reference_platform_roles: false,
    can_trigger_platform_roles: false,
    can_select_platform_role_columns: false,
    can_insert_platform_role_columns: false,
    can_update_platform_role_columns: false,
    can_reference_platform_role_columns: false,
    can_select_accounts: false,
    can_insert_accounts: false,
    can_update_accounts: false,
    can_delete_accounts: false,
    can_truncate_accounts: false,
    can_reference_accounts: false,
    can_trigger_accounts: false,
    can_select_account_columns: false,
    can_insert_account_columns: false,
    can_update_account_columns: false,
    can_reference_account_columns: false,
    can_select_audit: false,
    can_insert_audit: false,
    can_update_audit: false,
    can_delete_audit: false,
    can_truncate_audit: false,
    can_reference_audit: false,
    can_trigger_audit: false,
    can_select_audit_columns: false,
    can_insert_audit_columns: false,
    can_update_audit_columns: false,
    can_reference_audit_columns: false,
    can_use_audit_sequence: false,
    can_update_audit_sequence: false,
    function_owner_is_restricted: true,
    read_function_is_restricted_definer: true,
    update_function_is_restricted_definer: true,
    function_owner_privileges_exact: true,
    ...overrides
  };
}

function makePool({ identity = verifiedIdentity(), stream = { encrypted: true, authorized: true }, result, queryError } = {}) {
  const calls = [];
  let released = 0;
  const client = {
    connection: { stream },
    async query(sql, values) {
      calls.push({ sql, values });
      if (calls.length === 1) return { rows: [identity] };
      if (queryError) throw queryError;
      return result ?? { rows: [{ display_name: "Synthetic Player", location: null, biography: null, updated_at: "2026-11-05T00:00:00Z" }] };
    },
    release() { released += 1; }
  };
  const pool = {
    async connect() { return client; },
    async end() {}
  };
  return { pool, calls, get released() { return released; } };
}

test("profile database rejects missing, mismatched, unverified or role-overridden configuration before opening a pool", () => {
  let poolCreations = 0;
  const poolFactory = () => { poolCreations += 1; throw new Error("must not create pool"); };
  for (const config of [
    {},
    { connectionString, expectedRole: "another_role" },
    { connectionString: connectionString.replace("sslmode=verify-full", "sslmode=require"), expectedRole: role },
    { connectionString: connectionString.replace("?sslmode=", "?options=-c%20role%3Dother&sslmode="), expectedRole: role },
    { connectionString: connectionString.replace("postgresql://", "postgres://"), expectedRole: role }
  ]) {
    assert.throws(() => createVerifiedSuperAdminProfileDatabase({ ...config, poolFactory }), SuperAdminProfileDatabaseError);
  }
  assert.equal(poolCreations, 0);
  assert.throws(() => createConfiguredSuperAdminProfileDatabase({}), /configuration is missing or invalid/);
});

test("profile database verifies TLS, authenticated and effective role, and grants on the same checked-out connection", async () => {
  const fake = makePool();
  let poolOptions;
  const database = createVerifiedSuperAdminProfileDatabase({
    connectionString,
    expectedRole: role,
    poolFactory(options) { poolOptions = options; return fake.pool; }
  });
  const result = await database.query("SELECT * FROM public.breakdish_read_super_admin_player_profile($1, $2)", ["actor", "target"]);
  assert.equal(result.rows[0].display_name, "Synthetic Player");
  assert.equal(poolOptions.connectionString, connectionString);
  assert.equal(poolOptions.max, 2);
  assert.match(fake.calls[0].sql, /session_user::text AS session_role/);
  assert.match(fake.calls[0].sql, /current_user::text AS effective_role/);
  assert.match(fake.calls[0].sql, /has_function_privilege/);
  assert.match(fake.calls[0].sql, /has_any_column_privilege/);
  assert.match(fake.calls[0].sql, /function_owner_privileges_exact/);
  assert.match(fake.calls[0].sql, /super_admin_player_profile_events',[\s\S]*?column_info\.attname, 'SELECT'/,
    "the verification rejects direct audit-history reads by the function owner");
  assert.match(fake.calls[1].sql, /^SELECT \* FROM public\.breakdish_read_super_admin_player_profile/);
  assert.equal(fake.released, 1);
  await database.end();
});

test("profile database target verification checks TLS, role and grants without invoking a protected user operation", async () => {
  const fake = makePool();
  const database = createVerifiedSuperAdminProfileDatabase({
    connectionString,
    expectedRole: role,
    poolFactory: () => fake.pool
  });

  assert.deepEqual(await database.verify(), { verified: true });
  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0].sql, /session_user::text AS session_role/);
  assert.match(fake.calls[0].sql, /function_owner_privileges_exact/);
  assert.doesNotMatch(fake.calls[0].sql, /breakdish_read_super_admin_player_profile\(\$1/);
  assert.equal(fake.released, 1);
  await database.end();
});

test("profile database verification returns sanitized failing-check categories", async () => {
  const failingChecks = [
    [{ stream: { encrypted: false, authorized: true } }, "super-admin-profile-db-tls-unverified"],
    [{ identity: verifiedIdentity({ session_role: "postgres" }) }, "super-admin-profile-db-session-role-mismatch"],
    [{ identity: verifiedIdentity({ effective_role: "postgres" }) }, "super-admin-profile-db-effective-role-mismatch"],
    [{ identity: verifiedIdentity({ rolinherit: true }) }, "super-admin-profile-db-role-attributes-mismatch"],
    [{ identity: verifiedIdentity({ can_update_profile_function: false }) }, "super-admin-profile-db-function-execute-missing"],
    [{ identity: verifiedIdentity({ is_function_owner_member: true }) }, "super-admin-profile-db-function-owner-isolation-failed"],
    [{ identity: verifiedIdentity({ can_select_accounts: true }) }, "super-admin-profile-db-prohibited-direct-privilege"]
  ];
  for (const [options, category] of failingChecks) {
    const fake = makePool(options);
    const database = createVerifiedSuperAdminProfileDatabase({ connectionString, expectedRole: role, poolFactory: () => fake.pool });
    await assert.rejects(database.verify(), (error) =>
      error instanceof SuperAdminProfileDatabaseError && error.category === category &&
      !error.message.includes("postgres") && !error.message.includes("synthetic")
    );
    assert.equal(fake.calls.length, options.stream?.encrypted === false ? 0 : 1);
    assert.equal(fake.released, 1);
    await database.end();
  }
});

test("profile database fails closed on TLS, identity, authority or direct-data privilege mismatch", async () => {
  const invalid = [
    { stream: { encrypted: false, authorized: true } },
    { identity: verifiedIdentity({ session_role: "postgres" }) },
    { identity: verifiedIdentity({ effective_role: "postgres" }) },
    { identity: verifiedIdentity({ rolsuper: true }) },
    { identity: verifiedIdentity({ rolinherit: true }) },
    { identity: verifiedIdentity({ rolcreaterole: true }) },
    { identity: verifiedIdentity({ can_update_profiles: true }) },
    { identity: verifiedIdentity({ can_truncate_profiles: true }) },
    { identity: verifiedIdentity({ can_trigger_profiles: true }) },
    { identity: verifiedIdentity({ can_select_accounts: true }) },
    { identity: verifiedIdentity({ can_update_accounts: true }) },
    { identity: verifiedIdentity({ can_insert_audit: true }) },
    { identity: verifiedIdentity({ can_reference_audit: true }) },
    { identity: verifiedIdentity({ is_function_owner_member: true }) },
    { identity: verifiedIdentity({ can_create_in_public: true }) },
    { identity: verifiedIdentity({ function_owner_is_restricted: false }) },
    { identity: verifiedIdentity({ update_function_is_restricted_definer: false }) },
    { identity: verifiedIdentity({ function_owner_privileges_exact: false }) }
  ];
  for (const options of invalid) {
    const fake = makePool(options);
    const database = createVerifiedSuperAdminProfileDatabase({ connectionString, expectedRole: role, poolFactory: () => fake.pool });
    await assert.rejects(
      database.query("SELECT * FROM public.breakdish_update_super_admin_player_profile($1, $2, $3::jsonb)", ["actor", "target", "{}"]),
      SuperAdminProfileDatabaseError
    );
    assert.equal(fake.released, 1);
  }
});

test("profile database permits only the two exact migration-018 functions and sanitizes connection failures", async () => {
  const fake = makePool({ queryError: Object.assign(new Error("synthetic secret-bearing host error"), { code: "42501" }) });
  const database = createVerifiedSuperAdminProfileDatabase({ connectionString, expectedRole: role, poolFactory: () => fake.pool });
  await assert.rejects(database.query("SELECT * FROM public.player_profiles"), SuperAdminProfileDatabaseError);
  assert.equal(fake.calls.length, 0, "arbitrary SQL never reaches PostgreSQL");
  await assert.rejects(
    database.query("SELECT * FROM public.breakdish_update_super_admin_player_profile($1, $2, $3::jsonb)", ["actor", "target", "{}"]),
    (error) => error instanceof SuperAdminProfileDatabaseError && error.code === "42501" &&
      !error.message.includes("secret-bearing") && !error.message.includes("host")
  );
  assert.equal(fake.released, 1);
});

test("production server uses a separate profile-only pool and closes it without falling back to Better Auth", async () => {
  const server = await readFile(new URL("./server.js", import.meta.url), "utf8");
  const databaseSource = await readFile(new URL("./super-admin-profile-database.js", import.meta.url), "utf8");
  assert.match(server, /createConfiguredSuperAdminProfileDatabase\(process\.env\)/);
  assert.doesNotMatch(server, /createSuperAdminPlayerProfileStore\(database\)/);
  assert.match(server, /superAdminProfileDatabasePromise/);
  assert.match(server, /profileDatabase\?\.end\?\.\(\)/);
  assert.match(databaseSource, /SUPER_ADMIN_PROFILE_DATABASE_URL/);
  assert.match(databaseSource, /SUPER_ADMIN_PROFILE_DATABASE_ROLE/);
  assert.match(databaseSource, /row\.session_role !== expectedRole/);
  assert.match(databaseSource, /row\.effective_role !== expectedRole/);
  assert.match(databaseSource, /stream\?\.encrypted !== true \|\| stream\?\.authorized !== true/);
  assert.doesNotMatch(databaseSource, /(?:process\.env|env)\.DATABASE_URL\b/,
    "the profile store must never fall back to Better Auth's shared DATABASE_URL");
});
