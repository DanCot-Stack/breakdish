import "dotenv/config";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { findBetterAuthSessionCookie } from "./core-pilot-session-cookie.mjs";
import { createPlatformRoleStore } from "./platform-role-store.js";
import { createSuperAdminReadStore } from "./super-admin-read-store.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim() || null;
const expectedDatabaseName = process.env.BREAKDISH_HARNESS_TEST_DATABASE_NAME || null;
const accountJourneyOnly = process.env.BREAKDISH_ACCOUNT_JOURNEY_ONLY === "1";
const canRun = Boolean(testDatabaseUrl && expectedDatabaseName);
let endpoint = null;
let serverInstance = null;
let database = null;
let restrictedReadDatabase = null;
let authInstance = null;
let startServer = null;
let createProfileStore = null;
const authEmailOutbox = [];
let authEmailSequence = 0;
let scenarioOrdinal = 0;
const INITIAL_PASSWORD = "core-pilot-local-password-2026";
const RESET_PASSWORD = "core-pilot-reset-password-2026";
const VERIFICATION_SUBJECT = "Verify your BREAK DISH account";
const RESET_SUBJECT = "Reset your BREAK DISH password";
const LOCAL_TEST_EMAIL_ADAPTER_KEY = "breakdish-local-no-network-test-adapter";

// The guarded account scenario receives test email locally. This adapter has
// no network client and never uses a real email provider or credential.
const testResendClient = {
  emails: {
    async send(message) {
      authEmailOutbox.push({
        to: message.to[0],
        subject: message.subject,
        text: message.text
      });
      authEmailSequence += 1;
      return { data: { id: `core-pilot-email-${authEmailSequence}` }, error: null };
    }
  }
};

function safeDisposableUrl(value) {
  try {
    const url = new URL(value);
    const databaseName = decodeURIComponent(url.pathname.slice(1));
    const processRestartRequired = process.env.BREAKDISH_ACCOUNT_PROCESS_RESTART === "1";
    const strictTls = url.searchParams.get("sslmode") === "verify-full" && Boolean(url.searchParams.get("sslrootcert"));
    const existingFullHarnessTlsMode = !processRestartRequired && expectedDatabaseName === "breakdish_api_test"
      && url.searchParams.get("sslmode") === "disable";
    return ["localhost", "127.0.0.1", "::1"].includes(url.hostname)
      && ["breakdish_account_journey_test", "breakdish_core_pilot_test", "breakdish_api_test"].includes(expectedDatabaseName)
      && databaseName === expectedDatabaseName
      && decodeURIComponent(url.username) === "postgres"
      && url.password === ""
      && (strictTls || existingFullHarnessTlsMode);
  } catch {
    return false;
  }
}

function scenarioSkip(ordinal) {
  if (!canRun) return "Run only with a harness-provided, exact disposable test target.";
  if (accountJourneyOnly && ordinal !== 1) return "Omitted by the fixed account-only guarded selector.";
  return false;
}

function buildAccountWorkerEnvironment() {
  const childEnv = {};
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) {
    if (process.env[name]) childEnv[name] = process.env[name];
  }
  childEnv.DATABASE_URL = testDatabaseUrl;
  childEnv.TEST_DATABASE_URL = testDatabaseUrl;
  childEnv.BREAKDISH_HARNESS_TEST_DATABASE_NAME = expectedDatabaseName;
  childEnv.BREAKDISH_ACCOUNT_JOURNEY_ONLY = accountJourneyOnly ? "1" : "0";
  childEnv.NODE_ENV = "test";
  childEnv.PORT = "0";
  childEnv.BETTER_AUTH_URL = "http://127.0.0.1:3001";
  childEnv.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET;
  childEnv.ALLOWED_ORIGINS = "http://localhost:5500";
  // auth.js eagerly creates a legacy auth instance before the worker injects
  // its in-memory email client. Keep provider-shaped credentials out of that
  // import; the active test auth receives the local adapter sentinel later.
  childEnv.RESEND_API_KEY = "";
  childEnv.CONTACT_FROM_EMAIL = "noreply@break-dish.test";
  for (const name of ["DOTENV_CONFIG_PATH", "NODE_EXTRA_CA_CERTS", "PGPASSFILE"]) {
    if (process.env[name]) childEnv[name] = process.env[name];
  }
  return childEnv;
}

async function startAccountApiProcess() {
  const workerPath = fileURLToPath(new URL("./core-pilot-account-server.mjs", import.meta.url));
  const worker = spawn(process.execPath, [workerPath], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: buildAccountWorkerEnvironment(),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true
  });
  const queued = [];
  const waiters = [];
  let exitDetails = null;
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  worker.on("message", (message) => {
    if (message?.type === "test-email" && typeof message.to === "string" &&
        typeof message.subject === "string" && typeof message.text === "string") {
      authEmailOutbox.push({ to: message.to, subject: message.subject, text: message.text });
      return;
    }
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
    if (waiterIndex >= 0) waiters.splice(waiterIndex, 1)[0].resolve(message);
    else queued.push(message);
  });
  worker.on("error", () => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error("The isolated account API process could not start."));
  });
  worker.once("exit", (code, signal) => {
    exitDetails = { code, signal };
    resolveExit(exitDetails);
    for (const waiter of waiters.splice(0)) waiter.reject(new Error("The isolated account API process exited before completing its action."));
  });

  const waitForMessage = (predicate, timeoutMs = 15000) => {
    const queuedIndex = queued.findIndex(predicate);
    if (queuedIndex >= 0) return Promise.resolve(queued.splice(queuedIndex, 1)[0]);
    if (exitDetails) return Promise.reject(new Error("The isolated account API process exited before completing its action."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.resolve === finish);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error("The isolated account API process did not respond in time."));
      }, timeoutMs);
      const finish = (message) => {
        clearTimeout(timer);
        resolve(message);
      };
      waiters.push({ predicate, resolve: finish, reject });
    });
  };

  const controller = { worker, waitForMessage, exited };
  try {
    const ready = await waitForMessage((message) => message?.type === "ready" || message?.type === "failed");
    if (ready.type !== "ready" || !Number.isInteger(ready.processId) || ready.processId !== worker.pid ||
        typeof ready.endpoint !== "string" || new URL(ready.endpoint).hostname !== "127.0.0.1") {
      await stopAccountApiProcess(controller).catch(() => {});
      throw new Error("The isolated account API process failed its safe startup contract.");
    }
    controller.endpoint = ready.endpoint;
    controller.processId = ready.processId;
    return controller;
  } catch (error) {
    if (worker.connected && !exitDetails) await stopAccountApiProcess(controller).catch(() => {});
    throw error;
  }
}

async function stopAccountApiProcess(controller) {
  if (!controller || controller.worker.exitCode !== null) return controller?.exited;
  const stoppedPromise = controller.waitForMessage((message) => message?.type === "stopped" || message?.type === "failed");
  controller.worker.send({ type: "shutdown" });
  const stopped = await stoppedPromise;
  assert.equal(stopped.type, "stopped", "The isolated API process must acknowledge graceful shutdown.");
  const exit = await controller.exited;
  assert.equal(exit.code, 0, "The API worker process must exit successfully after graceful shutdown.");
  assert.equal(exit.signal, null, "The API worker must not be terminated by a signal.");
}

function scenarioIp() {
  scenarioOrdinal += 1;
  return `198.51.100.${scenarioOrdinal}`;
}

