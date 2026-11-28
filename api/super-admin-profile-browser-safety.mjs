import { lstatSync } from "node:fs";
import { resolve } from "node:path";

export const SUPER_ADMIN_PROFILE_BROWSER_DATABASE = "breakdish_super_admin_profile_browser_test";
export const SUPER_ADMIN_PROFILE_BROWSER_API_ROLE = "breakdish_api_runtime_test";
export const SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE = "breakdish_super_admin_profile_test";
export const SUPER_ADMIN_PROFILE_BROWSER_POSTGRES_VERSION = 160015;

export function isExpectedSuperAdminProfileBrowserPostgresVersion(value) {
  return Number.isInteger(value) && value === SUPER_ADMIN_PROFILE_BROWSER_POSTGRES_VERSION;
}

function safeDatabaseUrl(value, { role, database, expectedHost, expectedPort, expectedCa }) {
  try {
    const url = new URL(value);
    const queryKeys = [...url.searchParams.keys()].sort();
    return url.protocol === "postgresql:" && url.hostname === expectedHost &&
      url.port === expectedPort && decodeURIComponent(url.pathname.slice(1)) === database &&
      decodeURIComponent(url.username) === role && url.password === "" &&
      url.searchParams.get("sslmode") === "verify-full" &&
      url.searchParams.get("sslrootcert") === expectedCa &&
      url.searchParams.size === 2 && queryKeys.join(",") === "sslmode,sslrootcert" &&
      url.searchParams.getAll("sslmode").length === 1 && url.searchParams.getAll("sslrootcert").length === 1 &&
      !url.searchParams.has("options") && !url.searchParams.has("role");
  } catch {
    return false;
  }
}

export function isSafeSuperAdminProfileBrowserEnvironment(env, { registrationOnly = false } = {}) {
  try {
    if (!env || env.BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE !== "1" ||
        (registrationOnly ? env.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY !== "1"
          : env.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY === "1") ||
        env.NODE_ENV !== "test" || env.PORT !== "3001" ||
        env.BETTER_AUTH_URL !== "http://127.0.0.1:3001" ||
        env.BETTER_AUTH_SECRET !== "local-only-migration-runner-integration-secret-32-characters-minimum" ||
        env.ALLOWED_ORIGINS !== "http://localhost:5500,http://127.0.0.1:5500" ||
        env.RESEND_API_KEY !== "breakdish-local-no-network-test-adapter" ||
        env.CONTACT_FROM_EMAIL !== "noreply@break-dish.test" ||
        env.BREAKDISH_HARNESS_TEST_DATABASE_NAME !== SUPER_ADMIN_PROFILE_BROWSER_DATABASE ||
        env.BREAKDISH_EXPECTED_DB_HOST !== "127.0.0.1" ||
        env.BREAKDISH_EXPECTED_DB_NAME !== SUPER_ADMIN_PROFILE_BROWSER_DATABASE ||
        env.BREAKDISH_EXPECTED_DB_ROLE !== SUPER_ADMIN_PROFILE_BROWSER_API_ROLE ||
        env.BREAKDISH_EXPECTED_DB_TLS_MODE !== "verify-full" ||
        !env.BREAKDISH_EXPECTED_DB_PORT || !env.BREAKDISH_EXPECTED_DB_CA_FILE ||
        env.NODE_EXTRA_CA_CERTS !== env.BREAKDISH_EXPECTED_DB_CA_FILE ||
        env.NODE_OPTIONS || env.NODE_TLS_REJECT_UNAUTHORIZED ||
        env.PGHOST || env.PGHOSTADDR || env.PGPORT || env.PGUSER || env.PGPASSWORD ||
        env.PGDATABASE || env.PGSSLMODE || env.PGSSLROOTCERT || env.PGSERVICE || env.PGSERVICEFILE ||
        env.BREAKDISH_MIGRATION015_TARGET_PREFLIGHT !== "1" ||
        !env.BREAKDISH_EXPECTED_PGPASSFILE || env.PGPASSFILE !== env.BREAKDISH_EXPECTED_PGPASSFILE ||
        !env.DOTENV_CONFIG_PATH) return false;

    const common = {
      database: SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
      expectedHost: "127.0.0.1",
      expectedPort: env.BREAKDISH_EXPECTED_DB_PORT,
      expectedCa: env.BREAKDISH_EXPECTED_DB_CA_FILE
    };
    const testUrlMatches = safeDatabaseUrl(env.TEST_DATABASE_URL, { ...common, role: "postgres" });
    const runtimeUrlMatches = safeDatabaseUrl(env.DATABASE_URL, { ...common, role: SUPER_ADMIN_PROFILE_BROWSER_API_ROLE });
    const mailboxMarkerMatches = registrationOnly
      ? env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT === undefined
      : typeof env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT === "string" &&
        /^55(?:0[1-9]|10)$/u.test(env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT);
    return testUrlMatches &&
      env.DATABASE_URL === env.RUNTIME_DATABASE_URL &&
      runtimeUrlMatches &&
      env.SUPER_ADMIN_PROFILE_DATABASE_ROLE === SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE &&
      safeDatabaseUrl(env.SUPER_ADMIN_PROFILE_DATABASE_URL, {
        ...common,
        role: SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE
      }) &&
      env.BREAKDISH_PROFILE_MIGRATION_ROLE === "breakdish_profile_migration_test" &&
      mailboxMarkerMatches;
  } catch {
    return false;
  }
}

