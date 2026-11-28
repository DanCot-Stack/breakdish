import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const project = new URL("../", import.meta.url);
const [harness, controller, worker, moduleLoader, safety, server, ui, preview, dashboardHtml, playersHtml] = await Promise.all([
  readFile(new URL("tools/test-migration-runner-local.ps1", project), "utf8"),
  readFile(new URL("tools/local-account-browser-acceptance.mjs", project), "utf8"),
  readFile(new URL("api/super-admin-profile-browser-server.mjs", project), "utf8"),
  readFile(new URL("api/super-admin-profile-browser-modules.mjs", project), "utf8"),
  readFile(new URL("api/super-admin-profile-browser-safety.mjs", project), "utf8"),
  readFile(new URL("api/server.js", project), "utf8"),
  readFile(new URL("super-admin.js", project), "utf8"),
  readFile(new URL("tools/website-preview-server.mjs", project), "utf8"),
  readFile(new URL("super-admin.html", project), "utf8"),
  readFile(new URL("super-admin-players.html", project), "utf8")
]);

test("Super Admin browser mode selects one isolated database and exact ordered migrations 001-018", () => {
  assert.match(harness, /\[switch\] \$SuperAdminProfileBrowserAcceptanceOnly/);
  assert.match(harness, /\[bool\]\$SuperAdminProfileAuditOnly, \[bool\]\$SuperAdminProfileBrowserAcceptanceOnly/);
  assert.match(harness, /\$profileAuditSchemaMode = \$SuperAdminProfileAuditOnly -or \$SuperAdminProfileBrowserAcceptanceOnly/);
  assert.match(harness, /breakdish_super_admin_profile_browser_test/);
  assert.match(harness, /@\(\$profileAuditExpectedMigrationNames\)/);
  assert.match(harness, /applicationMigrationArguments \+= '17'/);
  assert.match(harness, /profileAuditMigrations001To018Verified/);
  assert.match(harness, /Test-BreakDishDisposablePostgresDatabase[\s\S]*?immediately before browser acceptance/);
  assert.match(harness, /Get-DisposableApplicationMigrationHistorySummary[\s\S]*?immediately before browser acceptance/);
});

