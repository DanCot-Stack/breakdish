import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  classifyAccountApiStartupFailure,
  buildAccountBrowserAuthOptions,
  isSafeAccountJourneyTarget
} from "./core-pilot-account-server.mjs";
import { createAuth } from "./auth-factory.js";

const validAccountTarget = {
  NODE_ENV: "test",
  BREAKDISH_ACCOUNT_JOURNEY_ONLY: "1",
  BREAKDISH_HARNESS_TEST_DATABASE_NAME: "breakdish_account_journey_test",
  DATABASE_URL: "postgresql://postgres@127.0.0.1:55432/breakdish_account_journey_test?sslmode=verify-full&sslrootcert=C%3A%5Cprivate-test%5Cca.pem",
  TEST_DATABASE_URL: "postgresql://postgres@127.0.0.1:55432/breakdish_account_journey_test?sslmode=verify-full&sslrootcert=C%3A%5Cprivate-test%5Cca.pem"
};

test("account API worker accepts only the exact allowlisted loopback TLS target", () => {
  assert.equal(isSafeAccountJourneyTarget(validAccountTarget), true);

  for (const override of [
    { BREAKDISH_HARNESS_TEST_DATABASE_NAME: "breakdish_core_pilot_test" },
    { TEST_DATABASE_URL: validAccountTarget.TEST_DATABASE_URL.replace("127.0.0.1", "remote.example") },
    { TEST_DATABASE_URL: validAccountTarget.TEST_DATABASE_URL.replace("breakdish_account_journey_test", "breakdish_api_test") },
    { TEST_DATABASE_URL: validAccountTarget.TEST_DATABASE_URL.replace("sslmode=verify-full", "sslmode=require") },
    { TEST_DATABASE_URL: validAccountTarget.TEST_DATABASE_URL.replace("&sslrootcert=C%3A%5Cprivate-test%5Cca.pem", "") },
    { TEST_DATABASE_URL: validAccountTarget.TEST_DATABASE_URL.replace("postgres@", "postgres:secret@") },
    { DATABASE_URL: `${validAccountTarget.DATABASE_URL}?conflict=1` },
    { NODE_ENV: "production" }
  ]) {
    assert.equal(isSafeAccountJourneyTarget({ ...validAccountTarget, ...override }), false);
  }
});

test("account API startup diagnostics classify fixed stages without exposing exception details", () => {
  const privateDetail = "postgresql://private-user:private-password@private-host/private-db";
  const cases = [
    ["module-auth-factory", Object.assign(new Error(privateDetail), { code: "ERR_MODULE_NOT_FOUND" }), "api-module-resolution-failed"],
    ["module-server", Object.assign(new Error(privateDetail), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }), "api-module-resolution-failed"],
    ["module-auth", Object.assign(new Error(privateDetail), { code: "BREAKDISH_PRIVATE_FAILURE" }), "api-module-evaluation-failed"],
    ["module-export-validation", Object.assign(new Error(privateDetail), { code: "BREAKDISH_MODULE_EXPORT_MISMATCH" }), "api-module-export-mismatch"],
    ["database-target-query", new Error(privateDetail), "api-database-startup-query-failed"],
    ["api-listen", new Error(privateDetail), "api-server-listen-failed"],
    ["auth-initialization", new Error(privateDetail), "api-auth-initialization-failed"],
    ["ready-notification", new Error(privateDetail), "api-ready-notification-failed"],
    ["untrusted-stage", new Error(privateDetail), "api-worker-startup-failed"]
  ];

  for (const [stage, error, expected] of cases) {
    const category = classifyAccountApiStartupFailure(stage, error);
    assert.equal(category, expected);
    assert.doesNotMatch(category, /private-user|private-password|private-host|private-db/u);
  }
});

test("guarded browser auth pairs its local-only sentinel with the in-memory mail adapter", () => {
  const env = {
    NODE_ENV: "test",
    RESEND_API_KEY: "",
    CONTACT_FROM_EMAIL: "noreply@break-dish.test",
    BETTER_AUTH_SECRET: "x".repeat(40)
  };
  const mailAdapter = { emails: { async send() { return { data: { id: "synthetic" }, error: null }; } } };
  const options = buildAccountBrowserAuthOptions({ env, database: {}, resendClient: mailAdapter });
  assert.equal(env.RESEND_API_KEY, "", "the eager auth.js module import receives no provider-like key");
  assert.equal(options.env.RESEND_API_KEY, "breakdish-local-no-network-test-adapter");
  assert.equal(options.resendClient, mailAdapter);
  assert.equal(options.env.CONTACT_FROM_EMAIL, "noreply@break-dish.test");

  const noAdapter = buildAccountBrowserAuthOptions({ env, database: {} });
  assert.equal(noAdapter.env, env);
  assert.equal(noAdapter.resendClient, undefined);
});

