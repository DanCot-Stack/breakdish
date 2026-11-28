import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const runnerUrl = new URL("../tools/test-migration-runner-local.ps1", import.meta.url);
const fixtureUrl = new URL("./guest-opponents-migration-019.integration.test.js", import.meta.url);
const eventUrl = new URL("./event-engine-migrations-001-025.integration.test.js", import.meta.url);
const storeTestUrl = new URL("./tournament-store.test.js", import.meta.url);

test("the consolidated 001–025 selector is independently selectable and runs under the guarded wrapper", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  assert.match(runner, /\[switch\] \$EventEngineMigrations001To025IntegrationOnly/);
  assert.match(runner, /if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ \$childArguments \+= '-EventEngineMigrations001To025IntegrationOnly' \}/);
  assert.match(runner, /\[bool\]\$EventEngineMigrations001To025IntegrationOnly/);
  assert.match(runner, /event-engine-migration-register-001-025/);
  assert.match(runner, /applicationMigrationNames\.Count -eq \$expectedGuestMigrationNames\.Count/);
  assert.match(runner, /'025_persisted_event_match_queue'/);
  assert.match(runner, /\$apiDatabaseName = 'breakdish_event_engine_025_test'/);
  assert.match(runner, /event-engine-migrations-025-fresh-server-before-createdb[\s\S]*?requestedDatabaseExists -ne \$false/);
  assert.match(runner, /\$migration020Scenario = \$GuestOpponentsMigration020IntegrationOnly -or \$EventEngineMigrations001To025IntegrationOnly/);
  assert.match(runner, /\$guestOpponentsMigrationMode = \$GuestOpponentsMigration019IntegrationOnly -or \$migration020Scenario/);
  assert.match(runner, /\$profileAuditSchemaMode = \$profileAuditSchemaMode -or \$guestOpponentsMigrationMode/);
  assert.match(runner, /\$apiUrl = if \([\s\S]*?\$profileAuditSchemaMode\) \{[\s\S]*?sslmode=verify-full/,
    "The consolidated 001–025 migration mode flows through the profile/migration TLS branch to the current run's certificate.");
});

test("the consolidated path fixes the Migration 019 venue-owner fixture before its named preflight", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const setup = runner.indexOf("$prepareGuestMigrationRoleSql = @'");
  const preflight = runner.indexOf("$guestMigrationRolePreflightSql = @'");
  assert.ok(setup >= 0 && preflight > setup, "The test fixture owner setup runs before privilege assertions.");
  const fixture = runner.slice(setup, preflight);
  assert.match(fixture, /ALTER FUNCTION public\.breakdish_record_match_venue_mapping\(\) OWNER TO breakdish_profile_migration_test;/);
  assert.match(runner.slice(preflight, preflight + 11000), /owner_role\.rolname = 'breakdish_profile_migration_test'/);
  assert.match(runner, /venue-audit-function-owner-invalid/,
    "The owner gate remains fail-closed; the fixture, rather than the security predicate, is corrected.");
});

test("the selector preserves the exact 001–020 baseline before applying only 021–025 once", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const baseline = runner.indexOf("event-engine-migrations-021-025-baseline-verification");
  const apply = runner.indexOf("event-engine-migrations-021-025-up", baseline);
  const ledger = runner.indexOf("event-engine-migrations-025-exact-001-025-ledger-verification", apply);
  assert.ok(baseline >= 0 && apply > baseline && ledger > apply);
  const path = runner.slice(baseline, ledger);
  assert.match(path, /appliedMigrationCount -ne 20/);
  assert.match(path, /node\.js|migrate\.js/);
  assert.match(path, /'up', '5'/);
  assert.match(path, /\$env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'/);
  assert.match(runner.slice(ledger, ledger + 1800), /appliedMigrationCount -ne 25/);
  assert.match(runner.slice(ledger, ledger + 1800), /025_persisted_event_match_queue/);
});