function request(path, { cookie = "", method = "GET", body, headers: additionalHeaders = {}, ip = scenarioIp(), redirect = "follow" } = {}) {
  const headers = { origin: "http://localhost:5500", "x-forwarded-for": ip };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  Object.assign(headers, additionalHeaders);
  return fetch(`${endpoint}${path}`, {
    method,
    redirect,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function jsonRequest(path, options = {}) {
  return request(path, options);
}

function sessionCookieHeader(response) {
  const session = findBetterAuthSessionCookie(response);
  assert.ok(session, "Better Auth must establish a local session for the registered player.");
  return session;
}

function sessionCookie(response) {
  return sessionCookieHeader(response).split(";", 1)[0];
}

function hasSessionCookie(response) {
  return Boolean(findBetterAuthSessionCookie(response));
}

function takeTestEmail(recipient, subject) {
  for (let index = authEmailOutbox.length - 1; index >= 0; index -= 1) {
    const message = authEmailOutbox[index];
    if (message.to === recipient && message.subject === subject) {
      authEmailOutbox.splice(index, 1);
      return message;
    }
  }
  assert.fail("The isolated test email adapter did not capture the expected message.");
}

function localEmailUrl(message) {
  const match = /https?:\/\/[^\s]+/u.exec(message.text);
  assert.ok(match, "The isolated test message should contain its action link.");
  const url = new URL(match[0]);
  assert.equal(url.origin, new URL(endpoint).origin,
    "The test action link must point to the isolated local API.");
  return url;
}

async function createPendingPlayer(label) {
  const identity = randomUUID();
  const name = `${label} ${identity.slice(0, 8)}`;
  const email = `core-pilot-${identity}@example.test`;
  const response = await jsonRequest("/api/auth/sign-up/email", {
    method: "POST",
    ip: scenarioIp(),
    body: { name, email, password: INITIAL_PASSWORD }
  });
  assert.equal(response.status, 200, "The registration endpoint should return its neutral accepted response.");
  const result = await response.json();
  assert.equal(result.token, null, "Unverified registration must not create a signed-in session.");
  assert.equal(result.user.emailVerified, false);
  assert.equal(hasSessionCookie(response), false, "Unverified registration must not set a session cookie.");
  const verificationUrl = localEmailUrl(takeTestEmail(email, VERIFICATION_SUBJECT));
  return { name, email, identity, verificationUrl };
}

async function verifyPlayerEmail(player) {
  const response = await request(`${player.verificationUrl.pathname}${player.verificationUrl.search}`, {
    ip: scenarioIp(),
    redirect: "manual"
  });
  assert.equal(response.status, 302, "Email verification should redirect without following an external website link.");
  return response;
}

async function registerPlayer(label, { rememberMe = false } = {}) {
  const pending = await createPendingPlayer(label);
  const blockedLogin = await postJson("/api/auth/sign-in/email", "", {
    email: pending.email,
    password: INITIAL_PASSWORD,
    rememberMe
  });
  assert.equal(blockedLogin.status, 403,
    "An unverified account must not create an authenticated session.");

  await verifyPlayerEmail(pending);
  const verificationReplay = await verifyPlayerEmail(pending);
  assert.equal(verificationReplay.status, 302,
    "Replaying a valid verification link must remain an idempotent redirect and must not create a session.");
  assert.equal(hasSessionCookie(verificationReplay), false,
    "Email verification does not create an authenticated session on replay.");
  const login = await postJson("/api/auth/sign-in/email", "", {
    email: pending.email,
    password: INITIAL_PASSWORD,
    rememberMe
  });
  assert.equal(login.status, 200, "A verified player should be able to sign in.");
  if (rememberMe) {
    assert.match(sessionCookieHeader(login), /(?:^|;)\s*Max-Age=1209600(?:;|$)/i,
      "Remember Me should use the existing 14-day persistent session limit.");
  }
  const cookie = sessionCookie(login);
  const session = await jsonRequest("/api/me", { cookie, ip: scenarioIp() });
  assert.equal(session.status, 200, "The signed-in player should receive their own session.");
  const user = (await session.json()).user;
  assert.equal(user.emailVerified, true);
  assert.equal(user.email, pending.email);
  const profileResponse = await jsonRequest("/api/me/profile", { cookie, ip: scenarioIp() });
  assert.equal(profileResponse.status, 200, "The signed-in player should receive their private profile.");
  const profile = (await profileResponse.json()).profile;
  assert.equal(profile.userId, user.id);
  return { ...pending, cookie, user, profile };
}

async function postJson(path, cookie, body) {
  return jsonRequest(path, { method: "POST", cookie, body, ip: scenarioIp() });
}

async function putJson(path, cookie, body) {
  return jsonRequest(path, { method: "PUT", cookie, body, ip: scenarioIp() });
}

async function createOpenLeague(owner, name) {
  const response = await postJson("/api/leagues", owner.cookie, {
    name: `${name} ${randomUUID()}`,
    description: "Independent guarded core pilot scenario.",
    location: "Leeds",
    joinPolicy: "open"
  });
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).league;
}

async function createAndCompleteOneFrame(matchId, first, second) {
  const started = await postJson(`/api/matches/${matchId}/start`, first.cookie, {});
  assert.equal(started.status, 200, await started.clone().text());
  for (const [side, player] of [[1, first], [2, second]]) {
    const selection = await putJson(`/api/matches/${matchId}/frames/1/players`, first.cookie, {
      side,
      players: [player.user.id]
    });
    assert.equal(selection.status, 200, await selection.clone().text());
  }
  const score = await putJson(`/api/matches/${matchId}/frames/1/result`, first.cookie, {
    outcome: "played",
    winnerSide: 1
  });
  assert.equal(score.status, 200, await score.clone().text());
  assert.equal((await score.json()).match.status, "awaiting_confirmation");
  for (const [side, player] of [[1, first], [2, second]]) {
    const confirmation = await postJson(`/api/matches/${matchId}/confirm`, player.cookie, { side });
    assert.equal(confirmation.status, 200, await confirmation.clone().text());
  }
  const finalized = await postJson(`/api/matches/${matchId}/finalize`, first.cookie, {});
  assert.equal(finalized.status, 200, await finalized.clone().text());
  return (await finalized.json()).match;
}

before(async () => {
  if (!testDatabaseUrl) return;
  assert.equal(safeDisposableUrl(testDatabaseUrl), true,
    "Core pilot scenarios require the harness-supplied local TLS-verified *_test database.");
  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.BETTER_AUTH_URL = "http://localhost:3001";
  process.env.BETTER_AUTH_SECRET = "local-test-secret-that-is-never-used-outside-this-test-run";
  process.env.ALLOWED_ORIGINS = "http://localhost:5500,https://break-dish.com";
  process.env.NODE_ENV = "test";
  process.env.PORT = "0";
  // auth.js creates a module-level instance during the imports below. The
  // account-only worker and the active test auth receive the local sink later.
  process.env.RESEND_API_KEY = "";
  process.env.CONTACT_FROM_EMAIL = "noreply@break-dish.test";
  delete process.env.CONTACT_TO_EMAIL;
  const [authModule, { createAuth }, profileModule, serverModule] = await Promise.all([
    import("./auth.js"),
    import("./auth-factory.js"),
    import("./profile-store.js"),
    import("./server.js")
  ]);
  database = authModule.database;
  createProfileStore = profileModule.createProfileStore;
  startServer = serverModule.start;
  if (accountJourneyOnly) return;
  process.env.RESEND_API_KEY = LOCAL_TEST_EMAIL_ADAPTER_KEY;
  restrictedReadDatabase = new Pool({
    connectionString: testDatabaseUrl,
    options: "-c role=breakdish_api_runtime_test",
    max: 2,
    connectionTimeoutMillis: 5000
  });
  const runtimeIdentity = await restrictedReadDatabase.query("SELECT current_user AS role");
  assert.equal(runtimeIdentity.rows[0]?.role, "breakdish_api_runtime_test",
    "Super Admin reads must be exercised through the harness-created least-privilege API role.");
  serverInstance = await startServer({
    listenHost: "127.0.0.1",
    emailSender: { async sendContactEmail() {} },
    getAuthInstance: async () => authInstance,
    getProfileStore: async () => createProfileStore(database),
    getPlatformRoleStore: async () => createPlatformRoleStore(restrictedReadDatabase),
    getSuperAdminReadStore: async () => createSuperAdminReadStore(restrictedReadDatabase)
  });
  endpoint = `http://127.0.0.1:${serverInstance.address().port}`;
  process.env.BETTER_AUTH_URL = endpoint;
  authInstance = createAuth({
    env: process.env,
    database,
    resendClient: testResendClient
  });
});

after(async () => {
  try {
    const { shutDown } = await import("./server.js");
    await shutDown();
  } finally {
    await database?.end();
    await restrictedReadDatabase?.end();
    serverInstance = null;
    database = null;
    restrictedReadDatabase = null;
  }
});

test("core pilot 1/5: account registration, authentication and private profile", {
  skip: scenarioSkip(1)
}, async () => {
  const previousEndpoint = endpoint;
  let accountProcess = null;
  const processRestartRequired = process.env.BREAKDISH_ACCOUNT_PROCESS_RESTART === "1";
  try {
  if (processRestartRequired) {
    accountProcess = await startAccountApiProcess();
    endpoint = accountProcess.endpoint;
  }
  const player = await registerPlayer("Account pilot", { rememberMe: true });
  const otherPlayer = await registerPlayer("Account privacy");

  const outboxCountBeforeDuplicate = authEmailOutbox.length;
  const duplicate = await postJson("/api/auth/sign-up/email", "", {
    name: "Duplicate account probe",
    email: player.email,
    password: INITIAL_PASSWORD
  });
  assert.equal(duplicate.status, 200,
    "Duplicate registrations use Better Auth's neutral verification-required response.");
  assert.equal((await duplicate.json()).token, null);
  assert.equal(hasSessionCookie(duplicate), false);
  assert.equal(authEmailOutbox.length, outboxCountBeforeDuplicate,
    "The duplicate response must not issue another verification message.");
  const duplicateCount = await database.query(
    'SELECT count(*)::integer AS account_count FROM "user" WHERE lower(email)=lower($1)',
    [player.email]
  );
  assert.equal(duplicateCount.rows[0].account_count, 1,
    "A repeated registration must not create or replace a persistent account.");

  const changed = await jsonRequest("/api/me/profile", {
    method: "PUT",
    cookie: player.cookie,
    body: { displayName: player.name, location: "Leeds", biography: "Core pilot profile." }
  });
  assert.equal(changed.status, 200, await changed.clone().text());
  const profile = (await changed.json()).profile;
  assert.equal(profile.userId, player.user.id);
  assert.equal(profile.displayName, player.name);

  const otherProfileUpdate = await jsonRequest("/api/me/profile", {
    method: "PUT",
    cookie: otherPlayer.cookie,
    body: { displayName: otherPlayer.name, location: "York", biography: "Second private profile." }
  });
  assert.equal(otherProfileUpdate.status, 200, await otherProfileUpdate.clone().text());

  const crossAccountRead = await jsonRequest(`/api/me/profile?userId=${encodeURIComponent(otherPlayer.user.id)}`, {
    cookie: player.cookie,
    ip: scenarioIp()
  });
  assert.equal(crossAccountRead.status, 200);
  const crossAccountPayload = await crossAccountRead.json();
  assert.equal(crossAccountPayload.profile.userId, player.user.id,
    "A caller-supplied account identifier must not switch the session-scoped profile.");
  assert.notEqual(crossAccountPayload.profile.userId, otherPlayer.user.id);

  const crossAccountWrite = await jsonRequest(`/api/me/profile?userId=${encodeURIComponent(otherPlayer.user.id)}`, {
    method: "PUT",
    cookie: player.cookie,
    ip: scenarioIp(),
    body: { userId: otherPlayer.user.id, displayName: "Unauthorised profile change", location: "Leeds", biography: "" }
  });
  assert.equal(crossAccountWrite.status, 200,
    "The self-scoped profile API may accept an edit only for the authenticated account.");
  const crossAccountWritePayload = await crossAccountWrite.json();
  assert.equal(crossAccountWritePayload.profile.userId, player.user.id,
    "A forged target identifier must not change the profile owner selected by the session.");
  assert.equal(crossAccountWritePayload.profile.displayName, "Unauthorised profile change",
    "A valid profile edit is applied only to the authenticated player's own profile.");
  const otherProfileAfterAttempt = await jsonRequest("/api/me/profile", { cookie: otherPlayer.cookie, ip: scenarioIp() });
  assert.equal(otherProfileAfterAttempt.status, 200);
  assert.equal((await otherProfileAfterAttempt.json()).profile.displayName, otherPlayer.name,
    "A caller-supplied account identifier cannot modify another player's private profile.");
  const firstProfileAfterAttempt = await jsonRequest("/api/me/profile", { cookie: player.cookie, ip: scenarioIp() });
  assert.equal(firstProfileAfterAttempt.status, 200);
  assert.equal((await firstProfileAfterAttempt.json()).profile.displayName, "Unauthorised profile change",
    "The first player's self-scoped edit changes only their own profile, even when a forged target ID is supplied.");

  const reverseCrossAccountRead = await jsonRequest(`/api/me/profile?userId=${encodeURIComponent(player.user.id)}`, {
    cookie: otherPlayer.cookie,
    ip: scenarioIp()
  });
  assert.equal(reverseCrossAccountRead.status, 200);
  assert.equal((await reverseCrossAccountRead.json()).profile.userId, otherPlayer.user.id,
    "The second player can read only their own session-scoped profile.");
  const reverseCrossAccountWrite = await jsonRequest(`/api/me/profile?userId=${encodeURIComponent(player.user.id)}`, {
    method: "PUT",
    cookie: otherPlayer.cookie,
    ip: scenarioIp(),
    body: { userId: player.user.id, displayName: "Second unauthorised profile change", location: "York", biography: "" }
  });
  assert.equal(reverseCrossAccountWrite.status, 200,
    "The self-scoped profile API may accept an edit only for the second authenticated account.");
  const reverseCrossAccountPayload = await reverseCrossAccountWrite.json();
  assert.equal(reverseCrossAccountPayload.profile.userId, otherPlayer.user.id,
    "The second player's authenticated session determines the update owner.");
  assert.equal(reverseCrossAccountPayload.profile.displayName, "Second unauthorised profile change");
  const firstProfileAfterReverseAttempt = await jsonRequest("/api/me/profile", { cookie: player.cookie, ip: scenarioIp() });
  assert.equal(firstProfileAfterReverseAttempt.status, 200);
  assert.equal((await firstProfileAfterReverseAttempt.json()).profile.displayName, "Unauthorised profile change",
    "The second player's forged target ID cannot modify the first player's profile.");
  const secondProfileAfterReverseAttempt = await jsonRequest("/api/me/profile", { cookie: otherPlayer.cookie, ip: scenarioIp() });
  assert.equal(secondProfileAfterReverseAttempt.status, 200);
  assert.equal((await secondProfileAfterReverseAttempt.json()).profile.displayName, "Second unauthorised profile change",
    "The second player's valid profile fields apply only to their own session-scoped profile.");

  const restoreOwnProfile = await jsonRequest("/api/me/profile", {
    method: "PUT",
    cookie: player.cookie,
    body: { displayName: player.name, location: "Leeds", biography: "Core pilot profile." }
  });
  assert.equal(restoreOwnProfile.status, 200);
  const restoredFirstProfile = (await restoreOwnProfile.json()).profile;
  assert.equal(restoredFirstProfile.userId, player.user.id);
  assert.deepEqual(
    { displayName: restoredFirstProfile.displayName, location: restoredFirstProfile.location, biography: restoredFirstProfile.biography },
    { displayName: player.name, location: "Leeds", biography: "Core pilot profile." }
  );

  const restoreOtherOwnProfile = await jsonRequest("/api/me/profile", {
    method: "PUT",
    cookie: otherPlayer.cookie,
    body: { displayName: otherPlayer.name, location: "York", biography: "Second private profile." }
  });
  assert.equal(restoreOtherOwnProfile.status, 200);
  const restoredSecondProfile = (await restoreOtherOwnProfile.json()).profile;
  assert.equal(restoredSecondProfile.userId, otherPlayer.user.id);
  assert.deepEqual(
    { displayName: restoredSecondProfile.displayName, location: restoredSecondProfile.location, biography: restoredSecondProfile.biography },
    { displayName: otherPlayer.name, location: "York", biography: "Second private profile." }
  );

  if (processRestartRequired) {
    const firstProcessId = accountProcess.processId;
    await stopAccountApiProcess(accountProcess);
    accountProcess = null;
    const restartedProcess = await startAccountApiProcess();
    accountProcess = restartedProcess;
    endpoint = restartedProcess.endpoint;
    assert.notEqual(restartedProcess.processId, firstProcessId,
      "A distinct operating-system API process must start after the first process exits.");
  }
  const firstAccountAfterRestart = await jsonRequest("/api/me", { cookie: player.cookie, ip: scenarioIp() });
  const secondAccountAfterRestart = await jsonRequest("/api/me", { cookie: otherPlayer.cookie, ip: scenarioIp() });
  assert.equal(firstAccountAfterRestart.status, 200,
    processRestartRequired
      ? "The first account's persisted session must survive an actual API-process restart."
      : "The first account's session remains available in the full-suite API process.");
  assert.equal(secondAccountAfterRestart.status, 200,
    processRestartRequired
      ? "The second account's persisted session must survive an actual API-process restart."
      : "The second account's session remains available in the full-suite API process.");
  assert.equal((await firstAccountAfterRestart.json()).user.id, player.user.id);
  assert.equal((await secondAccountAfterRestart.json()).user.id, otherPlayer.user.id);
  const firstProfileAfterRestart = await jsonRequest("/api/me/profile", { cookie: player.cookie, ip: scenarioIp() });
  const secondProfileAfterRestart = await jsonRequest("/api/me/profile", { cookie: otherPlayer.cookie, ip: scenarioIp() });
  assert.equal(firstProfileAfterRestart.status, 200);
  assert.equal(secondProfileAfterRestart.status, 200);
  const firstRestartedProfile = (await firstProfileAfterRestart.json()).profile;
  const secondRestartedProfile = (await secondProfileAfterRestart.json()).profile;
  assert.deepEqual(
    {
      displayName: firstRestartedProfile.displayName,
      location: firstRestartedProfile.location,
      biography: firstRestartedProfile.biography
    },
    { displayName: player.name, location: "Leeds", biography: "Core pilot profile." },
    "The first player's full profile change must persist after the separate API process starts."
  );
  assert.deepEqual(
    {
      displayName: secondRestartedProfile.displayName,
      location: secondRestartedProfile.location,
      biography: secondRestartedProfile.biography
    },
    { displayName: otherPlayer.name, location: "York", biography: "Second private profile." },
    "The second player's full profile change must persist after the separate API process starts."
  );
  const accountsAfterRestart = await database.query(
    'SELECT count(*)::integer AS account_count FROM "user" WHERE id = ANY($1::text[])',
    [[player.user.id, otherPlayer.user.id]]
  );
  assert.equal(accountsAfterRestart.rows[0].account_count, 2,
    processRestartRequired
      ? "Both accounts remain stored after a separate API OS process starts with a fresh pool."
      : "Both accounts remain stored in the database during the full-suite scenario.");

  const expireSession = await database.query(
    'UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE "userId"=$1 RETURNING id',
    [player.user.id]
  );
  assert.ok(expireSession.rowCount >= 1,
    "The test must expire the synthetic player's stored session before checking expiry handling.");
  assert.equal((await jsonRequest("/api/me", { cookie: player.cookie, ip: scenarioIp() })).status, 401,
    "An expired persisted session must not authenticate after reconnection.");

  const unknownReset = await postJson("/api/auth/request-password-reset", "", {
    email: `unknown-${randomUUID()}@example.test`,
    redirectTo: "http://localhost:5500/password-reset.html"
  });
  assert.equal(unknownReset.status, 200,
    "Password recovery should return the neutral response for unknown addresses.");
  const unknownResetBody = await unknownReset.json();
  const knownReset = await postJson("/api/auth/request-password-reset", "", {
    email: player.email,
    redirectTo: "http://localhost:5500/password-reset.html"
  });
  assert.equal(knownReset.status, 200);
  assert.deepEqual(await knownReset.json(), unknownResetBody,
    "Known and unknown addresses must receive the same password-reset response.");
  const resetUrl = localEmailUrl(takeTestEmail(player.email, RESET_SUBJECT));
  const resetToken = decodeURIComponent(resetUrl.pathname.split("/").filter(Boolean).at(-1));
  assert.ok(resetToken, "The captured local reset email should contain its token.");
  const sessionBeforePasswordReset = await postJson("/api/auth/sign-in/email", "", {
    email: player.email,
    password: INITIAL_PASSWORD
  });
  assert.equal(sessionBeforePasswordReset.status, 200,
    "The test must hold a valid pre-reset session before checking recovery revocation.");
  const preResetSessionCookie = sessionCookie(sessionBeforePasswordReset);
  const reset = await postJson("/api/auth/reset-password", "", {
    token: resetToken,
    newPassword: RESET_PASSWORD
  });
  assert.equal(reset.status, 200, "A valid reset token should update the password.");
  assert.equal((await jsonRequest("/api/me", {
    cookie: preResetSessionCookie,
    ip: scenarioIp()
  })).status, 401,
  "A successful password reset must revoke every session issued before the reset.");
  const replay = await postJson("/api/auth/reset-password", "", {
    token: resetToken,
    newPassword: "another-core-pilot-password-2026"
  });
  assert.equal(replay.status, 400, "A consumed password-reset token must not be reusable.");

  const expiredResetRequest = await postJson("/api/auth/request-password-reset", "", {
    email: player.email,
    redirectTo: "http://localhost:5500/password-reset.html"
  });
  assert.equal(expiredResetRequest.status, 200);
  const expiredResetUrl = localEmailUrl(takeTestEmail(player.email, RESET_SUBJECT));
  const expiredResetToken = decodeURIComponent(expiredResetUrl.pathname.split("/").filter(Boolean).at(-1));
  const expiryUpdate = await database.query(
    'UPDATE verification SET "expiresAt"=now()-interval \'1 second\' WHERE identifier=$1 RETURNING id',
    [`reset-password:${expiredResetToken}`]
  );
  assert.equal(expiryUpdate.rowCount, 1,
    "The test must expire only the synthetic player's second reset token.");
  const expiredReset = await postJson("/api/auth/reset-password", "", {
    token: expiredResetToken,
    newPassword: "expired-core-pilot-password-2026"
  });
  assert.equal(expiredReset.status, 400,
    "An expired password-reset token must be rejected before changing credentials.");

  const oldPasswordLogin = await postJson("/api/auth/sign-in/email", "", {
    email: player.email,
    password: INITIAL_PASSWORD
  });
  assert.equal(oldPasswordLogin.status, 401,
    "A completed password reset must reject the superseded password.");
  const login = await postJson("/api/auth/sign-in/email", "", {
    email: player.email,
    password: RESET_PASSWORD,
    rememberMe: true
  });
  assert.equal(login.status, 200, "The new password should authenticate the existing account.");
  const refreshedCookie = sessionCookie(login);
  const signedIn = await jsonRequest("/api/me/profile", { cookie: refreshedCookie, ip: scenarioIp() });
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json()).profile.displayName, player.name);
  const logout = await postJson("/api/auth/sign-out", refreshedCookie, {});
  assert.equal(logout.status, 200);
  assert.equal((await jsonRequest("/api/me", { cookie: refreshedCookie, ip: scenarioIp() })).status, 401,
    "Logout must invalidate the current session.");
  const otherLogout = await postJson("/api/auth/sign-out", otherPlayer.cookie, {});
  assert.equal(otherLogout.status, 200);
  assert.equal((await jsonRequest("/api/me", { cookie: otherPlayer.cookie, ip: scenarioIp() })).status, 401,
    "The second ordinary player's logout must invalidate that account's session too.");
  assert.equal((await jsonRequest("/api/me/profile", { ip: scenarioIp() })).status, 401,
    "An anonymous visitor cannot read a player profile.");
  } finally {
    if (accountProcess) await stopAccountApiProcess(accountProcess);
    endpoint = previousEndpoint;
  }
});

