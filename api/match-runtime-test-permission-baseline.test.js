import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("Match Store test baseline is isolated, transaction-locked, and order-independent", async () => {
  const [sql, helper, eventScenario, guestScenario] = await Promise.all([
    read("./schema-candidates/match-runtime-test-permission-baseline.sql"),
    read("./match-runtime-test-permission-baseline.js"),
    read("./event-engine-migrations-001-025.integration.test.js"),
    read("./guest-opponents-migration-019.integration.test.js")
  ]);
  for (const target of [
    "breakdish_guest_opponents_test", "breakdish_guest_opponents_020_test", "breakdish_event_engine_025_test"
  ]) assert.ok(sql.includes(`'${target}'`));
  assert.match(sql, /session_user <> 'postgres' OR current_user <> 'postgres'/u);
  assert.match(sql, /WHEN 'breakdish_guest_opponents_test' THEN 19[\s\S]*?WHEN 'breakdish_guest_opponents_020_test' THEN 20[\s\S]*?WHEN 'breakdish_event_engine_025_test' THEN 25/u);
  assert.match(helper, /assert\.deepEqual\(identity\.rows\[0\]\?\.migration_names, expectedMigrations/u);
  assert.match(helper, /SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'/u);
  assert.match(helper, /pg_advisory_xact_lock\(1886417004,25\)/u);
  assert.match(helper, /existingWriters\.rows\[0\]\?\.count === 0/u);
  assert.match(helper, /await verifyExistingBaseline\(client\)/u);
  assert.match(helper, /partial pre-existing permission baseline is ambiguous and must fail closed/u);
  assert.match(helper, /exact_correction_signature_count: 3/u);
  assert.match(helper, /safe_function_count: 6/u);
  assert.match(helper, /if \(transactionOpen\) await client\.query\("ROLLBACK"\)/u);
  assert.match(eventScenario, /installMatchRuntimeTestPermissionBaseline\(admin, runtime, databaseName, expectedMigrations\)/u,
    "The event scenario establishes or verifies its own permission baseline before relying on correction functions.");
  assert.match(eventScenario, /applyFlyerCandidateWithRollbackProof\(\)[\s\S]*?installMatchRuntimeTestPermissionBaseline\(admin, runtime, databaseName, expectedMigrations\)/u,
    "The event scenario rechecks the baseline after candidate DDL.");
  assert.match(guestScenario, /installMatchRuntimeTestPermissionBaseline\(admin, runtime, expectedDatabase, selectedMigrationNames\)/u,
    "The guest scenario uses the same order-independent ensure operation.");
  assert.match(guestScenario, /const runScenario = integrationMode !== "none"/u,
    "The event-engine selector executes, rather than skips, the guest Match Store scenario.");
  assert.match(guestScenario, /selectMigrationIntegrationMode\(\)/u);
  assert.match(guestScenario, /const expectedVenueAuditFunctionOwner = run020 \|\| runEventEngine025/u,
    "The combined 001–025 scenario checks the Migration 020 function-owner correction.");
  assert.doesNotMatch(sql, /BREAKDISH_EXPECTED_DB_ROLE|CREATE DATABASE|DROP DATABASE|DROP TABLE|DROP ROLE/u);
});

test("audit definer branches by trigger table before dereferencing row-specific fields", async () => {
  const sql = await read("./schema-candidates/match-runtime-test-permission-baseline.sql");
  const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.breakdish_match_audit_row()");
  const end = sql.indexOf("CREATE OR REPLACE FUNCTION public.breakdish_audit_dispute_resolution()", start);
  assert.ok(start >= 0 && end > start, "The complete audit trigger function is present.");
  const trigger = sql.slice(start, end);
  assert.match(trigger, /TG_TABLE_NAME='match_participants' THEN\s+IF TG_OP IN \('INSERT','UPDATE'\) THEN\s+IF NEW\.added_by/u);
  assert.match(trigger, /TG_TABLE_NAME='match_frame_players' THEN\s+IF TG_OP IN \('INSERT','UPDATE'\) THEN\s+IF NEW\.selected_by/u);
  assert.match(trigger, /TG_TABLE_NAME='match_frames' THEN\s+IF TG_OP IN \('INSERT','UPDATE'\) THEN\s+IF NEW\.status/u);
  assert.match(trigger, /TG_TABLE_NAME='match_frame_events' THEN\s+IF TG_OP IN \('INSERT','UPDATE'\) THEN\s+IF NEW\.recorded_by/u);
  assert.match(trigger, /TG_TABLE_NAME='match_confirmations' THEN\s+IF TG_OP='INSERT' THEN\s+IF NEW\.confirmed_by/u);
  assert.match(trigger, /TG_TABLE_NAME='match_disputes' THEN\s+IF TG_OP='INSERT' THEN\s+IF NEW\.raised_by/u);
  for (const unsafe of [
    /TG_TABLE_NAME='match_participants'\s+AND\s+NEW\.added_by/u,
    /TG_TABLE_NAME='match_frame_players'\s+AND\s+NEW\.selected_by/u,
    /TG_TABLE_NAME='match_frames'\s+AND\s+NEW\.status/u,
    /TG_TABLE_NAME='match_frame_events'\s+AND\s+NEW\.recorded_by/u,
    /TG_TABLE_NAME='match_confirmations'\s+AND\s+NEW\.confirmed_by/u,
    /TG_TABLE_NAME='match_disputes'\s+AND\s+NEW\.raised_by/u,
    /TG_OP\s+IN\s+\('INSERT','UPDATE'\)\s+AND\s+NEW\./u,
    /TG_OP='INSERT'\s+AND\s+NEW\./u,
    /TG_OP<>'DELETE'\s+AND\s+NEW\./u
  ]) assert.doesNotMatch(trigger, unsafe,
    "No Boolean expression relies on evaluation order to guard a table-specific trigger record field.");
  assert.match(trigger, /IF TG_OP='INSERT' THEN\s+new_value:=to_jsonb\(NEW\);\s+ELSIF TG_OP='UPDATE' THEN\s+previous_value:=to_jsonb\(OLD\);\s+new_value:=to_jsonb\(NEW\);\s+ELSE\s+previous_value:=to_jsonb\(OLD\);/u,
    "INSERT, UPDATE and DELETE audit payloads are built in operation-specific branches.");
  assert.match(trigger, /SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp/u);
});

test("runtime writes are column-scoped, corrections use narrow definer functions, audit is append-only", async () => {
  const [sql, migration] = await Promise.all([
    read("./schema-candidates/match-runtime-test-permission-baseline.sql"),
    read("./migrations/007_match_categories_and_practice_stats.js")
  ]);
  assert.doesNotMatch(sql, /GRANT\s+ALL\s+ON/u);
  assert.match(sql, /GRANT INSERT \(match_type,league_id,season_id,division_id,home_team_id,away_team_id,/u);
  assert.match(sql, /GRANT UPDATE \(status,updated_at,scheduled_at,venue,venue_id,started_at,completed_at,cancelled_at\)/u);
  assert.match(sql, /REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON public\.match_audit_events FROM breakdish_api_runtime_test/u);
  assert.match(sql, /REVOKE DELETE ON public\.match_frame_players,public\.match_frame_events,/u);
  assert.match(sql, /ALTER FUNCTION public\.breakdish_match_audit_row\(\) OWNER TO breakdish_match_audit_writer_test/u);
  assert.match(sql, /ALTER FUNCTION public\.breakdish_delete_match_frame_players\(uuid,smallint,smallint\) OWNER TO breakdish_match_correction_writer_test/u);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.breakdish_delete_match_snapshot_frames\(uuid,uuid\) FROM PUBLIC/u);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.breakdish_delete_match_frame_players[\s\S]*?TO breakdish_api_runtime_test/u);
  assert.match(sql, /search_path=pg_catalog,public,pg_temp/u);
  assert.match(sql, /id=p_snapshot AND match_id=p_match/u);
  assert.match(sql, /action_name NOT IN \('[^']+','admin_amendment'\)/u);
  assert.doesNotMatch(sql, /has_table_privilege\('breakdish_match_audit_writer_test','public\.match_audit_events','INSERT'\)\s+OR\s+NOT/u,
    "Column-scoped audit INSERT is not misclassified as table-wide INSERT.");
  assert.match(sql, /has_any_column_privilege\('breakdish_match_audit_writer_test','public\.match_audit_events','INSERT'\)/u);
  for (const column of ["match_id", "frame_number", "actor_user_id", "action_type", "previous_value", "new_value"]) {
    assert.match(sql, new RegExp(`has_column_privilege\\('breakdish_match_audit_writer_test','public\\.match_audit_events','${column}','INSERT'\\)`, "u"));
  }
  assert.match(sql, /column_row\.attname NOT IN \('match_id','frame_number','actor_user_id','action_type','previous_value','new_value'\)[\s\S]*?has_column_privilege/u,
    "The fixture rejects unexpected audit INSERT columns as well as missing required columns.");
  assert.match(sql, /audit-writer table-wide INSERT is prohibited/u);
  assert.match(sql, /audit-writer has an unexpected INSERT column/u);
  assert.match(sql, /correction-writer match-frame-player permissions are invalid/u);
  assert.match(sql, /correction-writer frame-event permissions are invalid/u);
  assert.match(sql, /correction-writer snapshot-frame permissions are invalid/u);
  assert.match(migration, /CREATE TRIGGER match_audit_events_append_only[\s\S]*?breakdish_match_audit_append_only/u);
});

test("source exposes scoped correction functions only as an explicit test option", async () => {
  const [store, tests, helper] = await Promise.all([
    read("./match-store.js"),
    read("./match-store.test.js"),
    read("./match-runtime-test-permission-baseline.js")
  ]);
  assert.match(store, /options\.scopedCorrectionFunctions === true/u);
  assert.match(store, /if \(scoped\)[\s\S]*?breakdish_delete_match_frame_players[\s\S]*?await client\.query\(\s*"DELETE FROM match_frame_players/u);
  assert.match(store, /breakdish_delete_match_frame_event\(\$1,\$2\)/u);
  assert.match(store, /breakdish_delete_match_snapshot_frames\(\$1,\$2\)/u);
  assert.match(tests, /test-only correction mode uses scoped functions/u);
  assert.match(helper, /direct_audit_insert: false[\s\S]*?direct_player_delete: false[\s\S]*?scoped_snapshot_delete: true/u);
  assert.match(helper, /error\?\.code === "42501"/u);
});
