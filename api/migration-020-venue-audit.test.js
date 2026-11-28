import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import * as migration020 from "./migrations/020_match_venue_audit_noop.js";

const migrationUrl = new URL("./migrations/020_match_venue_audit_noop.js", import.meta.url);
const migration017Url = new URL("./migrations/017_verified_match_venues.js", import.meta.url);
const runnerUrl = new URL("../tools/test-migration-runner-local.ps1", import.meta.url);
const guestIntegrationUrl = new URL("./guest-opponents-migration-019.integration.test.js", import.meta.url);

function captureUpSql(role = "breakdish_api_runtime_test") {
  const previousRole = process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE = role;
  const statements = [];
  try {
    migration020.up({ sql: (statement) => statements.push(String(statement)) });
  } finally {
    if (previousRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = previousRole;
  }
  return statements.join("\n");
}

test("migration 020 is registered immediately after the unchanged 017–019 history", async () => {
  const files = (await readdir(new URL("./migrations/", import.meta.url)))
    .filter((name) => /^\d{3}_[a-z][a-z0-9_]*\.js$/u.test(name)).sort();
  assert.deepEqual(files.slice(16, 20), [
    "017_verified_match_venues.js",
    "018_super_admin_player_profile_audit.js",
    "019_guest_opponents_and_casual_singles.js",
    "020_match_venue_audit_noop.js"
  ]);
  const migrationSource = await readFile(migrationUrl, "utf8");
  assert.match(migrationSource, /export const up = \(pgm\) =>/);
  assert.match(migrationSource, /export const down = \(pgm\) =>/);
  assert.match(migrationSource, /API_DATABASE_ROLE/);
});

test("migration 020 preserves the dedicated definer owner and fails closed on unsafe ownership", () => {
  const sql = captureUpSql();
  assert.match(sql, /prosecdef/);
  assert.match(sql, /search_path=pg_catalog, public, pg_temp/);
  assert.match(sql, /BREAK_DISH_MIGRATION_STEP: 020_venue_audit_owner_transfer/);
  assert.match(sql, /target_owner_is_safe IS DISTINCT FROM true/);
  assert.match(sql, /function_owner_oid <> current_role_oid/);
  assert.match(sql, /ALTER FUNCTION public\.breakdish_record_match_venue_mapping\(\) OWNER TO %I/);
  assert.match(sql, /function_owner_oid <> target_owner_oid/);
  assert.match(sql, /target_function_owner_oid IS NULL OR target_function_owner_safe IS DISTINCT FROM true/);
  assert.match(sql, /venue_audit_function_owner_oid = venue_audit_table_owner_oid/);
  assert.match(sql, /function_owner_admin IS DISTINCT FROM true/);
  assert.match(sql, /function_owner_set IS DISTINCT FROM false/);
  assert.match(sql, /function_owner_inherit IS DISTINCT FROM false/);
  assert.match(sql, /CREATE WITH GRANT OPTION/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.breakdish_record_match_venue_mapping/);
  assert.match(sql, /set_config\([\s\S]*?breakdish\.migration_020_venue_audit_owner_oid/);
  assert.match(sql, /actual_owner_oid IS DISTINCT FROM expected_owner_oid/);
});

test("only the existing function owner can receive the exact required audit INSERT columns", () => {
  const sql = captureUpSql();
  assert.match(sql, /has_column_privilege\([\s\S]*?required\.column_name, 'INSERT'[\s\S]*?\)/);
  assert.match(sql, /INSERT WITH GRANT OPTION/);
  assert.match(sql, /venue_audit_function_owner_oid <> venue_audit_table_owner_oid AND/);
  assert.match(sql, /has_table_privilege\(venue_audit_function_owner_oid, venue_audit_table_oid, 'SELECT'\)/);
  assert.match(sql, /attribute\.attname NOT IN \('match_id', 'old_venue_id', 'new_venue_id', 'actor_user_id', 'reason'\)/);
  assert.match(sql, /non-owner SECURITY DEFINER role to have only the required venue-audit column INSERT capability/);
  assert.match(sql, /GRANT INSERT \(match_id, old_venue_id, new_venue_id, actor_user_id, reason\)[\s\S]*?TO %I/);
  assert.match(sql, /venue_audit_function_owner_name/);
  assert.equal([...sql.matchAll(/\bGRANT INSERT \(/gi)].length, 1);
  assert.match(sql, /GRANT INSERT \(match_id, old_venue_id, new_venue_id, actor_user_id, reason\) ON TABLE public\.match_venue_mapping_events TO %I/);
  assert.doesNotMatch(sql, /GRANT INSERT ON TABLE public\.match_venue_mapping_events TO 'breakdish_api_runtime_test'/i);
  assert.throws(() => captureUpSql("invalid-role;grant-all"), /API_DATABASE_ROLE/);
});

test("migration 020 temporarily sets the existing owner role and restores its grants", () => {
  const sql = captureUpSql();
  assert.match(sql, /GRANT %I TO %I WITH SET TRUE, INHERIT FALSE/);
  assert.match(sql, /SET LOCAL ROLE breakdish_profile_fn_owner/);
  assert.match(sql, /RESET ROLE/);
  assert.match(sql, /GRANT CREATE ON SCHEMA public TO %I/);
  assert.match(sql, /REVOKE CREATE ON SCHEMA public FROM %I/);
  assert.match(sql, /GRANT %I TO %I WITH SET FALSE, INHERIT FALSE/);
  assert.match(sql, /has_schema_privilege\(actual_owner_oid, 'public', 'CREATE'\)/);
});

test("API and PUBLIC roles fail closed if they have direct or inherited audit writes", () => {
  const sql = captureUpSql();
  assert.match(sql, /acl\.grantee = 0[\s\S]*?privilege_type IN \('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'\)/);
  assert.match(sql, /has_table_privilege\(api_role_oid, venue_audit_table_oid, 'INSERT'\)/);
  assert.match(sql, /has_any_column_privilege\(api_role_oid, venue_audit_table_oid, 'INSERT'\)/);
  assert.match(sql, /pg_has_role\(api_role_oid, venue_audit_function_owner_oid, 'MEMBER'\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.breakdish_record_match_venue_mapping\(\) FROM PUBLIC/);
  assert.match(sql, /Migration 020 requires the API runtime role to have no direct or inherited venue-audit write access/);
});

test("new match without a venue and unchanged venue updates produce no audit event", () => {
  const sql = captureUpSql();
  assert.match(sql, /TG_OP = 'INSERT' AND NEW\.venue_id IS NULL[\s\S]*?RETURN NULL/);
  assert.match(sql, /TG_OP = 'UPDATE' AND NEW\.venue_id IS NOT DISTINCT FROM OLD\.venue_id[\s\S]*?RETURN NULL/);
});

test("a new match venue assignment audits null old venue and the selected venue", () => {
  const sql = captureUpSql();
  assert.match(sql, /INSERT INTO public\.match_venue_mapping_events\([\s\S]*?match_id, old_venue_id, new_venue_id, actor_user_id, reason/);
  assert.match(sql, /CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD\.venue_id END,\s*NEW\.venue_id/);
  assert.match(sql, /IF TG_OP = 'INSERT' AND NEW\.venue_id IS NULL THEN\s+RETURN NULL/);
  assert.doesNotMatch(sql, /DELETE FROM public\.match_venue_mapping_events|TRUNCATE\s+public\.match_venue_mapping_events|UPDATE public\.match_venue_mapping_events/i);
});

test("a venue reassignment audits both the persisted old and new venue identifiers", () => {
  const sql = captureUpSql();
  assert.match(sql, /TG_OP = 'UPDATE' AND NEW\.venue_id IS NOT DISTINCT FROM OLD\.venue_id THEN\s+RETURN NULL/);
  assert.match(sql, /CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD\.venue_id END,\s*NEW\.venue_id/);
  assert.match(sql, /INSERT INTO public\.match_venue_mapping_events\([\s\S]*?VALUES \([\s\S]*?OLD\.venue_id[\s\S]*?NEW\.venue_id/);
});

test("venue removal is audited as old venue to null rather than skipped", () => {
  const sql = captureUpSql();
  assert.match(sql, /IF TG_OP = 'UPDATE' AND NEW\.venue_id IS NOT DISTINCT FROM OLD\.venue_id THEN\s+RETURN NULL/);
  assert.doesNotMatch(sql, /TG_OP = 'UPDATE' AND NEW\.venue_id IS NULL THEN\s+RETURN NULL/);
  assert.match(sql, /CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD\.venue_id END,\s*NEW\.venue_id/);
  assert.match(sql, /NEW\.venue_id,\s*actor_id,\s*reason_text/);
});

test("actual mapping events require the original actor attribution and a valid reason", () => {
  const sql = captureUpSql();
  assert.match(sql, /current_setting\('breakdish\.actor_user_id', true\)/);
  assert.match(sql, /current_setting\('breakdish\.venue_mapping_reason', true\)/);
  assert.match(sql, /actor_id IS NULL OR reason_text IS NULL/);
  assert.match(sql, /char_length\(pg_catalog\.btrim\(reason_text\)\) = 0/);
  assert.match(sql, /char_length\(reason_text\) > 1000/);
  assert.match(sql, /CONSTRAINT = 'match_venue_mapping_actor_reason_required'/);
});

test("the existing BEFORE guard retains verified Super Admin authority and removal checks", async () => {
  const migration017 = await readFile(migration017Url, "utf8");
  const guard = migration017.slice(
    migration017.indexOf("CREATE FUNCTION breakdish_guard_match_venue_mapping"),
    migration017.indexOf("CREATE FUNCTION breakdish_record_match_venue_mapping")
  );
  const sql = captureUpSql();
  assert.match(guard, /actor_id IS NULL OR reason_text IS NULL/);
  assert.match(guard, /role='super_admin'/);
  assert.match(guard, /IF NEW\.venue_id IS NULL THEN RETURN NEW/);
  assert.match(sql, /tgname = 'matches_venue_mapping_guard'[\s\S]*?breakdish_guard_match_venue_mapping\(\)'::regprocedure/);
});

test("Migration 020 preserves validated append-only audit guards and history", () => {
  const sql = captureUpSql();
  assert.match(sql, /match_venue_mapping_events_immutable/);
  assert.match(sql, /match_venue_mapping_events_no_truncate/);
  assert.match(sql, /match_venue_mapping_events_check/);
  assert.match(sql, /match_venue_mapping_events_reason_check/);
  assert.match(sql, /constraint_row\.convalidated/);
  assert.match(sql, /matches_venue_mapping_audit/);
  assert.match(sql, /matches_venue_mapping_guard/);
  assert.doesNotMatch(sql, /DROP\s+(?:TABLE|TRIGGER|CONSTRAINT)|DELETE\s+FROM|TRUNCATE\s+/i);
});

test("Migration 020 keeps trigger ACL and confirms the hardened owner postcondition", () => {
  const sql = captureUpSql();
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.breakdish_record_match_venue_mapping[\s\S]*?SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION[\s\S]*?REVOKE ALL ON FUNCTION public\.breakdish_record_match_venue_mapping\(\) FROM PUBLIC/);
  assert.match(sql, /expected_owner_oid IS NULL OR actual_owner_oid IS DISTINCT FROM expected_owner_oid/);
  assert.match(sql, /acl\.grantee = 0 AND acl\.privilege_type = 'EXECUTE'/);
});

test("Migration 020 rollback fails before changing schema or audit records", () => {
  const previousRole = process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE = "breakdish_api_runtime_test";
  const statements = [];
  try {
    migration020.down({ sql: (statement) => statements.push(String(statement)) });
  } finally {
    if (previousRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = previousRole;
  }
  assert.equal(statements.length, 1);
  assert.match(statements[0], /RAISE EXCEPTION 'Migration 020 is forward-only/);
  assert.doesNotMatch(statements[0], /\b(?:ALTER|CREATE|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
});

test("019/020 disposable fixture models the venue SECURITY DEFINER owner before Migration 020", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const integration = await readFile(guestIntegrationUrl, "utf8");
  const grantFixtureStart = runner.indexOf("$checks.profileAuditMigrations001To018Verified = $true");
  const grantFixtureEnd = runner.indexOf("$stage = 'guest-opponents-migration-019-executor-preparation'", grantFixtureStart);
  const grantFixture = runner.slice(grantFixtureStart, grantFixtureEnd);
  assert.ok(grantFixtureStart >= 0 && grantFixtureEnd > grantFixtureStart,
    "The venue-audit grant fixture runs after the verified 001–018 prefix and before executor preparation.");
  assert.match(grantFixture, /\$venueAuditGrantOption = if \(\$migration020Scenario\) \{ ' WITH GRANT OPTION' \} else \{ '' \}/,
    "Only the Migration 020 path receives a transferable grant; Migration 019 receives a direct, narrow grant.");
  assert.match(grantFixture, /GRANT INSERT \(match_id, old_venue_id, new_venue_id, actor_user_id, reason\)\s+ON public\.match_venue_mapping_events TO breakdish_profile_migration_test\$venueAuditGrantOption;/,
    "The fixture grants only the five function-required audit columns to the pre-020 SECURITY DEFINER owner.");
  assert.match(runner, /proc\.prosecdef[\s\S]*?search_path=pg_catalog, public, pg_temp[\s\S]*?owner_role\.rolname = 'breakdish_profile_migration_test'/);
  assert.match(runner, /table_owner\.rolname <> 'breakdish_profile_fn_owner'[\s\S]*?table_owner\.rolname <> 'breakdish_api_runtime_test'[\s\S]*?table_owner\.rolname <> 'breakdish_profile_migration_test'/);
  assert.match(runner, /has_column_privilege\('breakdish_profile_migration_test', 'public\.match_venue_mapping_events', 'reason', 'INSERT'\)/);
  assert.match(runner, /venueAuditGrantableLiteral = if \(\$migration020Scenario\) \{ 'TRUE' \} else \{ 'FALSE' \}/);
  assert.match(runner, /acl\.is_grantable IS DISTINCT FROM __VENUE_AUDIT_GRANTABLE__/);
  assert.match(runner, /future-function-owner-has-premature-audit-access/);
  assert.match(runner, /has_table_privilege\('breakdish_profile_fn_owner', 'public\.match_venue_mapping_events', 'SELECT'\)/);
  assert.match(runner, /has_column_privilege\('breakdish_profile_migration_test', 'public\.match_venue_mapping_events', 'id', 'INSERT'\)/,
    "The existing function owner receives only the five required audit columns, never table-level or other-column INSERT.");
  assert.match(runner, /has_any_column_privilege\('breakdish_api_runtime_test', 'public\.match_venue_mapping_events', 'INSERT'\)/);
  assert.match(runner, /has_table_privilege\('breakdish_api_runtime_test', 'public\.match_venue_mapping_events', 'INSERT'\)/);
  assert.match(integration, /const expectedVenueAuditFunctionOwner = run020 \|\| runEventEngine025\s*\? "breakdish_profile_fn_owner" : "breakdish_profile_migration_test"/,
    "Both Migration 020 and the consolidated 001–025 selector expect the transferred function owner.");
  assert.match(integration, /function_owner\.rolname = \$1[\s\S]*?\[expectedVenueAuditFunctionOwner\]/,
    "The integration assertion checks the real pre-020 owner in selector 019 and the dedicated owner after selector 020.");
  assert.match(integration, /const venueAuditBoundary = await admin\.query/);
  assert.match(integration, /owner_other_column_insert/);
  assert.match(integration, /owner_any_read/);
  assert.match(integration, /runtime_any_write/);
  assert.match(integration, /runtime_direct_write_acl/);
  assert.match(integration, /runtime_has_any_membership/);
});
