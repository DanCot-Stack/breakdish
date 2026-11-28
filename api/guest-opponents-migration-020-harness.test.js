import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const runnerUrl = new URL("../tools/test-migration-runner-local.ps1", import.meta.url);
const diagnosticsUrl = new URL("../tools/better-auth-diagnostics.psm1", import.meta.url);
const integrationUrl = new URL("./guest-opponents-migration-019.integration.test.js", import.meta.url);

test("Migration 020 has a separately selected target and preserves Migration 019 selection", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  assert.match(runner, /\[switch\] \$GuestOpponentsMigration019IntegrationOnly,[\s\S]*?\[switch\] \$GuestOpponentsMigration020IntegrationOnly/);
  assert.match(runner, /if \(\$GuestOpponentsMigration019IntegrationOnly\) \{ \$childArguments \+= '-GuestOpponentsMigration019IntegrationOnly' \}/);
  assert.match(runner, /if \(\$GuestOpponentsMigration020IntegrationOnly\) \{ \$childArguments \+= '-GuestOpponentsMigration020IntegrationOnly' \}/);
  assert.match(runner, /if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ \$childArguments \+= '-EventEngineMigrations001To025IntegrationOnly' \}/);
  assert.match(runner, /\$apiDatabaseName = 'breakdish_guest_opponents_test'/);
  assert.match(runner, /\$apiDatabaseName = 'breakdish_guest_opponents_020_test'/);
  assert.match(runner, /BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY = if \(\$GuestOpponentsMigration019IntegrationOnly\) \{ '1' \} else \{ '0' \}/);
  assert.match(runner, /BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY = if \(\$GuestOpponentsMigration020IntegrationOnly\) \{ '1' \} else \{ '0' \}/);
  assert.match(runner, /\$guestOpponentsMigration020ExpectedNames = @\([\s\S]*?'020_match_venue_audit_noop'/);
  assert.match(runner, /guest-opponents-migration-register-001-020/);
  assert.match(runner, /\$guestMigrationRegisterMatches = if \(\$EventEngineMigrations001To025IntegrationOnly\)[\s\S]*?\} else \{ \$guestMigrationSourceNames\.Count -ge \$expectedGuestMigrationNames\.Count \}/,
    "Migration 019 and 020 selectors validate their exact reviewed migration prefix while allowing later source migrations to exist.");
  assert.match(runner, /\$guestMigrationRegisterMatches = if \(\$EventEngineMigrations001To025IntegrationOnly\)[\s\S]*?\} else \{ \$applicationMigrationNames\.Count -ge \$expectedGuestMigrationNames\.Count \}/,
    "The execution gate compares the bounded selector prefix without expanding its migration count.");
  assert.match(runner, /guestOpponentsMigration020IntegrationOnly = \[bool\] \$GuestOpponentsMigration020IntegrationOnly/);
});

test("the 020 selector proves a fresh verified target and exact 001–019 baseline before applying 020", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const registerGate = runner.indexOf("elseif ($migration020Scenario) { 'guest-opponents-migration-register-001-020'");
  const initDb = runner.indexOf("$stage = \"initdb\"");
  assert.ok(registerGate >= 0 && registerGate < initDb, "The migration source register is rejected before instance creation.");
  assert.match(runner, /guest-opponents-migration-020-pre-create-identity-verification[\s\S]*?requestedDatabaseExists -ne \$false/);
  assert.match(runner, /guestOpponentsMigration020FailureDatabaseVerifiedAbsent/);
  assert.match(runner, /guestOpponentsMigration020MainDatabaseCreatedAndVerified/);
  assert.match(runner, /\$env:PGSSLMODE = 'verify-full'[\s\S]*?\$env:PGSSLROOTCERT = \$serverCertificate/);
  assert.match(runner, /Get-DisposableApplicationMigrationHistorySummary[\s\S]*?-ExpectedMigrationNames \$guestOpponentsExpectedMigrationNames[\s\S]*?appliedMigrationCount -ne 19/);
  assert.match(runner, /guest-opponents-migration-020-up[\s\S]*?\$env:DATABASE_URL = \$profileMigrationRoleUrl[\s\S]*?\(Join-Path \$apiDirectory 'migrate\.js'\), 'up', '1'/);
  assert.match(runner, /appliedMigrationCount -ne 20[\s\S]*?020_match_venue_audit_noop/);
  assert.match(runner, /\$migration020Result\.ExitCode -ne 0[\s\S]*?Get-SafeApplicationMigrationDiagnostic/);
});

test("Migration 020 success and failure paths verify transactional permission boundaries", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  assert.match(runner, /'-T', \$apiDatabaseName, '-O', 'postgres', \$failureDatabaseName/);
  assert.match(runner, /breakdish_guest_opponents_020_failure_test/);
  assert.match(runner, /pg_event_trigger_ddl_commands\(\)[\s\S]*?object_identity = 'public\.breakdish_record_match_venue_mapping\(\)'/);
  assert.match(runner, /RAISE EXCEPTION 'Synthetic Migration 020 rollback assertion\.' USING ERRCODE = 'BD020'/);
  assert.match(runner, /migrationName -cne '020_match_venue_audit_noop'[\s\S]*?sqlState -cne 'BD020'[\s\S]*?sourceFile -cne 'pl_exec\.c'[\s\S]*?routine -cne 'exec_stmt_raise'/);
  assert.doesNotMatch(runner, /expectedFailureDiagnostic\.migrationStep -cne '020_venue_mapping_audit_noop'/,
    "PostgreSQL event-trigger diagnostics must not require a migration-step marker absent from the raised error.");
  assert.match(runner, /failureRollbackLedger\.appliedMigrationCount -ne 19/);
  for (const assertion of [
    "executor-set-membership-restored", "executor-admin-option-preserved",
    "executor-inherit-disabled", "owner-schema-create-revoked",
    "function-owner-audit-insert-revoked", "executor-grant-option-preserved",
    "api-runtime-audit-insert-denied"
  ]) assert.ok(runner.includes(assertion), `The failed transaction must verify ${assertion}.`);
  assert.match(runner, /guestOpponentsMigration020RollbackAssertions = \[ordered\]@\{[\s\S]*?failedAssertions = \$failedRollbackAssertions/);
  assert.match(runner, /GRANT INSERT \(match_id, old_venue_id, new_venue_id, actor_user_id, reason\)[\s\S]*?breakdish_profile_migration_test WITH GRANT OPTION[\s\S]*?REVOKE INSERT \(match_id, old_venue_id, new_venue_id, actor_user_id, reason\)[\s\S]*?breakdish_profile_fn_owner/);
  assert.match(runner, /guestOpponentsMigration020TemporaryPermissionsRestored = \$true/);
});

