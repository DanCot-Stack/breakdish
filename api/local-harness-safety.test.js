import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const harnessPath = new URL("../tools/test-migration-runner-local.ps1", import.meta.url);
const authConfigPath = new URL("./auth.js", import.meta.url);
const migrationRunnerPath = new URL("./migrate.js", import.meta.url);
const migration015Path = new URL("./migrations/015_persisted_tournament_events.js", import.meta.url);
const identityModulePath = new URL("../tools/local-postgres-identity.psm1", import.meta.url);
const backupPath = new URL("../tools/backup-production.ps1", import.meta.url);
const restorePath = new URL("../tools/restore-backup-local.ps1", import.meta.url);
const restoreDiagnosticsPath = new URL("../tools/restore-helper-diagnostics.psm1", import.meta.url);
const processSafetyPath = new URL("../tools/process-handle-safety.psm1", import.meta.url);
const lifecyclePath = new URL("../tools/safe-process-lifecycle.psm1", import.meta.url);
const inventoryHelperPath = new URL("../tools/inventory-postgres-processes.ps1", import.meta.url);
const processInventoryTestPath = new URL("../tools/test-process-inventory-handoff.ps1", import.meta.url);
const restoreDiagnosticsTestPath = new URL("../tools/test-restore-helper-diagnostics.ps1", import.meta.url);
const resourceInspectorPath = new URL("../tools/inspect-restore-helper-resources.ps1", import.meta.url);
const cleanupPath = new URL("../tools/cleanup-abandoned-restore-postgres.ps1", import.meta.url);
const cleanupSafetyPath = new URL("../tools/restore-orphan-cleanup-safety.psm1", import.meta.url);
const cleanupContractTestPath = new URL("../tools/test-restore-cleanup-contract.ps1", import.meta.url);
const betterAuthDiagnosticsPath = new URL("../tools/better-auth-diagnostics.psm1", import.meta.url);
const betterAuthDiagnosticsTestPath = new URL("../tools/test-better-auth-diagnostics.ps1", import.meta.url);
const betterAuthTargetPath = new URL("./better-auth-connection-target.mjs", import.meta.url);
const betterAuthTargetMarkerPath = new URL("./better-auth-target-marker.mjs", import.meta.url);
const standingsPublicationTestPath = new URL("./verify-standings-publication.integration.mjs", import.meta.url);
const serverSourcePath = new URL("./server.js", import.meta.url);
const [harnessSource, migrationRunner, migration015, identityModule, backup, restore, restoreDiagnostics, processSafety, lifecycle, inventoryHelper, processInventoryTest, restoreDiagnosticsTest, resourceInspector, cleanup, cleanupSafety, cleanupContractTest, betterAuthDiagnostics, betterAuthDiagnosticsTest, standingsPublicationTest, serverSource] = await Promise.all([
  readFile(harnessPath, "utf8"),
  readFile(migrationRunnerPath, "utf8"),
  readFile(migration015Path, "utf8"),
  readFile(identityModulePath, "utf8"),
  readFile(backupPath, "utf8"),
  readFile(restorePath, "utf8"),
  readFile(restoreDiagnosticsPath, "utf8"),
  readFile(processSafetyPath, "utf8"),
  readFile(lifecyclePath, "utf8"),
  readFile(inventoryHelperPath, "utf8"),
  readFile(processInventoryTestPath, "utf8"),
  readFile(restoreDiagnosticsTestPath, "utf8"),
  readFile(resourceInspectorPath, "utf8"),
  readFile(cleanupPath, "utf8"),
  readFile(cleanupSafetyPath, "utf8"),
  readFile(cleanupContractTestPath, "utf8"),
  readFile(betterAuthDiagnosticsPath, "utf8"),
  readFile(betterAuthDiagnosticsTestPath, "utf8"),
  readFile(standingsPublicationTestPath, "utf8"),
  readFile(serverSourcePath, "utf8")
]);
// Contract checks should be independent of whether the repository was checked
// out with CRLF or LF line endings.
const harness = harnessSource.replaceAll("\r\n", "\n");
const authConfig = await readFile(authConfigPath, "utf8");
const [betterAuthTarget, betterAuthTargetMarker] = await Promise.all([
  readFile(betterAuthTargetPath, "utf8"),
  readFile(betterAuthTargetMarkerPath, "utf8")
]);

