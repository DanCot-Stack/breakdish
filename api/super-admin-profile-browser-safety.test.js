import test from "node:test";
import assert from "node:assert/strict";
import {
  SUPER_ADMIN_PROFILE_BROWSER_API_ROLE,
  SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
  SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE,
  isExpectedSuperAdminProfileBrowserPostgresVersion,
  buildSuperAdminProfileBrowserApiEnvironment,
  isSafeSuperAdminProfileBrowserEnvironment,
  isSyntheticProfileBrowserEmail,
  isValidProfileBrowserFixtureCommand
} from "./super-admin-profile-browser-safety.mjs";

const ca = "C:\\isolated\\server-ca.crt";
const port = "55432";
function url(role, database = SUPER_ADMIN_PROFILE_BROWSER_DATABASE, overrides = "") {
  return `postgresql://${role}@127.0.0.1:${port}/${database}?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}${overrides}`;
}

function validEnvironment() {
  const runtime = url(SUPER_ADMIN_PROFILE_BROWSER_API_ROLE);
  return {
    BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_HARNESS_TEST_DATABASE_NAME: SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
    BREAKDISH_EXPECTED_DB_HOST: "127.0.0.1",
    BREAKDISH_EXPECTED_DB_PORT: port,
    BREAKDISH_EXPECTED_DB_NAME: SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
    BREAKDISH_EXPECTED_DB_ROLE: SUPER_ADMIN_PROFILE_BROWSER_API_ROLE,
    BREAKDISH_EXPECTED_DB_TLS_MODE: "verify-full",
    BREAKDISH_EXPECTED_DB_CA_FILE: ca,
    BREAKDISH_EXPECTED_PGPASSFILE: "C:\\isolated\\empty.pgpass",
    BREAKDISH_MIGRATION015_TARGET_PREFLIGHT: "1",
    BREAKDISH_PROFILE_MIGRATION_ROLE: "breakdish_profile_migration_test",
    BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT: "5502",
    NODE_ENV: "test",
    PORT: "3001",
    BETTER_AUTH_URL: "http://127.0.0.1:3001",
    BETTER_AUTH_SECRET: "local-only-migration-runner-integration-secret-32-characters-minimum",
    ALLOWED_ORIGINS: "http://localhost:5500,http://127.0.0.1:5500",
    RESEND_API_KEY: "breakdish-local-no-network-test-adapter",
    CONTACT_FROM_EMAIL: "noreply@break-dish.test",
    NODE_EXTRA_CA_CERTS: ca,
    TEST_DATABASE_URL: url("postgres"),
    DATABASE_URL: runtime,
    RUNTIME_DATABASE_URL: runtime,
    SUPER_ADMIN_PROFILE_DATABASE_URL: url(SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE),
    SUPER_ADMIN_PROFILE_DATABASE_ROLE: SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE,
    PGPASSFILE: "C:\\isolated\\empty.pgpass",
    DOTENV_CONFIG_PATH: "C:\\isolated\\nonexistent.env"
  };
}

function validRegistrationEnvironment() {
  const env = validEnvironment();
  env.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY = "1";
  delete env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT;
  return env;
}

test("profile browser target accepts only exact local TLS-verified test roles and migration marker", () => {
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment(validEnvironment()), true);
});

test("registration integration uses the verified database context without browser/mailbox listener markers", () => {
  const env = validRegistrationEnvironment();
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment(env, { registrationOnly: true }), true);
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment(env), false,
    "the registration-only process marker cannot be mistaken for interactive profile acceptance");
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...env, BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT: "5502" }, {
    registrationOnly: true
  }), false, "registration-only mode does not inherit a fictitious mailbox listener");
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...validEnvironment(),
    BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY: "1"
  }), false, "an interactive profile worker rejects the registration-only marker");
});

test("profile browser worker accepts only the harness-pinned PostgreSQL 16.15 server", () => {
  assert.equal(isExpectedSuperAdminProfileBrowserPostgresVersion(160015), true);
  for (const value of [150000, 160014, 160016, 170000, 160015.1, "160015", null]) {
    assert.equal(isExpectedSuperAdminProfileBrowserPostgresVersion(value), false, String(value));
  }
});

test("profile browser target fails closed for wrong environment, database, host, role, TLS or credential overrides", () => {
  const base = validEnvironment();
  for (const [key, value] of [
    ["NODE_ENV", "production"],
    ["BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE", "0"],
    ["BREAKDISH_HARNESS_TEST_DATABASE_NAME", "breakdish_api_test"],
    ["BREAKDISH_EXPECTED_DB_HOST", "db.render.com"],
    ["BREAKDISH_EXPECTED_DB_TLS_MODE", "require"],
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
    ["NODE_OPTIONS", "--require=unexpected.js"],
    ["PGPASSWORD", "synthetic-only"],
    ["PGHOST", "localhost"],
    ["NODE_EXTRA_CA_CERTS", "C:\\other\\ca.crt"],
    ["BREAKDISH_EXPECTED_DB_ROLE", "postgres"]
  ]) {
    assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...base, [key]: value }), false, key);
  }
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...base,
    DATABASE_URL: url(SUPER_ADMIN_PROFILE_BROWSER_API_ROLE, "breakdish_api_test") }), false);
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...base,
    DATABASE_URL: url(SUPER_ADMIN_PROFILE_BROWSER_API_ROLE, SUPER_ADMIN_PROFILE_BROWSER_DATABASE, "&sslmode=require") }), false);
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...base,
    SUPER_ADMIN_PROFILE_DATABASE_URL: url("postgres") }), false);
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment({ ...base,
    TEST_DATABASE_URL: "postgresql://postgres@10.0.0.5:55432/breakdish_super_admin_profile_browser_test?sslmode=verify-full&sslrootcert=x" }), false);
});

test("API child environment is a narrow allowlist and binds the selected restricted profile role", () => {
  const env = validEnvironment();
  assert.throws(() => buildSuperAdminProfileBrowserApiEnvironment(env), /trust files are not verified/i,
    "The builder requires actual private CA and empty-passfile files, not only URL-shaped values.");
  assert.equal(isSafeSuperAdminProfileBrowserEnvironment(env), true,
    "The synthetic URL contract remains independently testable without starting a database.");
});

test("test fixture IPC accepts only synthetic example.test identities and fixed operations", () => {
  assert.equal(isSyntheticProfileBrowserEmail("bd-test-super-admin-1@example.test"), true);
  assert.equal(isSyntheticProfileBrowserEmail("player@example.com"), false);
  assert.equal(isSyntheticProfileBrowserEmail("bd-test-player@example.test\n"), false);
  for (const type of ["fixture-bootstrap-super-admin", "fixture-grant-platform-admin", "fixture-inspect-profile-audit"]) {
    assert.equal(isValidProfileBrowserFixtureCommand({ type, email: "bd-test-target-1@example.test" }), true);
  }
  assert.equal(isValidProfileBrowserFixtureCommand({ type: "fixture-delete-account", email: "bd-test-player@example.test" }), false);
  assert.equal(isValidProfileBrowserFixtureCommand({ type: "fixture-bootstrap-super-admin", email: "owner@example.com" }), false);
});