test("Migration 020 runs only the one guest integration file and shuts down only after both run databases verify", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const integration = await readFile(integrationUrl, "utf8");
  const diagnostics = await readFile(diagnosticsUrl, "utf8");
  assert.match(runner, /\} elseif \(\$guestOpponentsMigrationMode\) \{\s*@\('--test', 'guest-opponents-migration-019\.integration\.test\.js'\)/);
  assert.match(runner, /\$testCount -eq 1 -and \$passedCount -eq 1 -and \$failedCount -eq 0 -and \$skippedCount -eq 0 -and \$cancelledCount -eq 0/);
  assert.match(runner, /if \(\$migration020Scenario\) \{\s*\$databaseTargetVerifiedForShutdown = \$false[\s\S]*?\$mainShutdownIdentity = Test-BreakDishDisposablePostgresDatabase[\s\S]*?\$failureShutdownIdentity = Test-BreakDishDisposablePostgresDatabase[\s\S]*?\$failureShutdownIdentity\.requestedDatabaseExists -eq \$failureExpectedExists/);
  assert.match(runner, /\$targetKey = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ 'event-engine-migrations-001-025' \} elseif \(\$migration020Scenario\) \{ 'guest-opponents-migration-020' \} elseif \(\$GuestOpponentsMigration019IntegrationOnly\) \{ 'guest-opponents-migration-019' \}/);
  assert.match(diagnostics, /'guest-opponents-migration-019', 'guest-opponents-migration-020'/);
  assert.match(integration, /const run019 = integrationMode === "migration019"/);
  assert.match(integration, /const run020 = integrationMode === "migration020"/);
  assert.match(integration, /const runEventEngine025 = integrationMode === "eventEngine001To025"/);
  assert.match(integration, /assert\.equal\(\[run019, run020, runEventEngine025\]\.filter\(Boolean\)\.length, 1/);
  assert.match(integration, /migration_020_count/);
  assert.match(integration, /await runM020VenueAuditAssertions\(\)/);
});

test("Migration 020 rollback failures report the exact fixed gate without surfacing raw state", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const start = runner.indexOf("$stage = 'guest-opponents-migration-020-transaction-failure-assertion'");
  const end = runner.indexOf("$stage = 'guest-opponents-migration-020-success-grant-fixture'", start);
  assert.ok(start >= 0 && end > start);
  const rollback = runner.slice(start, end);
  for (const gate of [
    "migration-020-injected-failure-observation", "migration-020-rollback-target-identity",
    "migration-020-rollback-baseline-ledger", "migration-020-rollback-permission-state-read",
    "executor-set-membership-restored", "function-owner-audit-insert-revoked"
  ]) assert.ok(rollback.includes(gate), `Expected a fixed sanitized failure category for ${gate}.`);
  assert.match(rollback, /\$failedCheck = "migration-020-rollback-\$\(\$failedRollbackAssertions\[0\]\)"/);
  assert.doesNotMatch(rollback, /Write-Output\s+\$rollbackState|StandardOutput\s*\+.*rollbackState/);
});

test("the 001–020 integration scenario asserts venue audit lifecycle and retains guest regressions", async () => {
  const integration = await readFile(integrationUrl, "utf8");
  assert.match(integration, /run020 \? "breakdish_guest_opponents_020_test"/);
  assert.match(integration, /migration020Names = \[\.\.\.baseMigrationNames, "020_match_venue_audit_noop"\]/);
  assert.match(integration, /selectedMigrationNames = runEventEngine025 \? eventEngineMigrationNames[\s\S]*?: run020 \? migration020Names : baseMigrationNames/);
  assert.match(integration, /migration_020_count, run020 \|\| runEventEngine025 \? 1 : 0/);
  assert.match(integration, /if \(run020 \|\| runEventEngine025\) await runM020VenueAuditAssertions\(\)/,
    "The combined 001–025 guest scenario retains the venue-audit behavior and ownership assertions.");
  for (const evidence of [
    "new match without a venue must not create a null-to-null audit row",
    "Synthetic initial venue mapping", "Synthetic venue reassignment", "Synthetic venue removal",
    "match_venue_mapping_super_admin", "match_venue_mapping_actor_reason_required",
    "TRUNCATE public.match_venue_mapping_events", "Rejected update/delete/truncate attempts preserve audit history",
    "ownerAttestationText", "casualSingles.matchesPlayed", "practice.matchesPlayed",
    "registered-player Practice invitation and confirmation path"
  ]) assert.ok(integration.includes(evidence), `The bounded scenario retains ${evidence} coverage.`);
  assert.match(integration, /migration_019_count,\s*\(SELECT count\(\*\)::integer FROM public\.breakdish_app_migrations WHERE name = \$2\) AS migration_020_count/);
});
