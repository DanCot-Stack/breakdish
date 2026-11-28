import "dotenv/config";
import { lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { createPlatformRoleStore } from "./platform-role-store.js";
import { createConfiguredSuperAdminProfileDatabase } from "./super-admin-profile-database.js";
import { loadSuperAdminProfileBrowserModules } from "./super-admin-profile-browser-modules.mjs";
import { createSuperAdminProfileBrowserMailClient } from "./super-admin-profile-browser-mail.mjs";
import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";
import {
  SUPER_ADMIN_PROFILE_BROWSER_API_ROLE,
  SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
  SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE,
  isExpectedSuperAdminProfileBrowserPostgresVersion,
  isSafeSuperAdminProfileBrowserEnvironment,
  isValidProfileBrowserFixtureCommand
} from "./super-admin-profile-browser-safety.mjs";

const API_DIRECTORY = fileURLToPath(new URL("./", import.meta.url));
const EXPECTED_MIGRATION_COUNT = 18;
const IPC_SEND_TIMEOUT_MS = 5_000;
const SAFE_PROFILE_START_FAILURES = new Set([
  "super-admin-profile-target-verification-failed",
  "super-admin-profile-environment-invalid",
  "super-admin-profile-trust-files-invalid",
  "super-admin-profile-test-database-connection-failed",
  "super-admin-profile-test-database-authentication-failed",
  "super-admin-profile-test-database-permission-denied",
  "super-admin-profile-test-database-query-failed",
  "super-admin-profile-database-name-mismatch",
  "super-admin-profile-session-role-mismatch",
  "super-admin-profile-effective-role-mismatch",
  "super-admin-profile-server-address-mismatch",
  "super-admin-profile-server-version-mismatch",
  "super-admin-profile-tls-not-active",
  "super-admin-profile-migration-count-mismatch",
  "super-admin-profile-migration-ledger-mismatch",
  "super-admin-profile-runtime-role-permissions-mismatch",
  "super-admin-profile-db-configuration-invalid",
  "super-admin-profile-db-query-not-allowed",
  "super-admin-profile-db-tls-unverified",
  "super-admin-profile-db-connection-failed",
  "super-admin-profile-db-authentication-failed",
  "super-admin-profile-db-permission-denied",
  "super-admin-profile-db-session-role-mismatch",
  "super-admin-profile-db-effective-role-mismatch",
  "super-admin-profile-db-role-attributes-mismatch",
  "super-admin-profile-db-function-execute-missing",
  "super-admin-profile-db-function-owner-isolation-failed",
  "super-admin-profile-db-prohibited-direct-privilege",
  "super-admin-profile-db-function-authorization-denied",
  "super-admin-profile-db-query-failed",
  "super-admin-profile-db-verification-failed",
  "super-admin-profile-api-module-resolution-failed",
  "super-admin-profile-api-module-evaluation-failed",
  "super-admin-profile-api-module-export-mismatch"
]);
let runtimeDatabase;
let fixtureDatabase;
let profileDatabase;
let server;
let stopping = false;
let stopPromise;
let startupPromise;
let fixtureCommandInFlight = false;

function safeFile(path, { allowEmpty = false } = {}) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && (allowEmpty || stat.size > 0);
  } catch {
    return false;
  }
}

function pathIsMissing(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return error?.code === "ENOENT";
  }
}

function send(message) {
  if (typeof process.send !== "function" || !process.connected) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (success) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(success);
    };
    const timer = setTimeout(() => finish(false), IPC_SEND_TIMEOUT_MS);
    try {
      process.send(message, (error) => finish(!error));
    } catch {
      finish(false);
    }
  });
}

function syntheticEmail(value) {
  return typeof value === "string" && /^bd-test-[a-z0-9][a-z0-9.+-]{0,70}@example\.test$/iu.test(value);
}

