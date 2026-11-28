import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const harnessUrl = new URL("../tools/test-migration-runner-local.ps1", import.meta.url);
const diagnosticsUrl = new URL("../tools/better-auth-diagnostics.psm1", import.meta.url);
const integrationUrl = new URL("./guest-opponents-migration-019.integration.test.js", import.meta.url);
const migration015Url = new URL("./migrations/015_persisted_tournament_events.js", import.meta.url);
const migration018Url = new URL("./migrations/018_super_admin_player_profile_audit.js", import.meta.url);

test("Migration 019 has a separately selected, exact disposable target", async () => {
  const harness = await readFile(harnessUrl, "utf8");
  assert.match(harness, /\[switch\] \$GuestOpponentsMigration019IntegrationOnly/);
  assert.match(harness, /if \(\$GuestOpponentsMigration019IntegrationOnly\) \{ \$childArguments \+= '-GuestOpponentsMigration019IntegrationOnly' \}/);
  assert.match(harness, /\[bool\]\$GuestOpponentsMigration019IntegrationOnly/);
  assert.match(harness, /\$apiDatabaseName = 'breakdish_guest_opponents_test'/);
  assert.match(harness, /\$databaseNames = if \([^\n]*\$profileAuditSchemaMode\)[\s\S]*?@\(\$apiDatabaseName\)/);
  assert.match(harness, /guest-opponents-migration-019'[\s\S]*?Url = \$apiUrl/);
  assert.match(harness, /if \(-not \$freshGuestMigrationTarget\.verifiedDisposablePostgresInstance -or[\s\S]*?requestedDatabaseExists -ne \$true\)/);
  assert.match(harness, /-ExpectedMigrationNames \$guestOpponentsExpectedMigrationNames/);
  assert.match(harness, /guestMigrationLedger\.appliedMigrationCount -ne 19[\s\S]*?019_guest_opponents_and_casual_singles/);
});

test("the selector applies 019 once after verified 001–018 under the test CREATEROLE executor", async () => {
  const harness = await readFile(harnessUrl, "utf8");
  const migration = await readFile(new URL("./migrations/019_guest_opponents_and_casual_singles.js", import.meta.url), "utf8");
  assert.match(harness, /\$guestOpponentsExpectedMigrationNames = @\([\s\S]*?'019_guest_opponents_and_casual_singles'/);
  assert.match(harness, /guestMigrationRegisterMatches = if \(\$EventEngineMigrations001To025IntegrationOnly\)[\s\S]*?\} else \{ \$applicationMigrationNames\.Count -ge \$expectedGuestMigrationNames\.Count \}/);
  assert.match(harness, /for \(\$migrationIndex = 0; \$guestMigrationRegisterMatches -and \$migrationIndex -lt \$expectedGuestMigrationNames\.Count; \$migrationIndex\+\+\)[\s\S]*?\$applicationMigrationNames\[\$migrationIndex\] -cne \$expectedGuestMigrationNames\[\$migrationIndex\]/,
    "The 019 selector verifies the exact 001–019 prefix while allowing a later migration source to exist without applying it.");
  assert.match(harness, /\$applicationMigrationArguments \+= '17'/);
  assert.match(harness, /migration018AppliedByNonSuperuserCreateroleRole = \$true/);
  assert.match(harness, /guest-opponents-migration-019-executor-preparation[\s\S]*?ALTER TABLE public\.matches OWNER TO breakdish_profile_migration_test/);
  assert.match(harness, /guest-opponents-migration-019-executor-preparation[\s\S]*?ALTER FUNCTION public\.breakdish_record_match_venue_mapping\(\) OWNER TO breakdish_profile_migration_test/,
    "The fixture must establish the exact legacy venue-audit SECURITY DEFINER owner before checking its five-column audit grant and running Migration 019.");
  assert.match(harness, /\$env:DATABASE_URL = \$profileMigrationRoleUrl[\s\S]*?\$env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'[\s\S]*?\(Join-Path \$apiDirectory 'migrate\.js'\), 'up', '1'/);
  assert.match(harness, /guestMigrationLedger\.appliedMigrationCount -ne 19/);
  assert.match(migration, /const DOWN_SQL = `[\s\S]*?RAISE EXCEPTION 'Migration 019 is forward-only/);
});

test("pre-run role and post-run shutdown guards are scoped to Migration 019", async () => {
  const harness = await readFile(harnessUrl, "utf8");
  const integration = await readFile(integrationUrl, "utf8");
  const migrationRegisterPreflight = harness.indexOf("guest-opponents-migration-register-001-019");
  const disposableInit = harness.indexOf('$stage = "initdb"');
  assert.ok(migrationRegisterPreflight >= 0 && migrationRegisterPreflight < disposableInit,
    "A wrong migration source register is rejected before creating the disposable database.");
  assert.match(harness, /guest-opponents-migration-019-role-prerequisite-preflight[\s\S]*?rolcreaterole[\s\S]*?breakdish_guest_match_fn_owner/);
  assert.match(harness, /GRANT INSERT \(match_id, old_venue_id, new_venue_id, actor_user_id, reason\)[\s\S]*?TO breakdish_profile_migration_test\$venueAuditGrantOption;/,
    "The disposable fixture grants the five audit columns to the actual pre-020 function owner, with grant option only for the 020 selector.");
  assert.match(harness, /owner_role\.rolname = 'breakdish_profile_migration_test'[\s\S]*?has_column_privilege\('breakdish_profile_migration_test',[\s\S]*?has_table_privilege\('breakdish_profile_fn_owner',[\s\S]*?has_any_column_privilege\('breakdish_api_runtime_test'/,
    "The pre-020 function owner, future dedicated owner, and API runtime boundaries are checked independently.");
  assert.match(harness, /__VENUE_AUDIT_GRANTABLE__[\s\S]*?if \(\$migration020Scenario\) \{ 'TRUE' \} else \{ 'FALSE' \}[\s\S]*?Replace\(/,
    "The source fixture requires non-grantable columns for 019 and migration-authorized grant-option columns only for 020.");
  assert.match(harness, /Invoke-LocalPostgresSql -DatabaseName \$apiDatabaseName -Sql \$guestMigrationRolePreflightSql[\s\S]*?\$migration019Result/);
  assert.match(harness, /\$shutdownTarget = Test-BreakDishDisposablePostgresDatabase[\s\S]*?\$GuestOpponentsMigration019IntegrationOnly -or/);
  assert.match(harness, /requestedDatabaseExists -eq \$true\)/);
  assert.match(harness, /Invoke-CimMethod -InputObject \$serverProcess -MethodName GetOwnerSid/);
  assert.match(harness, /Get-NetTCPConnection -State Listen -LocalPort \$Port/);
  assert.match(integration, /executor_has_admin_option/);
  assert.match(integration, /executor_can_set_owner/);
  assert.match(integration, /executor_can_inherit_owner/);
  assert.match(integration, /runtime_profile_direct_select_column_count/);
  assert.match(integration, /runtime_profile_public_acl/);
  assert.match(integration, /runtime_profile_any_write/);
  const postgresStart = harness.indexOf('$stage = "postgres-start"');
  const databaseCreation = harness.indexOf('foreach ($databaseName in $databaseNames)');
  const freshInstanceCheck = harness.indexOf("$preCreateTarget = Test-BreakDishDisposablePostgresDatabase");
  assert.ok(postgresStart >= 0 && freshInstanceCheck > postgresStart && freshInstanceCheck < databaseCreation,
    "The 019 selector must verify the just-started process, owner, loopback listener and TLS target before createdb.");
  assert.match(harness.slice(freshInstanceCheck, databaseCreation), /requestedDatabaseExists -ne \$false/);
  const createdbEnd = harness.indexOf('$plainUrl = ', databaseCreation);
  const createdbBlock = harness.slice(databaseCreation, createdbEnd);
  assert.ok(createdbBlock.includes("$env:PGSSLMODE = 'verify-full'") &&
    createdbBlock.includes('$env:PGSSLROOTCERT = $serverCertificate'),
  "Migration 019 database creation must remain pinned to the private TLS certificate.");
  const localSqlStart = harness.indexOf('function Invoke-LocalPostgresSql');
  const localSqlEnd = harness.indexOf('function ConvertFrom-BreakDishBetterAuthTargetMarker', localSqlStart);
  const localSqlHelpers = harness.slice(localSqlStart, localSqlEnd);
  assert.ok(localSqlHelpers.includes("$env:PGSSLMODE = 'verify-full'") &&
    localSqlHelpers.includes('$env:PGSSLROOTCERT = $serverCertificate'),
  "Migration 019 fixture SQL and ledger reads must use the run-specific TLS certificate.");
});

test("only the one guest integration file runs, with admin and runtime identities separately fixed", async () => {
  const harness = await readFile(harnessUrl, "utf8");
  const integration = await readFile(integrationUrl, "utf8");
  assert.match(harness, /\} elseif \(\$guestOpponentsMigrationMode\) \{\s*@\('--test', 'guest-opponents-migration-019\.integration\.test\.js'\)/);
  assert.match(harness, /BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY = if \(\$GuestOpponentsMigration019IntegrationOnly\) \{ '1' \} else \{ '0' \}/);
  assert.match(harness, /RUNTIME_DATABASE_URL = if \(\$guestOpponentsMigrationMode\) \{ \$apiRuntimeRoleUrl \}/);
  assert.match(harness, /\$testCount -eq 1 -and \$passedCount -eq 1 -and \$failedCount -eq 0 -and \$skippedCount -eq 0 -and \$cancelledCount -eq 0/);
  assert.match(integration, /const expectedDatabase = runEventEngine025 \? "breakdish_event_engine_025_test"[\s\S]*?: run020 \? "breakdish_guest_opponents_020_test" : "breakdish_guest_opponents_test"/);
  assert.match(integration, /url\.searchParams\.get\("sslmode"\) === "verify-full"/);
  assert.match(integration, /current_database\(\)/);
  assert.match(integration, /migration_019_count/);
  assert.match(integration, /pg_get_functiondef\('public\.breakdish_set_match_official\(\)'::regprocedure\)/);
  assert.match(integration, /INSERT INTO public\.matches\(match_type, created_by\) VALUES \('money_match', \$1\) RETURNING is_official/);
  assert.match(integration, /createPracticeInvitationStore/);
  assert.match(integration, /two-registered-player Practice invitation and confirmation path/);
  assert.match(integration, /getPersonalStatistics/);
  assert.match(integration, /practice\.matchesPlayed, 2/);
});

test("the Better Auth diagnostic allowlist recognizes the new selector key", async () => {
  const diagnostics = await readFile(diagnosticsUrl, "utf8");
  assert.match(diagnostics, /'guest-opponents-migration-019'/);
});

test("profile-role assertions preserve Migration 015 display reads and keep the Migration 018 adapter isolated", async () => {
  const migration015 = await readFile(migration015Url, "utf8");
  const migration018 = await readFile(migration018Url, "utf8");
  const integration = await readFile(integrationUrl, "utf8");
  assert.ok(migration015.includes("GRANT SELECT (user_id,display_name) ON player_profiles TO ${apiRoleIdentifier};"));
  assert.match(migration018, /configuredProfileApiRole\(\)/);
  assert.match(migration018, /has_any_column_privilege\(\$\{apiRoleLiteral\}, 'public\.player_profiles', 'SELECT'\)/);
  assert.match(integration, /runtime_profile_direct_select_column_count/);
  assert.match(integration, /runtime_profile_other_column_select/);
  assert.match(integration, /runtime_profile_public_acl/);
  assert.match(integration, /runtime_profile_any_write/);
  assert.match(integration, /profile_api_profile_any_effective/);
  assert.doesNotMatch(integration, /profile_any_direct/);
});

test("Migration 019 role fixture failures expose named sanitized predicates, not raw psql output", async () => {
  const harness = await readFile(harnessUrl, "utf8");
  const predicates = [
    "migration-executor-role-invalid", "api-runtime-role-invalid",
    "runtime-role-is-member-of-migration-executor", "guest-function-owner-already-exists",
    "venue-audit-function-owner-invalid", "venue-audit-table-owner-invalid",
    "venue-definer-required-insert-columns-missing", "future-function-owner-has-premature-audit-access",
    "migration-executor-audit-grant-too-broad", "migration-executor-audit-column-grant-invalid",
    "api-runtime-has-audit-write", "public-has-audit-write", "public-has-audit-column-write"
  ];
  for (const predicate of predicates) {
    assert.ok(harness.includes(`BREAK_DISH_FIXTURE_FAILURE:${predicate}`),
      `The disposable role preflight must name ${predicate}.`);
  }
  assert.match(harness, /guest-opponents-migration-019-role-prerequisite-preflight[\s\S]*?VERBOSITY=verbose/);
  assert.match(harness, /ERROR:\\s\+\(\[0-9A-Z\]\{5\}\):/);
  assert.match(harness, /guestMigration019RolePreflightDiagnostic = if \(\$guestOpponentsMigrationMode\)/);
  assert.match(harness, /failureCategory = \$diagnosticCategory[\s\S]*?sqlState = \$safeSqlState[\s\S]*?processExitCode = \[int\]\$result\.ExitCode/);
  assert.doesNotMatch(harness, /guestMigration019RolePreflightDiagnostic = \[\s\S]*?StandardError\s*=/);
});
