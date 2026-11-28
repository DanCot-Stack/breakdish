import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import {
  createSuperAdminPlayerProfileStore,
  SuperAdminPlayerProfileError,
  validateSuperAdminPlayerProfileEdit
} from "./super-admin-player-profile-store.js";
import * as migration018 from "./migrations/018_super_admin_player_profile_audit.js";

test("profile editor accepts only the three approved fields and normalizes optional text", () => {
  assert.deepEqual(validateSuperAdminPlayerProfileEdit("target-1", {
    profile: { displayName: "  Player One ", location: "  Bristol ", biography: "  Pool player  " }
  }), {
    targetUserId: "target-1",
    profile: { displayName: "Player One", location: "Bristol", biography: "Pool player" }
  });
  assert.deepEqual(validateSuperAdminPlayerProfileEdit("target-1", {
    profile: { location: "  ", biography: null }
  }), { targetUserId: "target-1", profile: { location: null, biography: null } });
});

test("profile editor rejects account identity, credentials, verification, role and unknown fields", () => {
  for (const forbidden of ["email", "emailVerified", "password", "role", "userId", "accountId", "profileImageUrl"]) {
    assert.throws(() => validateSuperAdminPlayerProfileEdit("target-1", {
      profile: { [forbidden]: "forged" }
    }), SuperAdminPlayerProfileError, `${forbidden} is outside the approved allowlist`);
  }
  assert.throws(() => validateSuperAdminPlayerProfileEdit("target-1", {
    profile: { displayName: null }
  }), /displayName is required/);
  assert.throws(() => validateSuperAdminPlayerProfileEdit("target-1", {
    profile: { displayName: "x".repeat(81) }
  }), /80 characters/);
  assert.throws(() => validateSuperAdminPlayerProfileEdit("target-1", {
    profile: { biography: "x".repeat(501) }
  }), /500 characters/);
  assert.throws(() => validateSuperAdminPlayerProfileEdit("target-1", {
    profile: {}
  }), /Only display name/);
  assert.throws(() => validateSuperAdminPlayerProfileEdit("\u0000", {
    profile: { displayName: "Player" }
  }), /valid player account/);
});

test("profile store invokes the single transactional DB function with session actor, isolated target and allowlisted patch", async () => {
  const calls = [];
  const database = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows: [{ display_name: "Updated Name", location: "Leeds", biography: null, updated_at: "2026-11-04T12:00:00Z" }] };
    }
  };
  const result = await createSuperAdminPlayerProfileStore(database).updateProfile(
    "authenticated-super-admin", "different-player-account", { displayName: "Updated Name", location: "Leeds" }
  );
  assert.equal(calls.length, 1, "the update and audit are one database function call/statement");
  assert.match(calls[0].sql, /breakdish_update_super_admin_player_profile/);
  assert.deepEqual(calls[0].values, [
    "authenticated-super-admin", "different-player-account", JSON.stringify({ displayName: "Updated Name", location: "Leeds" })
  ]);
  assert.deepEqual(result, {
    displayName: "Updated Name", location: "Leeds", biography: null, updatedAt: "2026-11-04T12:00:00Z"
  });
  assert.equal(result.userId, undefined);
  assert.equal(result.email, undefined);
});

test("profile read store passes the session-derived actor and returns only approved profile fields", async () => {
  const calls = [];
  const database = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows: [{ display_name: "Player Name", location: "Bath", biography: "League player", updated_at: "2026-11-04T12:00:00Z" }] };
    }
  };
  const profile = await createSuperAdminPlayerProfileStore(database).getProfile("verified-super-admin", "target-account");
  assert.match(calls[0].sql, /breakdish_read_super_admin_player_profile/);
  assert.deepEqual(calls[0].values, ["verified-super-admin", "target-account"]);
  assert.deepEqual(profile, {
    displayName: "Player Name", location: "Bath", biography: "League player", updatedAt: "2026-11-04T12:00:00Z"
  });
  assert.equal(profile.userId, undefined);
  assert.equal(profile.email, undefined);
});

test("profile store maps database authorization and target failures to safe responses", async () => {
  for (const [code, expectedStatus] of [["42501", 403], ["P0002", 404], ["22023", 400]]) {
    const database = { async query() { throw Object.assign(new Error("synthetic private database text"), { code }); } };
    await assert.rejects(
      createSuperAdminPlayerProfileStore(database).updateProfile("actor", "target", { displayName: "Name" }),
      (error) => error instanceof SuperAdminPlayerProfileError && error.status === expectedStatus
        && !error.message.includes("synthetic private database text")
    );
  }
});

