import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";
import { validateGuardedResendEmailTestEnvironment } from "./guarded-resend-email-test.mjs";
import {
  accountBrowserAllowedOrigins,
  accountBrowserApiOrigin,
  getAccountBrowserServicePortConfig
} from "./account-browser-port-config.mjs";

const ACCOUNT_DATABASE_ALLOWLIST = new Set([
  "breakdish_account_journey_test",
  "breakdish_core_pilot_test",
  "breakdish_api_test"
]);

const MODULE_RESOLUTION_ERROR_CODES = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_INVALID_PACKAGE_CONFIG", "ERR_INVALID_MODULE_SPECIFIER",
  "ERR_UNSUPPORTED_RESOLVE_REQUEST", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "ERR_IMPORT_ATTRIBUTE_MISSING"
]);

const ACCOUNT_API_STARTUP_STAGES = new Set([
  "module-auth-factory", "module-profile-store", "module-server", "module-auth",
  "module-export-validation", "database-target-query", "api-listen",
  "auth-initialization", "ready-notification"
]);

const LOCAL_MAIL_ADAPTER_KEY = "breakdish-local-no-network-test-adapter";

export function buildAccountBrowserAuthOptions({
  env,
  database,
  resendClient,
  realResendEmailTest = false,
  guardedResendDatabaseIdentityVerified = false,
  onEmailDeliveryDiagnostic
}) {
  const localMailAdapterActive = !realResendEmailTest &&
    typeof resendClient?.emails?.send === "function";
  const authEnvironment = localMailAdapterActive
    ? { ...env, RESEND_API_KEY: LOCAL_MAIL_ADAPTER_KEY }
    : env;
  return {
    env: authEnvironment,
    database,
    resendClient: realResendEmailTest ? undefined : resendClient,
    guardedResendDatabaseIdentityVerified,
    ...(typeof onEmailDeliveryDiagnostic === "function" ? { onEmailDeliveryDiagnostic } : {})
  };
}

export function classifyAccountApiStartupFailure(stage, error) {
  if (!ACCOUNT_API_STARTUP_STAGES.has(stage)) return "api-worker-startup-failed";
  if (stage.startsWith("module-") && stage !== "module-export-validation") {
    return MODULE_RESOLUTION_ERROR_CODES.has(error?.code)
      ? "api-module-resolution-failed"
      : "api-module-evaluation-failed";
  }
  if (stage === "module-export-validation") return "api-module-export-mismatch";
  if (stage === "database-target-query") return "api-database-startup-query-failed";
  if (stage === "api-listen") return "api-server-listen-failed";
  if (stage === "auth-initialization") return "api-auth-initialization-failed";
  if (stage === "ready-notification") return "api-ready-notification-failed";
  return "api-worker-startup-failed";
}

export function isSafeAccountJourneyTarget(env) {
  try {
    const expectedDatabase = env.BREAKDISH_HARNESS_TEST_DATABASE_NAME;
    const browserAcceptance = env.BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE === "1";
    const browserPorts = browserAcceptance ? getAccountBrowserServicePortConfig(env) : null;
    const realResendEmailTest = env.BREAKDISH_RESEND_REAL_EMAIL_TEST === "1";
    if (!ACCOUNT_DATABASE_ALLOWLIST.has(expectedDatabase) ||
        (env.BREAKDISH_ACCOUNT_JOURNEY_ONLY === "1" && expectedDatabase !== "breakdish_account_journey_test") ||
        (browserAcceptance && expectedDatabase !== "breakdish_account_journey_test") ||
        (browserAcceptance && (!browserPorts || env.PORT !== String(browserPorts.apiPort) ||
          env.BETTER_AUTH_URL !== accountBrowserApiOrigin(browserPorts.apiPort) ||
          env.ALLOWED_ORIGINS !== accountBrowserAllowedOrigins(browserPorts.previewPort))) ||
        env.NODE_ENV !== "test" ||
        typeof env.DATABASE_URL !== "string" || env.DATABASE_URL !== env.TEST_DATABASE_URL) return false;

    if (realResendEmailTest && !validateGuardedResendEmailTestEnvironment(env, {
      databaseIdentityVerified: env.BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED === "1"
    }).valid) return false;
    if (!realResendEmailTest && env.BREAKDISH_RESEND_REAL_EMAIL_TEST != null) return false;

    const url = new URL(env.TEST_DATABASE_URL);
    const databaseTargetValid = url.protocol === "postgresql:" &&
      url.hostname === "127.0.0.1" &&
      Number.isInteger(Number(url.port)) && Number(url.port) > 0 && Number(url.port) <= 65535 &&
      decodeURIComponent(url.pathname.slice(1)) === expectedDatabase &&
      decodeURIComponent(url.username) === "postgres" &&
      url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" &&
      Boolean(url.searchParams.get("sslrootcert"));
    return databaseTargetValid && (!browserPorts?.isolated ||
      (env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT === url.port &&
        env.BREAKDISH_EXPECTED_DB_PORT === env.BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT));
  } catch {
    return false;
  }
}