test("targeted Better Auth reports the exact node-postgres effective settings without connecting", () => {
  assert.ok(authConfig.indexOf('import "dotenv/config"') < authConfig.indexOf("const databaseUrl ="),
    "effective settings are read after auth.js environment loading");
  assert.match(authConfig, /import \{ Client, Pool \} from "pg"/);
  assert.match(authConfig, /process\.env\.NODE_ENV === "test" && process\.env\.BREAKDISH_MIGRATION015_TARGET_PREFLIGHT === "1"/,
    "the migration diagnostic cannot activate during a normal non-test API startup");
  assert.match(authConfig, /new Client\(\{ connectionString: databaseUrl \}\)/);
  assert.match(authConfig, /summarizeBetterAuthUrlTarget\(databaseUrl, expectedTarget, expectedRootCertificate\)/);
  assert.ok(authConfig.indexOf("if (!urlTarget.verified)") < authConfig.indexOf("new Client"),
    "the child-effective URL boundary is checked before node-postgres parsing");
  assert.ok(authConfig.indexOf("if (!target.verified)") < authConfig.indexOf("const database = new Pool"),
    "the post-parse comparison remains fail-closed before Pool creation");
  assert.match(authConfig, /effectiveClient\.connectionParameters/);
  assert.match(authConfig, /summarizeBetterAuthConnectionTarget\(\{\s*\.\.\.effective,[\s\S]*?passwordFileMatches\s*\}/);
  assert.match(authConfig, /lstatSync\(configuredPasswordFile\)/);
  assert.match(authConfig, /passwordFileStat\.size === 0/);
  assert.match(authConfig, /passwordFileStat\.isSymbolicLink\(\)/);
  assert.match(authConfig, /expectedCaStat\.isSymbolicLink\(\)/);
  assert.match(authConfig, /expectedRootCertificate = readFileSync\(expectedCaFile, "utf8"\)/);
  assert.match(authConfig, /globalTlsVerificationEnabled: process\.env\.NODE_TLS_REJECT_UNAUTHORIZED !== "0"/);
  assert.match(authConfig, /new Pool\(\{\s*connectionString: databaseUrl/);
  assert.match(authConfig, /emitBetterAuthConnectionTargetMarkerOnce\(target\)/);
  assert.match(betterAuthTargetMarker, /Symbol\.for\("breakdish\.better-auth\.connection-target-marker-emitted\.v2"\)/);
  assert.match(betterAuthTargetMarker, /isValidBetterAuthTargetBoundarySummary\(target\)/);
  assert.ok(betterAuthTargetMarker.indexOf("emitBetterAuthConnectionTargetMarkerOnce") < betterAuthTargetMarker.indexOf("console.log"));
  assert.ok(authConfig.indexOf("emitBetterAuthConnectionTargetMarkerOnce(target)") < authConfig.indexOf("if (!target.verified)"),
    "the sanitized marker is recorded before the fail-closed target guard throws");
  assert.doesNotMatch(authConfig, /effectiveClient\.(?:connect|end)\s*\(/);
  assert.ok(authConfig.indexOf("if (!target.verified)") < authConfig.indexOf("const database = new Pool"),
    "an unknown or mismatched target throws before the Pool is created");
  assert.ok(authConfig.indexOf("BREAKDISH_BETTER_AUTH_TARGET") < authConfig.indexOf("const database = new Pool"),
    "target verification runs before the configured Pool can be used by auth migrate");
  assert.match(betterAuthTarget, /hostMatches/);
  assert.match(betterAuthTarget, /databaseNameMatches/);
  assert.match(betterAuthTarget, /tlsVerifyFullMatches/);
  assert.match(betterAuthTarget, /trustedCertificateMatches/);
  assert.match(betterAuthTarget, /globalTlsVerificationEnabled/);
  assert.match(betterAuthTarget, /passwordlessMatches/);
  assert.match(betterAuthTarget, /passwordFileMatches/);
  assert.doesNotMatch(betterAuthTarget, /return\s*\{[^}]*?(?:host|database|user|password|connectionString)\s*:/s);
});

test("Migration 015 target probe is read-only and precedes Better Auth and migration execution", () => {
  const probeAt = harness.indexOf("function Test-BreakDishDisposablePostgresDatabase");
  const probeCallAt = harness.indexOf("$databasePreflight = Test-BreakDishDisposablePostgresDatabase");
  const authCallAt = harness.indexOf("$betterAuthCli, \"migrate\", \"--config\", $authConfigArgument, \"--yes\"");
  const migration015At = harness.indexOf("$stage = 'migration-015-diagnostic-baseline'");
  assert.ok(probeAt >= 0 && probeCallAt > probeAt && authCallAt > probeCallAt && migration015At > authCallAt);
  const probe = harness.slice(probeAt, harness.indexOf("function Invoke-ReleaseSafetyVerifier", probeAt));
  assert.match(probe, /BEGIN TRANSACTION READ ONLY/);
  assert.match(probe, /requestedDatabaseExists', EXISTS \(SELECT 1 FROM pg_database/);
  assert.match(probe, /'-h', '127\.0\.0\.1'[\s\S]*?'-d', 'postgres'/);
  assert.match(probe, /current_database\(\)/);
  assert.match(probe, /inet_server_addr\(\)/);
  assert.match(probe, /inet_server_port\(\)/);
  assert.match(probe, /current_setting\('data_directory'\)/);
  assert.match(probe, /Get-CimInstance -ClassName Win32_Process/);
  assert.match(probe, /ExecutablePath/);
  assert.match(probe, /CommandLine/);
  assert.match(probe, /FromUnixTimeSeconds/);
  assert.match(probe, /PGSSLMODE = 'verify-full'/);
  assert.match(probe, /PGSSLROOTCERT = \$ServerCertificate/);
  assert.match(harness, /\.breakdish-empty-pgpass/);
  assert.match(harness, /\$env:PGPASSFILE = \$emptyPgpassFile/);
  assert.match(harness, /File\]::Create\(\$emptyPgpassFile\)/);
  assert.match(probe, /\$pidLinesAfter = \[System\.IO\.File\]::ReadAllLines/);
  assert.match(probe, /\$processesAfter = @\(Get-CimInstance/);
  assert.match(probe, /\$filesystemIdentityStable/);
  assert.match(probe, /'\^\[a-z\]\[a-z0-9_\]\{1,62\}\$'/);
  assert.doesNotMatch(probe, /CREATE DATABASE|DROP DATABASE|ALTER DATABASE|StandardOutput\s*=\s*\$probe\.StandardOutput/);
});

test("API suite failures replace the previous release-tool failedCheck label", () => {
  const stageAt = harness.indexOf('$stage = "api-test-suite"');
  const invocationAt = harness.indexOf("$testResult = Invoke-BoundedProcess", stageAt);
  assert.ok(stageAt >= 0 && invocationAt > stageAt);
  const apiSuiteSetup = harness.slice(stageAt, invocationAt);
  assert.match(apiSuiteSetup, /^\$stage = "api-test-suite"\s+\$failedCheck = "api-test-suite"/,
    "The final summary cannot retain a release-tool operation label after the harness enters the API suite.");
  assert.match(apiSuiteSetup, /\$apiTestArguments = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{\s*@\('--test', '--test-concurrency=1', 'guest-opponents-migration-019\.integration\.test\.js', 'event-engine-migrations-001-025\.integration\.test\.js'\)\s*\} elseif \(\$guestOpponentsMigrationMode\) \{\s*@\('--test', 'guest-opponents-migration-019\.integration\.test\.js'\)\s*\} elseif \(\$SuperAdminProfileAuditOnly\) \{\s*@\('--test', 'super-admin-profile-audit\.integration\.test\.js'\)\s*\} elseif \(\$AccountJourneyOnly\) \{[\s\S]*?\} elseif \(\$CorePilotScenariosOnly\) \{\s*@\('--test', 'core-pilot\.integration\.test\.js'\)\s*\} else \{\s*@\('--test'\)\s*\}/,
    "The consolidated selector runs exactly the two fixed serial scenarios; narrower modes and default selection retain their own contracts.");
});

test("AccountJourneyOnly reuses the guarded database lifecycle and selects exactly the account scenario", () => {
  assert.match(harness, /\[switch\]\s+\$AccountJourneyOnly/);
  assert.match(harness, /if \(\$AccountJourneyOnly\) \{ \$childArguments \+= '-AccountJourneyOnly' \}/,
    "Windows PowerShell 5.1 must forward the fixed selector through the existing owner-session handoff.");
  assert.match(harness, /\[bool\]\$CorePilotScenariosOnly, \[bool\]\$AccountJourneyOnly, \[bool\]\$AccountBrowserAcceptanceOnly,[\s\S]*?\[bool\]\$SuperAdminProfileAuditOnly,[\s\S]*?\[bool\]\$SuperAdminProfileBrowserAcceptanceOnly,[\s\S]*?\[bool\]\$SuperAdminRegistrationIntegrationOnly/,
    "Account-only mode must participate in mutual-exclusion validation.");
  assert.match(harness, /\$apiDatabaseName = [^\r\n]*\$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly\) \{ 'breakdish_super_admin_profile_browser_test' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly\) \{ 'breakdish_account_journey_test' \}/,
    "The account selector receives its own exact disposable database name.");
  assert.match(harness, /\$databaseNames = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)/,
    "Only the one explicitly named account database is created for this mode.");
  assert.match(harness, /\$apiUrl = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)[\s\S]{0,260}sslmode=verify-full&sslrootcert=/,
    "The account mode retains the TLS-verified disposable URL construction.");
  assert.ok(harness.indexOf("$stage = 'better-auth-connection-preflight'") < harness.indexOf('$stage = "better-auth-schema"'),
    "The independent disposable target preflight is ordered before Better Auth schema preparation.");
  assert.match(harness.slice(harness.indexOf("$stage = 'better-auth-connection-preflight'"), harness.indexOf('$stage = "better-auth-schema"')),
    /Test-BreakDishDisposablePostgresDatabase[\s\S]*?if \(-not \$databasePreflight\.verifiedDisposablePostgresInstance -or[\s\S]*?requestedDatabaseExists -ne \$true\)/,
    "Account mode fails closed unless the existing independent probe verifies both instance and database.");
  assert.match(harness, /if \(\$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\) \{[\s\S]{0,160}\$env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'/,
    "The account mode uses the existing least-privilege migration grants.");
  assert.match(harness, /\$migration016ScenarioMode = \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly/,
    "The account and Core Pilot selectors share the exact 001–016 migration gate.");
  assert.match(harness, /if \(\$migration016ScenarioMode\) \{\s*\$expectedMigrationNames = @\(\$accountScenarioMigrationNames\)\s*\}[\s\S]{0,700}\$expectedMigrationNames\.Count -ne 16[\s\S]{0,220}appliedMigrationCount -ne 16[\s\S]{0,160}016_practice_invitations/,
    "The scenario target is checked against the exact 001–016 migration ledger before the selected integration test.");
  assert.match(harness, /@\('--test', '--test-name-pattern', '\^core pilot 1\/5: account registration, authentication and private profile\$', 'core-pilot\.integration\.test\.js'\)/,
    "No caller-provided test file can be selected; the CLI pattern targets only the account case.");
  assert.match(harness, /\$testCount -eq 1 -and \$passedCount -eq 1 -and \$failedCount -eq 0 -and \$skippedCount -eq 0 -and \$cancelledCount -eq 0/,
    "The fixed test-name selector accepts exactly one completed, passing account scenario and no failed, skipped or cancelled tests.");
  assert.match(harness, /\$cancelledCount = if \(\$summaryText -match "\(\?m\)\^\.\*cancelled \(\\d\+\)\$"\)/,
    "Account-only validation rejects cancelled Node tests instead of silently ignoring them.");
  assert.match(harness, /accountJourneyOnly = \[bool\] \$AccountJourneyOnly/);
  assert.match(harness, /accountJourneyScenarioPassed = \$true/);
  assert.match(harness, /if \(-not \(\$RestoreHelperOnly -or \$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)\)/,
    "The account mode skips the unrelated release-tool scenarios without changing default mode selection.");
});

test("AccountJourneyOnly accepts only its exact single passing test and preserves safety failures", () => {
  const apiStart = harness.indexOf('$stage = "api-test-suite"');
  const exitCheck = harness.indexOf('if ($testExitCode -ne 0)', apiStart);
  const summaryParse = harness.indexOf('$summaryText = $testText', apiStart);
  const validationStart = harness.indexOf('$scenarioCountsValid =', summaryParse);
  const validationEnd = harness.indexOf('if (-not $scenarioCountsValid)', validationStart);
  assert.ok(apiStart >= 0 && exitCheck > apiStart && summaryParse > exitCheck && validationStart > summaryParse);
  assert.match(harness.slice(apiStart, validationEnd), /@\('--test', '--test-name-pattern', '\^core pilot 1\/5: account registration, authentication and private profile\$', 'core-pilot\.integration\.test\.js'\)/,
    "Only the approved account scenario can be selected; no caller-supplied test identity is accepted.");
  assert.match(harness.slice(apiStart, validationStart), /if \(\$testExitCode -ne 0\)[\s\S]*?test-suite-nonzero-exit[\s\S]*?The PostgreSQL-backed API test suite failed/,
    "A nonzero Node exit fails before summary validation.");
  const accountScenarioResultContract = harness.slice(validationStart, validationEnd);
  assert.match(accountScenarioResultContract, /elseif \(\$AccountJourneyOnly\) \{[\s\S]*?\$testCount -eq 1[\s\S]*?\$passedCount -eq 1[\s\S]*?\$failedCount -eq 0[\s\S]*?\$skippedCount -eq 0[\s\S]*?\$cancelledCount -eq 0[\s\S]*?\$accountJourneyScenarioOutputVerified/,
    "Only one completed passing account scenario with zero skipped, failed, or cancelled tests and a matching result name is accepted.");
  assert.match(harness.slice(apiStart, validationEnd), /\$accountJourneyScenarioOutputVerified = \$testText\.Contains\(\$accountJourneyExpectedScenarioTitle\)[\s\S]*?\$cancelledCount -eq 0 -and \$accountJourneyScenarioOutputVerified/,
    "The account selector must verify its named scenario was actually reported, because a no-match filter can yield a file-level pass.");

  const valid = {
    selector: "core pilot 1/5: account registration, authentication and private profile",
    exitCode: 0, preflight: true, migrations: true, cleanup: true,
    tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0
  };
  const isAccepted = (result) => result.selector === valid.selector && result.exitCode === 0 &&
    result.preflight && result.migrations && result.cleanup && result.tests === 1 &&
    result.passed === 1 && result.failed === 0 && result.skipped === 0 && result.cancelled === 0;
  assert.equal(isAccepted(valid), true);
  for (const invalid of [
    { failed: 1, passed: 0 },
    { tests: 0, passed: 0 },
    { tests: 2, passed: 2 },
    { selector: "core pilot 2/5: league creation assigns its authenticated owner and enforces join policy" },
    { exitCode: 1 },
    { cancelled: 1 },
    { skipped: 1 },
    { preflight: false },
    { migrations: false },
    { cleanup: false }
  ]) assert.equal(isAccepted({ ...valid, ...invalid }), false);

  assert.match(harness, /\$CorePilotScenariosOnly\) \{\s*\$testCount -eq 5 -and \$passedCount -eq 5 -and \$failedCount -eq 0 -and \$skippedCount -eq 0/,
    "The five-scenario Core Pilot selector requires all five scenarios to pass without skips.");
  assert.match(harness, /\$null -ne \$testCount -and \$failedCount -eq 0 -and \$skippedCount -eq 0/,
    "The default test mode keeps its original result contract.");
  assert.match(harness, /if \(-not \$success -or \$cleanupPending -or -not \$tempRemoved\) \{ exit 1 \}/,
    "Cleanup failure remains a nonzero harness result even after the test scenario passes.");
  const preflightStart = harness.indexOf("$stage = if ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly) { 'account-journey-disposable-target-verification'");
  assert.ok(preflightStart > 0 && preflightStart < apiStart,
    "The fresh disposable-instance identity check remains before the account test.");
});

test("AccountBrowserAcceptanceOnly stays inside the existing verified disposable lifecycle", () => {
  const wrapper = harness.slice(0, harness.indexOf('$ErrorActionPreference = "Stop"'));
  const portCheckAt = harness.indexOf("$preflightCheck = if ($SuperAdminRegistrationIntegrationOnly)");
  const databaseCreateAt = harness.indexOf('$stage = "create-test-databases"');
  const browserTargetAt = harness.indexOf("$stage = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-disposable-target-verification'");
  const browserLaunchAt = harness.indexOf("$browserSession = Invoke-BoundedProcess", browserTargetAt);
  const browserLaunchEnd = harness.indexOf("if ($browserSession.ExitCode -ne 0)", browserLaunchAt);
  const cleanupAt = harness.indexOf("} finally {\n  if ($locationPushed)");
  assert.match(wrapper, /if \(\$AccountBrowserAcceptanceOnly\) \{ \$childArguments \+= '-AccountBrowserAcceptanceOnly' \}/);
  assert.match(harness, /\[switch\] \$AccountBrowserAcceptanceOnly/);
  assert.match(harness, /\[bool\]\$AccountJourneyOnly, \[bool\]\$AccountBrowserAcceptanceOnly,[\s\S]*?\[bool\]\$SuperAdminProfileAuditOnly/);
  assert.ok(portCheckAt > 0 && portCheckAt < databaseCreateAt,
    "Fixed preview/API ports and a dynamically selected mailbox port are checked before disposable PostgreSQL provisioning.");
  assert.match(harness.slice(portCheckAt, databaseCreateAt), /local-account-browser-acceptance\.mjs[\s\S]*?--select-account-browser-ports/);
  assert.match(harness.slice(portCheckAt, databaseCreateAt), /\$portSelector, '--check-super-admin-registration-api-port'/,
    "the focused registration mode probes only its API listener");
  assert.match(harness.slice(portCheckAt, databaseCreateAt), /super-admin-profile-browser-loopback-port-availability[\s\S]*?account-browser-loopback-port-availability/,
    "the existing interactive modes retain their website/API/mailbox preflight");
  assert.match(harness.slice(portCheckAt, databaseCreateAt), /mailboxPort[\s\S]*?5501[\s\S]*?5510/);
  assert.match(harness, /BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT/);
  assert.match(harness, /\$env:BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT = \[string\]\$script:accountBrowserMailPort/);
  assert.match(harness, /\$apiDatabaseName = .*\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly\).*breakdish_account_journey_test/);
  assert.match(harness, /\$databaseNames = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)\s*\{\s*@\(\$apiDatabaseName\)/);
  assert.ok(browserTargetAt > databaseCreateAt && browserLaunchAt > browserTargetAt && browserLaunchEnd > browserLaunchAt && cleanupAt > browserLaunchEnd,
    "A fresh verified database and browser session remain inside the guarded finally cleanup scope.");
  assert.match(harness.slice(browserTargetAt, browserLaunchAt), /Test-BreakDishDisposablePostgresDatabase/);
  assert.match(harness.slice(browserTargetAt, browserLaunchAt), /Get-DisposableApplicationMigrationHistorySummary/);
  assert.match(harness.slice(browserTargetAt, browserLaunchAt), /\$expectedBrowserMigrationNames = if \(\$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly\) \{[\s\S]*?@\(\$profileAuditExpectedMigrationNames\)[\s\S]*?\} else \{ @\(\$accountScenarioMigrationNames\) \}/);
  assert.match(harness.slice(browserTargetAt, browserLaunchAt), /appliedMigrationCount -ne \$expectedBrowserMigrationCount/);
  assert.ok(harness.indexOf("$failedCheck = 'account-browser-session-controller'", browserTargetAt) < browserLaunchAt,
    "A timeout after target verification is attributed to the interactive browser-session controller, not the verified database target.");
  assert.match(harness, /\$migration016ScenarioMode = \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly/);
  assert.match(harness, /\$applicationMigrationArguments \+= '16'/,
    "Account and core-pilot acceptance runs explicitly apply only the reviewed 001–016 migrations.");
  assert.match(harness, /accountScenarioMigrationNames = @\([\s\S]*?'016_practice_invitations'[\s\S]*?\)/);
  const accountManifestStart = harness.indexOf('$accountScenarioMigrationNames = @(');
  const accountManifestEnd = harness.indexOf('\n)', accountManifestStart);
  assert.ok(accountManifestStart >= 0 && accountManifestEnd > accountManifestStart);
  assert.doesNotMatch(harness.slice(accountManifestStart, accountManifestEnd),
    /017_verified_match_venues/,
    "The unapproved venue migration is not in the Step 1/core-pilot migration manifest.");
  assert.match(harness, /if \(-not \$migrationPrefixMatches\)[\s\S]{0,240}no application migration was started/,
    "An unexpected 001–016 prefix fails before the migration child starts.");
  assert.match(harness, /if \(\$migration016ScenarioMode\) \{\s*\$expectedMigrationNames = @\(\$accountScenarioMigrationNames\)/,
    "The expected ledger excludes migration 017 for account/core-pilot runs.");
  assert.match(harness.slice(browserLaunchAt, browserLaunchEnd), /-TimeoutSeconds 3540[\s\S]*?-NoCaptureOutput -Interactive -TrackAccountBrowserController -AllowNonZeroExit/,
    "The bounded browser controller is tracked by its run identity before its exit status is accepted.");
  assert.match(harness, /accountBrowserAcceptanceOnly = \[bool\] \$AccountBrowserAcceptanceOnly/);
  assert.match(harness, /if \(-not \$success -or \$cleanupPending -or -not \$tempRemoved\) \{ exit 1 \}/);
  assert.doesNotMatch(harness.slice(browserTargetAt, cleanupAt), /Process\.Kill|pg_ctl.+immediate/);
});

test("account permanence scenario requires a distinct API OS process and persists both players' sessions and profiles", async () => {
  const corePilot = await readFile(new URL("./core-pilot.integration.test.js", import.meta.url), "utf8");
  const accountServer = await readFile(new URL("./core-pilot-account-server.mjs", import.meta.url), "utf8");
  assert.match(corePilot, /BREAKDISH_ACCOUNT_PROCESS_RESTART === "1"/);
  assert.match(corePilot, /spawn\(process\.execPath, \[workerPath\]/);
  assert.match(corePilot, /await stopAccountApiProcess\(accountProcess\)[\s\S]{0,180}startAccountApiProcess\(\)/,
    "The first OS process must exit before a new process is launched.");
  assert.match(corePilot, /assert\.notEqual\(restartedProcess\.processId, firstProcessId/);
  assert.match(corePilot, /firstAccountAfterRestart[\s\S]{0,900}secondAccountAfterRestart/);
  assert.match(corePilot, /firstProfileAfterRestart[\s\S]{0,500}secondProfileAfterRestart/);
  assert.match(corePilot, /location: firstRestartedProfile\.location,[\s\S]{0,120}biography: firstRestartedProfile\.biography/);
  assert.match(corePilot, /location: secondRestartedProfile\.location,[\s\S]{0,120}biography: secondRestartedProfile\.biography/,
    "Both players' submitted profile fields must be checked after a distinct API process restarts.");
  assert.match(corePilot, /crossAccountWrite[\s\S]{0,700}caller-supplied account identifier cannot modify another player's private profile/);
  assert.match(corePilot, /reverseCrossAccountRead[\s\S]{0,500}reverseCrossAccountWrite[\s\S]{0,800}second player's forged target ID cannot modify the first player's profile/,
    "Both ordinary player identities are checked against cross-account profile reads and writes.");
  assert.match(accountServer, /await database\.query\("SELECT 1 AS account_process_target_check"\)/);
  assert.match(accountServer, /listenHost: "127\.0\.0\.1"/);
  assert.match(accountServer, /server\.close\(/);
  assert.doesNotMatch(accountServer, /\.kill\s*\(/,
    "The API child is shut down gracefully; the test must not force-terminate it.");
  assert.ok(accountServer.indexOf("if (!isSafeAccountJourneyTarget(process.env))") < accountServer.indexOf('import("./auth.js")'),
    "The child validates its exact test URL before loading the PostgreSQL Pool module.");
});

test("read-only psql probe suppresses transaction status text so its JSON response is parseable", () => {
  const probeAt = harness.indexOf("function Test-BreakDishDisposablePostgresDatabase");
  const probeEnd = harness.indexOf("function Invoke-ReleaseSafetyVerifier", probeAt);
  const probe = harness.slice(probeAt, probeEnd);
  const invocationAt = probe.indexOf("$probe = Invoke-BoundedProcess -FilePath $psql");
  const invocationEnd = probe.indexOf(") -Label 'read-only Better Auth disposable database preflight'", invocationAt);
  const psqlArguments = probe.slice(invocationAt, invocationEnd);
  assert.ok(invocationAt >= 0 && invocationEnd > invocationAt);
  assert.match(psqlArguments, /'-X', '-q', '-A', '-t'/,
    "quiet mode leaves only the tuples-only, unaligned JSON result on stdout");
  assert.match(probe, /\$probe\.StandardOutput\.Trim\(\) \| ConvertFrom-Json -ErrorAction Stop/,
    "the response is parsed as one JSON document after psql exits successfully");

  const jsonResponse = JSON.stringify({
    database: "postgres",
    serverAddress: "127.0.0.1",
    serverPort: 5432,
    listenAddresses: "127.0.0.1",
    currentRole: "postgres",
    dataDirectory: "synthetic-private-data-directory",
    postmasterStartUnixSeconds: 1_800_000_000,
    requestedDatabaseExists: true
  });
  assert.throws(() => JSON.parse(`BEGIN\n${jsonResponse}\nROLLBACK`), SyntaxError,
    "psql transaction status text would have made the previous whole-stream parse fail");
  assert.deepEqual(JSON.parse(jsonResponse), {
    database: "postgres",
    serverAddress: "127.0.0.1",
    serverPort: 5432,
    listenAddresses: "127.0.0.1",
    currentRole: "postgres",
    dataDirectory: "synthetic-private-data-directory",
    postmasterStartUnixSeconds: 1_800_000_000,
    requestedDatabaseExists: true
  });
});

test("Better Auth disposable instance rejection identifies a safe failed predicate before exposing DB existence", () => {
  const probeAt = harness.indexOf("function Test-BreakDishDisposablePostgresDatabase");
  const probeEnd = harness.indexOf("function Invoke-ReleaseSafetyVerifier", probeAt);
  const probe = harness.slice(probeAt, probeEnd);
  assert.ok(probeAt >= 0 && probeEnd > probeAt);
  assert.match(probe, /instanceVerificationFailureCheck = \$null/);
  for (const check of [
    "test-root-acl", "test-root-reparse-check", "owner-marker", "data-directory",
    "pid-file-format", "pid-file-instance-fields", "postgres-process-identity",
    "postgres-executable", "postgres-command-data-directory", "postgres-start-time",
    "read-only-probe-failed", "server-database", "server-address", "server-port",
    "server-listen-addresses", "server-role", "server-data-directory", "server-start-time",
    "pid-file-changed-during-probe", "postgres-process-changed-during-probe",
    "test-root-acl-changed-during-probe", "test-root-reparse-check-changed-during-probe",
    "test-root-reparse-tree-changed-during-probe", "owner-marker-changed-during-probe",
    "requested-database-result-invalid"
  ]) {
    assert.ok(probe.includes(`'${check}'`), `missing sanitized failure check ${check}`);
  }
  assert.match(probe, /if \(\$instanceMatches -and \$state\.requestedDatabaseExists -is \[bool\]\)/,
    "database existence stays unknown unless the server instance is fully verified");
  assert.match(harness, /instanceVerificationFailureCheck = \$databasePreflight\.instanceVerificationFailureCheck/,
    "the safe failed predicate reaches the final summary");
  assert.match(probe, /elseif \(-not \$pidFileStable\) \{\s*\$summary\.instanceVerificationFailureCheck = 'pid-file-changed-during-probe'/,
    "PID-file instability keeps its own failure classification");
  assert.match(probe, /elseif \(-not \$processIdentityStable\) \{\s*\$summary\.instanceVerificationFailureCheck = 'postgres-process-changed-during-probe'/,
    "process instability cannot be overwritten by a later filesystem check");
  assert.match(probe, /elseif \(-not \$rootAclAfter\.Valid\)[\s\S]*?elseif \(-not \$rootPathNoReparseAfter\)[\s\S]*?elseif \(-not \$rootTreeNoReparseAfter\)[\s\S]*?elseif \(-not \$markerStable\)/,
    "each repeated filesystem identity predicate has an explicit safe classification");
  assert.doesNotMatch(probe, /\$verificationCheck = 'test-root-changed-during-probe'/,
    "a generic root label cannot mask a more precise failed predicate");
  const summaryShape = probe.slice(probe.indexOf("$summary = [ordered]@{"), probe.indexOf("$verificationCheck =", probe.indexOf("$summary = [ordered]@{")));
  assert.doesNotMatch(summaryShape, /(?:TestRoot|DataDirectory|ExpectedExecutable|serverAddress|CommandLine|ConnectionString|DatabaseUrl|password)\s*=/i,
    "only safe status fields are included in the returned summary");
  assert.doesNotMatch(probe, /Exception\.Message|Write-(?:Host|Output).*?(?:CommandLine|DataDirectory|serverAddress)/i,
    "raw exceptions and private target values are not emitted");
});

test("effective target verification fails closed and reports only sanitized marker outcomes", () => {
  const markerReaderAt = harness.indexOf("function ConvertFrom-BreakDishBetterAuthTargetMarker");
  const markerReaderEnd = harness.indexOf("function Get-SafePostgreSqlStateCode", markerReaderAt);
  const markerReader = harness.slice(markerReaderAt, markerReaderEnd);
  for (const field of ["hostMatches", "portMatches", "databaseNameMatches", "roleMatches", "tlsVerifyFullMatches", "trustedCertificateMatches", "globalTlsVerificationEnabled", "passwordlessMatches", "passwordFileMatches"]) {
    assert.match(markerReader, new RegExp(`\\b${field}\\b`));
  }
  for (const field of ["urlDatabasePathMatches", "urlTlsVerifyFullMatches", "urlCaPathMatches", "expectedCaMaterialPresent", "urlCaMaterialChecked", "urlCaMaterialPresent", "urlCaMaterialMatchesExpected", "urlTargetVerified", "nodePostgresParsed"]) {
    assert.match(markerReader, new RegExp(`\\b${field}\\b`));
  }
  assert.match(markerReader, /return \$empty/);
  assert.match(harness, /if \(\$effectiveTarget\.status -ne 'verified'\)/);
  assert.match(harness, /better-auth-effective-target-unverified/);
  assert.match(harness, /better-auth-effective-target-mismatch/);
  assert.match(harness, /better-auth-url-boundary-mismatch/);
  assert.match(harness, /better-auth-node-postgres-parse-unavailable/);
  assert.match(harness, /url-target-mismatch/);
  assert.match(harness, /post-parse-target-mismatch/);
  assert.match(harness, /effectiveTargetMarkerStatus = \$null/);
  assert.match(harness, /effectiveTargetMarkerFailureCheck = \$null/);
  assert.match(harness, /effectiveTargetMarkerStatus = if \(\$effectiveTarget\.status -in @\([\s\S]{0,160}?'malformed'\s*\)\) \{ \[string\]\$effectiveTarget\.status \} else \{ 'malformed' \}/,
    "only the marker parser's fixed status enum is added to the sanitized final result");
  assert.match(harness, /effectiveTargetMarkerFailureCheck = if \(\$effectiveTarget\.failureCheck -in @\([\s\S]{0,320}?'marker-status-consistency'/,
    "only the parser's allowlisted failure-check enum is propagated");
  for (const failureCheck of ["marker-not-found", "marker-count", "marker-json", "marker-field-set", "marker-header", "marker-comparison-types", "marker-stage-order", "marker-status-consistency", "marker-malformed-unclassified"]) {
    assert.ok(markerReader.includes(`'${failureCheck}'`) || harness.includes(`'${failureCheck}'`),
      `sanitized marker failure check ${failureCheck} is explicitly allowlisted`);
  }
  assert.match(harness, /\$env:BREAKDISH_MIGRATION015_TARGET_PREFLIGHT = '1'/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_HOST = '127\.0\.0\.1'/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_PORT = \[string\]\$port/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_NAME = \$apiDatabaseName/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_ROLE = 'postgres'/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_TLS_MODE = 'verify-full'/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_CA_FILE = \$serverCertificate/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_PGPASSFILE = \$emptyPgpassFile/);
  assert.match(harness, /betterAuthConnectionVerification = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)/);
  assert.match(harness, /urlTargetVerified = \$null/);
  assert.match(harness, /nodePostgresParsed = \$null/);
  assert.match(harness, /urlCaMaterialMatchesExpected = \$null/);
  assert.match(harness, /\$betterAuthConnectionVerification\[\$field\] = \$effectiveTarget\[\$field\]/);
  assert.match(harness, /tlsVerifyFullMatches = \$effectiveTarget\.tlsVerifyFullMatches/);
  assert.match(harness, /trustedCertificateMatches = \$effectiveTarget\.trustedCertificateMatches/);
  assert.match(harness, /globalTlsVerificationEnabled = \$effectiveTarget\.globalTlsVerificationEnabled/);
  assert.match(harness, /foreach \(\$name in \$changedEnvironment\) \{ Remove-Item "Env:\$name"/);
  assert.match(harness, /Get-SafePostgreSqlStateCode[\s\S]*?Groups\[1\]\.Value\.ToUpperInvariant\(\)/);
  assert.doesNotMatch(markerReader, /\b(?:connectionString|databaseUrl|password|StandardError|CommandLine)\b/i);
});

test("focused PowerShell marker contract regression covers malformed protocol cases without database access", async () => {
  const markerTest = await readFile(new URL("../tools/test-better-auth-target-marker.ps1", import.meta.url), "utf8");
  assert.match(markerTest, /ConvertFrom-BreakDishBetterAuthTargetMarker/);
  assert.match(markerTest, /actual-js-producer-contract/,
    "the actual JavaScript producer output is passed through the PowerShell parser");
  for (const failureCheck of ["marker-count", "marker-json", "marker-field-set", "marker-header", "marker-comparison-types", "marker-stage-order", "marker-status-consistency"]) {
    assert.ok(markerTest.includes(failureCheck), `PowerShell marker regression includes ${failureCheck}`);
  }
  assert.match(markerTest, /databaseConnectionAttempted = \$false/);
  assert.doesNotMatch(markerTest, /(?:DATABASE_URL|PGPASSFILE|Invoke-BoundedProcess|pg_ctl|psql|createdb)/i,
    "the focused marker regression cannot connect to or start PostgreSQL");
});

test("target preflight failure stays inside the existing disposable-resource cleanup scope", () => {
  const preflightAt = harness.indexOf("$databasePreflight = Test-BreakDishDisposablePostgresDatabase");
  const migration015At = harness.indexOf("$stage = 'migration-015-diagnostic-baseline'");
  const finalizerAt = harness.indexOf("} finally {\n  if ($locationPushed)");
  assert.ok(preflightAt > 0 && migration015At > preflightAt && finalizerAt > migration015At);
  const cleanupTail = harness.slice(finalizerAt);
  assert.match(cleanupTail, /pg_ctl.*status/);
  assert.match(cleanupTail, /Remove-Item -LiteralPath \$resolvedRoot -Recurse -Force/);
  assert.match(cleanupTail, /\$rootAcl\.Valid -and \$rootHasNoReparse/);
  assert.match(cleanupTail, /if \(-not \$success -or \$cleanupPending -or -not \$tempRemoved\)/);
});

test("targeted migration 015 mode shares Better Auth preparation and reports only sanitized failure metadata", () => {
  const authStart = harness.indexOf('$stage = "better-auth-schema"');
  const authEnd = harness.indexOf("$checks.betterAuthSchemaPrepared = $true", authStart);
  assert.ok(authStart >= 0 && authEnd > authStart, "shared Better Auth stage is present");
  const authStage = harness.slice(authStart, authEnd);
  assert.match(authStage, /\$targetKey = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ 'event-engine-migrations-001-025' \} elseif \(\$migration020Scenario\) \{ 'guest-opponents-migration-020' \} elseif \(\$GuestOpponentsMigration019IntegrationOnly\) \{ 'guest-opponents-migration-019' \} elseif \(\$Migration015DiagnosticOnly\) \{ 'migration015-diagnostic' \} elseif \(\$StandingsPublicationOnly\) \{ 'standings-publication' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly\) \{ 'account-journey' \} elseif \(\$SinglesScoreboardVisualReviewOnly\) \{ 'singles-scoreboard-visual-review' \} elseif \(\$SuperAdminRegistrationIntegrationOnly\) \{ 'super-admin-registration-integration' \} elseif \(\$SuperAdminProfileBrowserAcceptanceOnly\) \{ 'super-admin-profile-browser-acceptance' \} elseif \(\$profileAuditSchemaMode\) \{ 'super-admin-profile-audit' \} else \{ 'core-pilot-scenarios' \}[\s\S]*Url = \$apiUrl/,
    "each targeted mode selects its own explicitly named disposable API database");
  assert.match(authStage, /\$env:DATABASE_URL = \$target\.Url/,
    "all modes provide their selected disposable target through the same environment path");
  assert.match(authStage, /\$script:lastBoundedProcessDiagnostic = \$null\s+try\s*\{/,
    "a process-start failure cannot be confused with stale diagnostics from an earlier child");
  assert.match(authStage, /\$betterAuthCli, "migrate", "--config", \$authConfigArgument, "--yes"/,
    "diagnostic mode uses the same Better Auth CLI with an explicit config path");
  assert.match(authStage, /Get-BreakDishBetterAuthFailureDiagnostic[\s\S]*?-StandardError \$authMigrationResult\.StandardError/,
    "nonzero child exits are classified before the outer handler discards raw output");
  assert.match(authStage, /\$failureReason = "better-auth-schema-nonzero-exit"/);
  assert.match(harness, /betterAuthSchemaDiagnostic = \$betterAuthSchemaDiagnostic/,
    "the sanitized diagnostic reaches final JSON");
  assert.doesNotMatch(authStage, /Write-Output\s+\$authMigrationResult\.(?:StandardOutput|StandardError)|betterAuthSchemaDiagnostic\s*=\s*\$authMigrationResult\.(?:StandardOutput|StandardError)/,
    "raw process streams are never placed in output or summary fields");

  assert.match(betterAuthDiagnostics, /ValidateSet\([\s\S]*?'migration015-diagnostic'/,
    "only an allowlisted target label can enter the summary");
  assert.match(betterAuthDiagnostics, /postgresSqlState = \$sqlState/);
  assert.match(betterAuthDiagnostics, /clientSystemCode = \$systemCode/);
  assert.doesNotMatch(betterAuthDiagnostics, /StandardOutput\s*=\s*\$StandardOutput|StandardError\s*=\s*\$StandardError|connectionString|databaseUrl|password\s*=/i);
  assert.match(betterAuthDiagnosticsTest, /22023/);
  assert.match(betterAuthDiagnosticsTest, /private-password/);
  assert.match(betterAuthDiagnosticsTest, /Unapproved target labels must be rejected/);
});

test("targeted Better Auth isolates config-loader dotenv discovery and pins verify-full TLS", () => {
  assert.match(harness, /betterAuthCliWorkingDirectory = Join-Path \$testRoot 'better-auth-cli-cwd'/);
  assert.match(harness, /Set-PrivateLocalTestDirectoryAcl -Path \$betterAuthCliWorkingDirectory/);
  assert.match(harness, /Test-BreakDishNoReparsePathComponents -Path \$betterAuthCliWorkingDirectory/);
  assert.match(harness, /Test-BreakDishNoReparseTree -Path \$betterAuthCliWorkingDirectory/);
  assert.match(harness, /Join-Path \$betterAuthCliWorkingDirectory '\.env'/);
  assert.match(harness, /Join-Path \$betterAuthCliWorkingDirectory '\.env\.local'/);
  assert.match(harness, /\$authConfigArgument = Join-Path \$apiDirectory 'auth\.js'/);
  assert.match(harness, /\$authWorkingDirectory = \$betterAuthCliWorkingDirectory/);
  assert.match(harness, /Remove-Item Env:NODE_OPTIONS, Env:NODE_TLS_REJECT_UNAUTHORIZED/);
  assert.match(harness, /sslmode=verify-full&sslrootcert=\$caQuery/);
  assert.match(harness, /EscapeDataString\(\$serverCertificate\)/);
  assert.match(harness, /BREAKDISH_EXPECTED_DB_CA_FILE/);
  assert.match(harness, /\$env:BREAKDISH_EXPECTED_DB_TLS_MODE = 'verify-full'/);
  assert.match(harness, /"NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED"/);
});

test("application migration failures expose only allowlisted diagnostics and preserve migration history evidence", () => {
  const applicationStage = harness.slice(
    harness.indexOf('$stage = "application-schema"'),
    harness.indexOf('$checks.applicationSchemaPrepared = $true')
  );
  assert.match(applicationStage, /\$failedCheck = 'application-migrations-up'/);
  assert.match(applicationStage, /\$env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'/);
  assert.match(applicationStage, /Get-SafeApplicationMigrationDiagnostic -StandardError \$applicationMigrationResult\.StandardError/);
  assert.match(applicationStage, /Get-DisposableApplicationMigrationHistorySummary/);
  assert.match(applicationStage, /finally\s*\{\s*Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS/);
  assert.match(harness, /SELECT json_build_object\('database', current_database\(\).+'serverAddress', host\(inet_server_addr\(\)\).+'listenAddresses', current_setting\('listen_addresses'\).+'dataDirectory', current_setting\('data_directory'\).+'migrations'/);
  assert.match(harness, /reportedDataDirectory -ieq \$expectedDataDirectory/);
  assert.match(harness, /\[int\]\$state\.serverPort -eq \$Port/);
  assert.match(harness, /listenAddresses = \[string\]\$state\.listenAddresses -ceq '127\.0\.0\.1'/);
  assert.match(harness, /serverAddressClass = Get-LocalPostgresServerAddressClass -Address \$state\.serverAddress/);
  assert.match(harness, /targetDiagnostic = \$targetDiagnostic/);
  assert.match(harness, /applicationMigrationCommand = .*node migrate\.js up/);
  assert.match(harness, /ConvertTo-Json -Compress -Depth 8/);
  assert.match(harness, /internalPosition = \$internalPosition/);
  assert.match(harness, /\$positionKind = if \(\$null -ne \$position\) \{ 'statement' \} elseif \(\$null -ne \$internalPosition\) \{ 'internal' \}/);
  assert.match(harness, /internalQueryPresent = \$internalQueryPresent/);
  assert.match(harness, /sourceFile = \$sourceFile/);
  assert.match(harness, /sourceLine = \$sourceLine/);
  assert.match(harness, /routine = \$routine/);
  assert.match(harness, /migrationStep = \$migrationStep/);
  assert.match(harness, /'018_executor_preflight', '018_owner_role_setup', '018_harden_017_functions',\s*'018_audit_table_and_acl', '018_audit_guard_trigger', '018_append_only_triggers',\s*'018_profile_reader', '018_profile_writer', '018_final_owner_isolation'/,
    "the PowerShell sanitizer accepts only the fixed non-sensitive migration 018 stage names");
  assert.match(harness, /proceduralContext = \$proceduralContext/);
  assert.match(migrationRunner, /BREAK_DISH_MIGRATION_DIAGNOSTIC/);
  assert.match(migrationRunner, /getSafePosition\(errorChain, "position"\)/);
  assert.match(migrationRunner, /getSafePosition\(errorChain, "internalPosition"\)/);
  assert.match(migrationRunner, /getSafeSourceFile\(errorChain\)/);
  assert.match(migrationRunner, /getSafeLine\(errorChain\)/);
  assert.match(migrationRunner, /summarizeMigrationFailure\(error, \{ migrationName: currentMigrationName \}\)/);
  assert.doesNotMatch(migrationRunner, /console\.(?:error|log)\([^\n]*(?:error\.message|error\.stack|error\.detail|error\.query)/);
});

test("SuperAdminProfileAuditOnly exposes sanitized migration 018 failure evidence", () => {
  const migration018FailureStart = harness.indexOf("if ($migration018Result.ExitCode -ne 0)");
  const migration018FailureEnd = harness.indexOf(
    "$checks.migration018AppliedByNonSuperuserCreateroleRole = $true",
    migration018FailureStart
  );
  const migration018Failure = harness.slice(migration018FailureStart, migration018FailureEnd);
  const summaryStart = harness.indexOf("$summary = [ordered]@{");
  const summary = harness.slice(summaryStart);

  assert.ok(migration018FailureStart >= 0 && migration018FailureEnd > migration018FailureStart);
  assert.match(migration018Failure, /Get-SafeApplicationMigrationDiagnostic -StandardError \$migration018Result\.StandardError/);
  assert.match(migration018Failure, /Get-DisposableApplicationMigrationHistorySummary[\s\S]*?-ExpectedMigrationNames \$prefixNames/,
    "the failure report verifies whether the exact 001-017 ledger remained intact");
  assert.match(summary, /profileAuditSchemaMode -and \$stage -eq 'profile-audit-migration-018-up' -and -not \$success/);
  assert.match(summary, /node migrate\.js up 1 \(after verified 001-017 prefix\)/);
  assert.doesNotMatch(summary, /applicationMigrationDiagnostic\s*=\s*\$migration018Result\.StandardError/,
    "the result exposes only the sanitized diagnostic object, never raw child-process stderr");
});

test("Migration 015 diagnostic mode reuses guarded isolation, verifies 001-014, and attempts only migration 015", () => {
  const wrapper = harness.slice(0, harness.indexOf("$ErrorActionPreference = \"Stop\""));
  const diagnosticStateIndex = harness.indexOf("$migration015Diagnostic = [ordered]@{");
  const diagnosticModeStart = harness.lastIndexOf("if ($Migration015DiagnosticOnly) {", diagnosticStateIndex);
  const modeBlock = harness.slice(
    diagnosticModeStart,
    harness.indexOf("\n  if ($RestoreHelperOnly) {", diagnosticStateIndex)
  );
  assert.match(wrapper, /if \(\$Migration015DiagnosticOnly\) \{ \$childArguments \+= '-Migration015DiagnosticOnly' \}/);
  assert.match(wrapper, /if \(\$StandingsPublicationOnly\) \{ \$childArguments \+= '-StandingsPublicationOnly' \}/);
  assert.match(harness, /\[bool\]\$Migration015DiagnosticOnly,[\s\S]*?\[bool\]\$CorePilotScenariosOnly[\s\S]*?\.Where\(\{ \$_ \}\)\.Count/);
  assert.match(harness, /if \(\$selectedModeCount -gt 1\)/,
    "Migration 015 diagnostic and Core selector remain mutually exclusive under the shared test-mode guard.");
  assert.match(harness, /if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\) \{\s*@\(\$apiDatabaseName\)/);
  assert.match(harness, /\$targetKey = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ 'event-engine-migrations-001-025' \} elseif \(\$migration020Scenario\) \{ 'guest-opponents-migration-020' \} elseif \(\$GuestOpponentsMigration019IntegrationOnly\) \{ 'guest-opponents-migration-019' \} elseif \(\$Migration015DiagnosticOnly\) \{ 'migration015-diagnostic' \} elseif \(\$StandingsPublicationOnly\) \{ 'standings-publication' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly\) \{ 'account-journey' \} elseif \(\$SinglesScoreboardVisualReviewOnly\) \{ 'singles-scoreboard-visual-review' \} elseif \(\$SuperAdminRegistrationIntegrationOnly\) \{ 'super-admin-registration-integration' \} elseif \(\$SuperAdminProfileBrowserAcceptanceOnly\) \{ 'super-admin-profile-browser-acceptance' \} elseif \(\$profileAuditSchemaMode\) \{ 'super-admin-profile-audit' \} else \{ 'core-pilot-scenarios' \}/);
  assert.match(harness, /\$targetLabel = if \(\$EventEngineMigrations001To025IntegrationOnly\)[\s\S]*?elseif \(\$migration020Scenario\)[\s\S]*?elseif \(\$Migration015DiagnosticOnly\)[\s\S]*?Url = \$apiUrl/,
    "The Better Auth target label follows the newest fixed selectors and still uses their constructed disposable URL.");
  assert.match(harness, /\$releaseMigrationTargets = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly\) \{\s*@\(\)\s*\} elseif \(\$RestoreHelperOnly\)/,
    "Migration 015 and standings modes skip release-tool schemas; Core mode skips this block entirely.");
  assert.match(harness, /if \(-not \(\$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)\) \{[\s\S]*?\$releaseMigrationTargets =/,
    "Core scenarios cannot enter release-tool schema preparation.");
  assert.match(modeBlock, /migrate\.js/);
  assert.match(modeBlock, /'up', '14'/);
  assert.match(modeBlock, /'up', '1'/);
  assert.match(modeBlock, /\$targetMigrationIndex -eq 14/);
  assert.match(modeBlock, /expectedMigrationHistoryMatches -ne \$true/);
  assert.match(modeBlock, /lastAppliedMigration -cne '014_versioned_league_standings'/);
  assert.match(modeBlock, /lastAppliedMigration -cne '015_persisted_tournament_events'/);
  assert.match(modeBlock, /applicationMigrationDiagnostic\.migrationName -cne '015_persisted_tournament_events'/);
  assert.match(modeBlock, /migration-015-failure-captured-baseline-intact/);
  assert.match(harness, /\$Migration015DiagnosticOnly\) \{\s*\$checks\.applicationSuiteSkippedForMigration015DiagnosticOnly = \$true/);
  assert.match(harness, /finally\s*\{[\s\S]*?Disposable PostgreSQL is stopped/);
  assert.match(harness, /migration015Diagnostic = \$migration015Diagnostic/);
  assert.match(harness, /Test-BreakDishDisposablePostgresDatabase[\s\S]*?standingsPublicationTargetReverified = \$true/);
  assert.match(migrationRunner, /getSafeProceduralContext\(errorChain\)/);
  assert.match(migrationRunner, /BREAKDISH_MIGRATION_DIAGNOSTICS === "1"/);
  assert.match(migrationRunner, /clientPrototype\.query = diagnosticQuery/);
  assert.match(migrationRunner, /createMigrationStepDiagnosticQuery\(originalQuery\)/);
  assert.match(migrationRunner, /breakDishMigrationStep/);
  assert.match(migrationRunner, /clientPrototype\.query = originalQuery/);
  assert.match(migration015, /BREAK_DISH_MIGRATION_STEP: 015_event_schema/);
  assert.match(migration015, /BREAK_DISH_MIGRATION_STEP: 015_acl_snapshot/);
  assert.match(migration015, /BREAK_DISH_MIGRATION_STEP: 015_acl_verify/);
  assert.doesNotMatch(modeBlock, /Process\.Kill|pg_ctl.+immediate|DROP DATABASE/);
});

test("migration 015 diagnostic creates and targets Better Auth's database using one exact disposable name", () => {
  const databaseSetupStart = harness.indexOf('$stage = "create-test-databases"');
  const databaseSetupEnd = harness.indexOf("$localUnitDatabaseUrl =", databaseSetupStart);
  assert.ok(databaseSetupStart >= 0 && databaseSetupEnd > databaseSetupStart,
    "database creation and URL construction are present in the harness");
  const databaseSetup = harness.slice(databaseSetupStart, databaseSetupEnd);
  assert.match(databaseSetup,
    /\$apiDatabaseName = if \(\$Migration015DiagnosticOnly\) \{ 'breakdish_migration015_diag_test' \} elseif \(\$StandingsPublicationOnly\) \{ 'breakdish_standings_publish_test' \} elseif \(\$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly\) \{ 'breakdish_super_admin_profile_browser_test' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly\) \{ 'breakdish_account_journey_test' \} elseif \(\$CorePilotScenariosOnly\) \{ 'breakdish_core_pilot_test' \} elseif \(\$SuperAdminProfileAuditOnly\) \{ 'breakdish_super_admin_profile_test' \} else \{ 'breakdish_api_test' \}/,
    "the diagnostic's synthetic database name is defined once");
  assert.match(databaseSetup,
    /if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\) \{\s*@\(\$apiDatabaseName\)/,
    "createdb receives the same named database used by the diagnostic URL");
  assert.match(databaseSetup,
    /\$apiUrl = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)[\s\S]*?sslmode=verify-full&sslrootcert=\$caQuery[\s\S]*?else \{[\s\S]*?sslmode=disable/,
    "diagnostic mode uses the same named database, loopback host and port with pinned TLS; other modes retain their established URL");

  const authStageStart = harness.indexOf('$stage = "better-auth-schema"');
  const authStageEnd = harness.indexOf("$checks.betterAuthSchemaPrepared = $true", authStageStart);
  const authStage = harness.slice(authStageStart, authStageEnd);
  assert.match(authStage, /\$targetKey = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{ 'event-engine-migrations-001-025' \} elseif \(\$migration020Scenario\) \{ 'guest-opponents-migration-020' \} elseif \(\$GuestOpponentsMigration019IntegrationOnly\) \{ 'guest-opponents-migration-019' \} elseif \(\$Migration015DiagnosticOnly\) \{ 'migration015-diagnostic' \} elseif \(\$StandingsPublicationOnly\) \{ 'standings-publication' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly\) \{ 'account-journey' \} elseif \(\$SinglesScoreboardVisualReviewOnly\) \{ 'singles-scoreboard-visual-review' \} elseif \(\$SuperAdminRegistrationIntegrationOnly\) \{ 'super-admin-registration-integration' \} elseif \(\$SuperAdminProfileBrowserAcceptanceOnly\) \{ 'super-admin-profile-browser-acceptance' \} elseif \(\$profileAuditSchemaMode\) \{ 'super-admin-profile-audit' \} else \{ 'core-pilot-scenarios' \}[\s\S]*?Url = \$apiUrl/,
    "the Better Auth CLI target is the exact URL constructed for the created database");
  assert.match(authStage, /\$env:DATABASE_URL = \$target\.Url[\s\S]*?WorkingDirectory \$authWorkingDirectory/,
    "the target URL is in the child environment and targeted mode uses its isolated CLI directory");
  assert.match(authConfig, /const databaseUrl = process\.env\.DATABASE_URL\?\.trim\(\);[\s\S]*?connectionString: databaseUrl/,
    "auth.js uses the inherited DATABASE_URL as its Pool connection string without a fallback");
  assert.match(harness, /foreach \(\$name in \$localPostgresEnvironment\) \{ Remove-Item "Env:\$name"/,
    "inherited libpq target overrides are cleared before disposable provisioning");
});

test("standings publication mode uses one fresh TLS-verified disposable database and one sanitized API scenario", () => {
  const wrapper = harness.slice(0, harness.indexOf("$ErrorActionPreference = \"Stop\""));
  assert.match(wrapper, /if \(\$StandingsPublicationOnly\) \{ \$childArguments \+= '-StandingsPublicationOnly' \}/);
  assert.match(harness, /\[bool\]\$StandingsPublicationOnly,[\s\S]*?\[bool\]\$CorePilotScenariosOnly[\s\S]*?\.Where\(\{ \$_ \}\)\.Count/);
  assert.match(harness, /if \(\$selectedModeCount -gt 1\)/);
  assert.match(harness, /\$profileAuditSchemaMode = \$profileAuditSchemaMode -or \$guestOpponentsMigrationMode/,
    "Both guest migration selectors flow into the restricted profile-audit disposable-target and TLS lifecycle.");
  assert.match(harness, /if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\) \{\s*@\(\$apiDatabaseName\)/);
  assert.match(harness, /\$apiDatabaseName = if \(\$Migration015DiagnosticOnly\) \{ 'breakdish_migration015_diag_test' \} elseif \(\$StandingsPublicationOnly\) \{ 'breakdish_standings_publish_test' \} elseif \(\$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly\) \{ 'breakdish_super_admin_profile_browser_test' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly\) \{ 'breakdish_account_journey_test' \} elseif \(\$CorePilotScenariosOnly\) \{ 'breakdish_core_pilot_test' \} elseif \(\$SuperAdminProfileAuditOnly\) \{ 'breakdish_super_admin_profile_test' \}/);
  assert.match(harness, /\$apiUrl = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)[\s\S]*?sslmode=verify-full&sslrootcert=\$caQuery/);
  assert.match(harness, /if \(-not \(\$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)\) \{\s*\$stage = if \(\$RestoreHelperOnly\)[\s\S]*?\$env:DATABASE_URL = \$apiUrl/,
    "focused standings/core modes skip release-tool databases and helper scenarios");
  assert.equal((harness.match(/if \(-not \(\$RestoreHelperOnly -or \$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)\)/g) || []).length, 3,
    "standings-only mode skips each release-tool permission fixture and verifier block");
  assert.match(harness, /standingsPublicationTargetReverified = \$true/);
  assert.match(harness, /verify-standings-publication\.integration\.mjs/);
  assert.match(harness, /publicationEventCount = \$safeEventCount/);
  assert.match(harness, /publishedVersionMatches = \[bool\]\$safeVersionMatch/);
  assert.match(harness, /betterAuthConnectionVerification = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)/);
  const applicationSchemaStart = harness.indexOf('if (-not $ReleaseToolsOnly -and -not $RestoreHelperOnly -and -not $Migration015DiagnosticOnly) {\n    $stage = "application-schema"');
  const applicationSchemaEnd = harness.indexOf('$checks.applicationSchemaPrepared = $true', applicationSchemaStart);
  assert.ok(applicationSchemaStart >= 0 && applicationSchemaEnd > applicationSchemaStart,
    "standings-only mode applies the ordinary current migration set to its fresh API database");
  assert.match(harness.slice(applicationSchemaStart, applicationSchemaEnd), /migrate\.js[\s\S]*?"up"/);
  assert.match(harness.slice(applicationSchemaStart, applicationSchemaEnd), /if \(\$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\) \{ \$env:API_DATABASE_ROLE = 'breakdish_api_runtime_test' \}/);
  assert.match(harness, /\$resultJson\.httpStatus -is \[int\] -or \$resultJson\.httpStatus -is \[long\]/);
  assert.match(harness, /\$resultJson\.publicationEventCount -is \[int\] -or \$resultJson\.publicationEventCount -is \[long\]/);

  assert.match(standingsPublicationTest, /sslmode/);
  assert.match(standingsPublicationTest, /verify-full/);
  assert.match(standingsPublicationTest, /listenHost: "127\.0\.0\.1"/);
  assert.match(standingsPublicationTest, /incomplete-rules-rejection/);
  assert.match(standingsPublicationTest, /unauthorised-publication-rejection/);
  assert.match(standingsPublicationTest, /authorised-publication/);
  assert.equal((standingsPublicationTest.match(/operation = "authorised-publication"/g) || []).length, 1,
    "the scenario makes exactly one authorized publication request");
  assert.match(standingsPublicationTest, /count\(\*\)::integer AS event_count/);
  assert.match(standingsPublicationTest, /publicationEventCount: eventCount/);
  assert.match(standingsPublicationTest, /publishedRule\?\.publicationState === "published"/);
  assert.doesNotMatch(standingsPublicationTest, /jsonRequest\(endpoint, `\$\{standingsPath\}\?format=/,
    "a draft-season public standings read is not mistaken for publication verification");
  assert.match(standingsPublicationTest, /process\.stdout\.write\(\`\$\{resultPrefix\}/);
  assert.doesNotMatch(standingsPublicationTest, /error\.(?:message|stack|detail|query)|console\.(?:log|error)\([^)]*(?:DATABASE_URL|password|connectionString)/i);
  assert.match(serverSource, /NODE_ENV === "test" && process\.env\.BREAKDISH_STANDINGS_PUBLICATION_DIAGNOSTICS === "1"/);
  assert.match(serverSource, /BREAKDISH_STANDINGS_PUBLICATION_FAILURE:[\s\S]*?operation: diagnosticOperation,[\s\S]*?sqlState/);
  assert.doesNotMatch(serverSource, /BREAKDISH_STANDINGS_PUBLICATION_FAILURE:[^\n]*(?:error\.message|error\.stack|error\.query)/);
  assert.match(serverSource, /listenHost = "0\.0\.0\.0"[\s\S]*?app\.listen\(port, listenHost/,
    "the API preserves its normal bind default while the targeted test opts into loopback");
});

test("CorePilotScenariosOnly selects five independent fixed scenarios behind existing disposable guards", async () => {
  const wrapper = harness.slice(0, harness.indexOf('$ErrorActionPreference = "Stop"'));
  const scenarioSource = await readFile(new URL("./core-pilot.integration.test.js", import.meta.url), "utf8");
  assert.match(wrapper, /if \(\$CorePilotScenariosOnly\) \{ \$childArguments \+= '-CorePilotScenariosOnly' \}/);
  assert.match(harness, /\[switch\] \$CorePilotScenariosOnly/);
  assert.match(harness, /\[bool\]\$CorePilotScenariosOnly/);
  assert.match(harness, /\[bool\]\$ProcessPreflightOnly,[\s\S]*?\[bool\]\$CorePilotScenariosOnly/,
    "The core selector is included in the one-mode-at-a-time guard.");
  assert.match(harness, /\[bool\]\$Migration015DiagnosticOnly,[\s\S]*?\[bool\]\$CorePilotScenariosOnly[\s\S]*?\.Where\(\{ \$_ \}\)\.Count/);
  assert.match(harness, /if \(\$selectedModeCount -gt 1\)/);
  assert.match(harness, /\$apiDatabaseName = if \(\$Migration015DiagnosticOnly\)[\s\S]*?\{ 'breakdish_core_pilot_test' \}/);
  assert.match(harness, /if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\) \{\s*@\(\$apiDatabaseName\)/,
    "The focused selector creates only its fixed disposable database.");
  assert.match(harness, /\$apiUrl = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)[\s\S]*?sslmode=verify-full&sslrootcert=\$caQuery/);
  assert.match(harness, /\$expectedMigrationNames\.Count -ne 16[\s\S]*?lastAppliedMigration -cne '016_practice_invitations'/,
    "All migrations 001–016 must be present in the verified disposable ledger before scenario execution.");
  assert.match(harness, /\$apiTestArguments = if \(\$EventEngineMigrations001To025IntegrationOnly\) \{[\s\S]*?'event-engine-migrations-001-025\.integration\.test\.js'[\s\S]*?\} elseif \(\$guestOpponentsMigrationMode\) \{\s*@\('--test', 'guest-opponents-migration-019\.integration\.test\.js'\)\s*\} elseif \(\$SuperAdminProfileAuditOnly\) \{\s*@\('--test', 'super-admin-profile-audit\.integration\.test\.js'\)\s*\} elseif \(\$AccountJourneyOnly\) \{[\s\S]*?\} elseif \(\$CorePilotScenariosOnly\) \{ @\('--test', 'core-pilot\.integration\.test\.js'\) \} else \{ @\('--test'\) \}/,
    "The selector cannot accept caller-supplied test paths and leaves default mode unchanged.");
  assert.match(harness, /\$env:BREAKDISH_CORE_PILOT_SCENARIOS_ONLY = if \(\$CorePilotScenariosOnly\) \{ '1' \} else \{ '0' \}/);
  assert.match(harness, /Env:BREAKDISH_CORE_PILOT_SCENARIOS_ONLY/,
    "The Super Admin database scenario runs only in the fixed guarded Core Pilot selection and its flag is cleared afterward.");
  assert.match(scenarioSource, /if \(process\.env\.BREAKDISH_CORE_PILOT_SCENARIOS_ONLY === "1"\) test\("core pilot 5\/5:/);
  assert.match(harness, /\$CorePilotScenariosOnly -and \(\$testCount -ne 5 -or \$passedCount -ne 5\)/);
  assert.match(harness, /Disposable PostgreSQL is stopped/);
  assert.match(harness, /if \(-not \$success -or \$cleanupPending -or -not \$tempRemoved\) \{ exit 1 \}/);
  assert.equal((scenarioSource.match(/test\("core pilot [1-5]\/5:/g) || []).length, 5);
  assert.match(scenarioSource, /searchParams\.get\("sslmode"\) === "verify-full"/);
  assert.match(scenarioSource, /listenHost: "127\.0\.0\.1"/);
  assert.match(scenarioSource, /rolname = 'breakdish_api_runtime_test'/);
  assert.match(scenarioSource, /has_table_privilege\(r\.oid, 'public\.practice_invitation_events', 'DELETE'\)/);
  assert.match(scenarioSource, /rolePermissions\.is_superuser, false/);
  assert.match(scenarioSource, /"invite_delete"[\s\S]*?"audit_truncate"/,
    "The database scenario checks both prohibited invitation deletion and audit truncation privileges.");
});

test("SuperAdminProfileAuditOnly selects the exact 001-018 profile audit path and rejects invalid outcomes", async () => {
  const wrapper = harness.slice(0, harness.indexOf('$ErrorActionPreference = "Stop"'));
  const scenario = await readFile(new URL("./super-admin-profile-audit.integration.test.js", import.meta.url), "utf8");
  assert.match(wrapper, /if \(\$SuperAdminProfileAuditOnly\) \{ \$childArguments \+= '-SuperAdminProfileAuditOnly' \}/);
  assert.match(harness, /\[switch\] \$SuperAdminProfileAuditOnly/);
  assert.match(harness, /\[bool\]\$AccountBrowserAcceptanceOnly,[\s\S]*?\[bool\]\$SuperAdminProfileAuditOnly/);
  assert.match(harness, /\$apiDatabaseName = if \(\$Migration015DiagnosticOnly\)[\s\S]*?\{ 'breakdish_super_admin_profile_test' \}/);
  assert.match(harness, /\$profileAuditExpectedMigrationNames = @\([\s\S]*?\$accountScenarioMigrationNames[\s\S]*?'017_verified_match_venues'[\s\S]*?'018_super_admin_player_profile_audit'/);
  assert.match(harness, /profileAuditRegisterMatches = \$applicationMigrationNames\.Count -ge \$profileAuditExpectedMigrationNames\.Count[\s\S]*?profileAuditExpectedMigrationNames\[\$migrationIndex\]/,
    "The Migration 018 profile-audit selector validates its bounded source prefix even when forward migrations exist.");
  assert.match(harness, /\$applicationMigrationArguments \+= '17'[\s\S]*?profileAuditMigrations001To017VerifiedBefore018/);
  assert.match(harness, /breakdish_app_migrations OWNER TO breakdish_profile_migration_test/,
    "the dedicated migration connection is prepared against the actual app migration ledger");
  assert.doesNotMatch(harness, /ALTER TABLE public\.pgmigrations OWNER TO breakdish_profile_migration_test/);
  assert.match(harness, /breakdish_profile_migration_test LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOINHERIT/);
  assert.match(harness, /CREATEROLE migration executor inside disposable database/);
  assert.match(harness, /migrate\.js[\s\S]*?'up', '1'[\s\S]*?Migration 018 under non-superuser CREATEROLE test executor/);
  assert.match(harness, /profileAuditMigrations001To018Verified/);
  assert.match(harness, /profileAuditLedger\.appliedMigrationCount -ne 18/);
  assert.match(harness, /@\('--test', 'super-admin-profile-audit\.integration\.test\.js'\)/,
    "only the fixed focused database scenario may be selected");
  assert.match(harness, /\$testCount -eq 1 -and \$passedCount -eq 1 -and \$failedCount -eq 0 -and \$skippedCount -eq 0 -and \$cancelledCount -eq 0/);
  assert.match(harness, /if \(-not \$success -or \$cleanupPending -or -not \$tempRemoved\) \{ exit 1 \}/);
  assert.match(scenario, /BREAKDISH_SUPER_ADMIN_PROFILE_AUDIT_ONLY === "1"/);
  assert.match(scenario, /breakdish_app_migrations/);
  assert.match(scenario, /search_path=pg_catalog, public, pg_temp/);
  assert.match(scenario, /profileMigrationRole/);

  const valid = { selector: "super-admin-profile-audit.integration.test.js", exitCode: 0, tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };
  const accepted = (result) => result.selector === valid.selector && result.exitCode === 0 && result.tests === 1 &&
    result.passed === 1 && result.failed === 0 && result.skipped === 0 && result.cancelled === 0;
  assert.equal(accepted(valid), true);
  for (const invalid of [
    { selector: "core-pilot.integration.test.js" }, { exitCode: 1 }, { tests: 0, passed: 0 },
    { tests: 2, passed: 2 }, { passed: 0, failed: 1 }, { skipped: 1 }, { cancelled: 1 }
  ]) assert.equal(accepted({ ...valid, ...invalid }), false);
});

test("failed disposable migration ledger diagnostics separate target identity from history validity", () => {
  assert.match(harness, /status = 'target-invalid'[\s\S]*?targetChecks = \$targetChecks/);
  assert.match(harness, /status = 'history-invalid'[\s\S]*?migrationHistoryValid = \[bool\]\$validNames; expectedMigrationHistoryMatches = \$expectedMigrationHistoryMatches/);
  assert.match(harness, /database = \[string\]\$state\.database -ceq \$DatabaseName/);
  assert.match(harness, /serverAddress = \[string\]\$state\.serverAddress -ceq '127\.0\.0\.1'/);
  assert.match(harness, /serverPort = \(\[int\]\$state\.serverPort -eq \$Port\)/);
  assert.match(harness, /currentRole = \[string\]\$state\.currentRole -ceq 'postgres'/);
  assert.match(harness, /dataDirectory = \[bool\]\$dataDirectoryMatches/);
  assert.match(harness, /migrationHistoryValid = \[bool\]\$validNames/);
  assert.doesNotMatch(harness.slice(
    harness.indexOf("function Get-DisposableApplicationMigrationHistorySummary"),
    harness.indexOf("function Invoke-ReleaseSafetyVerifier")
  ), /target-or-history-invalid/,
  "target and history failures must not be collapsed into one ambiguous status.");
});

test("local harness clears the shared complete libpq environment set before child processes", () => {
  const importIndex = harness.indexOf('Import-Module -Name (Join-Path $PSScriptRoot "local-postgres-identity.psm1") -Force');
  const listIndex = harness.indexOf("$localPostgresEnvironment = @(Get-LocalPostgresEnvironmentNames)");
  const changedIndex = harness.indexOf("$changedEnvironment = @(");
  const clearIndex = harness.indexOf("foreach ($name in $changedEnvironment) { Remove-Item");
  const firstProcessIndex = harness.indexOf("function Invoke-BoundedProcess");

  assert.ok(importIndex >= 0 && listIndex > importIndex);
  assert.ok(changedIndex > listIndex && clearIndex > changedIndex);
  assert.ok(firstProcessIndex > clearIndex, "environment is cleared before process helpers are defined or invoked");
  assert.match(harness.slice(changedIndex, clearIndex), /\+\s*\$localPostgresEnvironment/);
  assert.match(identityModule, /'PGHOSTADDR'/);
  assert.match(identityModule, /'PGOPTIONS'/);
  assert.match(identityModule, /'PGSSLNEGOTIATION'/,
    "node-postgres direct SSL negotiation must not leak into the disposable harness child");
  assert.match(identityModule, /'PGSERVICEFILE'/);
  assert.match(harness, /foreach \(\$name in \$localPostgresEnvironment\) \{ Remove-Item "Env:\$name"/);
});

test("release post-013 fixture applies exactly migrations 001 through 013", () => {
  assert.match(harness,
    /Label = "post-013 release tool database"; Url = \$post013Url; Count = "13"/);
  assert.match(harness,
    /Label = "pre-013 release tool database"; Url = \$pre013Url; Count = "12"/);
  assert.match(harness,
    /Label = "read-only verifier database"; Url = \$verifyUrl; Count = "12"/);
  assert.match(harness,
    /if \(-not \$ReleaseToolsOnly -and -not \$RestoreHelperOnly -and -not \$Migration015DiagnosticOnly\) \{\s*\$stage = "application-schema"/);
});

test("failed operation exit codes are preserved separately from the pg_ctl stopped-status code", () => {
  assert.match(harness, /\$failureProcessExitCode = \$null/);
  assert.match(harness, /\$cleanupStatusInitialExitCode = \$null/);
  assert.match(harness, /\$cleanupStatusRecheckExitCode = \$null/);
  assert.match(harness, /\$failureProcessExitCode = \$processExitCode/);
  assert.match(harness, /processExitCode = if \(\$success\) \{ \$null \} else \{ \$failureProcessExitCode \}/);
  assert.match(harness, /cleanupStatusRecheckExitCode = \$cleanupStatusRecheckExitCode/);
  const stoppedStatusBlock = harness.slice(
    harness.indexOf('-Label "cleanup status recheck"'),
    harness.indexOf('Write-Host "[BREAK DISH local test] Disposable PostgreSQL is stopped (pg_ctl status code 3)."',
      harness.indexOf('-Label "cleanup status recheck"'))
  );
  assert.match(stoppedStatusBlock, /\$cleanupStatusRecheckExitCode = \[int\]\$statusResult\.ExitCode/);
  assert.match(stoppedStatusBlock, /ExitCode -eq 3/,
    "pg_ctl status code 3 is kept as cleanup evidence, not reported as the failed verification command.");
});

test("harness migration URLs are built for the named loopback disposable databases", () => {
  assert.doesNotMatch(harness, /\$[A-Za-z_][A-Za-z0-9_]*\?/,
    "PowerShell variables adjacent to URL query markers are explicitly delimited");
  assert.match(harness, /\$\{apiDatabaseName\}\?sslmode=verify-full&sslrootcert=/);
  assert.match(harness, /\$\{apiDatabaseName\}\?sslmode=disable/);
  assert.match(harness, /\$\{verifyIncompleteDatabase\}\?sslmode=disable/);
  assert.match(harness, /\$\{verifyMissingViewDatabase\}\?sslmode=disable/);
  assert.match(harness, /\$\{restoreFixtureDatabase\}\?sslmode=disable/);
  for (const databaseName of [
    "breakdish_pre013_test",
    "breakdish_post013_test",
    "breakdish_verify_test"
  ]) {
    assert.ok(harness.includes(`127.0.0.1:$port/${databaseName}?sslmode=disable`), databaseName);
  }
  assert.match(harness, /\$apiDatabaseName = if \(\$Migration015DiagnosticOnly\) \{ 'breakdish_migration015_diag_test' \} elseif \(\$StandingsPublicationOnly\) \{ 'breakdish_standings_publish_test' \} elseif \(\$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly\) \{ 'breakdish_super_admin_profile_browser_test' \} elseif \(\$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly\) \{ 'breakdish_account_journey_test' \} elseif \(\$CorePilotScenariosOnly\) \{ 'breakdish_core_pilot_test' \} elseif \(\$SuperAdminProfileAuditOnly\) \{ 'breakdish_super_admin_profile_test' \} else \{ 'breakdish_api_test' \}/);
  assert.match(harness, /\$apiUrl = if \(\$Migration015DiagnosticOnly -or \$StandingsPublicationOnly -or \$CorePilotScenariosOnly -or \$AccountJourneyOnly -or \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$profileAuditSchemaMode\)[\s\S]*?sslmode=verify-full&sslrootcert=\$caQuery[\s\S]*?else \{[\s\S]*?sslmode=disable/);
  assert.match(harness, /"DATABASE_URL", "TEST_DATABASE_URL"/);
  assert.match(harness, /Remove-Item Env:API_DATABASE_ROLE/);
});

test("temporary test directories require private ACL, owner marker and no-reparse cleanup checks", () => {
  assert.match(harness, /Import-Module -Name \(Join-Path \$PSScriptRoot "restore-orphan-cleanup-safety\.psm1"\) -Force/);
  assert.match(harness, /Set-PrivateLocalTestDirectoryAcl -Path \$testRoot/);
  assert.match(harness, /Test-BreakDishNoReparsePathComponents -Path \$tempBase/);
  assert.match(harness, /if \(\$testRootCreated -and \$markerMatches -and \$isDirectTempChild -and \$rootAcl\.Valid -and \$rootHasNoReparse\)/);
  assert.match(harness, /Test-BreakDishNoReparseTree -Path \$resolvedRoot/);
  assert.match(harness, /Get-BreakDishPrivateAclStatus -Path \$resolvedRoot/);
});

test("approved disposable harness paths use bounded waits and never force-terminate child processes", () => {
  const approvedPaths = [harness, backup, restore, restoreDiagnostics, processSafety];
  for (const source of approvedPaths) {
    assert.doesNotMatch(source, /(?:\$process|process)\.Kill\s*\(/i);
  }
  assert.doesNotMatch(harness, /['"]-m['"]\s*,\s*['"]immediate['"]/i);
  assert.match(harness, /"-m",\s*"fast"[\s\S]{0,120}"stop"/);
  assert.match(harness, /Wait-BreakDishProcessBounded/);
  assert.match(backup, /Wait-BreakDishProcessBounded/);
  assert.match(restore, /Wait-BreakDishProcessBounded/);
  assert.match(restoreDiagnostics, /Wait-BreakDishProcessBounded/);
  assert.match(processSafety, /standard-handle-restore-failed/);
  assert.doesNotMatch(processSafety, /\.Kill\s*\(/i);
  assert.doesNotMatch(harness, /DROP\s+DATABASE[^;]*\bWITH\s*\(\s*FORCE\s*\)/i);
  assert.doesNotMatch(restore, /DROP\s+DATABASE[^;]*\bWITH\s*\(\s*FORCE\s*\)/i);
  assert.doesNotMatch(harness, /pg_terminate_backend\s*\(/i);
  assert.doesNotMatch(restore, /pg_terminate_backend\s*\(/i);
});

test("child-process timeouts preserve identity evidence and defer owned-resource cleanup", () => {
  assert.match(lifecycle, /StartTimeUtcTicks/);
  assert.match(lifecycle, /WaitForExit\(\$TimeoutMilliseconds\)/);
  assert.match(harness, /Register-UnresolvedChildProcess -Snapshot/);
  assert.match(harness, /Get-UnresolvedChildProcessCount/);
  assert.match(harness, /-and \$unresolvedChildProcessCount -eq 0/);
  assert.match(harness, /-not \$cleanupPending\)\s*\{/);
  assert.match(backup, /processMayBeRunning/);
  assert.match(backup, /if \(\$script:preserveBackupDirectory\)/);
  assert.match(restore, /Register-UnresolvedLocalToolProcess/);
  assert.match(restore, /Get-UnresolvedLocalToolProcessCount/);
  assert.match(restore, /if \(\(Get-UnresolvedLocalToolProcessCount\) -gt 0\)/);
});

test("restore-helper verifies canonical TCP loopback identity before cleanup", () => {
  assert.equal((restore.match(/'host', host\(inet_server_addr\(\)\)/g) ?? []).length, 2);
  assert.doesNotMatch(restore, /'host',\s*inet_server_addr\(\)::text/);
  assert.match(restore, /New-LoopbackPsqlIdentityArguments -HostAddress \$hostAddress -Port \$port/);
  assert.match(restore, /\$env:PGHOSTADDR = \$hostAddress/);
  assert.match(restore, /\$identityValid -and \(Get-UnresolvedLocalToolProcessCount\) -eq 0/);
  assert.match(restore, /if \(-not \$serverStarted -and \$tempRootCreated -and \$tempRoot\)/);
  assert.match(restore, /if \(\$owned -and \$resolved\.StartsWith\(\$tempPrefix[\s\S]*?Test-BreakDishNoReparseTree/);
});

test("restore resource inspection is read-only and emits no paths, commands, or credential contents", () => {
  assert.match(resourceInspector, /databaseConnectionAttempted = \$false/);
  assert.match(resourceInspector, /mutationAttempted = \$false/);
  assert.match(resourceInspector, /Get-CimInstance -ClassName Win32_Process/);
  assert.match(resourceInspector, /processIdentityVerified/);
  assert.match(resourceInspector, /associationToSpecificFailedRun = 'not-proven-by-existing-summary'/);
  assert.doesNotMatch(resourceInspector, /\b(?:psql|pg_ctl|pg_restore|initdb|createdb)\.exe\b|\bRemove-Item\b|\bSet-Acl\b|\b(?:Start|Stop)-Process\b/);
  assert.doesNotMatch(resourceInspector, /Write-Output\s+\$commandLine|ConvertTo-Json\s+\$process|WriteAllText/);
  assert.match(resourceInspector, /credentialFiles = \$credentials/);
  assert.match(resourceInspector, /Get-ReadOnlyFileState -Path \(Join-Path \$directory\.FullName \$credentialName\)/);
});

test("restore resource inspection distinguishes independent helper markers and matches cleanup ACL rules", () => {
  const markerBranch = resourceInspector.slice(
    resourceInspector.indexOf("if ($MarkerMustMatchResourceId) {"),
    resourceInspector.indexOf("$credentials = [ordered]@{}")
  );
  assert.match(markerBranch, /Get-MarkerStatus[^\n]*-ExpectedValue \$guid/,
    "synthetic folders whose markers bind to the folder ID remain strict");
  assert.match(markerBranch, /Get-MarkerStatus[^\n]*Pattern '[^']+'\s*\}/,
    "restore-helper markers are format-checked without assuming their independent GUID equals the folder GUID");
  assert.doesNotMatch(markerBranch, /-ExpectedValue\s+\$\(if/,
    "do not bind a null conditional result as an empty string expected marker");
  assert.match(resourceInspector, /if \(\$PSBoundParameters\.ContainsKey\('ExpectedValue'\)\)/);
  assert.match(resourceInspector, /invalid-expected-value/);

  const restoreCreation = restore.slice(
    restore.indexOf("$tempRoot = Join-Path $tempBase ('breakdish-restore-verify-"),
    restore.indexOf("$dataDir = Join-Path $tempRoot 'data'")
  );
  assert.match(restoreCreation, /\[Guid\]::NewGuid\(\)\.ToString\('N'\)/);
  assert.match(restoreCreation, /WriteAllText\(\(Join-Path \$tempRoot '\.breakdish-restore-owner'\), \$marker/);
  assert.match(restoreCreation, /Set-PrivateDirectoryAcl \$tempRoot/);

  assert.match(resourceInspector, /Get-BreakDishPrivateAclStatus -Path \$directory\.FullName -CurrentUserSid \$currentSid -RequireProtected/,
    "temporary root DACL must remain protected");
  assert.match(resourceInspector, /Get-BreakDishPrivateAclStatus -Path \$markerPath -CurrentUserSid \$currentSid\s*$/m,
    "marker ACL uses the private owner/System allow-list, matching the cleanup verifier");
  assert.match(cleanup, /Get-BreakDishPrivateAclStatus -Path \$markerPath -CurrentUserSid \$CurrentSid\)\.Valid/);
});

test("restore resource inspection reports safe PID-file read failure categories without exception details", () => {
  assert.match(resourceInspector, /pidFileFailureKind = \$null/);
  assert.match(resourceInspector, /function Get-SafePidFileFailureKind/);
  assert.match(resourceInspector, /Get-SafePidFileFailureKind -Exception \$_\.Exception -Operation 'metadata'/);
  assert.match(resourceInspector, /Get-SafePidFileFailureKind -Exception \$_\.Exception -Operation 'read'/);
  assert.match(resourceInspector, /'UnauthorizedAccessException' \{ return 'access-denied' \}/);
  assert.match(resourceInspector, /'SecurityException' \{ return 'access-denied' \}/);
  assert.match(resourceInspector, /'IOException' \{ return "io-\$Operation-failed" \}/);
  assert.match(resourceInspector, /'FileNotFoundException' \{ return 'file-disappeared' \}/);
  assert.match(resourceInspector, /'DirectoryNotFoundException' \{ return 'parent-disappeared' \}/);
  assert.match(resourceInspector, /default \{ return "\$Operation-failed" \}/);
  assert.match(resourceInspector, /pidFileDataDirectoryMatches = \$false/);
  assert.match(resourceInspector, /processIdentityVerified = \$false/);
  assert.match(resourceInspector, /processQueryFailureKind = \$null/);
  assert.match(resourceInspector, /pid-not-running/);
  assert.match(resourceInspector, /pid-query-ambiguous/);
  assert.match(resourceInspector, /management-query-failed/);
  assert.match(resourceInspector, /pid-file-processing-failed/);
  assert.doesNotMatch(resourceInspector, /\$result\.pidFileFailureKind\s*=\s*\$_.Exception\.Message/);
  assert.doesNotMatch(resourceInspector, /Write-Output\s+\$_.Exception|Write-Output\s+\$PidFile/);
});

test("restore resource PID parsing never assigns to PowerShell's read-only PID variable", () => {
  const processEvidence = resourceInspector.slice(
    resourceInspector.indexOf("function Get-ProcessEvidence"),
    resourceInspector.indexOf("function Get-CandidateRows")
  );
  assert.match(processEvidence, /\$serverPidFromFile\s*=\s*0/);
  assert.match(processEvidence, /TryParse\(\$lines\[0\],\s*\[ref\]\$serverPidFromFile\)/);
  assert.match(processEvidence, /ProcessId=\{0\}.*\$serverPidFromFile/);
  assert.doesNotMatch(processEvidence, /\$pid\s*=/i,
    "$pid is the case-insensitive built-in $PID variable in PowerShell and cannot be assigned");
});

test("PowerShell 5.1 owns the inventory and PowerShell 7 verifies a fresh identity-bound snapshot", () => {
  assert.match(lifecycle, /QueryAvailable = \$false; ProcessCount = \$null; AllIdentityReadable = \$false/);
  assert.match(lifecycle, /function New-BreakDishPostgresProcessInventoryHandoff/);
  assert.match(lifecycle, /function Confirm-BreakDishPostgresProcessInventoryHandoff/);
  assert.match(lifecycle, /function Get-BreakDishCurrentPostgresProcessSnapshot/);
  assert.match(lifecycle, /ProcessId = \[int\]\$process\.Id\s+ProcessName = \[string\]\$process\.ProcessName\s+ProcessStartTimeUtcMilliseconds = \$startMilliseconds/);
  assert.match(lifecycle, /InventoryPowerShellVersion = '5\.1'/);
  assert.match(lifecycle, /ProcessStartTimeUtcMilliseconds/);
  assert.match(lifecycle, /process-set-changed/);
  assert.match(lifecycle, /process-start-time-changed/);
  assert.match(lifecycle, /FailureCheck = \$failureCheck/);
  assert.match(lifecycle, /function Invoke-BreakDishPostgresProcessInventoryHandoff/);
  assert.match(lifecycle, /function Invoke-BreakDishProcessInventoryOperation/);
  assert.match(lifecycle, /FailureCategory = 'handoff-invocation-failed'/);
  assert.match(lifecycle, /current-process-snapshot-capture/);
  assert.match(lifecycle, /FailureOperation = \$operation/);
  assert.match(lifecycle, /FailureExceptionKind = Get-BreakDishSafeProcessInventoryExceptionKind/);
  assert.match(lifecycle, /SnapshotAgeClass = \$snapshotAgeClass/);
  assert.match(lifecycle, /future-clock-skew/);
  assert.match(lifecycle, /within-window/);
  assert.match(lifecycle, /snapshot-required-fields/);
  assert.match(lifecycle, /snapshot-freshness-window/);
  assert.match(lifecycle, /current-process-name-present/);
  assert.match(lifecycle, /current-process-name-type/);
  assert.match(lifecycle, /current-process-name-matches-postgres/);
  assert.match(lifecycle, /MaximumAgeSeconds = 60/);

  const bootstrap = harness.slice(0, harness.indexOf('$ErrorActionPreference = "Stop"'));
  const childPreflight = harness.slice(
    harness.indexOf("$preflightCheck = 'existing-postgres-process-inventory'"),
    harness.indexOf('$preflightCheck = "postgres-version"')
  );
  assert.match(bootstrap, /if \(\$PSVersionTable\.PSVersion\.Major -ne 5 -or \$PSVersionTable\.PSVersion\.Minor -ne 1\)/);
  assert.match(bootstrap, /CodexSandboxOffline/);
  assert.match(bootstrap, /WindowsBuiltInRole\]::Administrator/);
  assert.match(bootstrap, /Get-BreakDishPostgresProcessInventory -ExpectedExecutable \$expectedPostgresExecutable/);
  assert.match(bootstrap, /New-BreakDishPostgresProcessInventoryHandoff/);
  assert.match(bootstrap, /-ProcessInventorySnapshotBase64',\s*\$snapshotBase64/);
  assert.match(childPreflight, /Invoke-BreakDishPostgresProcessInventoryHandoff/);
  assert.match(childPreflight, /Invoke-BreakDishProcessInventoryOperation/);
  assert.match(childPreflight, /wrapperPowerShellVersion = '5\.1'/);
  assert.match(childPreflight, /if \(-not \$handoffResult\.Verified\)/);
  assert.match(childPreflight, /existingPostgresProcessSnapshotFailureCheck = \$handoffResult\.FailureCheck/);
  assert.match(childPreflight, /existingPostgresProcessSnapshotFailureOperation = \$handoffResult\.FailureOperation/);
  assert.match(childPreflight, /existingPostgresProcessSnapshotErrorKind = \$handoffResult\.FailureExceptionKind/);
  assert.match(childPreflight, /existingPostgresProcessSnapshotAgeClass = \$handoffResult\.SnapshotAgeClass/);
  assert.match(bootstrap, /processInventoryBootstrapOperation = \$bootstrapOperation/);
  assert.match(bootstrap, /processInventoryBootstrapErrorKind = Get-BreakDishHarnessSafeExceptionKind/);
  assert.match(bootstrap, /windows-powershell-5-process-inventory-collection/);
  assert.match(bootstrap, /construct-owner-session-snapshot/);
  assert.match(bootstrap, /serialize-owner-session-snapshot/);
  assert.match(bootstrap, /encode-owner-session-snapshot/);
  assert.match(restoreDiagnostics, /Import-Module -Name \(Join-Path \$PSScriptRoot 'safe-process-lifecycle\.psm1'\) -ErrorAction Stop/);
  assert.doesNotMatch(restoreDiagnostics, /Import-Module -Name \(Join-Path \$PSScriptRoot 'safe-process-lifecycle\.psm1'\) -Force/);
  assert.match(processInventoryTest, /Import-Module -Name \(Join-Path \$PSScriptRoot 'safe-process-lifecycle\.psm1'\) -Force\s+Import-Module -Name \(Join-Path \$PSScriptRoot 'restore-helper-diagnostics\.psm1'\) -Force/);
  assert.match(processInventoryTest, /Get-Command -Name 'Invoke-BreakDishPostgresProcessInventoryHandoff'/);
  assert.match(harness,
    /if \(\$ReleaseToolsOnly -or \$RestoreHelperOnly -or\s*\(-not \$ProcessPreflightOnly -and -not \$ReleaseVerifierSummaryOnly\)\)\s*\{[\s\S]*?Import-Module -Name \$diagnosticsModule -Force[\s\S]*?\$preflightCheck = 'existing-postgres-process-inventory'/);
  assert.match(harness, /processInventorySnapshotFailureCheck = \$checks\.existingPostgresProcessSnapshotFailureCheck/);
  assert.match(harness, /processInventorySnapshotFailureOperation = \$checks\.existingPostgresProcessSnapshotFailureOperation/);
  assert.match(harness, /processInventorySnapshotErrorKind = \$checks\.existingPostgresProcessSnapshotErrorKind/);
  assert.match(harness, /processInventorySnapshotAgeClass = \$checks\.existingPostgresProcessSnapshotAgeClass/);
  assert.match(childPreflight, /if \(\$ProcessPreflightOnly\)/);
  assert.doesNotMatch(harness, /New-BreakDishCompatibilityInventoryCommand|Invoke-BreakDishCompatibilityProcess|parameter-binding-or-builder/);
  assert.doesNotMatch(lifecycle, /New-BreakDishCompatibilityInventoryCommand|Invoke-BreakDishCompatibilityProcess/);
  assert.doesNotMatch(bootstrap + childPreflight, /ProcessCount\s*-ne\s*0|ProcessCount\s*-gt\s*0/);
  assert.match(inventoryHelper, /\$PSVersionTable\.PSVersion\.Major -ne 5/);
  assert.doesNotMatch(inventoryHelper, /Write-Output\s+\$_.Exception|Write-Output\s+\$process\.CommandLine|Write-Output\s+\$process\.ExecutablePath/);
});

test("database-free process inventory regression covers freshness, process changes and sanitized capture failures", () => {
  assert.match(processInventoryTest, /fresh valid inventory/);
  assert.match(processInventoryTest, /expired snapshot classification/);
  assert.match(processInventoryTest, /future clock-skew classification/);
  assert.match(processInventoryTest, /changed process set rejection/);
  assert.match(processInventoryTest, /changed process start-time rejection/);
  assert.match(processInventoryTest, /capture exception diagnostics/);
  assert.match(processInventoryTest, /exception message redaction/);
  assert.match(processInventoryTest, /production dispatch wrapper success/);
  assert.match(processInventoryTest, /real dispatch failure classification/);
  assert.match(processInventoryTest, /dispatch exception message redaction/);
  assert.match(processInventoryTest, /missing command classification/);
  assert.match(processInventoryTest, /missing command name redaction/);
  assert.doesNotMatch(processInventoryTest, /initdb|pg_ctl|psql|postgres\.exe|migrate\.js/);
});
test("restore-helper result mapping reads child hashtables and distinguishes pre-launch failure", () => {
  assert.match(restoreDiagnostics, /if \(\$Object -is \[System\.Collections\.IDictionary\]\)/);
  assert.match(restoreDiagnostics, /return \$Object\[\$Name\]/);
  assert.match(restoreDiagnosticsTest, /successful child invocation maps hashtable result and preserves safe cleanup summary/);
  assert.match(restoreDiagnosticsTest, /pre-invocation child launch failure remains distinct after result mapping/);
  assert.match(restoreDiagnosticsTest, /launch failure remains distinct from a helper-reported failure/);
});
test("restore-helper harness refuses to create the backup root and removes only its marked private child", () => {
  const rootSetup = harness.slice(
    harness.indexOf('$productionBackupRoot = Join-Path $env:LOCALAPPDATA'),
    harness.indexOf("$failedCheck = 'restore-helper-archive-folder-reservation'")
  );
  assert.match(rootSetup, /if \(-not \(Test-Path -LiteralPath \$productionBackupRoot -PathType Container\)\)\s*\{\s*throw/);
  assert.doesNotMatch(rootSetup, /New-Item/);
  assert.match(rootSetup, /Test-BreakDishNoReparsePathComponents -Path \$productionBackupRoot/);
  assert.match(harness, /if \(\$restoreMarkerMatches -and \$isDirectSyntheticChild -and \$syntheticAcl\.Valid -and \$syntheticHasNoReparse\)/);
});

test("release-tool verification resets stale application-migration failure attribution", () => {
  const releaseStage = harness.slice(
    harness.indexOf('$stage = "release-tool-verification-tests"'),
    harness.indexOf('$stage = "local-backup-helper-test"')
  );
  assert.match(releaseStage, /\$failedCheck = 'release-tool-verification-tests'/);
  const operationSetter = harness.slice(
    harness.indexOf("function Set-CurrentHarnessOperation"),
    harness.indexOf('Import-Module -Name (Join-Path $PSScriptRoot "local-postgres-identity.psm1")')
  );
  assert.match(operationSetter, /\$script:failedCheck = "release-operation-\$operationKey"/);
  assert.match(operationSetter, /\$script:currentHarnessOperation = \$operationKey/);
  assert.match(operationSetter, /-and -not \$script:harnessFailureObserved/);
  assert.match(operationSetter, /\$script:lastReleaseToolOperation = \$operationKey/);
  assert.doesNotMatch(operationSetter, /\$operationKey\s*=\s*Set-CurrentHarnessOperation/);
  assert.match(harness, /\$script:harnessFailureObserved = \$true/);
  assert.match(harness, /lastReleaseToolOperation = if \(-not \$success -and \$stage -eq 'release-tool-verification-tests'\) \{ \$script:lastReleaseToolOperation \}/);
  assert.doesNotMatch(releaseStage, /application-migrations-up/);
});

test("release verifier rejection diagnostics identify the check without including raw process output", () => {
  const verifier = harness.slice(
    harness.indexOf("function Invoke-ReleaseSafetyVerifier"),
    harness.indexOf("\ntry {\n  if (($ReleaseVerifierSummaryOnly", harness.indexOf("function Invoke-ReleaseSafetyVerifier"))
  );
  assert.match(verifier, /release-verifier-invalid-json/);
  assert.match(verifier, /release-verifier-private-output-detected/);
  assert.match(verifier, /release-verifier-rejection-contract-failed/);
  assert.match(verifier, /operationKind = 'release-verifier'/);
  assert.match(verifier, /result = 'expected-rejection-contract-failed'/);
  assert.match(verifier, /failedCheckCount =/);
  assert.doesNotMatch(verifier, /\b(?:StandardOutput|StandardError)\s*=\s*\$result\.(?:StandardOutput|StandardError)/i,
    "Raw process output is not copied into any diagnostic field.");
  assert.doesNotMatch(verifier, /\bconnectionString\s*=\s*\$DatabaseUrl/i,
    "The verifier does not reconstruct or emit a connection string from its private target argument.");
});

test("full guarded migration path imports the pre-013 summary predicate before invoking it", () => {
  const modeSetupStart = harness.indexOf("if ($ReleaseToolsOnly -or $RestoreHelperOnly -or");
  const modeSetupEnd = harness.indexOf('Write-Host "[BREAK DISH local test] Preflight:', modeSetupStart);
  assert.ok(modeSetupStart >= 0 && modeSetupEnd > modeSetupStart, "test mode setup is present");
  const modeSetup = harness.slice(modeSetupStart, modeSetupEnd);
  assert.match(modeSetup, /if \(\$ReleaseToolsOnly -or \$RestoreHelperOnly -or\s*\(-not \$ProcessPreflightOnly -and -not \$ReleaseVerifierSummaryOnly\)\)/,
    "normal full mode loads verifier-summary helpers while isolated preflight-only modes do not");
  assert.match(modeSetup, /Import-Module -Name \$diagnosticsModule -Force/,
    "the exported summary predicate module is imported before database-backed verification");
  const readonlyVerifierCall = harness.indexOf(
    "$null = Invoke-ReleaseSafetyVerifier -ScriptName 'verify-db-readonly.mjs'",
    modeSetupEnd
  );
  assert.ok(readonlyVerifierCall > modeSetupEnd, "the full-mode read-only verifier call follows module setup");
  assert.match(restoreDiagnostics, /function Get-Pre013ReadonlyVerifierFailures/);
  assert.match(restoreDiagnostics, /Export-ModuleMember[^\r\n]*Get-Pre013ReadonlyVerifierFailures/);
  assert.match(restoreDiagnosticsTest, /Valid pre-013 schema summary was rejected/);
  assert.match(restoreDiagnosticsTest, /invalid verifier predicate rejected/);
});

test("local SQL fixture failures report only a safe operation label and exit code", () => {
  const localSql = harness.slice(
    harness.indexOf("function Invoke-LocalPostgresSql"),
    harness.indexOf("function Get-SafeApplicationMigrationDiagnostic")
  );
  assert.match(localSql, /release-fixture-sql-nonzero-exit/);
  assert.match(localSql, /operationKind = 'disposable-fixture-sql'/);
  assert.match(localSql, /processExitCode = \[int\]\$result\.ExitCode/);
  assert.doesNotMatch(localSql, /\$script:releaseToolDiagnostic[\s\S]{0,300}\$Sql|\$script:releaseToolDiagnostic[\s\S]{0,300}StandardError/);
});

test("restore cleanup requires one exact full GUID and never uses legacy short IDs", () => {
  assert.match(cleanup, /\[string\]\s*\$ResourceGuid/);
  assert.match(cleanup, /ConvertTo-BreakDishResourceGuid -ResourceGuid \$ResourceGuid/);
  assert.match(cleanupSafety, /function ConvertTo-BreakDishResourceGuid/);
  assert.match(cleanupContractTest, /canonical-hyphenated-guid-format/);
  assert.match(cleanup, /\$resourceGuidsToInspect\s*=\s*@\(\$ResourceGuid\)/);
  assert.match(cleanup, /Get-BreakDishExactRestoreResourceSelectionStatus/);
  assert.match(cleanup, /Test-BreakDishExactRestoreResourceGuidName/);
  assert.doesNotMatch(cleanup, /approvedResourceIds|\$ResourceId|resourceIdsToInspect/);
  assert.match(cleanupSafety, /Status = 'invalid-guid'/);
  assert.match(cleanupSafety, /Status = 'not-found'/);
  assert.match(cleanupSafety, /Status = 'ambiguous'/);
  assert.match(cleanupContractTest, /ambiguous-directory/);
  assert.match(cleanupContractTest, /partial-selection-rejected/);
});

test("restore cleanup fails closed on active or unobservable helper operations", () => {
  assert.match(cleanupSafety, /helper-process-query-unavailable/);
  assert.match(cleanupSafety, /helper-command-line-unreadable/);
  assert.match(cleanupSafety, /active-restore-helper-operation/);
  assert.match(cleanup, /NoActiveRestoreHelperOperation/);
  assert.match(cleanup, /postStopHelperActivity\.NoActiveOperation/);
  assert.match(cleanupContractTest, /active-restore-helper-blocks/);
  assert.match(cleanupContractTest, /unknown-process-query-fails-closed/);
  assert.match(cleanupContractTest, /unreadable-command-line-fails-closed/);
});

test("restore cleanup preserves repeat identity checks and removes only after verified graceful shutdown", () => {
  assert.match(cleanup, /Test-BreakDishIdentitySnapshotStable -Before \$report\._snapshot -After \$fresh\._snapshot/);
  assert.match(cleanup, /Test-BreakDishExactRestoreResourceGuidName -Name \(\[IO\.Path\]::GetFileName\(\$fresh\._root\)\)/);
  assert.match(cleanup, /Get-BreakDishPrivateAclStatus -Path \$fresh\._root[\s\S]*?Test-BreakDishNoReparseTree -Path \$fresh\._root/);
  assert.match(cleanup, /'-m','fast'[\s\S]*?'stop'/);
  assert.doesNotMatch(cleanup, /'-m'\s*,\s*'immediate'/);
  assert.match(cleanup, /Test-BreakDishShutdownEvidence/);
  assert.match(cleanupContractTest, /changed-data-directory-rejected/);
  assert.match(cleanupContractTest, /changed-activity-state-rejected/);
  assert.match(cleanupContractTest, /uncertain-stop-query-rejected/);
});

test("restore cleanup timeout never force-kills processes and dry-run cannot reach removal", () => {
  assert.doesNotMatch(cleanup, /\.Kill\s*\(/i);
  assert.match(cleanup, /TimedOut = \$true; ChildProcessMayRemain = \$true/);
  const executeGate = cleanup.indexOf("if ($Execute -and $report._eligible)");
  const approvalGate = cleanup.indexOf("$PSCmdlet.ShouldProcess($resourceGuid");
  const removeAt = cleanup.indexOf("Remove-Item -LiteralPath $fresh._root -Recurse -Force");
  assert.ok(executeGate >= 0 && approvalGate > executeGate && removeAt > approvalGate);
  assert.match(cleanupContractTest, /timeout-never-force-kills/);
  assert.match(cleanupContractTest, /removal-behind-execute-and-shouldprocess-gates/);
});

test("cleanup regression suite uses synthetic identities and does not start PostgreSQL or mutate resources", () => {
  assert.match(cleanupContractTest, /databaseConnectionUsed = \$false/);
  assert.match(cleanupContractTest, /processStarted = \$false/);
  assert.match(cleanupContractTest, /mutationPerformed = \$false/);
  assert.doesNotMatch(cleanupContractTest, /^\s*(?:Start-Process|Stop-Process|Remove-Item|pg_ctl\.exe|psql\.exe|DATABASE_URL)\b/im);
});