test("core pilot 2/5: league creation assigns its authenticated owner and enforces join policy", {
  skip: scenarioSkip(2)
}, async () => {
  const owner = await registerPlayer("League owner");
  const member = await registerPlayer("League member");
  const response = await postJson("/api/leagues", owner.cookie, {
    name: `Core pilot approval league ${randomUUID()}`,
    description: "Approval join policy acceptance fixture.",
    location: "Leeds",
    joinPolicy: "approval",
    createdBy: member.user.id
  });
  assert.equal(response.status, 201, await response.clone().text());
  const league = (await response.json()).league;
  assert.ok(league.id);
  const ownerMembership = await database.query(
    "SELECT role,status FROM league_memberships WHERE league_id=$1 AND user_id=$2",
    [league.id, owner.user.id]
  );
  assert.deepEqual(ownerMembership.rows, [{ role: "owner", status: "active" }]);
  const join = await postJson(`/api/leagues/${league.id}/join`, member.cookie, {});
  assert.equal(join.status, 201, await join.clone().text());
  assert.equal((await join.json()).membership.status, "pending");
  const approve = await postJson(`/api/leagues/${league.id}/requests/${member.user.id}`, owner.cookie, { action: "approve" });
  assert.equal(approve.status, 200, await approve.clone().text());
  assert.equal((await approve.json()).membership.status, "active");
  const managed = await jsonRequest("/api/me/managed-leagues", { cookie: owner.cookie, ip: scenarioIp() });
  assert.equal(managed.status, 200, await managed.clone().text());
  assert.ok((await managed.json()).leagues.some((item) => item.id === league.id));
});

