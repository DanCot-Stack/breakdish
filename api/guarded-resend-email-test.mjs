import { isValidEmailAddress } from "./validation.js";

export const GUARDED_RESEND_TEST_DATABASE = "breakdish_account_journey_test";
export const GUARDED_RESEND_TEST_MAX_SENDS = 5;
// Source tests use synthetic values. A live test target is supplied privately
// for one guarded run and is never embedded in the repository.
export const GUARDED_RESEND_TEST_RECIPIENT = "resend-test-recipient@break-dish.com";
export const GUARDED_RESEND_TEST_SENDER = "resend-test-sender@break-dish.com";
export const GUARDED_RESEND_TEST_SENDER_DOMAIN = "break-dish.com";

const LOCAL_POSTGRES_QUERY_KEYS = new Set(["sslmode", "sslrootcert"]);
const RESERVED_TEST_RECIPIENT_HOSTS = new Set([
  "example", "example.com", "example.net", "example.org", "example.test", "resend.dev", "localhost", "invalid"
]);

function isRealRecipient(value) {
  if (!isValidEmailAddress(value)) return false;
  const domain = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
  return ![...RESERVED_TEST_RECIPIENT_HOSTS].some((reserved) =>
    domain === reserved || domain.endsWith(`.${reserved}`));
}

function parseDisposableDatabaseUrl(raw) {
  try {
    const url = new URL(raw);
    const database = decodeURIComponent(url.pathname.slice(1));
    const keys = [...url.searchParams.keys()];
    return url.protocol === "postgresql:" && url.hostname === "127.0.0.1" &&
      Number.isInteger(Number(url.port)) && Number(url.port) > 0 &&
      url.hash === "" &&
      decodeURIComponent(url.username) === "postgres" && url.password === "" &&
      database === GUARDED_RESEND_TEST_DATABASE &&
      keys.length === 2 && keys.every((key) => LOCAL_POSTGRES_QUERY_KEYS.has(key)) &&
      url.searchParams.get("sslmode") === "verify-full" && Boolean(url.searchParams.get("sslrootcert"))
      ? url
      : null;
  } catch {
    return null;
  }
}

export function isAllowedGuardedResendRecipient(candidate, authorizedRecipient) {
  return isRealRecipient(candidate) && isRealRecipient(authorizedRecipient) &&
    candidate.trim().toLowerCase() === authorizedRecipient.trim().toLowerCase();
}

export function validateGuardedResendEmailTestEnvironment(env, { databaseIdentityVerified = false } = {}) {
  const databaseUrl = parseDisposableDatabaseUrl(env?.DATABASE_URL);
  const from = typeof env?.CONTACT_FROM_EMAIL === "string" ? env.CONTACT_FROM_EMAIL.trim() : "";
  const recipient = typeof env?.RESEND_TEST_RECIPIENT === "string" ? env.RESEND_TEST_RECIPIENT.trim() : "";
  const recipientConfirmation = typeof env?.RESEND_TEST_RECIPIENT_CONFIRMATION === "string"
    ? env.RESEND_TEST_RECIPIENT_CONFIRMATION.trim() : "";
  const domain = typeof env?.RESEND_SENDER_DOMAIN === "string" ? env.RESEND_SENDER_DOMAIN.trim().toLowerCase() : "";
  const senderDomain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
  const key = typeof env?.RESEND_API_KEY === "string" ? env.RESEND_API_KEY : "";
  const validSenderDomain = domain.length <= 253 && domain.split(".").length >= 2 &&
    domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));

  const valid = env?.NODE_ENV === "test" &&
    env?.BREAKDISH_RESEND_REAL_EMAIL_TEST === "1" &&
    env?.BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE === "1" &&
    env?.BREAKDISH_HARNESS_TEST_DATABASE_NAME === GUARDED_RESEND_TEST_DATABASE &&
    env?.BREAKDISH_EXPECTED_DB_HOST === "127.0.0.1" &&
    env?.BREAKDISH_EXPECTED_DB_NAME === GUARDED_RESEND_TEST_DATABASE &&
    env?.BREAKDISH_EXPECTED_DB_ROLE === "postgres" &&
    env?.BREAKDISH_EXPECTED_DB_TLS_MODE === "verify-full" &&
    env?.BREAKDISH_EXPECTED_DB_PORT === databaseUrl?.port &&
      databaseUrl?.searchParams.get("sslrootcert") === env?.BREAKDISH_EXPECTED_DB_CA_FILE &&
    env?.BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED === "1" &&
    env?.DATABASE_URL === env?.TEST_DATABASE_URL &&
    databaseUrl &&
    env?.BETTER_AUTH_URL === "http://127.0.0.1:3001" &&
    env?.ALLOWED_ORIGINS === "http://localhost:5500,http://127.0.0.1:5500" &&
    typeof env?.BREAKDISH_EXPECTED_DB_CA_FILE === "string" &&
    env.BREAKDISH_EXPECTED_DB_CA_FILE.length > 0 &&
    env?.NODE_TLS_REJECT_UNAUTHORIZED !== "0" && !env?.NODE_OPTIONS &&
    !env?.PGHOST && !env?.PGHOSTADDR && !env?.PGPORT && !env?.PGUSER && !env?.PGPASSWORD &&
    !env?.PGDATABASE && !env?.PGSSLMODE && !env?.PGSSLROOTCERT && !env?.PGSERVICE && !env?.PGSERVICEFILE &&
    !env?.CONTACT_TO_EMAIL &&
    isRealRecipient(recipient) &&
    recipient.toLowerCase() === recipientConfirmation.toLowerCase() &&
    isRealRecipient(from) &&
    validSenderDomain &&
    senderDomain === domain &&
    key.startsWith("re_") && key.length > 3 && !/^re_x{6,}$/u.test(key) &&
    env?.BREAKDISH_RESEND_TEST_KEY_CONFIRMED === "1" &&
    domain === GUARDED_RESEND_TEST_SENDER_DOMAIN &&
    env?.BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED === "1" &&
    env?.BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED === "1" &&
    env?.BREAKDISH_RESEND_RECIPIENT_AUTHORIZED === "1" &&
    databaseIdentityVerified === true;

  return valid
    ? { valid: true, category: null }
    : { valid: false, category: "resend-real-email-test-configuration-rejected" };
}

export function sanitizeResendDeliveryDiagnostic(operation, category, statusCode) {
  const safeOperations = new Set(["verification", "password-reset"]);
  const safeCategories = new Set([
    "provider-authorization", "provider-rate-limited", "provider-unavailable",
    "provider-request-rejected", "provider-rejected", "provider-transport-or-sdk",
    "provider-response-invalid", "recipient-not-allowlisted", "session-send-limit-reached"
  ]);
  if (!safeOperations.has(operation) || !safeCategories.has(category)) return null;
  const safeStatusCode = typeof statusCode === "number" && Number.isInteger(statusCode) &&
    statusCode >= 400 && statusCode <= 599 ? statusCode : null;
  return {
    operation,
    category,
    ...(safeStatusCode === null ? {} : { providerStatusCode: safeStatusCode })
  };
}