async function verifyDisposableProfileTarget({ registrationOnly = false } = {}) {
  if (!isSafeSuperAdminProfileBrowserEnvironment(process.env, { registrationOnly }) ||
      !safeFile(process.env.BREAKDISH_EXPECTED_DB_CA_FILE) ||
      !safeFile(process.env.PGPASSFILE, { allowEmpty: true }) ||
      !pathIsMissing(process.env.DOTENV_CONFIG_PATH) ||
      lstatSync(process.env.PGPASSFILE).size !== 0) {
    const failure = new Error("The guarded profile environment was not verified.");
    failure.failureCategory = !isSafeSuperAdminProfileBrowserEnvironment(process.env)
      ? "super-admin-profile-environment-invalid"
      : "super-admin-profile-trust-files-invalid";
    throw failure;
  }

  try {
    fixtureDatabase = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
  } catch {
    const failure = new Error("The disposable test database connection could not be created.");
    failure.failureCategory = "super-admin-profile-test-database-connection-failed";
    throw failure;
  }
  let target;
  try {
    target = await fixtureDatabase.query(`
    SELECT current_database() AS database_name, session_user::text AS session_role,
      current_user::text AS effective_role, inet_server_addr()::text AS server_address,
      current_setting('server_version_num')::integer AS server_version,
      (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid()) AS tls_active,
      (SELECT count(*)::integer FROM public.breakdish_app_migrations) AS migration_count,
      (SELECT max(name) FROM public.breakdish_app_migrations) AS last_migration,
      (SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname=$1) AS runtime_can_login,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=$1) AS runtime_is_superuser,
      (SELECT rolcreaterole FROM pg_catalog.pg_roles WHERE rolname=$1) AS runtime_can_create_roles,
      (SELECT rolinherit FROM pg_catalog.pg_roles WHERE rolname=$1) AS runtime_inherits_roles,
      (SELECT count(*)::integer FROM pg_catalog.pg_auth_members WHERE member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=$1)) AS runtime_membership_count
    `, [SUPER_ADMIN_PROFILE_BROWSER_API_ROLE]);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "";
    const category = /^28/u.test(code) ? "super-admin-profile-test-database-authentication-failed"
      : code === "42501" ? "super-admin-profile-test-database-permission-denied"
        : /^08/u.test(code) || /^(?:ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/u.test(code)
          ? "super-admin-profile-test-database-connection-failed"
          : "super-admin-profile-test-database-query-failed";
    const failure = new Error("The disposable test database preflight query failed.");
    failure.failureCategory = category;
    throw failure;
  }
  const row = target.rows[0];
  const targetChecks = [
    [row?.database_name === SUPER_ADMIN_PROFILE_BROWSER_DATABASE, "super-admin-profile-database-name-mismatch"],
    [row?.session_role === "postgres", "super-admin-profile-session-role-mismatch"],
    [row?.effective_role === "postgres", "super-admin-profile-effective-role-mismatch"],
    [isExpectedLoopbackServerAddress(row?.server_address), "super-admin-profile-server-address-mismatch"],
    [isExpectedSuperAdminProfileBrowserPostgresVersion(row?.server_version), "super-admin-profile-server-version-mismatch"],
    [row?.tls_active === true, "super-admin-profile-tls-not-active"],
    [row?.migration_count === EXPECTED_MIGRATION_COUNT, "super-admin-profile-migration-count-mismatch"],
    [row?.last_migration === "018_super_admin_player_profile_audit", "super-admin-profile-migration-count-mismatch"],
    [row?.runtime_can_login === true && row?.runtime_is_superuser === false &&
      row?.runtime_can_create_roles === false && row?.runtime_inherits_roles === false &&
      row?.runtime_membership_count === 0, "super-admin-profile-runtime-role-permissions-mismatch"]
  ];
  const failedTargetCheck = targetChecks.find(([passed]) => !passed);
  if (failedTargetCheck) {
    const failure = new Error("A disposable profile database identity or permission check failed.");
    failure.failureCategory = failedTargetCheck[1];
    throw failure;
  }

  const migrations = (await readdir(new URL("./migrations/", import.meta.url)))
    .filter((name) => /^\d{3}_.+\.js$/u.test(name))
    .map((name) => name.slice(0, -3))
    .sort();
  const ledger = await fixtureDatabase.query("SELECT name FROM public.breakdish_app_migrations ORDER BY name");
  if (migrations.length !== EXPECTED_MIGRATION_COUNT || ledger.rows.length !== migrations.length ||
      ledger.rows.some((entry, index) => entry.name !== migrations[index])) {
    const failure = new Error("The disposable profile database migration ledger did not match the source register.");
    failure.failureCategory = "super-admin-profile-migration-ledger-mismatch";
    throw failure;
  }

  try {
    profileDatabase = createConfiguredSuperAdminProfileDatabase(process.env);
    await profileDatabase.verify();
  } catch (error) {
    const category = SAFE_PROFILE_START_FAILURES.has(error?.category)
      ? error.category
      : SAFE_PROFILE_START_FAILURES.has(error?.failureCategory)
        ? error.failureCategory
        : "super-admin-profile-db-verification-failed";
    const failure = new Error("The restricted profile database identity and permissions were not verified.");
    failure.failureCategory = category;
    throw failure;
  }
}

async function findVerifiedSyntheticAccount(email) {
  if (!syntheticEmail(email)) return null;
  const result = await fixtureDatabase.query(`
    SELECT account.id
      FROM public."user" AS account
      JOIN public.player_profiles AS profile ON profile.user_id=account.id
     WHERE account.email=$1 AND account."emailVerified"=true
     LIMIT 1
  `, [email]);
  return result.rows[0]?.id ?? null;
}

async function handleFixtureCommand(message) {
  if (!isValidProfileBrowserFixtureCommand(message) || fixtureCommandInFlight || stopping) {
    await send({ type: "fixture-result", requestId: message?.requestId, ok: false, category: "fixture-command-rejected" });
    return;
  }
  fixtureCommandInFlight = true;
  try {
    const accountId = await findVerifiedSyntheticAccount(message.email);
    if (!accountId) throw new Error("synthetic-account-unavailable");
    const roles = createPlatformRoleStore(fixtureDatabase);
    if (message.type === "fixture-bootstrap-super-admin") {
      await roles.bootstrapSuperAdmin(accountId, "Synthetic guarded browser acceptance fixture");
      await send({ type: "fixture-result", requestId: message.requestId, ok: true, category: "super-admin-fixture-created" });
      return;
    }
    if (message.type === "fixture-grant-platform-admin") {
      const actor = await fixtureDatabase.query(`
        SELECT account.id, account.email
          FROM public.platform_roles AS role
          JOIN public."user" AS account ON account.id=role.user_id
         WHERE role.role='super_admin'
      `);
      if (actor.rows.length !== 1 || !syntheticEmail(actor.rows[0].email)) throw new Error("synthetic-super-admin-required");
      await roles.grantPlatformAdmin(actor.rows[0].id, accountId, "Synthetic guarded browser acceptance fixture");
      await send({ type: "fixture-result", requestId: message.requestId, ok: true, category: "platform-admin-fixture-created" });
      return;
    }
    const audit = await fixtureDatabase.query(`
      SELECT count(*)::integer AS event_count,
        coalesce(bool_and(actor_user_id=(SELECT user_id FROM public.platform_roles WHERE role='super_admin')), true) AS actor_matches,
        coalesce(array_agg(DISTINCT field_name ORDER BY field_name) FILTER (WHERE field_name IS NOT NULL), ARRAY[]::text[]) AS changed_fields
        FROM public.super_admin_player_profile_events AS event
        LEFT JOIN LATERAL unnest(event.changed_fields) AS field_name ON true
       WHERE event.target_user_id=$1
    `, [accountId]);
    const summary = audit.rows[0];
    await send({ type: "fixture-result", requestId: message.requestId, ok: true, category: "profile-audit-summary",
      eventCount: summary.event_count, actorMatches: summary.actor_matches, changedFields: summary.changed_fields });
  } catch {
    await send({ type: "fixture-result", requestId: message.requestId, ok: false, category: "synthetic-fixture-operation-failed" });
  } finally {
    fixtureCommandInFlight = false;
  }
}

async function stop({ report = true } = {}) {
  if (stopPromise) return stopPromise;
  stopping = true;
  stopPromise = (async () => {
    // A shutdown can arrive while target verification or server startup is still
    // awaiting I/O. Let that bounded startup path settle before closing the
    // resources it may have just acquired.
    await startupPromise?.catch(() => {});
    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeIdleConnections?.();
      });
    }
    await profileDatabase?.end?.();
    await runtimeDatabase?.end?.();
    await fixtureDatabase?.end?.();
    if (report && !await send({ type: "stopped" })) process.exitCode = 1;
    if (process.connected) process.disconnect();
  })();
  return stopPromise;
}