test("core pilot 3/5: Singles League Race-to scoring, confirmations, finalization and history persist", {
  skip: scenarioSkip(3)
}, async () => {
  const first = await registerPlayer("Singles player one");
  const second = await registerPlayer("Singles player two");
  const league = await createOpenLeague(first, "Core pilot Singles league");
  const joined = await postJson(`/api/leagues/${league.id}/join`, second.cookie, {});
  assert.ok([200, 201].includes(joined.status), await joined.clone().text());

  const endsOn = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
  const startsOn = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const seasonResponse = await postJson(`/api/leagues/${league.id}/seasons`, first.cookie, {
    name: `Core pilot season ${randomUUID()}`,
    startsOn,
    endsOn
  });
  assert.equal(seasonResponse.status, 201, await seasonResponse.clone().text());
  const season = (await seasonResponse.json()).season;
  const formatResponse = await putJson(`/api/leagues/${league.id}/match-format`, first.cookie, {
    name: "Core pilot Race to one",
    raceTo: 1,
    frames: [{ type: "singles" }]
  });
  assert.equal(formatResponse.status, 200, await formatResponse.clone().text());
  const scheduledAt = new Date(Date.now() + 3_600_000).toISOString();
  const create = await postJson("/api/matches", first.cookie, {
    type: "singles_league",
    leagueId: league.id,
    seasonId: season.id,
    scheduledAt,
    participants: [
      { userId: first.user.id, side: 1 },
      { userId: second.user.id, side: 2 }
    ]
  });
  assert.equal(create.status, 201, await create.clone().text());
  const matchId = (await create.json()).match.id;
  const finalMatch = await createAndCompleteOneFrame(matchId, first, second);
  assert.equal(finalMatch.status, "completed");
  assert.deepEqual([finalMatch.homeScore, finalMatch.awayScore], [1, 0]);
  const history = await jsonRequest("/api/me/matches?type=singles_league", { cookie: first.cookie, ip: scenarioIp() });
  assert.equal(history.status, 200, await history.clone().text());
  assert.ok((await history.json()).history.matches.some((item) => item.id === matchId && item.status === "completed"));
  const statistics = await jsonRequest("/api/me/statistics", { cookie: first.cookie, ip: scenarioIp() });
  assert.equal(statistics.status, 200, await statistics.clone().text());
  const totals = (await statistics.json()).statistics;
  assert.equal(totals.competitive.matchesPlayed, 1);
  assert.equal(totals.competitive.matchesWon, 1);
  assert.equal(totals.practice.matchesPlayed, 0);
});