test("failed event-engine migrations compare the ledger to the exact successful prefix", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const failureStart = runner.indexOf("if ($eventEngineMigrationResult.ExitCode -ne 0)");
  const failureEnd = runner.indexOf("$failureReason = 'event-engine-migrations-021-025-failed'", failureStart);
  assert.ok(failureStart >= 0 && failureEnd > failureStart);
  const failurePath = runner.slice(failureStart, failureEnd);
  assert.match(failurePath, /applicationMigrationDiagnostic\.migrationName/);
  assert.match(failurePath, /\[Array\]::IndexOf\(\$eventEngineMigration025ExpectedNames/);
  assert.match(failurePath, /Select-Object -First \$failedMigrationIndex/);
  assert.match(failurePath, /-ExpectedMigrationNames \$expectedMigrationPrefixAfterFailure/);
  assert.match(failurePath, /status = 'not-compared'/,
    "An absent or unrecognized failure name must not be called migration-history corruption.");
  assert.doesNotMatch(failurePath, /-ExpectedMigrationNames \$guestOpponentsMigration020ExpectedNames/);

  const expected = ["020_match_venue_audit_noop", "021_event_creator_ownership", "022_owner_managed_event_administrators"];
  const cases = [
    { failed: "021_event_creator_ownership", prefix: ["020_match_venue_audit_noop"] },
    { failed: "022_owner_managed_event_administrators", prefix: ["020_match_venue_audit_noop", "021_event_creator_ownership"] }
  ];
  for (const { failed, prefix } of cases) {
    assert.deepEqual(expected.slice(0, expected.indexOf(failed)), prefix);
  }
  assert.equal(expected.indexOf("unknown_migration"), -1, "Unknown migration names have no expected prefix.");
});

test("Migration 021 is gated by the actual Node connection identity and narrowly required function ownership", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const baseline = runner.indexOf("event-engine-migrations-021-025-baseline-verification");
  const preflight = runner.indexOf("event-engine-migration-executor-preflight", baseline);
  const migration = runner.indexOf("event-engine-migrations-021-025-up", preflight);
  assert.ok(baseline >= 0 && preflight > baseline && migration > preflight,
    "The executor identity preflight must run after the exact baseline and before Migration 021.");
  const preflightSource = runner.slice(preflight, migration);
  for (const field of [
    "databaseTargetMatches", "tlsModeMatches", "sessionUserMatches", "currentRoleIsSuperuser",
    "eventAuthorizationFunctionsPresent", "eventAuthorizationFunctionsInvoker",
    "permissionFunctionPresent", "permissionFunctionOwnerMatches", "permissionFunctionInvoker",
    "eventGuardFunctionPresent", "eventGuardFunctionOwnerMatches", "eventGuardFunctionInvoker",
    "auditGuardFunctionPresent", "auditGuardFunctionOwnerMatches", "auditGuardFunctionInvoker",
    "currentRoleOwnsAllEventAuthorizationFunctions",
    "authorizedForMigration021Preflight"
  ]) assert.ok(preflightSource.includes(field), `The safe preflight reports ${field}.`);
  assert.match(preflightSource, /target\.hostname === "127\.0\.0\.1"/);
  assert.match(preflightSource, /databaseName === "breakdish_event_engine_025_test"/);
  assert.match(preflightSource, /target\.searchParams\.get\("sslmode"\) === "verify-full"/);
  assert.match(preflightSource, /session_user = 'postgres'/);
  assert.match(preflightSource, /effective_role\.rolsuper/);
  assert.match(preflightSource, /FROM pg_catalog\.pg_roles AS effective_role/);
  assert.match(preflightSource, /to_regprocedure\([\s\S]*?public\.breakdish_event_has_permission\(uuid,text,text\)/);
  assert.match(preflightSource, /public\.breakdish_guard_tournament_event\(\)/);
  assert.match(preflightSource, /public\.breakdish_validate_tournament_event_audit\(\)/);
  assert.match(preflightSource, /eventAuthorizationFunctionsInvoker/);
  assert.match(preflightSource, /migration-executor-authority-mismatch/);
  assert.match(preflightSource, /\$failureReason = 'event-engine-migration-executor-preflight-failed'/);
  assert.doesNotMatch(preflightSource, /console\.(?:log|error)\([^\n]*(?:rawUrl|process\.env|error\.message)/,
    "Diagnostics contain fixed booleans and safe categories, never credentials or raw exceptions.");
  assert.match(preflightSource, /authorizedForMigration021Preflight -ne \$true/,
    "An identity or authority mismatch stops before Migration 021.");
});

test("the embedded Migration 021 executor preflight is valid Node ESM syntax", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  const match = /\$eventEngineMigrationExecutorPreflightSource\s*=\s*@'\r?\n([\s\S]*?)\r?\n'@/.exec(runner);
  assert.ok(match, "The fixed inline preflight source remains present as one bounded here-string.");
  const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], {
    input: match[1],
    encoding: "utf8",
    timeout: 10_000
  });
  assert.equal(syntax.error, undefined);
  assert.equal(syntax.status, 0, syntax.stderr || "Inline preflight failed Node syntax validation.");
});