test("profile editor browser child uses a restricted runtime role and a private controller-only fixture channel", () => {
  assert.match(harness, /CREATE ROLE breakdish_api_runtime_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT/);
  assert.match(harness, /breakdish_api_runtime_test@127\.0\.0\.1/);
  assert.match(harness, /breakdish_super_admin_profile_test@127\.0\.0\.1/);
  assert.match(controller, /--super-admin-profile-editor/);
  assert.match(controller, /S <bd-test-super-admin-1@example\.test>/);
  assert.match(controller, /P <bd-test-platform-admin-1@example\.test>/);
  assert.match(controller, /A <bd-test-target-1@example\.test>/);
  assert.match(controller, /sendIpc\(child, \{ type, email, requestId \}, "api-ipc-unavailable"\)/);
  assert.doesNotMatch(controller, /child\.send\(\{ type, email, requestId \}\)/);
  assert.match(worker, /process\.on\("message"/);
  assert.match(worker, /process\.send\(message, \(error\) => finish\(!error\)\)/);
  assert.match(worker, /IPC_SEND_TIMEOUT_MS = 5_000/);
  assert.match(worker, /super-admin-profile-api-module-load-failed/);
  assert.match(worker, /super-admin-profile-api-listen-failed/);
  assert.match(worker, /super-admin-profile-auth-initialization-failed/);
  assert.match(worker, /await startupPromise\?\.catch\(\(\) => \{\}\)/);
  assert.match(worker, /if \(stopping\) return/);
  assert.match(worker, /isValidProfileBrowserFixtureCommand/);
  assert.match(worker, /isExpectedSuperAdminProfileBrowserPostgresVersion\(row\?\.server_version\)/);
  assert.match(worker, /@example\\\.test/);
  assert.doesNotMatch(worker, /app\.post\([^\n]*(?:fixture|bootstrap)/i);
  assert.match(worker, /SELECT count\(\*\)::integer AS event_count/);
  assert.match(worker, /changed_fields/);
  assert.match(worker, /actorMatches/);
});

test("guarded profile-browser API role receives only the Better Auth table permissions needed by its runtime", () => {
  const grants = harness.slice(harness.indexOf("$betterAuthRoleGrants = @'"), harness.indexOf("'@", harness.indexOf("$betterAuthRoleGrants = @'")));
  assert.match(harness, /if \(\$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly\) \{\s*\$stage = if \(\$SuperAdminRegistrationIntegrationOnly\)/);
  assert.match(grants, /GRANT SELECT, INSERT, UPDATE ON TABLE public\."user" TO breakdish_api_runtime_test/);
  assert.match(grants, /GRANT SELECT, INSERT, UPDATE ON TABLE public\.account TO breakdish_api_runtime_test/);
  assert.match(grants, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.session, public\.verification, public\."rateLimit" TO breakdish_api_runtime_test/);
  for (const relation of ["public.session", "public.verification", 'public."rateLimit"']) {
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      assert.ok(grants.includes(`has_table_privilege('breakdish_api_runtime_test', '${relation}', '${privilege}')`),
        `the guarded Better Auth role contract must verify ${privilege} on ${relation}`);
    }
  }
  assert.match(grants, /has_table_privilege\('breakdish_api_runtime_test', 'public\.player_profiles', 'UPDATE'\)/);
  assert.match(grants, /has_table_privilege\('breakdish_api_runtime_test', 'public\.player_profiles', 'DELETE'\)/);
  assert.match(grants, /has_table_privilege\('breakdish_api_runtime_test', 'public\.super_admin_player_profile_events', 'INSERT'\)/);
  assert.match(grants, /has_table_privilege\('breakdish_api_runtime_test', 'public\."user"', 'DELETE'\)/);
  assert.doesNotMatch(grants, /GRANT\s+ALL|GRANT\s+[^;]*DELETE[^;]*public\."user"|GRANT\s+[^;]*DELETE[^;]*public\.account/i);
  assert.match(server, /profileEditingEnabled = SUPER_ADMIN_PLAYER_PROFILE_EDITS_ENABLED \|\| guardedProfileBrowserAcceptanceEnabled/);
});

test("guarded signup diagnostics cross API-worker IPC through an allowlist to the owner console", () => {
  assert.match(server, /process\.send\(\{ type: "diagnostic", category \}, \(\) => \{\}\)/);
  assert.match(controller, /GUARDED_REGISTRATION_DIAGNOSTICS = new Set\(\[/);
  for (const category of [
    "guarded-registration-database-permission-denied",
    "guarded-registration-database-connection-failed",
    "guarded-registration-database-authentication-failed",
    "guarded-registration-database-query-failed",
    "guarded-registration-api-error",
    "guarded-registration-api-5xx"
  ]) assert.ok(controller.includes(category), `the controller must allowlist ${category}`);
  assert.match(controller, /message\?\.type === "diagnostic" && GUARDED_REGISTRATION_DIAGNOSTICS\.has\(message\.category\)/);
  assert.match(controller, /Guarded registration failed on a database permission check/);
});

test("profile target preflight verifies adapter identity and grants without invoking the protected profile reader", () => {
  assert.match(worker, /profileDatabase = createConfiguredSuperAdminProfileDatabase\(process\.env\);\s*await profileDatabase\.verify\(\);/);
  assert.doesNotMatch(worker, /__guarded_browser_preflight_actor__|__guarded_browser_preflight_target__/);
  assert.match(worker, /super-admin-profile-db-session-role-mismatch/);
  assert.match(worker, /super-admin-profile-db-effective-role-mismatch/);
  assert.match(worker, /super-admin-profile-db-function-execute-missing/);
  assert.match(worker, /super-admin-profile-db-function-owner-isolation-failed/);
  assert.match(worker, /super-admin-profile-db-prohibited-direct-privilege/);
});

test("guarded API imports use sanitized resolution, evaluation and export diagnostics", () => {
  assert.match(worker, /loadSuperAdminProfileBrowserModules\(\)/);
  assert.match(moduleLoader, /super-admin-profile-api-module-resolution-failed/);
  assert.match(moduleLoader, /super-admin-profile-api-module-evaluation-failed/);
  assert.match(moduleLoader, /super-admin-profile-api-module-export-mismatch/);
  assert.match(controller, /super-admin-profile-api-module-resolution-failed/);
  assert.match(controller, /super-admin-profile-api-module-evaluation-failed/);
  assert.match(controller, /super-admin-profile-api-module-export-mismatch/);
  assert.doesNotMatch(moduleLoader, /error\.message|error\.stack|specifier\s*\}/);
});

test("worker startup failure remains distinct from a successful graceful stop", () => {
  const startup = worker.match(/async function startProfileBrowserProcess\(\) \{([\s\S]*?)\n\}\n\nif \(typeof process\.send/u)?.[1] ?? "";
  assert.match(startup, /catch \(error\)[\s\S]*?await send\(\{ type: "failed", category: reportedCategory \}\)/);
  const startupFailureHandler = startup.match(/catch \(error\) \{([\s\S]*?)\n  \}/u)?.[1] ?? "";
  assert.doesNotMatch(startupFailureHandler, /process\.exitCode\s*=\s*1/,
    "an acknowledged shutdown after a reported startup failure must not be mislabeled as failed cleanup");
  assert.match(worker, /if \(report && !await send\(\{ type: "stopped" \}\)\) process\.exitCode = 1/,
    "actual shutdown acknowledgement failure remains a nonzero exit");
});

test("both edit gates fail closed outside this exact guarded test process", () => {
  assert.match(server, /enableSuperAdminProfileBrowserAcceptance = false/);
  assert.match(server, /enableSuperAdminProfileBrowserAcceptance === true/);
  assert.match(server, /BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE !== "1"/);
  assert.match(server, /typeof process\.send !== "function"/);
  assert.match(worker, /await verifyDisposableProfileTarget\(\{ registrationOnly \}\)[\s\S]*?enableSuperAdminProfileBrowserAcceptance: !registrationOnly/);
  assert.match(worker, /registrationOnly !== \(process\.env\.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY === "1"\)/);
  assert.match(server, /registrationOnlyMarker == null &&\s*enableSuperAdminProfileBrowserAcceptance === true/);
  assert.match(server, /registrationOnlyMarker === "1" &&\s*enableGuardedRegistrationIntegration === true/);
  assert.match(worker, /enableGuardedRegistrationIntegration: registrationOnly/);
  assert.match(ui, /dataset\.breakdishProfileEditorMode ===[\s\S]*?guarded-disposable-super-admin-test/);
  assert.match(preview, /guardedSuperAdminProfileBrowser && request\.url\?\.split\("\?", 1\)\[0\] === "\/super-admin-players\.html"/);
  assert.match(preview, /data-breakdish-profile-editor-mode="guarded-disposable-super-admin-test"/);
  assert.doesNotMatch(dashboardHtml, /data-breakdish-profile-editor-mode/);
  assert.doesNotMatch(playersHtml, /data-breakdish-profile-editor-mode/,
    "the served source remains disabled; only the guarded preview response gets the marker");
  assert.doesNotMatch(ui, /window\.location\.search|localStorage|sessionStorage/,
    "URL parameters and browser storage cannot activate the editor UI");
});

test("the API independently requires guarded process context and a database-backed Super Admin session", () => {
  assert.match(server, /const SUPER_ADMIN_PLAYER_PROFILE_EDITS_ENABLED = false/);
  assert.match(server, /guardedProfileBrowserAcceptanceEnabled = registrationOnlyMarker == null &&\s*enableSuperAdminProfileBrowserAcceptance === true &&\s*isGuardedSuperAdminProfileBrowserProcess\(\)/);
  assert.match(server, /if \(guardedSignupEnabled\)\s*\{\s*app\.post\("\/api\/auth\/sign-up\/email", createSuperAdminProfileBrowserSignupGuard\(\)\);\s*\}/);
  assert.match(server, /const requireSuperAdminSession = async[\s\S]*?getPlatformRoleStore\(\)\)\.requireSuperAdmin\(session\.user\.id\)/);
  for (const route of ["get", "patch"]) {
    const pattern = new RegExp(`app\\.${route}\\("/api/platform/super-admin/players/:playerId/profile"[\\s\\S]*?requireSuperAdminSession\\(req, res\\)[\\s\\S]*?if \\(!profileEditingEnabled\\)`);
    assert.match(server, pattern, `${route.toUpperCase()} checks server authorization before the activation gate`);
  }
});

test("session controller has bounded graceful shutdown and cleanup preserves resources when identity is uncertain", () => {
  assert.match(controller, /ACCOUNT_BROWSER_AUTO_SHUTDOWN_MS = 50 \* 60 \* 1000/);
  assert.match(harness, /-TimeoutSeconds 3540/);
  assert.match(harness, /-ApiWorkerPath[\s\S]*super-admin-profile-browser-server\.mjs/);
  assert.ok(harness.includes("-ExpectedPorts $(if ($SuperAdminRegistrationIntegrationOnly) { @([int]3001) } else { @([int]$script:accountBrowserApiPort, [int]$script:accountBrowserPreviewPort, [int]$script:accountBrowserMailPort) })"),
    "Shutdown checks use the exact run-selected ports; browser sessions verify all three dynamic listeners while registration-only verifies its API port.");
  assert.match(harness, /\$browserAcceptanceMode = \$AccountBrowserAcceptanceOnly -or \$SinglesScoreboardVisualReviewOnly -or \$SuperAdminProfileBrowserAcceptanceOnly -or \$SuperAdminRegistrationIntegrationOnly/,
    "Every interactive browser selector is recognized by the cleanup guard.");
  assert.match(harness, /if \(\$browserAcceptanceMode -and \$testRoot -and \$testRootCreated\) \{[\s\S]*?Get-AccountBrowserShutdownVerification/,
    "Application-process shutdown verification runs only for the current harness-created browser session.");
  const shutdownIdentityStart = harness.indexOf("$databaseTargetVerifiedForShutdown = $true");
  const shutdownIdentityEnd = harness.indexOf("if (-not $databaseTargetVerifiedForShutdown)", shutdownIdentityStart);
  assert.ok(shutdownIdentityStart >= 0 && shutdownIdentityEnd > shutdownIdentityStart);
  assert.match(harness.slice(shutdownIdentityStart, shutdownIdentityEnd), /Test-BreakDishDisposablePostgresDatabase[\s\S]*?requestedDatabaseExists -eq \$true/,
    "Browser cleanup independently rechecks the exact disposable database before PostgreSQL shutdown.");
  assert.match(harness.slice(shutdownIdentityEnd, shutdownIdentityEnd + 420), /Disposable PostgreSQL identity was not reverified immediately before shutdown[\s\S]*?skipping pg_ctl stop/,
    "The exact disposable identity is rechecked before a stop; uncertain targets preserve resources.");
  assert.match(harness, /Disposable PostgreSQL identity was not reverified immediately before shutdown[\s\S]*?skipping pg_ctl stop/);
  assert.match(harness, /applicationServicesStoppedForCleanup = \[bool\]\$script:accountBrowserShutdownVerification\.verified/);
  assert.match(harness, /if \(\$dataDirectory[\s\S]{0,180}\$unresolvedChildProcessCount -eq 0 -and \$applicationServicesStoppedForCleanup\)/);
  assert.doesNotMatch(controller + harness, /Process\.Kill\s*\(|taskkill\s*\/f|pg_ctl[^\n]*immediate/i);
});

test("PowerShell selection is mutually exclusive and the owner command remains opt-in", () => {
  assert.match(harness, /\[bool\]\$SuperAdminProfileBrowserAcceptanceOnly/);
  assert.match(harness, /if \(\$selectedModeCount -gt 1\)/);
  assert.match(harness, /Choose one local test mode at a time/);
  assert.match(harness, /if \(\$SuperAdminProfileBrowserAcceptanceOnly\) \{ \$childArguments \+= '-SuperAdminProfileBrowserAcceptanceOnly' \}/);
  assert.match(harness, /if \(\$SuperAdminProfileBrowserAcceptanceOnly\) \{ \$controllerArguments \+= '--super-admin-profile-editor' \}/);
  assert.match(safety, /BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE !== "1"/);
  assert.match(safety, /sslmode\"\) === \"verify-full\"/);
});