test("profile store never treats a failed audit/update statement as success", async () => {
  let calls = 0;
  const database = {
    async query() {
      calls += 1;
      throw Object.assign(new Error("synthetic append-only audit constraint failure"), { code: "23514" });
    }
  };
  await assert.rejects(
    createSuperAdminPlayerProfileStore(database).updateProfile("actor", "target", { location: "York" }),
    (error) => error.code === "23514"
  );
  assert.equal(calls, 1, "one SQL function call contains the profile update and required audit insert");
});

test("migration 018 is additive, role-gated, append-only and grants only the narrow writer function", async () => {
  const previousRole = process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
  const emitted = [];
  try {
    process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = "breakdish_profile_api_test";
    migration018.up({ sql(statement) { emitted.push(statement); } });
  } finally {
    if (previousRole === undefined) delete process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
    else process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = previousRole;
  }
  const sql = emitted.join("\n");
  assert.deepEqual(emitted.map((statement) =>
    /^\s*\/\* BREAK_DISH_MIGRATION_STEP: (018_[a-z0-9_]+) \*\//.exec(statement)?.[1] ?? null
  ), [
    "018_executor_preflight",
    "018_owner_role_setup",
    "018_harden_017_functions",
    "018_audit_table_and_acl",
    "018_audit_guard_trigger",
    "018_append_only_triggers",
    "018_profile_reader",
    "018_profile_writer",
    "018_final_owner_isolation"
  ], "each migration 018 privilege boundary is a separately diagnosed SQL stage");
  const migrationSource = await readFile(new URL("./migrations/018_super_admin_player_profile_audit.js", import.meta.url), "utf8");
  assert.match(sql, /CREATE TABLE public\.super_admin_player_profile_events/);
  assert.match(sql, /isolated, least-privilege login role for profile functions/);
  assert.match(sql, /requires CREATEROLE or superuser to create its isolated NOLOGIN function owner/);
  assert.match(sql, /server_version_num.*160000/s);
  assert.match(sql, /relation\.relname IN \('user', 'player_profiles', 'platform_roles', 'breakdish_app_migrations'\)/,
    "the executor must own the actual application migration ledger plus account, profile and platform-role tables");
  assert.match(sql, /has_schema_privilege\(current_user, 'public', 'CREATE WITH GRANT OPTION'\)/,
    "the migration must verify schema grant authority, not just schema CREATE access");
  assert.match(sql, /any non-superuser role other than the verified migration executor/,
    "all non-superuser public-schema CREATE principals are checked because migration 017 searches public");
  assert.match(migrationSource, /process\.env\.SUPER_ADMIN_PROFILE_DATABASE_ROLE/,
    "the profile API role is selected from the dedicated server configuration, not a user-controlled SQL value");
  assert.doesNotMatch(sql, /requires a superuser migration executor/);
  assert.match(sql, /CREATE ROLE breakdish_profile_fn_owner\s+NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.super_admin_player_profile_events FROM "breakdish_profile_api_test"/);
  assert.match(sql, /REVOKE ALL ON SEQUENCE public\.super_admin_player_profile_events_id_seq FROM "breakdish_profile_api_test"/);
  assert.match(sql, /pg_has_role\('breakdish_profile_api_test', 'breakdish_profile_fn_owner', 'MEMBER'\)/,
    "the API role cannot inherit or SET ROLE to the SECURITY DEFINER owner");
  assert.match(sql, /has_table_privilege\('breakdish_profile_api_test', 'public\.super_admin_player_profile_events', 'SELECT'\)/,
    "migration fails closed if the API role inherits direct audit-table access");
  assert.match(sql, /has_any_column_privilege\('breakdish_profile_api_test', 'public\.super_admin_player_profile_events', 'INSERT'\)/);
  assert.match(sql, /has_sequence_privilege\('breakdish_profile_api_test', 'public\.super_admin_player_profile_events_id_seq', 'USAGE'\)/);
  assert.match(sql, /rolcreaterole/);
  assert.match(sql, /public schema where PUBLIC can CREATE/);
  assert.match(sql, /any non-superuser role other than the verified migration executor/);
  assert.match(sql, /migration executor to own the exact three migration-017 SECURITY DEFINER functions/);
  assert.equal((sql.match(/ALTER FUNCTION public\.breakdish_(?:guard_venue_location_verification|guard_match_venue_mapping|record_match_venue_mapping)\(\)\s+SET search_path = pg_catalog, public, pg_temp/g) ?? []).length, 3,
    "018 hardens the three 017 SECURITY DEFINER functions by explicitly placing pg_temp last without modifying migration 017 history");
  assert.match(sql, /GRANT %I TO %I WITH SET TRUE, INHERIT FALSE'/,
    "ownership transfer adds only temporary SET access; PostgreSQL 16 already gives the CREATEROLE creator ADMIN");
  assert.match(sql, /GRANT %I TO %I WITH SET FALSE, INHERIT FALSE'/,
    "the migration revokes temporary SET access without attempting to re-grant implicit ADMIN to its own grantor");
  assert.doesNotMatch(sql, /GRANT %I TO %I WITH SET (?:TRUE|FALSE), INHERIT FALSE, ADMIN TRUE/,
    "the migration never requests the invalid ADMIN TRUE self-grant");
  assert.match(sql, /coalesce\(bool_or\(set_option\), false\)/,
    "verification safely aggregates the distinct bootstrap ADMIN and temporary self-grant membership rows");
  assert.match(sql, /coalesce\(bool_or\(admin_option\), false\)/);
  assert.match(sql, /migration_role_is_superuser AND owner_membership_admin IS DISTINCT FROM true/,
    "non-superuser CREATEROLE executors must retain their implicit ADMIN, while superusers need no membership grant");
  assert.match(sql, /GRANT SELECT \(user_id, role\) ON public\.platform_roles TO breakdish_profile_fn_owner/);
  assert.match(sql, /GRANT SELECT \(user_id, display_name, location, biography, updated_at\),\s+UPDATE \(display_name, location, biography, updated_at\)/);
  assert.match(sql, /GRANT INSERT \(actor_user_id, target_user_id, action, changed_fields\)/);
  assert.match(sql, /GRANT USAGE, SELECT ON SEQUENCE public\.super_admin_player_profile_events_id_seq\s+TO breakdish_profile_fn_owner/);
  assert.match(sql, /REFERENCES public\."user"\(id\) ON DELETE RESTRICT/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON public\.super_admin_player_profile_events/);
  assert.match(sql, /BEFORE TRUNCATE ON public\.super_admin_player_profile_events/);
  assert.match(sql, /role = 'super_admin'/);
  assert.doesNotMatch(sql, /FOR SHARE/, "the immutable Super Admin assignment check needs only SELECT, not row-lock UPDATE permission");
  assert.match(sql, /SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
  assert.doesNotMatch(sql, /SECURITY DEFINER SET search_path = pg_catalog, public/);
  assert.equal((sql.match(/CREATE FUNCTION /g) ?? []).length, 4, "018 creates only the two narrow callable functions and two trigger functions");
  assert.equal((sql.match(/SET search_path = pg_catalog, pg_temp/g) ?? []).length, 4,
    "every migration-018 function fixes its schema resolution");
  assert.equal((sql.match(/ALTER FUNCTION public\.[^;]+ OWNER TO breakdish_profile_fn_owner/g) ?? []).length, 4,
    "all four functions are owned by the dedicated non-login role");
  assert.equal((sql.match(/REVOKE ALL ON FUNCTION public\.[^;]+ FROM PUBLIC/g) ?? []).length, 4,
    "all four functions remove PostgreSQL's default PUBLIC EXECUTE grant");
  const auditGuardStage = emitted.find((statement) => statement.startsWith("\n    /* BREAK_DISH_MIGRATION_STEP: 018_audit_guard_trigger */"));
  const appendOnlyStage = emitted.find((statement) => statement.startsWith("\n    /* BREAK_DISH_MIGRATION_STEP: 018_append_only_triggers */"));
  const readerStage = emitted.find((statement) => statement.startsWith("\n    /* BREAK_DISH_MIGRATION_STEP: 018_profile_reader */"));
  const writerStage = emitted.find((statement) => statement.startsWith("\n    /* BREAK_DISH_MIGRATION_STEP: 018_profile_writer */"));
  const ownerIsolationStage = emitted.find((statement) => statement.startsWith("\n    /* BREAK_DISH_MIGRATION_STEP: 018_final_owner_isolation */"));
  assert.ok(auditGuardStage.indexOf("CREATE TRIGGER super_admin_player_profile_events_guard") <
    auditGuardStage.indexOf("ALTER FUNCTION public.breakdish_super_admin_player_profile_events_guard() OWNER TO breakdish_profile_fn_owner"),
  "the executor creates the audit trigger while it still owns and can execute its trigger function");
  assert.ok(appendOnlyStage.indexOf("CREATE TRIGGER super_admin_player_profile_events_immutable") <
    appendOnlyStage.indexOf("ALTER FUNCTION public.breakdish_super_admin_player_profile_events_append_only() OWNER TO breakdish_profile_fn_owner"),
  "the executor creates append-only triggers before transferring their private function");
  assert.ok(readerStage.indexOf("GRANT EXECUTE ON FUNCTION public.breakdish_read_super_admin_player_profile") <
    readerStage.indexOf("ALTER FUNCTION public.breakdish_read_super_admin_player_profile(text,text) OWNER TO breakdish_profile_fn_owner"),
  "the API reader grant is issued by the function owner before ownership transfer");
  assert.ok(writerStage.indexOf("GRANT EXECUTE ON FUNCTION public.breakdish_update_super_admin_player_profile") <
    writerStage.indexOf("ALTER FUNCTION public.breakdish_update_super_admin_player_profile(text,text,jsonb) OWNER TO breakdish_profile_fn_owner"),
  "the API writer grant is issued by the function owner before ownership transfer");
  assert.match(ownerIsolationStage, /candidate\.oid <> migration_role_oid\s+--[\s\S]*?candidate\.oid <> owner_role_oid/,
    "the final membership scan excludes the function-owner role itself, whose role identity trivially has its own privileges");
  assert.match(ownerIsolationStage, /pg_has_role\(candidate\.oid, owner_role_oid, 'SET'\) OR[\s\S]*?pg_has_role\(candidate\.oid, owner_role_oid, 'USAGE'\) OR[\s\S]*?pg_has_role\(candidate\.oid, owner_role_oid, 'MEMBER WITH ADMIN OPTION'\)/,
    "unexpected non-superusers with SET, inherited object use, or ADMIN authority are rejected");
  const pgHasRolePrivilegeArguments = [...sql.matchAll(
    /pg_catalog\.pg_has_role\(\s*[^,]+,\s*[^,]+,\s*'([^']+)'\s*\)/g
  )].map((match) => match[1]);
  const validPgHasRoleArguments = new Set([
    "MEMBER", "USAGE", "SET",
    "MEMBER WITH ADMIN OPTION", "USAGE WITH ADMIN OPTION", "SET WITH ADMIN OPTION"
  ]);
  assert.ok(pgHasRolePrivilegeArguments.length > 0);
  assert.ok(pgHasRolePrivilegeArguments.every((argument) => validPgHasRoleArguments.has(argument)),
    `Migration 018 uses only PostgreSQL 16 pg_has_role privilege strings: ${pgHasRolePrivilegeArguments.join(", ")}`);
  assert.ok(pgHasRolePrivilegeArguments.includes("MEMBER WITH ADMIN OPTION"),
    "ADMIN checks use the documented MEMBER WITH ADMIN OPTION form, not standalone ADMIN");
  assert.match(ownerIsolationStage, /bool_or\(set_option\)[\s\S]*?bool_or\(inherit_option\)[\s\S]*?bool_or\(admin_option\)/);
  assert.match(ownerIsolationStage, /owner_membership_set IS DISTINCT FROM false OR\s+owner_membership_inherit IS DISTINCT FROM false/);

  // PG16's bootstrap-granted creator ADMIN row is distinct from SET and
  // INHERIT. The executor remains a trusted administrator, but has neither
  // privilege effective at migration completion; its ADMIN remains residual.
  const pg16MembershipRows = [
    { grantor: "bootstrap", set: false, inherit: false, admin: true },
    { grantor: "migration-executor", set: false, inherit: false, admin: false }
  ];
  assert.equal(pg16MembershipRows.some((row) => row.set), false);
  assert.equal(pg16MembershipRows.some((row) => row.inherit), false);
  assert.equal(pg16MembershipRows.some((row) => row.admin), true,
    "PostgreSQL 16 CREATEROLE creator retains ADMIN even though its current SET/INHERIT options are false");

  const hasUnexpectedOwnerAuthority = (candidate, ownerId, migrationId) =>
    !candidate.superuser && candidate.id !== ownerId && candidate.id !== migrationId &&
    (candidate.set || candidate.inherit || candidate.admin);
  assert.equal(hasUnexpectedOwnerAuthority({ id: "owner", set: true }, "owner", "executor"), false,
    "the non-login owner self-identity is excluded, not mistaken for an external SET path");
  assert.equal(hasUnexpectedOwnerAuthority({ id: "api", set: false, inherit: false, admin: false }, "owner", "executor"), false);
  assert.equal(hasUnexpectedOwnerAuthority({ id: "api", set: true, inherit: false, admin: false }, "owner", "executor"), true);
  assert.equal(hasUnexpectedOwnerAuthority({ id: "other", set: false, inherit: true, admin: false }, "owner", "executor"), true);
  assert.equal(hasUnexpectedOwnerAuthority({ id: "other", set: false, inherit: false, admin: true }, "owner", "executor"), true);
  assert.match(sql, /ALTER FUNCTION public\.breakdish_read_super_admin_player_profile\(text,text\) OWNER TO breakdish_profile_fn_owner/);
  assert.match(sql, /ALTER FUNCTION public\.breakdish_update_super_admin_player_profile\(text,text,jsonb\) OWNER TO breakdish_profile_fn_owner/);
  assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM breakdish_profile_fn_owner/);
  assert.match(sql, /NEW\.actor_user_id IS DISTINCT FROM actor_id/);
  assert.match(sql, /UPDATE public\.player_profiles/);
  assert.match(sql, /INSERT INTO public\.super_admin_player_profile_events/);
  assert.match(sql, /changed_fields/);
  const editFunction = sql.slice(sql.indexOf("CREATE FUNCTION public.breakdish_update_super_admin_player_profile"));
  assert.ok(editFunction.indexOf("UPDATE public.player_profiles") < editFunction.indexOf("INSERT INTO public.super_admin_player_profile_events"),
    "the same uncaught database function performs the profile update then required audit insert, so insert failure aborts the statement");
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.breakdish_update_super_admin_player_profile\(text,text,jsonb\) TO "breakdish_profile_api_test"/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.breakdish_read_super_admin_player_profile\(text,text\) TO "breakdish_profile_api_test"/);
  assert.doesNotMatch(sql, /GRANT (?:SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*ON (?:TABLE )?public\.player_profiles[^;]*TO "breakdish_profile_api_test"/i,
    "the runtime role cannot directly update player_profiles");
  assert.doesNotMatch(sql, /GRANT (?:SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*ON (?:TABLE )?public\.super_admin_player_profile_events[^;]*TO "breakdish_profile_api_test"/i,
    "the runtime role cannot forge or alter audit records directly");
  assert.doesNotMatch(sql, /email|password|credential|session|token|platform_roles\s+SET/i,
    "the editor does not touch account identity, credentials or role assignments");
  assert.doesNotMatch(sql, /ALTER TABLE|DROP TABLE|DROP COLUMN|RENAME TO/i,
    "the UP migration does not rewrite, remove or rename existing objects");
});