test("the worker auth instance still requires verification and delivers only through its injected local adapter", async () => {
  const delivered = [];
  const env = {
    NODE_ENV: "test",
    RESEND_API_KEY: "",
    CONTACT_FROM_EMAIL: "noreply@break-dish.test",
    BETTER_AUTH_SECRET: "x".repeat(40),
    BETTER_AUTH_URL: "http://127.0.0.1:62101",
    ALLOWED_ORIGINS: "http://localhost:62102,http://127.0.0.1:62102"
  };
  const mailAdapter = { emails: { async send(message) {
    delivered.push(message);
    return { data: { id: "synthetic-local-message" }, error: null };
  } } };
  const eagerModuleAuth = createAuth({ env, database: {} });
  await eagerModuleAuth.$context.catch(() => null);
  assert.equal(eagerModuleAuth.options.emailAndPassword.requireEmailVerification, false,
    "the eager auth.js import can evaluate without provider credentials before the mailbox client exists");
  const auth = createAuth(buildAccountBrowserAuthOptions({ env, database: {}, resendClient: mailAdapter }));
  await auth.$context.catch(() => null);
  assert.equal(auth.options.emailAndPassword.requireEmailVerification, true);
  await auth.options.emailVerification.sendVerificationEmail({
    user: { email: "player@example.test" },
    url: "http://127.0.0.1:62101/api/auth/verify-email?token=synthetic-token"
  });
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0].to, ["player@example.test"]);
  assert.match(delivered[0].text, /synthetic-token/u);
});

