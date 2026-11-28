import "dotenv/config";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createPlatformRoleStore } from "./platform-role-store.js";
import { SuperAdminPlayerProfileError, createSuperAdminPlayerProfileStore } from "./super-admin-player-profile-store.js";
import { createConfiguredSuperAdminProfileDatabase } from "./super-admin-profile-database.js";
import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";

const adminUrl = process.env.TEST_DATABASE_URL?.trim() || "";
const profileUrl = process.env.SUPER_ADMIN_PROFILE_DATABASE_URL?.trim() || "";
const profileRole = process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE?.trim() || "";
const profileMigrationRole = process.env.BREAKDISH_PROFILE_MIGRATION_ROLE?.trim() || "";
const expectedDatabase = "breakdish_super_admin_profile_test";
const runScenario = process.env.BREAKDISH_SUPER_ADMIN_PROFILE_AUDIT_ONLY === "1" && Boolean(adminUrl && profileUrl);
let admin;
let profileDatabase;
let profileStore;
let roleStore;
let ids;

function safeAdminTarget(value) {
  try {
    const url = new URL(value);
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" &&
      Number(url.port) > 0 && decodeURIComponent(url.pathname.slice(1)) === expectedDatabase &&
      decodeURIComponent(url.username) === "postgres" && url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" && Boolean(url.searchParams.get("sslrootcert"));
  } catch { return false; }
}

function safeProfileTarget(value) {
  try {
    const url = new URL(value);
    const adminParsed = new URL(adminUrl);
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" && url.hostname === adminParsed.hostname &&
      url.port === adminParsed.port && decodeURIComponent(url.pathname.slice(1)) === expectedDatabase &&
      decodeURIComponent(url.username) === profileRole && url.searchParams.get("sslmode") === "verify-full" &&
      url.searchParams.get("sslrootcert") === adminParsed.searchParams.get("sslrootcert");
  } catch { return false; }
}

function createSyntheticAccount(label) {
  return {
    id: `profile-audit-${label}-${randomUUID()}`,
    email: `profile-audit-${label}-${randomUUID()}@example.test`,
    displayName: `Synthetic ${label}`
  };
}

async function addSyntheticAccount(account) {
  await admin.query(
    `INSERT INTO public."user"(id,name,email,"emailVerified","createdAt","updatedAt")
     VALUES($1,$2,$3,true,pg_catalog.clock_timestamp(),pg_catalog.clock_timestamp())`,
    [account.id, account.displayName, account.email]
  );
  await admin.query(
    `INSERT INTO public.player_profiles(user_id,display_name,location,biography)
     VALUES($1,$2,'Synthetic Location','Synthetic profile text')`,
    [account.id, account.displayName]
  );
}

