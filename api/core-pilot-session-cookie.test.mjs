import test from "node:test";
import assert from "node:assert/strict";
import { findBetterAuthSessionCookie } from "./core-pilot-session-cookie.mjs";

function responseWithCookies(...cookies) {
  return {
    headers: {
      getSetCookie: () => cookies,
      get: () => cookies.join(", ")
    }
  };
}

test("account journey recognises Better Auth's local session cookie name", () => {
  const cookie = "better-auth.session_token=synthetic-session; Path=/; HttpOnly; SameSite=Lax";
  assert.equal(findBetterAuthSessionCookie(responseWithCookies("better-auth.session_data=ignored; Path=/", cookie)), cookie);
});

test("account journey recognises Better Auth's secure session cookie name", () => {
  const cookie = "__Secure-better-auth.session_token=synthetic-session; Path=/; Secure; HttpOnly";
  assert.equal(findBetterAuthSessionCookie(responseWithCookies(cookie)), cookie);
});

test("account journey does not treat signup or unrelated cookies as an authenticated session", () => {
  assert.equal(findBetterAuthSessionCookie(responseWithCookies()), null);
  assert.equal(findBetterAuthSessionCookie(responseWithCookies("session_token=not-the-configured-cookie; Path=/")), null);
  assert.equal(findBetterAuthSessionCookie(responseWithCookies("better-auth.session_data=cache; Path=/")), null);
});

test("account journey can read the combined Set-Cookie fallback without exposing cookie values", () => {
  const cookie = "better-auth.session_token=synthetic-session; Path=/; HttpOnly";
  const response = { headers: { getSetCookie: undefined, get: () => cookie } };
  assert.equal(findBetterAuthSessionCookie(response), cookie);
});
