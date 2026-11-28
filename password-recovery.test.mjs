import assert from "node:assert/strict";
import test from "node:test";
import {
  completePasswordReset,
  getPasswordResetRedirectUrl,
  PASSWORD_RECOVERY_MESSAGES,
  readPasswordResetLink,
  requestPasswordReset
} from "./password-recovery.mjs";

test("reset links are read once and the token is removed from the browser URL history", () => {
  let replacedWith = null;
  const state = readPasswordResetLink({
    location: { search: "?token=synthetic-reset-token&callbackURL=%2Fpassword-reset.html", pathname: "/password-reset.html" },
    history: { replaceState(_state, _title, url) { replacedWith = url; } }
  });
  assert.deepEqual(state, { state: "reset", token: "synthetic-reset-token" });
  assert.equal(replacedWith, "/password-reset.html");
});

test("missing, malformed and invalid reset links do not become reset tokens", () => {
  const noQuery = readPasswordResetLink({ location: { search: "", pathname: "/password-reset.html" }, history: { replaceState() {} } });
  assert.deepEqual(noQuery, { state: "request", token: null });

  let replacedWith = null;
  const invalid = readPasswordResetLink({
    location: { search: "?error=INVALID_TOKEN&token=old-token", pathname: "/password-reset.html" },
    history: { replaceState(_state, _title, url) { replacedWith = url; } }
  });
  assert.deepEqual(invalid, { state: "invalid-link", token: null });
  assert.equal(replacedWith, "/password-reset.html");
});

test("reset token is rejected when it cannot be removed from browser history", () => {
  const invalid = readPasswordResetLink({
    location: { search: "?token=synthetic-reset-token", pathname: "/password-reset.html" },
    history: { replaceState() { throw new Error("synthetic history failure"); } }
  });
  assert.deepEqual(invalid, { state: "invalid-link", token: null });
});

test("reset redirect accepts only an exact HTTP(S) origin and targets the local reset page", () => {
  assert.equal(getPasswordResetRedirectUrl("https://break-dish.example"), "https://break-dish.example/password-reset.html");
  assert.equal(getPasswordResetRedirectUrl("https://break-dish.example/path"), null);
  assert.equal(getPasswordResetRedirectUrl("javascript:alert(1)"), null);
  assert.equal(getPasswordResetRedirectUrl("https://user:secret@break-dish.example"), null);
});

test("reset request uses the existing Better Auth endpoint without session credentials", async () => {
  let request;
  const result = await requestPasswordReset({ request: async (...args) => {
    request = args;
    return { response: { ok: true, status: 200 }, payload: { message: "not used by the page" } };
  } }, "  player@example.test  ", "https://break-dish.example/password-reset.html");

  assert.equal(result, "submitted");
  assert.equal(request[0], "/api/auth/request-password-reset");
  assert.equal(request[1].method, "POST");
  assert.deepEqual(JSON.parse(request[1].body), {
    email: "player@example.test",
    redirectTo: "https://break-dish.example/password-reset.html"
  });
  assert.equal(request[1].credentials, "omit");
  assert.equal(request[1].referrerPolicy, "no-referrer");
  assert.equal(JSON.stringify(result).includes("player@example.test"), false);
});

test("reset request gives the same success outcome for any successful API response", async () => {
  for (const payload of [
    { status: true, message: "If this email exists…" },
    { status: true, message: "synthetic alternate response" },
    {}
  ]) {
    assert.equal(await requestPasswordReset({ request: async () => ({ response: { ok: true, status: 200 }, payload }) }, "player@example.test", "https://break-dish.example/password-reset.html"), "submitted");
  }
  assert.match(PASSWORD_RECOVERY_MESSAGES.requestSubmitted, /does not confirm whether the address has an account or whether an email was delivered/);
});

test("reset request maps rate limits and failures to fixed safe outcomes", async () => {
  assert.equal(await requestPasswordReset({ request: async () => ({ response: { ok: false, status: 429 }, payload: { error: "private" } }) }, "player@example.test", "https://break-dish.example/password-reset.html"), "rate-limited");
  assert.equal(await requestPasswordReset({ request: async () => ({ response: { ok: false, status: 400 }, payload: { error: "Reset password isn't enabled" } }) }, "player@example.test", "https://break-dish.example/password-reset.html"), "unavailable");
  assert.equal(await requestPasswordReset({ request: async () => { throw new Error("synthetic secret-bearing failure"); } }, "player@example.test", "https://break-dish.example/password-reset.html"), "unavailable");
  assert.equal(await requestPasswordReset({ request: async () => ({ response: { ok: true } }) }, "", "https://break-dish.example/password-reset.html"), "unavailable");
});

test("new password mismatch or invalid length never sends a reset request", async () => {
  let calls = 0;
  const api = { request: async () => { calls += 1; return { response: { ok: true } }; } };
  assert.equal(await completePasswordReset(api, { token: "synthetic-token", newPassword: "long-enough-password", confirmation: "different-password" }), "password-mismatch");
  assert.equal(await completePasswordReset(api, { token: "synthetic-token", newPassword: "short", confirmation: "short" }), "invalid-password");
  assert.equal(calls, 0);
});

test("reset completion posts the token in the body, omits session credentials and returns no secret", async () => {
  let request;
  const result = await completePasswordReset({ request: async (...args) => {
    request = args;
    return { response: { ok: true, status: 200 }, payload: { token: "must-not-be-rendered" } };
  } }, { token: "synthetic-reset-token", newPassword: "long-enough-password", confirmation: "long-enough-password" });

  assert.equal(result, "success");
  assert.equal(request[0], "/api/auth/reset-password");
  assert.equal(request[1].method, "POST");
  assert.deepEqual(JSON.parse(request[1].body), { token: "synthetic-reset-token", newPassword: "long-enough-password" });
  assert.equal(request[1].credentials, "omit");
  assert.equal(request[1].referrerPolicy, "no-referrer");
  assert.equal(JSON.stringify(result).includes("synthetic-reset-token"), false);
});

test("invalid reset links and API errors fail safely without disclosing response data", async () => {
  let calls = 0;
  const api = { request: async () => { calls += 1; return { response: { ok: false, status: 400 }, payload: { error: "secret-bearing response" } }; } };
  assert.equal(await completePasswordReset(api, { token: "", newPassword: "long-enough-password", confirmation: "long-enough-password" }), "invalid-link");
  assert.equal(calls, 0);
  assert.equal(await completePasswordReset(api, { token: "synthetic-token", newPassword: "long-enough-password", confirmation: "long-enough-password" }), "invalid-link");
  assert.equal(await completePasswordReset({ request: async () => ({ response: { ok: false, status: 503 }, payload: { error: "secret-bearing response" } }) }, { token: "synthetic-token", newPassword: "long-enough-password", confirmation: "long-enough-password" }), "unavailable");
  assert.equal(await completePasswordReset({ request: async () => ({ response: { ok: false, status: 429 } }) }, { token: "synthetic-token", newPassword: "long-enough-password", confirmation: "long-enough-password" }), "rate-limited");
});