before(async () => {
  if (!runScenario) return;
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.BREAKDISH_HARNESS_TEST_DATABASE_NAME, expectedDatabase);
  assert.match(profileRole, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u);
  assert.match(profileMigrationRole, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u);
  assert.equal(safeAdminTarget(adminUrl), true, "the fixture administrator connection must be the harness TLS-verified loopback database");
  assert.equal(safeProfileTarget(profileUrl), true, "the profile connection must target the same local database using the exact dedicated role");

  admin = new Pool({ connectionString: adminUrl, max: 2, connectionTimeoutMillis: 5000 });
  const actualTarget = await admin.query(`
    SELECT current_database() AS database_name, session_user::text AS session_role,
      current_user::text AS effective_role, inet_server_addr()::text AS server_address,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = $2) AS migration_executor_is_superuser,
      (SELECT rolcreaterole FROM pg_catalog.pg_roles WHERE rolname = $2) AS migration_executor_can_create_roles,
      (SELECT rolname FROM pg_catalog.pg_roles WHERE oid=(SELECT relowner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='player_profiles')) AS profile_table_owner,
      (SELECT coalesce(bool_or(set_option), false) FROM pg_catalog.pg_auth_members WHERE roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_profile_fn_owner') AND member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=$2)) AS migration_owner_any_set_option,
      (SELECT coalesce(bool_or(admin_option), false) FROM pg_catalog.pg_auth_members WHERE roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='breakdish_profile_fn_owner') AND member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=$2)) AS migration_owner_admin_option,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_namespace AS schema
        CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(schema.nspacl, pg_catalog.acldefault('n', schema.nspowner))) AS acl
        WHERE schema.nspname='public' AND acl.grantee=0 AND acl.privilege_type='CREATE'
      ) AS public_role_can_create,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles AS candidate
         WHERE NOT candidate.rolsuper AND candidate.rolname <> $2
           AND pg_catalog.has_schema_privilege(candidate.oid,'public','CREATE')
      ) AS unexpected_non_superuser_can_create_public,
      pg_catalog.has_schema_privilege($1,'public','CREATE') AS profile_role_can_create_in_public,
      (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
         FROM pg_catalog.pg_roles WHERE rolname=$1) AS profile_role_is_elevated,
      (SELECT count(*)::integer FROM pg_catalog.pg_auth_members WHERE member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=$1)) AS profile_role_membership_count,
      (SELECT count(*)::integer FROM public.breakdish_app_migrations) AS applied_migration_count,
      (SELECT max(name) FROM public.breakdish_app_migrations) AS last_applied_migration
  `, [profileRole, profileMigrationRole]);
  const target = actualTarget.rows[0];
  assert.equal(target.database_name, expectedDatabase);
  assert.equal(isExpectedLoopbackServerAddress(target.server_address), true,
    "the database server must be the exact 127.0.0.1 IPv4 host; PostgreSQL may include its exact /32 inet mask");
  assert.equal(target.migration_executor_is_superuser, false,
    "migration 018 must have run as a separate non-superuser CREATEROLE test executor");
  assert.equal(target.migration_executor_can_create_roles, true);
  assert.equal(target.profile_table_owner, profileMigrationRole);
  assert.equal(target.migration_owner_any_set_option, false,
    "after migration, the trusted executor retains only ADMIN, not SET ROLE access to the function owner");
  assert.equal(target.migration_owner_admin_option, true,
    "the same explicitly authorized CREATEROLE migration role can maintain or roll back its isolated owner");
  assert.equal(target.public_role_can_create, false,
    "migration 017 SECURITY DEFINER search paths require PUBLIC to lack CREATE in public");
  assert.equal(target.unexpected_non_superuser_can_create_public, false,
    "no non-superuser other than the isolated migration executor may create objects in migration 017's public search-path schema");
  assert.equal(target.profile_role_can_create_in_public, false);
  assert.equal(target.profile_role_is_elevated, false);
  assert.equal(target.profile_role_membership_count, 0,
    "the dedicated profile login must not inherit another database role");
  assert.equal(target.applied_migration_count, 18);
  assert.equal(target.last_applied_migration, "018_super_admin_player_profile_audit");

  const migration017Functions = await admin.query(`
    SELECT p.proname, p.prosecdef, p.proconfig
      FROM pg_catalog.pg_proc AS p
      JOIN pg_catalog.pg_namespace AS n ON n.oid=p.pronamespace
     WHERE n.nspname='public'
       AND p.proname IN ('breakdish_guard_venue_location_verification','breakdish_guard_match_venue_mapping','breakdish_record_match_venue_mapping')
  `);
  assert.equal(migration017Functions.rowCount, 3);
  for (const fn of migration017Functions.rows) {
    if (fn.prosecdef) {
      assert.equal(Array.isArray(fn.proconfig) && fn.proconfig.includes("search_path=pg_catalog, public, pg_temp"), true,
        "018 must place the implicit temporary schema explicitly last in each 017 SECURITY DEFINER path");
    }
  }

  profileDatabase = createConfiguredSuperAdminProfileDatabase(process.env);
  profileStore = createSuperAdminPlayerProfileStore(profileDatabase);
  roleStore = createPlatformRoleStore(admin);
  ids = {
    superAdmin: createSyntheticAccount("super-admin"),
    platformAdmin: createSyntheticAccount("platform-admin"),
    ordinary: createSyntheticAccount("ordinary"),
    target: createSyntheticAccount("target"),
    otherTarget: createSyntheticAccount("other-target")
  };
  for (const account of Object.values(ids)) await addSyntheticAccount(account);
  await roleStore.bootstrapSuperAdmin(ids.superAdmin.id, "Synthetic guarded profile-audit fixture");
  await roleStore.grantPlatformAdmin(ids.superAdmin.id, ids.platformAdmin.id, "Synthetic guarded role-isolation fixture");
});