export function buildSuperAdminProfileBrowserApiEnvironment(env, { registrationOnly = false } = {}) {
  if (!isSafeSuperAdminProfileBrowserEnvironment(env, { registrationOnly })) {
    throw new Error("The guarded Super Admin profile browser target is not verified.");
  }
  let trustAndPassfileVerified = false;
  let dotenvFileAbsent = false;
  try {
    const ca = lstatSync(env.BREAKDISH_EXPECTED_DB_CA_FILE);
    const passwordFile = lstatSync(env.PGPASSFILE);
    trustAndPassfileVerified = ca.isFile() && !ca.isSymbolicLink() && ca.size > 0 &&
      passwordFile.isFile() && !passwordFile.isSymbolicLink() && passwordFile.size === 0 &&
      resolve(env.PGPASSFILE) === resolve(env.BREAKDISH_EXPECTED_PGPASSFILE);
  } catch {
    trustAndPassfileVerified = false;
  }
  try {
    lstatSync(env.DOTENV_CONFIG_PATH);
  } catch (error) {
    dotenvFileAbsent = error?.code === "ENOENT";
  }
  if (!trustAndPassfileVerified || !dotenvFileAbsent) {
    throw new Error("The guarded Super Admin profile browser trust files are not verified.");
  }
  const child = Object.create(null);
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) {
    if (env[name]) child[name] = env[name];
  }
  Object.assign(child, {
    DATABASE_URL: env.DATABASE_URL,
    RUNTIME_DATABASE_URL: env.RUNTIME_DATABASE_URL,
    TEST_DATABASE_URL: env.TEST_DATABASE_URL,
    SUPER_ADMIN_PROFILE_DATABASE_URL: env.SUPER_ADMIN_PROFILE_DATABASE_URL,
    SUPER_ADMIN_PROFILE_DATABASE_ROLE: SUPER_ADMIN_PROFILE_BROWSER_PROFILE_ROLE,
    BREAKDISH_PROFILE_MIGRATION_ROLE: "breakdish_profile_migration_test",
    BREAKDISH_HARNESS_TEST_DATABASE_NAME: SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
    BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE: "1",
    BREAKDISH_MIGRATION015_TARGET_PREFLIGHT: "1",
    BREAKDISH_EXPECTED_DB_HOST: "127.0.0.1",
    BREAKDISH_EXPECTED_DB_PORT: env.BREAKDISH_EXPECTED_DB_PORT,
    BREAKDISH_EXPECTED_DB_NAME: SUPER_ADMIN_PROFILE_BROWSER_DATABASE,
    BREAKDISH_EXPECTED_DB_ROLE: SUPER_ADMIN_PROFILE_BROWSER_API_ROLE,
    BREAKDISH_EXPECTED_DB_TLS_MODE: "verify-full",
    BREAKDISH_EXPECTED_DB_CA_FILE: env.BREAKDISH_EXPECTED_DB_CA_FILE,
    BREAKDISH_EXPECTED_PGPASSFILE: env.BREAKDISH_EXPECTED_PGPASSFILE,
    PGPASSFILE: env.PGPASSFILE,
    DOTENV_CONFIG_PATH: env.DOTENV_CONFIG_PATH,
    NODE_EXTRA_CA_CERTS: env.BREAKDISH_EXPECTED_DB_CA_FILE,
    NODE_ENV: "test",
    PORT: "3001",
    BETTER_AUTH_URL: "http://127.0.0.1:3001",
    BETTER_AUTH_SECRET: "local-only-migration-runner-integration-secret-32-characters-minimum",
    ALLOWED_ORIGINS: "http://localhost:5500,http://127.0.0.1:5500",
    RESEND_API_KEY: "breakdish-local-no-network-test-adapter",
    CONTACT_FROM_EMAIL: "noreply@break-dish.test"
  });
  if (registrationOnly) {
    child.BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY = "1";
  } else {
    child.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT = env.BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT;
  }
  return child;
}

export function isSyntheticProfileBrowserEmail(value) {
  return typeof value === "string" && value.length <= 100 &&
    /^bd-test-[a-z0-9][a-z0-9.+-]{0,70}@example\.test$/iu.test(value);
}

export function isValidProfileBrowserFixtureCommand(message) {
  if (!message || typeof message !== "object" || !isSyntheticProfileBrowserEmail(message.email)) return false;
  return message.type === "fixture-bootstrap-super-admin" ||
    message.type === "fixture-grant-platform-admin" ||
    message.type === "fixture-inspect-profile-audit";
}