test("migration 018 rollback uses the isolated owner, requires its authorized executor, and blocks loss of audit history", () => {
  const previousRole = process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
  const emitted = [];
  try {
    process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = "breakdish_profile_api_test";
    migration018.down({ sql(statement) { emitted.push(statement); } });
  } finally {
    if (previousRole === undefined) delete process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
    else process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = previousRole;
  }
  const sql = emitted.join("\n");
  assert.match(sql, /Cannot roll back migration 018 after a Super Admin profile edit has been audited/);
  assert.match(sql, /original CREATEROLE executor with its isolated-owner ADMIN membership or a superuser/);
  assert.match(sql, /GRANT %I TO %I WITH SET TRUE, INHERIT FALSE'/);
  assert.doesNotMatch(sql, /GRANT %I TO %I WITH SET TRUE, INHERIT FALSE, ADMIN TRUE/);
  assert.match(sql, /coalesce\(bool_or\(admin_option\), false\)/,
    "rollback verifies the CREATEROLE executor's existing ADMIN membership without attempting to grant ADMIN back");
  assert.match(sql, /SET LOCAL ROLE breakdish_profile_fn_owner[\s\S]*?DROP FUNCTION public\.breakdish_read_super_admin_player_profile/);
  assert.match(sql, /DROP ROLE breakdish_profile_fn_owner/,
    "PostgreSQL drops membership rows involving the owner role; a separate ADMIN-capable executor drops only after owned functions are removed");
  assert.ok(sql.indexOf("REVOKE SELECT (user_id, role)") > sql.indexOf("DROP TABLE public.super_admin_player_profile_events"),
    "underlying owner grants are cleaned after dependent audit objects are dropped");
  assert.equal((sql.match(/ALTER FUNCTION public\.breakdish_(?:guard_venue_location_verification|guard_match_venue_mapping|record_match_venue_mapping)\(\)\s+SET search_path = pg_catalog, public;/g) ?? []).length, 3,
    "rollback restores the prior 017 function configuration only when the empty audit migration is safely removed");
});

test("migration register preserves the historical 017/018 order and all registered migrations through 025", async () => {
  const files = (await readdir(new URL("./migrations/", import.meta.url)))
    .filter((name) => /^\d{3}_.*\.js$/u.test(name))
    .sort((left, right) => left.localeCompare(right));
  assert.equal(files.length, 25);
  assert.match(files[16], /^017_verified_match_venues\.js$/u);
  assert.match(files[17], /^018_super_admin_player_profile_audit\.js$/u);
  assert.match(files[24], /^025_persisted_event_match_queue\.js$/u);
});

test("migration 018 fails closed without a safe profile API role and rollback stops after audit history exists", () => {
  const previousRole = process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
  try {
    delete process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
    assert.throws(() => migration018.up({ sql() {} }), /requires a valid SUPER_ADMIN_PROFILE_DATABASE_ROLE/);
    process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = "api_role; DROP TABLE users;";
    assert.throws(() => migration018.up({ sql() {} }), /valid SUPER_ADMIN_PROFILE_DATABASE_ROLE/);
    process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = "breakdish_profile_api_test";
    const emitted = [];
    migration018.down({ sql(statement) { emitted.push(statement); } });
    assert.match(emitted.join("\n"), /Cannot roll back migration 018 after a Super Admin profile edit has been audited/);
    assert.match(emitted.join("\n"), /REVOKE EXECUTE ON FUNCTION/);
    assert.ok(emitted.join("\n").indexOf("REVOKE INSERT (actor_user_id, target_user_id, action, changed_fields)")
      < emitted.join("\n").indexOf("DROP TABLE public.super_admin_player_profile_events"),
    "rollback removes function-owner grants before dropping the audit table");
    assert.ok(emitted.join("\n").indexOf("REVOKE USAGE, SELECT ON SEQUENCE public.super_admin_player_profile_events_id_seq")
      < emitted.join("\n").indexOf("DROP TABLE public.super_admin_player_profile_events"),
    "rollback removes identity-sequence grants before the table drops its sequence");
  } finally {
    if (previousRole === undefined) delete process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
    else process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = previousRole;
  }
});

test("profile editor template is non-rendering until separately enabled and contains no account identity controls", async () => {
  const html = await readFile(new URL("../super-admin-players.html", import.meta.url), "utf8");
  const template = html.match(/<template id="super-admin-profile-edit-template">([\s\S]*?)<\/template>/)?.[1] ?? "";
  assert.ok(template, "prepared edit form is inside an inert HTML template");
  for (const field of ["displayName", "location", "biography"]) assert.match(template, new RegExp(`name="${field}"`));
  assert.match(template, /name="displayName" type="text" maxlength="80" required[^>]*disabled/u);
  assert.match(template, /name="location" type="text" maxlength="120"[^>]*disabled/u);
  assert.match(template, /name="biography" maxlength="500"[^>]*disabled/u);
  assert.match(template, /data-profile-edit-save disabled/u);
  assert.match(template, /data-profile-edit-status role="status" aria-live="polite"/u);
  assert.doesNotMatch(template, /name="(?:email|emailVerified|password|role|userId|accountId)"/i);
  const server = await readFile(new URL("./server.js", import.meta.url), "utf8");
  const client = await readFile(new URL("../super-admin.js", import.meta.url), "utf8");
  assert.match(server, /const SUPER_ADMIN_PLAYER_PROFILE_EDITS_ENABLED = false/u);
  assert.match(client, /const PROFILE_EDIT_UI_ENABLED = false/u);
  assert.match(client, /const profileEditUiEnabled = PROFILE_EDIT_UI_ENABLED \|\| guardedProfileEditorPreview/u);
  assert.match(client, /save\.disabled = !profileEditUiEnabled/u);
});