function sendMessage(message) {
  if (!process.connected || typeof process.send !== "function") return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      process.send(message, (error) => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

let database;
let server;
let stopping = false;
let stopPromise;

async function stopAccountApiProcess({ report = true } = {}) {
  if (stopPromise) return stopPromise;
  stopping = true;
  stopPromise = (async () => {
    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        // Stop accepting new requests, close only idle keep-alive sockets, and
        // let in-flight authenticated browser requests finish before ending
        // the database pool. The parent controller enforces a bounded wait and
        // preserves the disposable database if this graceful close stalls.
        server.closeIdleConnections?.();
      });
    }
    await database?.end();
    if (report) await sendMessage({ type: "stopped" });
    if (process.connected) process.disconnect();
  })();
  return stopPromise;
}

process.on("message", (message) => {
  if (message?.type === "shutdown") {
    stopAccountApiProcess().catch(async () => {
      process.exitCode = 1;
      await sendMessage({ type: "failed", category: "graceful-shutdown-failed" });
      if (process.connected) process.disconnect();
    });
  }
});

process.once("disconnect", () => {
  stopAccountApiProcess({ report: false }).catch(() => {
    process.exitCode = 1;
  });
});

async function startAccountApiProcess() {
  if (typeof process.send !== "function") {
    process.exitCode = 1;
    return;
  }
  if (!isSafeAccountJourneyTarget(process.env)) {
    await sendMessage({ type: "failed", category: "unsafe-test-target" });
    process.exitCode = 1;
    process.disconnect();
    return;
  }

  let startupStage = "module-auth-factory";
  try {
    const authFactoryModule = await import("./auth-factory.js");
    startupStage = "module-profile-store";
    const profileStoreModule = await import("./profile-store.js");
    startupStage = "module-server";
    const serverModule = await import("./server.js");
    startupStage = "module-auth";
    const authModule = await import("./auth.js");
    startupStage = "module-export-validation";
    if (typeof authFactoryModule.createAuth !== "function" ||
        typeof profileStoreModule.createProfileStore !== "function" ||
        typeof serverModule.start !== "function" ||
        typeof authModule.database?.query !== "function" ||
        typeof authModule.database?.end !== "function") {
      const error = new Error("Guarded API worker module contract did not match.");
      error.code = "BREAKDISH_MODULE_EXPORT_MISMATCH";
      throw error;
    }
    const { createAuth } = authFactoryModule;
    const { createProfileStore } = profileStoreModule;
    const { start } = serverModule;
    database = authModule.database;
    const realResendEmailTest = process.env.BREAKDISH_RESEND_REAL_EMAIL_TEST === "1";
    let guardedResendDatabaseIdentityVerified = false;
    startupStage = "database-target-query";
    if (realResendEmailTest) {
      const identity = await database.query(`
        SELECT current_database()::text AS database_name,
          session_user::text AS session_role,
          current_user::text AS effective_role,
          inet_server_addr()::text AS server_address,
          inet_server_port()::integer AS server_port,
          current_setting('server_version_num')::integer AS server_version_num,
          (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid()) AS tls_active
      `);
      const row = identity.rows[0];
      const expectedPort = Number(process.env.BREAKDISH_EXPECTED_DB_PORT);
      guardedResendDatabaseIdentityVerified = row?.database_name === "breakdish_account_journey_test" &&
        row?.session_role === "postgres" && row?.effective_role === "postgres" &&
        isExpectedLoopbackServerAddress(row?.server_address) && row?.server_port === expectedPort &&
        Number.isInteger(row?.server_version_num) && row.server_version_num >= 160000 &&
        row.server_version_num < 170000 && row?.tls_active === true &&
        process.connected === true && validateGuardedResendEmailTestEnvironment(process.env, {
          databaseIdentityVerified: true
        }).valid;
      if (!guardedResendDatabaseIdentityVerified) {
        await sendMessage({ type: "failed", category: "resend-real-email-database-identity-failed" });
        process.exitCode = 1;
        await stopAccountApiProcess({ report: false }).catch(() => {});
        if (process.connected) process.disconnect();
        return;
      }
    } else {
      await database.query("SELECT 1 AS account_process_target_check");
    }

    const authEmailClient = {
      emails: {
        async send(message) {
          await sendMessage({
            type: "test-email",
            to: message.to[0],
            subject: message.subject,
            text: message.text
          });
          return { data: { id: "account-process-test-email" }, error: null };
        }
      }
    };
    let authInstance;
    const browserAcceptance = process.env.BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE === "1";
    const browserPorts = browserAcceptance ? getAccountBrowserServicePortConfig(process.env) : null;
    startupStage = "api-listen";
    server = await start({
      listenHost: "127.0.0.1",
      // Real-email acceptance disables the contact route entirely. Only the
      // Better Auth sender is available, and it enforces one recipient.
      emailSender: realResendEmailTest ? null : { async sendContactEmail() {} },
      getAuthInstance: async () => authInstance,
      getProfileStore: async () => createProfileStore(database)
    });
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    process.env.BETTER_AUTH_URL = browserAcceptance ? accountBrowserApiOrigin(browserPorts.apiPort) : endpoint;
    if (browserAcceptance && server.address().port !== browserPorts.apiPort) {
      throw new Error("Browser acceptance API port is not the verified fixed port.");
    }
    startupStage = "auth-initialization";
    authInstance = createAuth(buildAccountBrowserAuthOptions({
      env: process.env,
      database,
      resendClient: realResendEmailTest ? undefined : authEmailClient,
      guardedResendDatabaseIdentityVerified,
      onEmailDeliveryDiagnostic: realResendEmailTest
        ? (diagnostic) => sendMessage({ type: "email-diagnostic", ...diagnostic })
        : undefined
    }));
    if (realResendEmailTest) {
      // The Resend SDK and callback capture the validated configuration they
      // need. Keep provider credentials and owner-only settings out of the
      // worker's process environment after initialization.
      for (const name of [
        "RESEND_API_KEY", "CONTACT_FROM_EMAIL", "RESEND_TEST_RECIPIENT", "RESEND_TEST_RECIPIENT_CONFIRMATION", "RESEND_SENDER_DOMAIN",
        "BREAKDISH_RESEND_REAL_EMAIL_TEST", "BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED",
        "BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED", "BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED",
        "BREAKDISH_RESEND_RECIPIENT_AUTHORIZED", "BREAKDISH_RESEND_TEST_KEY_CONFIRMED"
      ]) delete process.env[name];
    }
    startupStage = "ready-notification";
    if (!await sendMessage({ type: "ready", endpoint, processId: process.pid })) {
      throw new Error("Guarded API worker readiness could not be acknowledged.");
    }
  } catch (error) {
    const category = classifyAccountApiStartupFailure(startupStage, error);
    process.exitCode = 1;
    await sendMessage({ type: "failed", category, startupStage });
    await stopAccountApiProcess({ report: false }).catch(() => {});
    if (process.connected) process.disconnect();
  }
}

if (typeof process.send === "function") startAccountApiProcess();
