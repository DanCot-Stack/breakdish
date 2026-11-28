import test from "node:test";
import assert from "node:assert/strict";
import { betterAuth } from "better-auth";
import { createAuth } from "./auth-factory.js";
import { buildAccountBrowserAuthOptions } from "./core-pilot-account-server.mjs";
import { GUARDED_RESEND_TEST_RECIPIENT, GUARDED_RESEND_TEST_SENDER } from "./guarded-resend-email-test.mjs";

const database = {};
const baseEnv = {
  BETTER_AUTH_SECRET: "development-secret-value-with-more-than-32-characters",
  BETTER_AUTH_URL: "http://localhost:3001",
  ALLOWED_ORIGINS: "http://localhost:5500",
  NODE_ENV: "development"
};

test("authentication requires a database, a strong secret and a configured base URL", () => {
  assert.throws(() => createAuth({ env: baseEnv }), /DATABASE_URL/);
  assert.throws(() => createAuth({ env: { ...baseEnv, BETTER_AUTH_SECRET: "short" }, database }), /32 characters/);
  assert.throws(() => createAuth({ env: { ...baseEnv, BETTER_AUTH_URL: "" }, database }), /BETTER_AUTH_URL/);
  assert.throws(() => createAuth({ env: { ...baseEnv, BETTER_AUTH_URL: "https://user:password@example.test" }, database }), /valid absolute URL/);
  assert.throws(() => createAuth({ env: { ...baseEnv, ALLOWED_ORIGINS: "https://example.test/path" }, database }), /exact website origins/);
});

test("production authentication requires email delivery for verification and recovery", () => {
  assert.throws(() => createAuth({ env: { ...baseEnv, NODE_ENV: "production", BETTER_AUTH_URL: "https://api.example.test" }, database }), /email delivery/);
  assert.throws(() => createAuth({ env: { ...baseEnv, NODE_ENV: "production", BETTER_AUTH_URL: "http://api.example.test" }, database }), /HTTPS/);
});

test("an ordinary non-production API cannot activate Resend through credentials or an injected client", () => {
  const fakeClient = { emails: { async send() { return { data: { id: "unused" }, error: null }; } } };
  assert.throws(() => createAuth({
    env: { ...baseEnv, RESEND_API_KEY: "re_syntheticSendingKeyForNoNetworkTests123", CONTACT_FROM_EMAIL: "auth@breakdish-owned.testdomain" },
    database,
    resendClient: fakeClient
  }), /separately guarded Resend test mode/);
  assert.throws(() => createAuth({
    env: { ...baseEnv, CONTACT_FROM_EMAIL: "auth@breakdish-owned.testdomain" },
    database,
    resendClient: fakeClient
  }), /separately guarded Resend test mode/);
});

test("the account test mail adapter stays in memory and rejects provider-shaped credentials", async () => {
  const delivered = [];
  const localClient = {
    emails: {
      async send(message) {
        delivered.push({ to: message.to, subject: message.subject });
        return { data: { id: "local-test-mail" }, error: null };
      }
    }
  };
  const options = buildAccountBrowserAuthOptions({
    env: {
      ...baseEnv,
      NODE_ENV: "test",
      RESEND_API_KEY: "",
      CONTACT_FROM_EMAIL: "noreply@break-dish.test"
    },
    database,
    resendClient: localClient
  });

  assert.equal(options.env.RESEND_API_KEY, "breakdish-local-no-network-test-adapter");
  assert.equal(options.resendClient, localClient);
  const auth = createAuth(options);
  await auth.$context.catch(() => null);
  assert.equal(auth.options.emailAndPassword.requireEmailVerification, true);
  await auth.options.emailVerification.sendVerificationEmail({
    user: { email: "player@example.test" },
    url: "http://127.0.0.1/verify?token=synthetic-local-token"
  });
  assert.deepEqual(delivered, [{
    to: ["player@example.test"],
    subject: "Verify your BREAK DISH account"
  }]);

  assert.throws(() => createAuth({
    ...options,
    env: { ...options.env, RESEND_API_KEY: "re_synthetic_test_key_not_for_delivery" }
  }), /separately guarded Resend test mode/);
});

