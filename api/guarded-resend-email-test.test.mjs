import test from "node:test";
import assert from "node:assert/strict";
import {
  GUARDED_RESEND_TEST_DATABASE,
  GUARDED_RESEND_TEST_RECIPIENT,
  GUARDED_RESEND_TEST_SENDER,
  GUARDED_RESEND_TEST_SENDER_DOMAIN,
  isAllowedGuardedResendRecipient,
  sanitizeResendDeliveryDiagnostic,
  validateGuardedResendEmailTestEnvironment
} from "./guarded-resend-email-test.mjs";

function validEnvironment() {
  const caFile = "C:\\private-breakdish-test\\local-postgres-ca.pem";
  const port = "55432";
  const databaseUrl = `postgresql://postgres@127.0.0.1:${port}/${GUARDED_RESEND_TEST_DATABASE}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caFile)}`;
  return {
    NODE_ENV: "test",
    BREAKDISH_RESEND_REAL_EMAIL_TEST: "1",
    BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_HARNESS_TEST_DATABASE_NAME: GUARDED_RESEND_TEST_DATABASE,
    BREAKDISH_EXPECTED_DB_HOST: "127.0.0.1",
    BREAKDISH_EXPECTED_DB_PORT: port,
    BREAKDISH_EXPECTED_DB_NAME: GUARDED_RESEND_TEST_DATABASE,
    BREAKDISH_EXPECTED_DB_ROLE: "postgres",
    BREAKDISH_EXPECTED_DB_TLS_MODE: "verify-full",
    BREAKDISH_EXPECTED_DB_CA_FILE: caFile,
    BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED: "1",
    DATABASE_URL: databaseUrl,
    TEST_DATABASE_URL: databaseUrl,
    BETTER_AUTH_URL: "http://127.0.0.1:3001",
    ALLOWED_ORIGINS: "http://localhost:5500,http://127.0.0.1:5500",
    RESEND_API_KEY: "re_syntheticSendingKeyForNoNetworkTests123",
    CONTACT_FROM_EMAIL: GUARDED_RESEND_TEST_SENDER,
    RESEND_SENDER_DOMAIN: GUARDED_RESEND_TEST_SENDER_DOMAIN,
    RESEND_TEST_RECIPIENT: GUARDED_RESEND_TEST_RECIPIENT,
    RESEND_TEST_RECIPIENT_CONFIRMATION: GUARDED_RESEND_TEST_RECIPIENT,
    BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED: "1",
    BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED: "1",
    BREAKDISH_RESEND_RECIPIENT_AUTHORIZED: "1",
    BREAKDISH_RESEND_TEST_KEY_CONFIRMED: "1"
  };
}

test("guarded Resend mode accepts only the exact verified disposable TLS test target", () => {
  const env = validEnvironment();
  assert.deepEqual(validateGuardedResendEmailTestEnvironment(env, { databaseIdentityVerified: true }), {
    valid: true,
    category: null
  });
});

test("guarded Resend configuration requires the documented prefix but imposes no suffix length or character set", () => {
  const env = validEnvironment();
  env.RESEND_API_KEY = "re_synthetic.key/+!?";
  assert.equal(validateGuardedResendEmailTestEnvironment(env, { databaseIdentityVerified: true }).valid, true);
  env.RESEND_API_KEY = "re_";
  assert.equal(validateGuardedResendEmailTestEnvironment(env, { databaseIdentityVerified: true }).valid, false);
  env.RESEND_API_KEY = ["re", "xxxxxxxxx"].join("_");
  assert.equal(validateGuardedResendEmailTestEnvironment(env, { databaseIdentityVerified: true }).valid, false);
});

test("guarded Resend mode fails closed for missing live database verification", () => {
  assert.equal(validateGuardedResendEmailTestEnvironment(validEnvironment()).valid, false);
  assert.equal(validateGuardedResendEmailTestEnvironment(validEnvironment(), { databaseIdentityVerified: false }).valid, false);
});