test("account API worker emits only fixed startup category and stage fields", () => {
  const source = readFileSync(new URL("./core-pilot-account-server.mjs", import.meta.url), "utf8");
  assert.match(source, /type: "failed", category, startupStage/u);
  assert.match(source, /MODULE_RESOLUTION_ERROR_CODES/u);
  assert.match(source, /startupStage = "database-target-query"[\s\S]*?await database\.query\("SELECT 1 AS account_process_target_check"\)/u);
  assert.match(source, /startupStage = "api-listen"[\s\S]*?server = await start\(/u);
  assert.match(source, /startupStage = "auth-initialization"[\s\S]*?authInstance = createAuth\(/u);
  assert.match(source, /startupStage = "ready-notification"[\s\S]*?type: "ready"/u);
  assert.doesNotMatch(source, /type: "failed"[^\n]*(?:error\.message|error\.stack|process\.env)/u);
});

test("browser acceptance API worker accepts only the selected bounded mailbox port", () => {
  const isolatedPorts = { apiPort: 62101, previewPort: 62102, mailboxPort: 62103, databasePort: 62104 };
  const databaseUrl = new URL(validAccountTarget.TEST_DATABASE_URL);
  databaseUrl.port = String(isolatedPorts.databasePort);
  const browserTarget = {
    ...validAccountTarget,
    DATABASE_URL: databaseUrl.href,
    TEST_DATABASE_URL: databaseUrl.href,
    BREAKDISH_ACCOUNT_JOURNEY_ONLY: "0",
    BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_ACCOUNT_BROWSER_PORT_ISOLATION: "1",
    BREAKDISH_ACCOUNT_BROWSER_API_PORT: String(isolatedPorts.apiPort),
    BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT: String(isolatedPorts.previewPort),
    BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT: String(isolatedPorts.mailboxPort),
    BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT: String(isolatedPorts.databasePort),
    BREAKDISH_EXPECTED_DB_PORT: String(isolatedPorts.databasePort),
    PORT: String(isolatedPorts.apiPort),
    BETTER_AUTH_URL: `http://127.0.0.1:${isolatedPorts.apiPort}`,
    ALLOWED_ORIGINS: `http://localhost:${isolatedPorts.previewPort},http://127.0.0.1:${isolatedPorts.previewPort}`,
    RESEND_API_KEY: "breakdish-local-no-network-test-adapter",
    CONTACT_FROM_EMAIL: "noreply@break-dish.test"
  };
  assert.equal(isSafeAccountJourneyTarget(browserTarget), true);
  for (const port of [undefined, "5501x", "5501", "3001", "0"]) {
    const candidate = { ...browserTarget };
    if (port === undefined) delete candidate.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT;
    else candidate.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT = port;
    assert.equal(isSafeAccountJourneyTarget(candidate), false);
  }
});

test("account API worker accepts only the exact isolated service ports and disposable database port", () => {
  const databasePort = "62104";
  const databaseUrl = new URL(validAccountTarget.TEST_DATABASE_URL);
  databaseUrl.port = databasePort;
  const target = {
    ...validAccountTarget,
    BREAKDISH_ACCOUNT_JOURNEY_ONLY: "0",
    BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_ACCOUNT_BROWSER_PORT_ISOLATION: "1",
    BREAKDISH_ACCOUNT_BROWSER_API_PORT: "62101",
    BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT: "62102",
    BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT: "62103",
    BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT: databasePort,
    BREAKDISH_HARNESS_TEST_DATABASE_NAME: "breakdish_account_journey_test",
    PORT: "62101",
    BETTER_AUTH_URL: "http://127.0.0.1:62101",
    ALLOWED_ORIGINS: "http://localhost:62102,http://127.0.0.1:62102",
    DATABASE_URL: databaseUrl.href,
    TEST_DATABASE_URL: databaseUrl.href,
    BREAKDISH_EXPECTED_DB_PORT: databasePort
  };
  assert.equal(isSafeAccountJourneyTarget(target), true);
  for (const override of [
    { BREAKDISH_ACCOUNT_BROWSER_API_PORT: "3001", PORT: "3001", BETTER_AUTH_URL: "http://127.0.0.1:3001" },
    { BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT: "5500", ALLOWED_ORIGINS: "http://localhost:5500,http://127.0.0.1:5500" },
    { BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT: "5501" },
    { BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT: "50479", BREAKDISH_EXPECTED_DB_PORT: "50479" },
    { BREAKDISH_EXPECTED_DB_PORT: "62105" },
    { ALLOWED_ORIGINS: "http://localhost:62102,http://127.0.0.1:62002" }
  ]) {
    assert.equal(isSafeAccountJourneyTarget({ ...target, ...override }), false);
  }
});

test("Resend test worker source verifies the live local database before API start and disables contact email", () => {
  const source = readFileSync(new URL("./core-pilot-account-server.mjs", import.meta.url), "utf8");
  const targetQuery = source.indexOf("const identity = await database.query(");
  const apiStart = source.indexOf("server = await start({", targetQuery);
  const authConstruction = source.indexOf("authInstance = createAuth(buildAccountBrowserAuthOptions({", apiStart);
  assert.ok(targetQuery >= 0 && apiStart > targetQuery && authConstruction > apiStart);
  assert.match(source, /current_database\(\)::text AS database_name/u);
  assert.match(source, /session_user::text AS session_role/u);
  assert.match(source, /inet_server_addr\(\)::text AS server_address/u);
  assert.match(source, /pg_stat_ssl[\s\S]*?AS tls_active/u);
  assert.match(source, /row\?\.database_name === "breakdish_account_journey_test"/u);
  assert.match(source, /row\?\.tls_active === true/u);
  assert.match(source, /emailSender: realResendEmailTest \? null/u,
    "the contact form must have no sender in real Resend mode");
  assert.match(source, /onEmailDeliveryDiagnostic: realResendEmailTest[\s\S]*?type: "email-diagnostic"/u);
});

test("account worker rejects an unverified target before importing PostgreSQL or starting the API", async () => {
  const workerPath = fileURLToPath(new URL("./core-pilot-account-server.mjs", import.meta.url));
  const child = spawn(process.execPath, [workerPath], {
    env: {
      NODE_ENV: "test",
      BREAKDISH_ACCOUNT_JOURNEY_ONLY: "1",
      BREAKDISH_HARNESS_TEST_DATABASE_NAME: "breakdish_account_journey_test"
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true
  });
  let failureMessage = null;
  child.on("message", (message) => {
    if (message?.type === "failed") failureMessage = message;
  });

  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The unsafe-target worker did not exit.")), 10_000);
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error("The database-free worker regression could not start its child process."));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  assert.deepEqual(failureMessage, { type: "failed", category: "unsafe-test-target" });
  assert.equal(exit.code, 1);
  assert.equal(exit.signal, null);
});