test("the guarded selector executes only the two named PostgreSQL scenarios and rejects skips", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  assert.match(runner, /@\('--test', '--test-concurrency=1', 'guest-opponents-migration-019\.integration\.test\.js', 'event-engine-migrations-001-025\.integration\.test\.js'\)/);
  assert.match(runner, /\$testCount -eq 2 -and \$passedCount -eq 2 -and \$failedCount -eq 0 -and \$skippedCount -eq 0 -and \$cancelledCount -eq 0/);
  assert.match(runner, /BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY = if \(\$GuestOpponentsMigration020IntegrationOnly\) \{ '1' \} else \{ '0' \}/);
  assert.match(runner, /BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ '1' \} else \{ '0' \}/);
  assert.match(runner, /Env:BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY,[\s\S]*?Env:BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY, Env:BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY/,
    "All exclusive scenario flags are cleared after the bounded child process exits.");
});

test("both scenarios verify the exact disposable TLS target, ordered ledger and role boundary", async () => {
  const fixture = await readFile(fixtureUrl, "utf8");
  const event = await readFile(eventUrl, "utf8");
  for (const source of [fixture, event]) {
    assert.match(source, /hostname === "127\.0\.0\.1"/);
    assert.match(source, /searchParams\.get\("sslmode"\) === "verify-full"/);
    assert.match(source, /current_database\(\)/);
    assert.match(source, /migration_names/);
    assert.match(source, /breakdish_api_runtime_test/);
  }
  assert.match(fixture, /const runEventEngine025 = integrationMode === "eventEngine001To025"/);
  assert.match(fixture, /const selectedMigrationNames = runEventEngine025 \? eventEngineMigrationNames/);
  assert.match(fixture, /const migration020Names = \[\.\.\.baseMigrationNames, "020_match_venue_audit_noop"\]/);
  assert.match(fixture, /const eventEngineMigrationNames = \[[\s\S]*?\.\.\.migration020Names[\s\S]*?"025_persisted_event_match_queue"/,
    "The combined scenario's expected ledger independently includes 020 and 021–025.");
  assert.match(fixture, /selectMigrationIntegrationMode\(\)/,
    "The scenario uses the same fail-closed selector parser covered by synthetic tests.");
  assert.match(event, /selectMigrationIntegrationMode\(\) === "eventEngine001To025"/);
  assert.match(event, /migration_count,\s*\(SELECT array_agg\(name ORDER BY id\)/);
  assert.match(event, /queue_delete: false/);
  assert.match(event, /audit_insert: false/);
  assert.match(event, /profile_function_owner_member: false/);
});

test("event acceptance covers event permissions, saved Match Engine fixtures, progression, Plate, allocation and queue audit", async () => {
  const event = await readFile(eventUrl, "utf8");
  for (const evidence of [
    "assignRole", "listEventAdministrators", "revokeRole", "prepareDraw", "confirmDraw",
    "createMatch(actorId", "completeFrame", "confirmSide", "finalizeMatch", "plateQualifyingRound",
    "allocateEventMatchTable", 'assert.equal(queued.status, "queued")', "promoteAvailableEventMatchQueue",
    "promoteAvailableEventMatchQueue(event.id, eventAdmin.id)",
    "replacementTableAdmin", "Replace the table manager before queue promotion.",
    "queueAudit.rows[3].actor_user_id, replacementTableAdmin.id",
    "tournament_event_match_queue_audit", "status === \"released\"", "created_by=$2",
    "Promise.allSettled", "Concurrent requests can link exactly one saved match to a fixture",
    "The persisted three-entry bracket contains a saved one-sided bye fixture", "queuedPlate",
    "scheduled_at,", "firstScheduledAt: startsAt"
  ]) assert.ok(event.includes(evidence), `The combined event scenario must cover ${evidence}.`);
});

test("event registration-reopen fixtures provide the mandatory audited reason", async () => {
  const event = await readFile(eventUrl, "utf8");
  const store = await readFile(new URL("./tournament-store.js", import.meta.url), "utf8");
  const reopenCalls = [...event.matchAll(
    /setRegistrationStatus\(owner\.id,\s*(?:event|byeEvent)\.id,\s*"open",\s*\{([^}]*)\}\)/g
  )];

  assert.equal(reopenCalls.length, 2, "Both event fixtures that reopen registration are covered.");
  for (const [, options] of reopenCalls) {
    assert.match(options, /confirmed:\s*true/);
    assert.match(options, /reason:\s*"Synthetic [^"]+"/);
  }
  assert.match(store, /status\s*===\s*"open"\s*&&\s*!why/,
    "The application keeps rejecting a reopen without its required reason.");
  assert.match(store, /registration_reason_recorded/,
    "The accepted reason remains recorded in the event audit history.");
});

test("guest match integration uses the API runtime role and shared Match Store path", async () => {
  const guest = await readFile(fixtureUrl, "utf8");
  const matchStore = await readFile(new URL("./match-store.js", import.meta.url), "utf8");
  assert.match(guest, /parseExpectedTarget\(runtimeUrl,\s*"breakdish_api_runtime_test"\)/);
  assert.match(guest, /runtime\s*=\s*new Pool\(\{\s*connectionString:\s*runtimeUrl/);
  assert.match(guest, /matchStore\s*=\s*createMatchStore\(runtime,\s*\{\s*scopedCorrectionFunctions:\s*true\s*\}\)/);
  assert.match(guest, /const createGuest\s*=\s*\(type,\s*displayName\)\s*=>\s*matchStore\.createMatch\(ownerId/);
  assert.match(matchStore, /INSERT INTO matches\(match_type, league_id, season_id, division_id, home_team_id, away_team_id/,
    "Guest creation persists through the same application Match Store INSERT path.");
});

test("queue promotion uses the current authorised event manager, not a stale requester identity", async () => {
  const storeTests = await readFile(storeTestUrl, "utf8");
  const storeSource = await readFile(new URL("./tournament-store.js", import.meta.url), "utf8");
  assert.match(storeTests, /former-table-manager/);
  assert.match(storeTests, /current-table-manager/);
  assert.match(storeTests, /Promotion runs only after using the saved manager identity|A currently authorized manager performs and is recorded as the promotion actor/);
  assert.match(storeSource, /async promoteAvailableEventMatchQueue\(eventId, actorId/);
  assert.match(storeSource, /await requirePermission\(client, event, actor, "manage_tables"\);[\s\S]*?promoteEventQueueCandidates\(queued, \(item\) =>\s*this\.allocateEventMatchTable\(actor, event/);
  assert.doesNotMatch(storeSource, /this\.allocateEventMatchTable\(item\.requested_by/);
});

test("the consolidated selector shuts down only after both run-owned Migration 020 databases are reverified", async () => {
  const runner = await readFile(runnerUrl, "utf8");
  assert.match(runner, /if \(\$migration020Scenario\) \{\s*\$databaseTargetVerifiedForShutdown = \$false/);
  assert.match(runner, /breakdish_guest_opponents_020_failure_test/);
  assert.ok(runner.includes("$mainShutdownIdentity.requestedDatabaseExists -eq $mainExpectedExists") &&
    runner.includes("$failureShutdownIdentity.requestedDatabaseExists -eq $failureExpectedExists"));
  assert.match(runner, /verifiedDisposablePostgresInstance[\s\S]*?Skipping pg_ctl stop|Stopping only the reverified disposable PostgreSQL instance created for this run/);
  assert.match(runner, /eventEngineMigrations001To025IntegrationOnly = \[bool\] \$EventEngineMigrations001To025IntegrationOnly/);
});