test("guarded Resend mode rejects any non-disposable database identity or TLS downgrade", () => {
  const valid = validEnvironment();
  const cases = [
    { DATABASE_URL: valid.DATABASE_URL.replace("127.0.0.1", "db.example.net"), TEST_DATABASE_URL: valid.TEST_DATABASE_URL.replace("127.0.0.1", "db.example.net") },
    { DATABASE_URL: valid.DATABASE_URL.replace(GUARDED_RESEND_TEST_DATABASE, "breakdish_prod"), TEST_DATABASE_URL: valid.TEST_DATABASE_URL.replace(GUARDED_RESEND_TEST_DATABASE, "breakdish_prod") },
    { BREAKDISH_EXPECTED_DB_NAME: "breakdish_prod" },
    { BREAKDISH_EXPECTED_DB_ROLE: "breakdish_api_runtime_test" },
    { DATABASE_URL: valid.DATABASE_URL.replace("sslmode=verify-full", "sslmode=require"), TEST_DATABASE_URL: valid.TEST_DATABASE_URL.replace("sslmode=verify-full", "sslmode=require") },
    { DATABASE_URL: `${valid.DATABASE_URL}&sslcert=unexpected`, TEST_DATABASE_URL: `${valid.TEST_DATABASE_URL}&sslcert=unexpected` },
    { DATABASE_URL: valid.DATABASE_URL.replace(encodeURIComponent(valid.BREAKDISH_EXPECTED_DB_CA_FILE), encodeURIComponent("C:\\other-ca.pem")) },
    { BREAKDISH_EXPECTED_DB_PORT: "5432" },
    { NODE_ENV: "production" }
  ];
  for (const override of cases) {
    assert.equal(validateGuardedResendEmailTestEnvironment({ ...valid, ...override }, { databaseIdentityVerified: true }).valid, false);
  }
});

test("guarded Resend mode rejects TLS, database, contact-route and inherited-environment overrides", () => {
  const valid = validEnvironment();
  const cases = [
    { NODE_OPTIONS: "--require=unexpected.cjs" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { PGHOST: "db.example.net" },
    { PGPORT: "5432" },
    { PGPASSWORD: "synthetic-test-password" },
    { PGSSLMODE: "require" },
    { PGSERVICE: "unexpected" },
    { CONTACT_TO_EMAIL: "someone@example.net" },
    { BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE: "0" },
    { BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED: "0" }
  ];
  for (const override of cases) {
    assert.equal(validateGuardedResendEmailTestEnvironment({ ...valid, ...override }, { databaseIdentityVerified: true }).valid, false);
  }
});

test("guarded Resend mode requires a sender on the attested domain and complete owner confirmations", () => {
  const valid = validEnvironment();
  const cases = [
    { CONTACT_FROM_EMAIL: "auth@another.testdomain" },
    { RESEND_SENDER_DOMAIN: "another.testdomain" },
    { RESEND_API_KEY: "synthetic-invalid-key" },
    { BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED: "0" },
    { BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED: "0" },
    { BREAKDISH_RESEND_TEST_KEY_CONFIRMED: "0" },
    { BREAKDISH_RESEND_RECIPIENT_AUTHORIZED: "0" },
    { RESEND_TEST_RECIPIENT_CONFIRMATION: "different-recipient@break-dish.com" },
    { CONTACT_FROM_EMAIL: "auth@another.testdomain" },
    { RESEND_SENDER_DOMAIN: "another.testdomain" },
    { RESEND_TEST_RECIPIENT: "other@example.net" },
    { RESEND_TEST_RECIPIENT: "person@example.test" },
    { RESEND_TEST_RECIPIENT: "person@resend.dev" }
  ];
  for (const override of cases) {
    assert.equal(validateGuardedResendEmailTestEnvironment({ ...valid, ...override }, { databaseIdentityVerified: true }).valid, false);
  }
});

test("only the single authorized recipient is accepted, case-insensitively", () => {
  const authorized = GUARDED_RESEND_TEST_RECIPIENT;
  assert.equal(isAllowedGuardedResendRecipient(authorized, authorized), true);
  assert.equal(isAllowedGuardedResendRecipient(authorized.toUpperCase(), authorized), true);
  assert.equal(isAllowedGuardedResendRecipient("other@breakdish.com", authorized), false);
  assert.equal(isAllowedGuardedResendRecipient("person@example.net", "person@example.net"), false);
  assert.equal(isAllowedGuardedResendRecipient("authorized@example.test", "authorized@example.test"), false);
  assert.equal(isAllowedGuardedResendRecipient("authorized@mail.example.com", "authorized@mail.example.com"), false);
  assert.equal(isAllowedGuardedResendRecipient("not-an-email", authorized), false);
});

test("provider diagnostics are fixed, sanitized and exclude unknown categories", () => {
  assert.deepEqual(sanitizeResendDeliveryDiagnostic("verification", "provider-unavailable", 503), {
    operation: "verification", category: "provider-unavailable", providerStatusCode: 503
  });
  assert.deepEqual(sanitizeResendDeliveryDiagnostic("password-reset", "recipient-not-allowlisted"), {
    operation: "password-reset", category: "recipient-not-allowlisted"
  });
  assert.equal(sanitizeResendDeliveryDiagnostic("verification", "private-response-token", 200), null);
});
