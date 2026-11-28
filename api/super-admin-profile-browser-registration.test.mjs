import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createSuperAdminProfileBrowserMailClient } from "./super-admin-profile-browser-mail.mjs";
import {
  createSuperAdminProfileBrowserSignupGuard,
  getGuardedSuperAdminSignupFailureCategory,
  observeGuardedSuperAdminSignupResponse
} from "./super-admin-profile-browser-registration.mjs";

test("the guarded signup middleware accepts the documented synthetic account before Better Auth", () => {
  const guard = createSuperAdminProfileBrowserSignupGuard();
  let continued = false;
  const result = guard({ body: JSON.stringify({ email: "bd-test-super-admin-1@example.test" }) }, {
    status() { throw new Error("A valid synthetic address must continue."); },
    json() { throw new Error("A valid synthetic address must continue."); }
  }, () => { continued = true; });
  assert.equal(result, undefined);
  assert.equal(continued, true);
});

test("only a guarded signup 5xx emits a fixed, sanitized diagnostic category", () => {
  for (const testCase of [
    { enabled: true, method: "POST", path: "/api/auth/sign-up/email", statusCode: 503, expected: ["guarded-registration-api-5xx"] },
    { enabled: true, method: "POST", path: "/api/auth/sign-up/email", statusCode: 400, expected: [] },
    { enabled: false, method: "POST", path: "/api/auth/sign-up/email", statusCode: 503, expected: [] },
    { enabled: true, method: "GET", path: "/api/auth/sign-up/email", statusCode: 503, expected: [] },
    { enabled: true, method: "POST", path: "/api/auth/sign-in/email", statusCode: 503, expected: [] }
  ]) {
    const diagnostics = [];
    let finish;
    observeGuardedSuperAdminSignupResponse(
      { method: testCase.method, path: testCase.path },
      { statusCode: testCase.statusCode, once(event, callback) { assert.equal(event, "finish"); finish = callback; } },
      { enabled: testCase.enabled, report: (category) => diagnostics.push(category) }
    );
    finish?.();
    assert.deepEqual(diagnostics, testCase.expected);
    assert.doesNotMatch(JSON.stringify(diagnostics), /email|password|token|exception|stack/i);
  }
});

test("guarded signup maps safe database failure classes without exposing raw driver details", () => {
  const request = { method: "POST", path: "/api/auth/sign-up/email" };
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { code: "42501", detail: "private SQL text" }, { enabled: true }),
    "guarded-registration-database-permission-denied");
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { cause: { code: "42501", message: "private wrapped SQL text" } }, { enabled: true }),
    "guarded-registration-database-permission-denied");
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { code: "08006", detail: "private host" }, { enabled: true }),
    "guarded-registration-database-connection-failed");
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { code: "28P01", detail: "private role" }, { enabled: true }),
    "guarded-registration-database-authentication-failed");
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { code: "23505", detail: "private record" }, { enabled: true }),
    "guarded-registration-database-query-failed");
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { message: "private exception" }, { enabled: true }),
    "guarded-registration-api-error");
  assert.equal(getGuardedSuperAdminSignupFailureCategory(request, { code: "42501" }, { enabled: false }), null);
  assert.equal(getGuardedSuperAdminSignupFailureCategory({ ...request, path: "/api/auth/sign-in/email" }, { code: "42501" }, { enabled: true }), null);
});

test("real and malformed signup addresses are rejected before Better Auth can create an account", () => {
  const guard = createSuperAdminProfileBrowserSignupGuard();
  for (const body of [
    JSON.stringify({ email: "owner@example.com" }),
    JSON.stringify({ email: "player@example.test" }),
    "not-json"
  ]) {
    let continued = false;
    const response = {
      statusCode: null,
      message: null,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.message = value; return this; }
    };
    guard({ body }, response, () => { continued = true; });
    assert.equal(response.statusCode, 400);
    assert.match(response.message.error, /synthetic test account/i);
    assert.equal(continued, false);
  }
});

test("the guarded mail adapter sends synthetic verification mail only through local IPC", async () => {
  const messages = [];
  const mail = createSuperAdminProfileBrowserMailClient(async (message) => {
    messages.push(message);
    return true;
  });
  const result = await mail.emails.send({
    to: ["bd-test-super-admin-1@example.test"],
    subject: "Verify your BREAK DISH account",
    text: "http://127.0.0.1:3001/api/auth/verify-email?token=synthetic"
  });
  assert.equal(result.data.id, "local-profile-browser-mail");
  assert.deepEqual(messages.map(({ type, to }) => ({ type, to })), [{
    type: "test-email", to: "bd-test-super-admin-1@example.test"
  }]);
});