test("core pilot 4/5: Practice consent, single-use invitation, private scoring and separate statistics", {
  skip: scenarioSkip(4)
}, async () => {
  const permissionCheck = await database.query(`
    SELECT r.rolsuper AS is_superuser, r.rolcanlogin AS can_login,
      NOT EXISTS (SELECT 1 FROM pg_auth_members membership WHERE membership.member = r.oid) AS has_no_role_memberships,
      has_table_privilege(r.oid, 'public.practice_invitations', 'SELECT') AS invitation_select,
      has_column_privilege(r.oid, 'public.practice_invitations', 'creator_user_id', 'INSERT') AS invite_creator_insert,
      has_column_privilege(r.oid, 'public.practice_invitations', 'token_digest', 'INSERT') AS invite_digest_insert,
      has_column_privilege(r.oid, 'public.practice_invitations', 'format_name', 'INSERT') AS invite_format_insert,
      has_column_privilege(r.oid, 'public.practice_invitations', 'race_to', 'INSERT') AS invite_race_insert,
      has_column_privilege(r.oid, 'public.practice_invitations', 'frames', 'INSERT') AS invite_frames_insert,
      has_column_privilege(r.oid, 'public.practice_invitations', 'claimant_user_id', 'UPDATE') AS invite_claimant_update,
      has_column_privilege(r.oid, 'public.practice_invitations', 'status', 'UPDATE') AS invite_status_update,
      has_column_privilege(r.oid, 'public.practice_invitations', 'match_id', 'UPDATE') AS invite_match_update,
      has_table_privilege(r.oid, 'public.practice_invitations', 'DELETE') AS invite_delete,
      has_table_privilege(r.oid, 'public.practice_invitations', 'TRUNCATE') AS invite_truncate,
      has_table_privilege(r.oid, 'public.practice_invitation_events', 'SELECT') AS audit_select,
      has_table_privilege(r.oid, 'public.practice_invitation_events', 'INSERT') AS audit_insert,
      has_table_privilege(r.oid, 'public.practice_invitation_events', 'UPDATE') AS audit_update,
      has_table_privilege(r.oid, 'public.practice_invitation_events', 'DELETE') AS audit_delete,
      has_table_privilege(r.oid, 'public.practice_invitation_events', 'TRUNCATE') AS audit_truncate,
      has_column_privilege(r.oid, 'public.matches', 'practice_invitation_id', 'INSERT') AS match_invitation_link_insert
    FROM pg_roles r WHERE r.rolname = 'breakdish_api_runtime_test'
  `);
  assert.equal(permissionCheck.rowCount, 1, "The guarded harness must create the dedicated NOLOGIN API role.");
  const rolePermissions = permissionCheck.rows[0];
  assert.equal(rolePermissions.is_superuser, false);
  assert.equal(rolePermissions.can_login, false);
  assert.equal(rolePermissions.has_no_role_memberships, true);
  for (const permission of [
    "invitation_select", "invite_creator_insert", "invite_digest_insert", "invite_format_insert",
    "invite_race_insert", "invite_frames_insert", "invite_claimant_update", "invite_status_update",
    "invite_match_update", "match_invitation_link_insert"
  ]) assert.equal(rolePermissions[permission], true, `The API role is missing its required ${permission} privilege.`);
  for (const permission of ["invite_delete", "invite_truncate", "audit_select", "audit_insert", "audit_update", "audit_delete", "audit_truncate"])
    assert.equal(rolePermissions[permission], false, `The API role has an unexpected ${permission} privilege.`);

  const creator = await registerPlayer("Practice creator");
  const invited = await registerPlayer("Invited player");
  const outsider = await registerPlayer("Uninvited player");
  const declinedResponse = await postJson("/api/me/practice-invitations", creator.cookie, {
    formatName: "Decline verification",
    raceTo: 1,
    frames: [{ type: "singles" }]
  });
  assert.equal(declinedResponse.status, 201, await declinedResponse.clone().text());
  const declinedInvite = await declinedResponse.json();
  const declined = await postJson("/api/practice-invitations/respond", invited.cookie, {
    token: declinedInvite.shareToken, decision: "decline"
  });
  assert.equal(declined.status, 200, await declined.clone().text());
  assert.equal((await declined.json()).status, "declined");
  const declinedState = await database.query(
    `SELECT status, declined_at, match_id FROM practice_invitations WHERE id=$1`, [declinedInvite.invitation.id]
  );
  assert.equal(declinedState.rows[0].status, "declined");
  assert.ok(declinedState.rows[0].declined_at, "The database assigns the decline timestamp.");
  assert.equal(declinedState.rows[0].match_id, null, "Declining never creates a Practice Match.");
  const declinedAudit = await database.query(
    `SELECT event_type, actor_user_id FROM practice_invitation_events WHERE invitation_id=$1 ORDER BY id`,
    [declinedInvite.invitation.id]
  );
  assert.deepEqual(declinedAudit.rows, [
    { event_type: "issued", actor_user_id: creator.user.id },
    { event_type: "declined", actor_user_id: invited.user.id }
  ]);

  const cancelledResponse = await postJson("/api/me/practice-invitations", creator.cookie, {
    formatName: "Cancellation verification",
    raceTo: 1,
    frames: [{ type: "singles" }]
  });
  assert.equal(cancelledResponse.status, 201, await cancelledResponse.clone().text());
  const cancelledInvite = await cancelledResponse.json();
  const cancelled = await fetch(`${endpoint}/api/me/practice-invitations/${cancelledInvite.invitation.id}`, {
    method: "DELETE", headers: { cookie: creator.cookie }
  });
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  const cancelledState = await database.query(
    `SELECT status, cancelled_at, match_id FROM practice_invitations WHERE id=$1`, [cancelledInvite.invitation.id]
  );
  assert.equal(cancelledState.rows[0].status, "cancelled");
  assert.ok(cancelledState.rows[0].cancelled_at, "The database assigns the creator-revocation timestamp.");
  assert.equal(cancelledState.rows[0].match_id, null);
  const cancelledAudit = await database.query(
    `SELECT event_type, actor_user_id FROM practice_invitation_events WHERE invitation_id=$1 ORDER BY id`,
    [cancelledInvite.invitation.id]
  );
  assert.deepEqual(cancelledAudit.rows, [
    { event_type: "issued", actor_user_id: creator.user.id },
    { event_type: "cancelled", actor_user_id: creator.user.id }
  ]);

  const invitationResponse = await postJson("/api/me/practice-invitations", creator.cookie, {
    formatName: "Private core pilot Practice",
    raceTo: 1,
    frames: [{ type: "singles" }],
    creatorUserId: invited.user.id,
    participantIds: [creator.user.id, invited.user.id]
  });
  assert.equal(invitationResponse.status, 201, await invitationResponse.clone().text());
  const issued = await invitationResponse.json();
  assert.match(issued.shareToken, /^[A-Za-z0-9_-]{43}$/);
  const digest = createHash("sha256").update(Buffer.from(issued.shareToken, "base64url")).digest();
  const savedInvitation = await database.query(
    "SELECT token_digest,status,creator_user_id FROM practice_invitations WHERE id=$1",
    [issued.invitation.id]
  );
  assert.equal(savedInvitation.rows[0].creator_user_id, creator.user.id);
  assert.equal(savedInvitation.rows[0].status, "pending");
  assert.deepEqual(savedInvitation.rows[0].token_digest, digest,
    "Only the independently calculated SHA-256 token digest is persisted.");
  const selfPreview = await postJson("/api/practice-invitations/preview", creator.cookie, { token: issued.shareToken });
  assert.equal(selfPreview.status, 404);
  const selfAccept = await postJson("/api/practice-invitations/respond", creator.cookie, {
    token: issued.shareToken,
    decision: "accept"
  });
  assert.equal(selfAccept.status, 404);
  const preview = await postJson("/api/practice-invitations/preview", invited.cookie, { token: issued.shareToken });
  assert.equal(preview.status, 200, await preview.clone().text());
  const previewJson = await preview.json();
  assert.equal(previewJson.invitation.creatorName, creator.profile.displayName);
  assert.equal(previewJson.invitation.raceTo, 1);
  assert.doesNotMatch(JSON.stringify(previewJson), /userId|accountId|tokenDigest|creator_user_id/i);

  const acceptAttempts = await Promise.all([
    postJson("/api/practice-invitations/respond", invited.cookie, { token: issued.shareToken, decision: "accept" }),
    postJson("/api/practice-invitations/respond", invited.cookie, { token: issued.shareToken, decision: "accept" })
  ]);
  assert.deepEqual(acceptAttempts.map((item) => item.status).sort(), [200, 404],
    "Concurrent token acceptance is single-use: exactly one claimant transition succeeds.");
  const creatorList = await jsonRequest("/api/me/practice-invitations", { cookie: creator.cookie, ip: scenarioIp() });
  assert.equal(creatorList.status, 200, await creatorList.clone().text());
  const acceptedRow = (await creatorList.json()).invitations.find((item) => item.id === issued.invitation.id);
  assert.equal(acceptedRow.status, "accepted_pending_creator");
  assert.equal(acceptedRow.otherPlayerName, invited.profile.displayName,
    "The creator sees the accepted player's display name before confirming the session.");

  const directMatch = await postJson("/api/matches", creator.cookie, {
    type: "practice", raceTo: 1, frames: [{ type: "singles" }],
    participants: [{ userId: creator.user.id, side: 1 }, { userId: outsider.user.id, side: 2 }]
  });
  assert.equal(directMatch.status, 403,
    "The ordinary match endpoint cannot bypass invitation consent with arbitrary participant IDs.");
  const testOnlyAttempt = await request("/api/platform/test-practice-matches", {
    method: "POST",
    cookie: creator.cookie,
    body: {
      type: "practice", raceTo: 1, frames: [{ type: "singles" }],
      participants: [{ userId: creator.user.id, side: 1 }, { userId: invited.user.id, side: 2 }]
    },
    headers: { "Idempotency-Key": randomUUID() }
  });
  assert.equal(testOnlyAttempt.status, 403,
    "Super Admin-only test Practice remains unavailable to an ordinary registered player.");

  const confirmationAttempts = await Promise.all([
    postJson(`/api/me/practice-invitations/${issued.invitation.id}/confirm`, creator.cookie, {}),
    postJson(`/api/me/practice-invitations/${issued.invitation.id}/confirm`, creator.cookie, {})
  ]);
  assert.deepEqual(confirmationAttempts.map((item) => item.status).sort(), [201, 409],
    "Concurrent creator confirmations create exactly one Practice Match.");
  const created = await confirmationAttempts.find((item) => item.status === 201).json();
  const matchId = created.match.match.id;
  assert.equal(created.match.match.type, "practice");
  assert.equal(created.match.match.testOnly, false);
  const invitationAfter = await database.query(
    `SELECT status,match_id FROM practice_invitations WHERE id=$1`, [issued.invitation.id]
  );
  assert.deepEqual(invitationAfter.rows, [{ status: "consumed", match_id: matchId }]);
  const audit = await database.query(
    `SELECT event_type,actor_user_id FROM practice_invitation_events
     WHERE invitation_id=$1 ORDER BY id`, [issued.invitation.id]
  );
  assert.deepEqual(audit.rows.map((item) => item.event_type), ["issued", "accepted", "confirmed_and_created"]);
  assert.deepEqual(audit.rows.map((item) => item.actor_user_id), [creator.user.id, invited.user.id, creator.user.id]);
  const replay = await postJson("/api/practice-invitations/respond", invited.cookie, {
    token: issued.shareToken,
    decision: "accept"
  });
  assert.equal(replay.status, 404);

  const outsiderDetail = await jsonRequest(`/api/matches/${matchId}`, { cookie: outsider.cookie, ip: scenarioIp() });
  assert.equal(outsiderDetail.status, 403,
    "The existing private-match contract denies authenticated non-participants with 403.");
  assert.deepEqual(await outsiderDetail.json(), {
    error: "Only the match creator, a recorded participant or its appointed Money Match Admin can view this private match."
  });
  const anonymousDetail = await jsonRequest(`/api/matches/${matchId}`, { ip: scenarioIp() });
  assert.equal(anonymousDetail.status, 401,
    "The existing private-match contract requires sign-in before concealing participant-only details.");
  assert.deepEqual(await anonymousDetail.json(), { error: "Sign in to view this private match." });
  const publicMatches = await jsonRequest("/api/matches", { ip: scenarioIp() });
  assert.equal(publicMatches.status, 200);
  assert.equal((await publicMatches.json()).matches.some((item) => item.id === matchId), false);
  const outsiderScore = await putJson(`/api/matches/${matchId}/frames/1/result`, outsider.cookie, {
    outcome: "played", winnerSide: 1
  });
  assert.equal(outsiderScore.status, 403);

  const beforeStatsResponse = await jsonRequest("/api/me/statistics", { cookie: creator.cookie, ip: scenarioIp() });
  assert.equal(beforeStatsResponse.status, 200);
  const beforeStats = (await beforeStatsResponse.json()).statistics;
  const beforeInvitedStatsResponse = await jsonRequest("/api/me/statistics", { cookie: invited.cookie, ip: scenarioIp() });
  assert.equal(beforeInvitedStatsResponse.status, 200);
  const beforeInvitedStats = (await beforeInvitedStatsResponse.json()).statistics;
  const finalMatch = await createAndCompleteOneFrame(matchId, creator, invited);
  assert.equal(finalMatch.status, "completed");
  const creatorHistory = await jsonRequest("/api/me/matches?type=practice", { cookie: creator.cookie, ip: scenarioIp() });
  const invitedHistory = await jsonRequest("/api/me/matches?type=practice", { cookie: invited.cookie, ip: scenarioIp() });
  assert.equal(creatorHistory.status, 200, await creatorHistory.clone().text());
  assert.equal(invitedHistory.status, 200, await invitedHistory.clone().text());
  assert.ok((await creatorHistory.json()).history.matches.some((item) => item.id === matchId && item.status === "completed"));
  assert.ok((await invitedHistory.json()).history.matches.some((item) => item.id === matchId));
  const afterStatsResponse = await jsonRequest("/api/me/statistics", { cookie: creator.cookie, ip: scenarioIp() });
  assert.equal(afterStatsResponse.status, 200, await afterStatsResponse.clone().text());
  const afterStats = (await afterStatsResponse.json()).statistics;
  assert.deepEqual(afterStats.competitive, beforeStats.competitive,
    "Practice completion never changes competitive statistics.");
  assert.equal(afterStats.practice.matchesPlayed, beforeStats.practice.matchesPlayed + 1);
  assert.equal(afterStats.practice.matchesWon, beforeStats.practice.matchesWon + 1);
  const creatorHeadToHead = afterStats.practiceHeadToHead.find((row) => row.opponentName === invited.profile.displayName);
  assert.ok(creatorHeadToHead);
  assert.equal(creatorHeadToHead.matchesPlayed, 1);
  assert.equal(creatorHeadToHead.matchesWon, 1);
  assert.equal(creatorHeadToHead.matchesLost, 0);

  const afterInvitedStatsResponse = await jsonRequest("/api/me/statistics", { cookie: invited.cookie, ip: scenarioIp() });
  assert.equal(afterInvitedStatsResponse.status, 200);
  const afterInvitedStats = (await afterInvitedStatsResponse.json()).statistics;
  assert.deepEqual(afterInvitedStats.competitive, beforeInvitedStats.competitive,
    "The second participant's Practice Match remains outside competitive statistics too.");
  assert.equal(afterInvitedStats.practice.matchesPlayed, beforeInvitedStats.practice.matchesPlayed + 1);
  assert.equal(afterInvitedStats.practice.matchesLost, beforeInvitedStats.practice.matchesLost + 1);
  const invitedHeadToHead = afterInvitedStats.practiceHeadToHead.find((row) => row.opponentName === creator.profile.displayName);
  assert.ok(invitedHeadToHead);
  assert.equal(invitedHeadToHead.matchesPlayed, 1);
  assert.equal(invitedHeadToHead.matchesWon, 0);
  assert.equal(invitedHeadToHead.matchesLost, 1);
  const persisted = await database.query(
    `SELECT m.test_only, m.practice_invitation_id, m.status, count(p.user_id)::integer AS participant_count
     FROM matches m JOIN match_participants p ON p.match_id=m.id
     WHERE m.id=$1 GROUP BY m.id`, [matchId]
  );
  assert.deepEqual(persisted.rows[0], {
    test_only: false,
    practice_invitation_id: issued.invitation.id,
    status: "completed",
    participant_count: 2
  });
});