test("production authentication uses a fixed 14-day session and secure cookies", async () => {
  const auth = createAuth({
    env: {
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: "x".repeat(32),
      BETTER_AUTH_URL: "https://api.break-dish.com",
      ALLOWED_ORIGINS: "https://break-dish.com",
      RESEND_API_KEY: "test-key",
      CONTACT_FROM_EMAIL: "noreply@break-dish.com"
    },
    database: {},
    resendClient: { emails: { async send() { return { data: { id: "test" }, error: null }; } } }
  });

  assert.equal(auth.options.session.expiresIn, 60 * 60 * 24 * 14);
  assert.equal(auth.options.session.disableSessionRefresh, true);
  assert.equal(auth.options.advanced.useSecureCookies, true,
    "Remember me must preserve Better Auth's secure production-cookie configuration.");
  await auth.$context.catch(() => null);
});

test("password recovery is configured to revoke all prior sessions", async () => {
  const auth = createAuth({ env: baseEnv, database });
  assert.equal(auth.options.emailAndPassword.revokeSessionsOnPasswordReset, true,
    "A successful password reset must invalidate sessions that may have been compromised.");
  await auth.$context.catch(() => null);
});

test("verification and password-reset delivery failures produce safe operation categories", async () => {
  let call = 0;
  const auth = createAuth({
    env: {
      ...baseEnv,
      RESEND_API_KEY: "synthetic-no-network-key",
      CONTACT_FROM_EMAIL: "noreply@break-dish.test"
    },
    database,
    resendClient: {
      emails: {
        async send() {
          call += 1;
          if (call === 1) throw new Error("synthetic-provider-secret-detail");
          if (call === 2) return {
            data: null,
            error: Object.assign(new Error("synthetic-provider-private-response"), { statusCode: 429 })
          };
          if (call === 3) return {
            data: null,
            error: Object.assign(new Error("synthetic-provider-private-response"), { statusCode: 403 })
          };
          return { data: {}, error: null };
        }
      }
    }
  });
  await auth.$context.catch(() => null);
  const errors = [];
  const originalError = console.error;
  console.error = (...values) => errors.push(values);
  try {
    await assert.rejects(auth.options.emailVerification.sendVerificationEmail({
      user: { email: "player@example.test" },
      url: "https://api.example.test/api/auth/verify-email?token=synthetic-verification-token"
    }), /authentication email could not be sent/);
    await assert.rejects(auth.options.emailAndPassword.sendResetPassword({
      user: { email: "player@example.test" },
      url: "https://api.example.test/api/auth/reset-password/synthetic-reset-token"
    }), /authentication email could not be sent/);
    await assert.rejects(auth.options.emailVerification.sendVerificationEmail({
      user: { email: "player@example.test" }, url: "https://api.example.test/verify?token=private"
    }), /authentication email could not be sent/);
    await assert.rejects(auth.options.emailVerification.sendVerificationEmail({
      user: { email: "player@example.test" }, url: "https://api.example.test/verify?token=private"
    }), /authentication email could not be sent/);
  } finally {
    console.error = originalError;
  }

  assert.equal(auth.options.emailAndPassword.requireEmailVerification, true);
  assert.equal(auth.options.emailVerification.sendOnSignUp, true);
  assert.equal(auth.options.emailVerification.expiresIn, 60 * 60);
  assert.deepEqual(errors, [
    ["BREAK DISH authentication email delivery failed.", {
      operation: "verification", category: "provider-transport-or-sdk"
    }],
    ["BREAK DISH authentication email delivery failed.", {
      operation: "password-reset", category: "provider-rate-limited", providerStatusCode: 429
    }],
    ["BREAK DISH authentication email delivery failed.", {
      operation: "verification", category: "provider-authorization", providerStatusCode: 403
    }],
    ["BREAK DISH authentication email delivery failed.", {
      operation: "verification", category: "provider-response-invalid"
    }]
  ]);
  assert.doesNotMatch(JSON.stringify(errors), /synthetic-provider-secret-detail|synthetic-provider-private-response|player@example\.test|synthetic-verification-token|synthetic-reset-token|api\.example\.test/u);
});

test("configured verification and reset callbacks wait for successful provider acceptance", async () => {
  const messages = [];
  const auth = createAuth({
    env: {
      ...baseEnv,
      RESEND_API_KEY: "synthetic-no-network-key",
      CONTACT_FROM_EMAIL: "noreply@break-dish.test"
    },
    database,
    resendClient: {
      emails: {
        async send(message) {
          messages.push(message);
          return { data: { id: `synthetic-message-${messages.length}` }, error: null };
        }
      }
    }
  });
  await auth.$context.catch(() => null);

  await auth.options.emailVerification.sendVerificationEmail({
    user: { email: "player@example.test" }, url: "https://api.example.test/verify"
  });
  await auth.options.emailAndPassword.sendResetPassword({
    user: { email: "player@example.test" }, url: "https://api.example.test/reset"
  });

  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.subject), [
    "Verify your BREAK DISH account",
    "Reset your BREAK DISH password"
  ]);
  assert.ok(messages.every((message) => message.to[0] === "player@example.test"));
});