test("mailbox IPC rejection or an unsupported recipient cannot be reported as successful delivery", async () => {
  let attempted = 0;
  const diagnostics = [];
  const rejected = createSuperAdminProfileBrowserMailClient(
    async () => { attempted += 1; return false; },
    (category) => diagnostics.push(category)
  );
  await assert.rejects(rejected.emails.send({
    to: ["bd-test-player-1@example.test"], subject: "Verify", text: "local link"
  }), /did not accept/);
  const invalid = createSuperAdminProfileBrowserMailClient(async () => { attempted += 1; return true; });
  await assert.rejects(invalid.emails.send({
    to: ["owner@example.com"], subject: "Verify", text: "local link"
  }), /rejected the message/);
  assert.equal(attempted, 1, "The unsupported real address must never be sent to the mailbox transport.");
  assert.deepEqual(diagnostics, ["local-test-mailbox-delivery-failed"]);
});

test("signup guard is installed only in a verified guarded test API before Better Auth", async () => {
  const source = await readFile(new URL("./server.js", import.meta.url), "utf8");
  assert.match(source, /guardedProfileBrowserAcceptanceEnabled = registrationOnlyMarker == null &&\s*enableSuperAdminProfileBrowserAcceptance === true &&\s*isGuardedSuperAdminProfileBrowserProcess\(\)/);
  assert.match(source, /if \(guardedSignupEnabled\)\s*\{\s*app\.post\("\/api\/auth\/sign-up\/email", createSuperAdminProfileBrowserSignupGuard\(\)\);\s*\}/);
  assert.match(source, /observeGuardedSuperAdminSignupResponse\(req, res,\s*\{\s*enabled: guardedSignupEnabled,/);
  assert.match(source, /const guardedSignupCategory = getGuardedSuperAdminSignupFailureCategory\(req, error,[\s\S]*?sendGuardedSignupDiagnostic\(req, guardedSignupCategory\)/);
  assert.match(source, /if \(guardedSignupEnabled && process\.connected && typeof process\.send === "function"\)\s*\{\s*process\.send\(\{ type: "diagnostic", category \}, \(\) => \{\}\)/);
  assert.ok(source.indexOf('app.post("/api/auth/sign-up/email"') < source.indexOf('app.all("/api/auth/*splat"'));
  assert.match(source, /app\.all\("\/api\/auth\/\*splat"[\s\S]*?toNodeHandler\(auth\)/);
});

test("the guarded worker injects only the local test-mail client into Better Auth", async () => {
  const [worker, safety, mail] = await Promise.all([
    readFile(new URL("./super-admin-profile-browser-server.mjs", import.meta.url), "utf8"),
    readFile(new URL("./super-admin-profile-browser-safety.mjs", import.meta.url), "utf8"),
    readFile(new URL("./super-admin-profile-browser-mail.mjs", import.meta.url), "utf8")
  ]);
  assert.match(worker, /createSuperAdminProfileBrowserMailClient\(send, \(category\) =>\s*send\(\{ type: "diagnostic", category \}\)\)/);
  assert.match(worker, /createAuth\(\{ env: process\.env, database: runtimeDatabase, resendClient: emailClient \}\)/);
  assert.match(safety, /RESEND_API_KEY: "breakdish-local-no-network-test-adapter"/);
  assert.doesNotMatch(mail, /from\s+["']resend["']|\bfetch\s*\(/i);
  assert.match(mail, /sendToMailbox\(/);
});

test("installed Better Auth creates the user before email verification and catches delivery callback errors", async () => {
  const [signup, context] = await Promise.all([
    readFile(new URL("./node_modules/better-auth/dist/api/routes/sign-up.mjs", import.meta.url), "utf8"),
    readFile(new URL("./node_modules/better-auth/dist/context/create-context.mjs", import.meta.url), "utf8")
  ]);
  assert.ok(signup.indexOf("internalAdapter.createUser") < signup.indexOf("sendVerificationEmail({"));
  assert.match(signup, /await ctx\.context\.runInBackgroundOrAwait\(ctx\.context\.options\.emailVerification\.sendVerificationEmail/);
  assert.match(context, /async runInBackgroundOrAwait\(promise\)\s*\{\s*try\s*\{[\s\S]*?await promise[\s\S]*?catch \(e\)\s*\{[\s\S]*?logger\.error\("Failed to run background task:"/);
});