after(async () => {
  await profileDatabase?.end();
  await admin?.end();
});

test("guarded Super Admin profile audit: 018 role ownership, least privilege, authorization, rollback and concurrency", {
  skip: runScenario ? false : "Requires only the existing guarded disposable SuperAdminProfileAuditOnly harness target."
}, async () => {
  const profileConnection = await profileDatabase.query(
    "SELECT * FROM public.breakdish_read_super_admin_player_profile($1, $2)",
    [ids.superAdmin.id, ids.target.id]
  );
  assert.equal(profileConnection.rows[0].display_name, ids.target.displayName);
  assert.equal(Object.keys(profileConnection.rows[0]).sort().join(","), "biography,display_name,location,updated_at");

  const deniedFieldPrivileges = await admin.query(`
    SELECT
      pg_catalog.has_function_privilege($1,'public.breakdish_read_super_admin_player_profile(text,text)','EXECUTE') AS can_read_fn,
      pg_catalog.has_function_privilege($1,'public.breakdish_update_super_admin_player_profile(text,text,jsonb)','EXECUTE') AS can_update_fn,
      pg_catalog.has_table_privilege($1,'public.player_profiles','SELECT') AS direct_profile_select,
      pg_catalog.has_table_privilege($1,'public.player_profiles','INSERT') AS direct_profile_insert,
      pg_catalog.has_any_column_privilege($1,'public.player_profiles','UPDATE') AS direct_profile_update,
      pg_catalog.has_table_privilege($1,'public.player_profiles','DELETE') AS direct_profile_delete,
      pg_catalog.has_table_privilege($1,'public.player_profiles','TRUNCATE') AS direct_profile_truncate,
      pg_catalog.has_table_privilege($1,'public.player_profiles','REFERENCES') AS direct_profile_references,
      pg_catalog.has_table_privilege($1,'public.player_profiles','TRIGGER') AS direct_profile_trigger,
      pg_catalog.has_table_privilege($1,'public.platform_roles','SELECT') AS direct_role_select,
      pg_catalog.has_table_privilege($1,'public.platform_roles','INSERT') AS direct_role_insert,
      pg_catalog.has_table_privilege($1,'public.platform_roles','UPDATE') AS direct_role_update,
      pg_catalog.has_table_privilege($1,'public.platform_roles','DELETE') AS direct_role_delete,
      pg_catalog.has_table_privilege($1,'public."user"','SELECT') AS direct_account_select,
      pg_catalog.has_table_privilege($1,'public."user"','INSERT') AS direct_account_insert,
      pg_catalog.has_table_privilege($1,'public."user"','UPDATE') AS direct_account_update,
      pg_catalog.has_table_privilege($1,'public."user"','DELETE') AS direct_account_delete,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','SELECT') AS direct_audit_read,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','INSERT') AS direct_audit_insert,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','UPDATE') AS direct_audit_update,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','DELETE') AS direct_audit_delete,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','TRUNCATE') AS direct_audit_truncate,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','REFERENCES') AS direct_audit_references,
      pg_catalog.has_table_privilege($1,'public.super_admin_player_profile_events','TRIGGER') AS direct_audit_trigger,
      pg_catalog.has_any_column_privilege($1,'public.super_admin_player_profile_events','SELECT') AS direct_audit_select_columns,
      pg_catalog.has_any_column_privilege($1,'public.super_admin_player_profile_events','INSERT') AS direct_audit_insert_columns,
      pg_catalog.has_any_column_privilege($1,'public.super_admin_player_profile_events','UPDATE') AS direct_audit_update_columns,
      pg_catalog.has_any_column_privilege($1,'public.super_admin_player_profile_events','REFERENCES') AS direct_audit_reference_columns,
      pg_catalog.has_sequence_privilege($1,'public.super_admin_player_profile_events_id_seq','USAGE') AS direct_audit_sequence_usage,
      pg_catalog.has_sequence_privilege($1,'public.super_admin_player_profile_events_id_seq','SELECT') AS direct_audit_sequence_select,
      pg_catalog.has_sequence_privilege($1,'public.super_admin_player_profile_events_id_seq','UPDATE') AS direct_audit_sequence_update
  `, [profileRole]);
  assert.equal(deniedFieldPrivileges.rows[0].can_read_fn, true);
  assert.equal(deniedFieldPrivileges.rows[0].can_update_fn, true);
  for (const [privilege, granted] of Object.entries(deniedFieldPrivileges.rows[0])) {
    if (privilege.startsWith("direct_")) assert.equal(granted, false, `${privilege} must remain denied to the profile API role`);
  }

  for (const actor of [ids.platformAdmin, ids.ordinary]) {
    await assert.rejects(profileStore.getProfile(actor.id, ids.target.id),
      (error) => error instanceof SuperAdminPlayerProfileError && error.status === 403);
    await assert.rejects(profileStore.updateProfile(actor.id, ids.target.id, { displayName: "Denied" }),
      (error) => error instanceof SuperAdminPlayerProfileError && error.status === 403);
  }

  const directPool = new Pool({ connectionString: profileUrl, max: 1 });
  const directClient = await directPool.connect();
  try {
    const directIdentity = await directClient.query("SELECT session_user::text AS session_role, current_user::text AS effective_role");
    assert.deepEqual(directIdentity.rows[0], { session_role: profileRole, effective_role: profileRole });
    await assert.rejects(directClient.query("SELECT id FROM public.\"user\" LIMIT 1"), (error) => error.code === "42501");
    await assert.rejects(directClient.query("UPDATE public.player_profiles SET location='forged' WHERE user_id=$1", [ids.target.id]),
      (error) => error.code === "42501");
    await assert.rejects(directClient.query(
      `INSERT INTO public.super_admin_player_profile_events(actor_user_id,target_user_id,action,changed_fields)
       VALUES($1,$2,'profile_updated',ARRAY['location']::text[])`, [ids.superAdmin.id, ids.target.id]
    ), (error) => error.code === "42501");
  } finally {
    directClient.release();
    await directPool.end();
  }

  await profileStore.updateProfile(ids.superAdmin.id, ids.target.id, { displayName: "Updated Synthetic Target" });
  const auditAfterSuccess = await admin.query(`
    SELECT actor_user_id,target_user_id,action,changed_fields,occurred_at
      FROM public.super_admin_player_profile_events WHERE target_user_id=$1
  `, [ids.target.id]);
  assert.deepEqual(auditAfterSuccess.rows.map(({ actor_user_id, target_user_id, action, changed_fields }) => ({
    actor_user_id, target_user_id, action, changed_fields
  })), [{ actor_user_id: ids.superAdmin.id, target_user_id: ids.target.id,
    action: "profile_updated", changed_fields: ["display_name"] }]);
  assert.ok(auditAfterSuccess.rows[0].occurred_at instanceof Date);
  const valuesAfterEdit = await admin.query(
    "SELECT display_name,location,biography FROM public.player_profiles WHERE user_id=$1", [ids.target.id]
  );
  assert.deepEqual(valuesAfterEdit.rows[0], {
    display_name: "Updated Synthetic Target", location: "Synthetic Location", biography: "Synthetic profile text"
  });

  await assert.rejects(profileStore.updateProfile(ids.superAdmin.id, ids.target.id, { email: "forged@example.test" }),
    (error) => error instanceof SuperAdminPlayerProfileError && error.status === 400);

  const beforeFailure = await admin.query("SELECT display_name,location FROM public.player_profiles WHERE user_id=$1", [ids.target.id]);
  const auditCountBeforeFailure = Number((await admin.query(
    "SELECT count(*)::integer AS count FROM public.super_admin_player_profile_events WHERE target_user_id=$1", [ids.target.id]
  )).rows[0].count);
  await admin.query(`
    CREATE FUNCTION public.breakdish_test_force_profile_audit_failure() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
      BEGIN RAISE EXCEPTION 'synthetic audit failure' USING ERRCODE='23514'; END;
      $$;
    CREATE TRIGGER breakdish_test_force_profile_audit_failure
      BEFORE INSERT ON public.super_admin_player_profile_events
      FOR EACH ROW EXECUTE FUNCTION public.breakdish_test_force_profile_audit_failure();
  `);
  try {
    await assert.rejects(profileStore.updateProfile(ids.superAdmin.id, ids.target.id, { location: "Must Roll Back" }),
      (error) => error.code === "23514");
  } finally {
    await admin.query("DROP TRIGGER IF EXISTS breakdish_test_force_profile_audit_failure ON public.super_admin_player_profile_events");
    await admin.query("DROP FUNCTION IF EXISTS public.breakdish_test_force_profile_audit_failure()");
  }
  const afterFailure = await admin.query("SELECT display_name,location FROM public.player_profiles WHERE user_id=$1", [ids.target.id]);
  const auditCountAfterFailure = Number((await admin.query(
    "SELECT count(*)::integer AS count FROM public.super_admin_player_profile_events WHERE target_user_id=$1", [ids.target.id]
  )).rows[0].count);
  assert.deepEqual(afterFailure.rows, beforeFailure.rows, "failed audit insert must roll back the profile update");
  assert.equal(auditCountAfterFailure, auditCountBeforeFailure);

  const concurrent = await Promise.all([
    profileStore.updateProfile(ids.superAdmin.id, ids.otherTarget.id, { displayName: "Concurrent A" }),
    profileStore.updateProfile(ids.superAdmin.id, ids.otherTarget.id, { location: "Concurrent B" })
  ]);
  assert.equal(concurrent.length, 2);
  const concurrentState = await admin.query(
    "SELECT display_name,location FROM public.player_profiles WHERE user_id=$1", [ids.otherTarget.id]
  );
  assert.ok(["Concurrent A", ids.otherTarget.displayName].includes(concurrentState.rows[0].display_name));
  assert.equal(concurrentState.rows[0].location, "Concurrent B");
  const concurrentAudit = await admin.query(
    "SELECT changed_fields FROM public.super_admin_player_profile_events WHERE target_user_id=$1", [ids.otherTarget.id]
  );
  assert.deepEqual(concurrentAudit.rows.map((row) => row.changed_fields).sort((left, right) => left[0].localeCompare(right[0])),
    [["display_name"], ["location"]]);

  const finalCounts = await admin.query(`
    SELECT
      count(*) FILTER (WHERE actor_user_id=$1 AND target_user_id=$2)::integer AS target_audit_events,
      count(*) FILTER (WHERE target_user_id=$3)::integer AS other_target_audit_events
      FROM public.super_admin_player_profile_events
  `, [ids.superAdmin.id, ids.target.id, ids.otherTarget.id]);
  assert.deepEqual(finalCounts.rows[0], { target_audit_events: 1, other_target_audit_events: 2 });
});