function guardedResendEnvironment() {
  const caFile = "C:\\private-breakdish-test\\local-postgres-ca.pem";
  const port = "55432";
  const databaseUrl = `postgresql://postgres@127.0.0.1:${port}/breakdish_account_journey_test?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`;
  return {
    ...baseEnv,
    NODE_ENV: "test",
    BETTER_AUTH_URL: "http://127.0.0.1:3001",
    ALLOWED_ORIGINS: "http://localhost:5500,http://127.0.0.1:5500",
    DATABASE_URL: databaseUrl,
    TEST_DATABASE_URL: databaseUrl,
    BREAKDISH_RESEND_REAL_EMAIL_TEST: "1",
    BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_HARNESS_TEST_DATABASE_NAME: "breakdish_account_journey_test",
    BREAKDISH_EXPECTED_DB_HOST: "127.0.0.1",
    BREAKDISH_EXPECTED_DB_PORT: port,
    BREAKDISH_EXPECTED_DB_NAME: "breakdish_account_journey_test",
    BREAKDISH_EXPECTED_DB_ROLE: "postgres",
    BREAKDISH_EXPECTED_DB_TLS_MODE: "verify-full",
    BREAKDISH_EXPECTED_DB_CA_FILE: caFile,
    BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED: "1",
    BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED: "1",
    BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED: "1",
    BREAKDISH_RESEND_RECIPIENT_AUTHORIZED: "1",
    BREAKDISH_RESEND_TEST_KEY_CONFIRMED: "1",
    RESEND_API_KEY: "re_syntheticSendingKeyForNoNetworkTests123",
    RESEND_SENDER_DOMAIN: "break-dish.com",
    RESEND_TEST_RECIPIENT: GUARDED_RESEND_TEST_RECIPIENT,
    RESEND_TEST_RECIPIENT_CONFIRMATION: GUARDED_RESEND_TEST_RECIPIENT,
    CONTACT_FROM_EMAIL: GUARDED_RESEND_TEST_SENDER
  };
}

test("real Resend mode requires the guarded live disposable-database verification", () => {
  const env = guardedResendEnvironment();
  assert.throws(() => createAuth({ env, database }), /configuration is not verified/);
  assert.throws(() => createAuth({
    env: { ...env, DATABASE_URL: "postgresql://postgres@db.example.net/app?sslmode=verify-full", TEST_DATABASE_URL: "postgresql://postgres@db.example.net/app?sslmode=verify-full" },
    database,
    guardedResendDatabaseIdentityVerified: true
  }), /configuration is not verified/);
});

test("real Resend callbacks reject every other recipient before provider call and permit both auth email types for the one inbox", async () => {
  const messages = [];
  const diagnostics = [];
  const auth = createAuth({
    env: guardedResendEnvironment(),
    database,
    guardedResendDatabaseIdentityVerified: true,
    resendClient: { emails: { async send(message) { messages.push(message); return { data: { id: "synthetic-accepted" }, error: null }; } } },
    onEmailDeliveryDiagnostic: (diagnostic) => diagnostics.push(diagnostic)
  });
  await auth.$context.catch(() => null);

  await assert.rejects(auth.options.emailVerification.sendVerificationEmail({
    user: { email: "unauthorized@example.invalid" }, url: "https://private.invalid/verify?token=synthetic-secret"
  }), /authentication email could not be sent/);
  assert.equal(messages.length, 0, "an unapproved address must be rejected before the provider is called");
  assert.deepEqual(diagnostics, [{ operation: "verification", category: "recipient-not-allowlisted" }]);

  await auth.options.emailVerification.sendVerificationEmail({
    user: { email: GUARDED_RESEND_TEST_RECIPIENT }, url: "https://private.invalid/verify?token=synthetic-secret"
  });
  await auth.options.emailAndPassword.sendResetPassword({
    user: { email: GUARDED_RESEND_TEST_RECIPIENT }, url: "https://private.invalid/reset/synthetic-secret"
  });
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.to[0]), [
    GUARDED_RESEND_TEST_RECIPIENT, GUARDED_RESEND_TEST_RECIPIENT
  ]);
  assert.equal(auth.options.emailAndPassword.requireEmailVerification, true);
  assert.equal(auth.options.emailVerification.sendOnSignUp, true);
  assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic-secret|other@breakdish-owned/u);
});