process.on("message", (message) => {
  if (message?.type === "shutdown") {
    stop().catch(async () => {
      process.exitCode = 1;
      await send({ type: "failed", category: "graceful-shutdown-failed" });
      if (process.connected) process.disconnect();
    });
  } else if (message?.type?.startsWith("fixture-") && message.type !== "fixture-result") {
    void handleFixtureCommand(message);
  }
});

process.once("disconnect", () => { void stop({ report: false }).catch(() => { process.exitCode = 1; }); });

async function startProfileBrowserProcess() {
  if (typeof process.send !== "function") { process.exitCode = 1; return; }
  const registrationOnly = process.argv.includes("--registration-only");
  let failureCategory = "super-admin-profile-target-verification-failed";
  try {
    if (registrationOnly !== (process.env.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY === "1")) {
      throw Object.assign(new Error("The guarded registration mode marker is inconsistent."), {
        failureCategory: "super-admin-profile-environment-invalid"
      });
    }
    await verifyDisposableProfileTarget({ registrationOnly });
    if (stopping) return;
    failureCategory = "super-admin-profile-api-module-load-failed";
    const { createAuth, createProfileStore, start, auth: authModule } =
      await loadSuperAdminProfileBrowserModules();
    if (stopping) return;
    runtimeDatabase = authModule.database;
    const emailClient = createSuperAdminProfileBrowserMailClient(send, (category) =>
      send({ type: "diagnostic", category }));
    let authInstance;
    failureCategory = "super-admin-profile-api-listen-failed";
    server = await start({
      listenHost: "127.0.0.1",
      emailSender: { async sendContactEmail() {} },
      getAuthInstance: async () => authInstance,
      getProfileStore: async () => createProfileStore(runtimeDatabase),
      enableSuperAdminProfileBrowserAcceptance: !registrationOnly,
      enableGuardedRegistrationIntegration: registrationOnly
    });
    if (stopping) return;
    if (server.address().port !== 3001) throw new Error("unexpected-api-port");
    process.env.BETTER_AUTH_URL = "http://127.0.0.1:3001";
    failureCategory = "super-admin-profile-auth-initialization-failed";
    authInstance = createAuth({ env: process.env, database: runtimeDatabase, resendClient: emailClient });
    if (stopping) return;
    failureCategory = "super-admin-profile-ready-notification-failed";
    if (!await send({ type: "ready", processId: process.pid, endpoint: "http://127.0.0.1:3001" })) {
      throw new Error("ready-notification-failed");
    }
  } catch (error) {
    const reportedCategory = SAFE_PROFILE_START_FAILURES.has(error?.failureCategory)
      ? error.failureCategory
      : failureCategory;
    await send({ type: "failed", category: reportedCategory });
  }
}

if (typeof process.send === "function") startupPromise = startProfileBrowserProcess();