if (process.env.BREAKDISH_CORE_PILOT_SCENARIOS_ONLY === "1") test("core pilot 5/5: Super Admin read-only account oversight enforces role and column grants", {
  skip: scenarioSkip(5)
}, async () => {
  const runTag = `sa-${randomUUID()}`;
  const roleWriter = createPlatformRoleStore(database);
  const before = await database.query(
    `SELECT (SELECT count(*)::integer FROM "user") AS accounts,
            (SELECT count(*)::integer FROM player_profiles) AS profiles`
  );
  const superAdmin = await registerPlayer(`Super Admin ${runTag}`);
  const leagueAdmin = await registerPlayer(`League Admin ${runTag}`);
  const platformAdmin = await registerPlayer(`Platform Admin ${runTag}`);
  const ordinaryPlayer = await registerPlayer(`Ordinary Player ${runTag}`);
  await roleWriter.bootstrapSuperAdmin(superAdmin.user.id, "Synthetic guarded Super Admin read test");
  await roleWriter.grantPlatformAdmin(superAdmin.user.id, platformAdmin.user.id, "Synthetic guarded access isolation test");

  const league = await createOpenLeague(leagueAdmin, `Super Admin access boundary ${runTag}`);
  const leagueOwner = await database.query(
    "SELECT role, status FROM league_memberships WHERE league_id=$1 AND user_id=$2",
    [league.id, leagueAdmin.user.id]
  );
  assert.deepEqual(leagueOwner.rows, [{ role: "owner", status: "active" }],
    "The tested league administrator is a real owner in this disposable database.");

  const effectiveRole = await restrictedReadDatabase.query("SELECT current_user AS role");
  assert.equal(effectiveRole.rows[0].role, "breakdish_api_runtime_test");
  const readPrivileges = await database.query(
    `SELECT
       has_column_privilege($1,'public."user"','id','SELECT') AS user_id,
       has_column_privilege($1,'public."user"','name','SELECT') AS user_name,
       has_column_privilege($1,'public."user"','email','SELECT') AS user_email,
       has_column_privilege($1,'public.player_profiles','user_id','SELECT') AS profile_user_id,
       has_column_privilege($1,'public.player_profiles','display_name','SELECT') AS profile_display_name,
       has_column_privilege($1,'public.player_profiles','biography','SELECT') AS profile_biography,
       has_table_privilege($1,'public.platform_roles','SELECT') AS all_role_columns,
       has_column_privilege($1,'public.platform_roles','user_id','SELECT') AS role_user_id,
       has_column_privilege($1,'public.platform_roles','role','SELECT') AS role_name,
       has_column_privilege($1,'public.platform_roles','granted_by','SELECT') AS role_grantor`,
    ["breakdish_api_runtime_test"]
  );
  assert.deepEqual(readPrivileges.rows[0], {
    user_id: true,
    user_name: true,
    user_email: false,
    profile_user_id: true,
    profile_display_name: true,
    profile_biography: false,
    all_role_columns: false,
    role_user_id: true,
    role_name: true,
    role_grantor: false
  }, "The API role can check Super Admin assignments and read the approved projection, not contact/private columns.");

  const paths = ["/api/platform/super-admin/dashboard", "/api/platform/super-admin/players"];
  for (const path of paths) {
    const anonymous = await request(path, { ip: scenarioIp() });
    assert.equal(anonymous.status, 401);
    const ordinary = await request(path, { cookie: ordinaryPlayer.cookie, ip: scenarioIp() });
    assert.equal(ordinary.status, 403);
    const leagueAdministrator = await request(path, { cookie: leagueAdmin.cookie, ip: scenarioIp() });
    assert.equal(leagueAdministrator.status, 403);
    const platformAdministrator = await request(path, { cookie: platformAdmin.cookie, ip: scenarioIp() });
    assert.equal(platformAdministrator.status, 403,
      "A real Platform Admin assignment does not grant Super Admin-only reads.");
    for (const denied of [anonymous, ordinary, leagueAdministrator, platformAdministrator]) {
      assert.match(denied.headers.get("cache-control"), /private, no-store/i);
      assert.doesNotMatch(await denied.clone().text(), new RegExp(runTag));
    }
  }

  const dashboardResponse = await request("/api/platform/super-admin/dashboard", {
    cookie: superAdmin.cookie, ip: scenarioIp()
  });
  assert.equal(dashboardResponse.status, 200, await dashboardResponse.clone().text());
  assert.match(dashboardResponse.headers.get("cache-control"), /private, no-store/i);
  const dashboard = (await dashboardResponse.json()).summary;
  const persistedCounts = await database.query(
    `SELECT (SELECT count(*)::integer FROM "user") AS accounts,
            (SELECT count(*)::integer FROM player_profiles) AS profiles`
  );
  assert.equal(persistedCounts.rows[0].accounts, before.rows[0].accounts + 4);
  assert.equal(persistedCounts.rows[0].profiles, before.rows[0].profiles + 4);
  assert.equal(dashboard.accountCount, persistedCounts.rows[0].accounts);
  assert.equal(dashboard.profileCount, persistedCounts.rows[0].profiles);
  assert.equal(dashboard.accountsWithoutProfiles, dashboard.accountCount - dashboard.profileCount);
  assert.equal(dashboard.dataAvailability.emailVerification, false);
  assert.equal(dashboard.dataAvailability.profileCompletion, false);

  const firstPageResponse = await request(
    `/api/platform/super-admin/players?search=${encodeURIComponent(runTag)}&profileState=has_profile&page=1&pageSize=2`,
    { cookie: superAdmin.cookie, ip: scenarioIp() }
  );
  assert.equal(firstPageResponse.status, 200, await firstPageResponse.clone().text());
  const firstPage = await firstPageResponse.json();
  assert.equal(firstPage.total, 4);
  assert.equal(firstPage.players.length, 2);
  assert.ok(firstPage.players.every((player) => player.hasProfile === true));

  const secondPageResponse = await request(
    `/api/platform/super-admin/players?search=${encodeURIComponent(runTag)}&profileState=has_profile&page=2&pageSize=2`,
    { cookie: superAdmin.cookie, ip: scenarioIp() }
  );
  assert.equal(secondPageResponse.status, 200);
  const secondPage = await secondPageResponse.json();
  assert.equal(secondPage.total, 4);
  assert.equal(secondPage.players.length, 2);
  const visibleRecords = [...firstPage.players, ...secondPage.players];
  assert.ok(visibleRecords.every((player) => player.displayName.includes(runTag)));
  assert.doesNotMatch(JSON.stringify(visibleRecords), /userId|email|@example\.test|password|token|biography|location/i);

  const noProfileResponse = await request(
    `/api/platform/super-admin/players?search=${encodeURIComponent(runTag)}&profileState=no_profile`,
    { cookie: superAdmin.cookie, ip: scenarioIp() }
  );
  assert.equal(noProfileResponse.status, 200);
  assert.deepEqual(await noProfileResponse.json().then(({ players, total }) => ({ players, total })), { players: [], total: 0 });

  const logout = await request("/api/auth/sign-out", {
    method: "POST", cookie: superAdmin.cookie, body: {}, ip: scenarioIp()
  });
  assert.ok([200, 204].includes(logout.status), await logout.clone().text());
  const expiredSession = await request("/api/platform/super-admin/dashboard", {
    cookie: superAdmin.cookie, ip: scenarioIp()
  });
  assert.equal(expiredSession.status, 401, "A logged-out/expired Super Admin session cannot keep reading the dashboard.");
});