test("guarded real-email sender enforces the per-session send cap without another provider call", async () => {
  let providerCalls = 0;
  const auth = createAuth({
    env: guardedResendEnvironment(),
    database,
    guardedResendDatabaseIdentityVerified: true,
    resendClient: { emails: { async send() { providerCalls += 1; return { data: { id: `synthetic-${providerCalls}` }, error: null }; } } }
  });
  await auth.$context.catch(() => null);
  for (let index = 0; index < 5; index += 1) {
    await auth.options.emailVerification.sendVerificationEmail({
      user: { email: GUARDED_RESEND_TEST_RECIPIENT }, url: "https://private.invalid/verify"
    });
  }
  await assert.rejects(auth.options.emailAndPassword.sendResetPassword({
    user: { email: GUARDED_RESEND_TEST_RECIPIENT }, url: "https://private.invalid/reset"
  }), /authentication email could not be sent/);
  assert.equal(providerCalls, 5);
});

test("Better Auth sets persistent or browser-session cookies according to Remember me", async () => {
  const auth = betterAuth({
    appName: "BREAK DISH test",
    baseURL: "https://api.break-dish.com",
    secret: "local-test-only-secret-with-more-than-32-characters",
    trustedOrigins: ["https://break-dish.com"],
    session: {
      expiresIn: 60 * 60 * 24 * 14,
      disableSessionRefresh: true
    },
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    advanced: { useSecureCookies: true }
  });
  const email = `remember-me-${crypto.randomUUID()}@example.test`;
  const headers = { origin: "https://break-dish.com", "content-type": "application/json" };
  const post = (route, body) => auth.handler(new Request(`https://api.break-dish.com/api/auth/${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  }));

  const registration = await post("sign-up/email", {
    name: "Cookie Test",
    email,
    password: "correct-horse-battery-staple"
  });
  assert.equal(registration.status, 200, "The isolated in-memory test account should register.");

  const getSessionCookie = (response) => {
    const setCookie = response.headers.getSetCookie().find((line) =>
      /^__Secure-better-auth\.session_token=/i.test(line)
    );
    assert.ok(setCookie, "Better Auth should issue its secure session cookie.");
    return setCookie.slice(setCookie.indexOf(";") + 1).split(";").map((part) => part.trim());
  };
  const assertSecureCookieAttributes = (attributes) => {
    assert.ok(attributes.some((part) => /^path=\/$/i.test(part)), "The cookie path should cover API routes.");
    assert.ok(attributes.some((part) => /^httponly$/i.test(part)), "The session cookie must remain HttpOnly.");
    assert.ok(attributes.some((part) => /^secure$/i.test(part)), "The production session cookie must remain Secure.");
    assert.ok(attributes.some((part) => /^samesite=lax$/i.test(part)), "The cookie should retain Better Auth's same-site protection.");
    assert.ok(!attributes.some((part) => /^domain=/i.test(part)), "The API session cookie should remain host-only.");
  };

  const browserSession = await post("sign-in/email", {
    email,
    password: "correct-horse-battery-staple",
    rememberMe: false
  });
  assert.equal(browserSession.status, 200, "Login with Remember me unchecked should succeed.");
  const browserAttributes = getSessionCookie(browserSession);
  assertSecureCookieAttributes(browserAttributes);
  assert.ok(!browserAttributes.some((part) => /^(?:max-age|expires)=/i.test(part)),
    "Unchecked Remember me must not persist the session cookie across browser restarts.");

  const rememberedSession = await post("sign-in/email", {
    email,
    password: "correct-horse-battery-staple",
    rememberMe: true
  });
  assert.equal(rememberedSession.status, 200, "Login with Remember me checked should succeed.");
  const rememberedAttributes = getSessionCookie(rememberedSession);
  assertSecureCookieAttributes(rememberedAttributes);
  const maxAge = rememberedAttributes.find((part) => /^max-age=/i.test(part));
  assert.equal(maxAge, "Max-Age=1209600", "Remembered sessions should persist for the configured 14-day maximum.");
  assert.ok(!rememberedAttributes.some((part) => /^expires=/i.test(part)) ||
    Date.parse(rememberedAttributes.find((part) => /^expires=/i.test(part)).slice("Expires=".length)) <= Date.now() + 14 * 24 * 60 * 60 * 1000 + 5_000,
  "Any persistent Expires value must not exceed the configured 14-day maximum.");
});
