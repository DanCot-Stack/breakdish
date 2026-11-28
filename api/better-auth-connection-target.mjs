import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const URL_MATCH_FIELDS = Object.freeze([
  "urlDatabasePathMatches",
  "urlTlsVerifyFullMatches",
  "urlCaPathMatches",
  "expectedCaMaterialPresent",
  "urlCaMaterialChecked",
  "urlCaMaterialPresent",
  "urlCaMaterialMatchesExpected"
]);

const MATCH_FIELDS = Object.freeze([
  "hostMatches",
  "portMatches",
  "databaseNameMatches",
  "roleMatches",
  "tlsVerifyFullMatches",
  "trustedCertificateMatches",
  "globalTlsVerificationEnabled",
  "passwordlessMatches",
  "passwordFileMatches"
]);
const EXPECTED_TEST_DATABASE_ROLES = new Set(["postgres", "breakdish_api_runtime_test"]);

function compareString(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || expected.length === 0) return null;
  return actual === expected;
}

function normalizedPathIdentity(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const normalized = resolve(value);
    return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
  } catch {
    return null;
  }
}

/**
 * Compare the post-dotenv URL before node-postgres parses it. Only booleans
 * leave this function. The referenced CA is read only when its resolved path
 * matches the independently supplied expected CA path.
 */
export function summarizeBetterAuthUrlTarget(databaseUrl, expected, expectedRootCertificate) {
  const validExpected = expected &&
    typeof expected.database === "string" && /^[a-z][a-z0-9_]{1,62}$/.test(expected.database) &&
    expected.tlsMode === "verify-full" &&
    typeof expected.caFile === "string" && expected.caFile.length > 0;

  let parsedUrl = null;
  try {
    if (typeof databaseUrl === "string" && databaseUrl.length > 0) parsedUrl = new URL(databaseUrl);
  } catch {
    // Malformed URLs are represented only as false comparisons below.
  }

  const isPostgresUrl = parsedUrl && ["postgres:", "postgresql:"].includes(parsedUrl.protocol);
  let urlDatabasePathMatches = false;
  if (validExpected && isPostgresUrl && parsedUrl.pathname.startsWith("/")) {
    try {
      urlDatabasePathMatches = decodeURI(parsedUrl.pathname.slice(1)) === expected.database;
    } catch {
      urlDatabasePathMatches = false;
    }
  }

  const sslModes = parsedUrl?.searchParams.getAll("sslmode") ?? [];
  const urlTlsVerifyFullMatches = Boolean(validExpected && isPostgresUrl &&
    sslModes.length === 1 && sslModes[0] === expected.tlsMode);

  const caPaths = parsedUrl?.searchParams.getAll("sslrootcert") ?? [];
  const urlCaPath = caPaths.length === 1 ? caPaths[0] : null;
  const expectedCaPathIdentity = validExpected ? normalizedPathIdentity(expected.caFile) : null;
  const urlCaPathIdentity = urlCaPath ? normalizedPathIdentity(urlCaPath) : null;
  const urlCaPathMatches = Boolean(expectedCaPathIdentity && urlCaPathIdentity &&
    expectedCaPathIdentity === urlCaPathIdentity);

  const expectedCaMaterialPresent = typeof expectedRootCertificate === "string" && expectedRootCertificate.length > 0;
  let urlCaMaterialChecked = false;
  let urlCaMaterialPresent = false;
  let urlCaMaterialMatchesExpected = false;
  if (urlCaPathMatches) {
    urlCaMaterialChecked = true;
    try {
      const referencedStat = lstatSync(urlCaPath);
      if (referencedStat.isFile() && !referencedStat.isSymbolicLink() && referencedStat.size > 0) {
        const referencedCertificate = readFileSync(urlCaPath, "utf8");
        urlCaMaterialPresent = referencedCertificate.length > 0;
        urlCaMaterialMatchesExpected = expectedCaMaterialPresent &&
          referencedCertificate === expectedRootCertificate;
      }
    } catch {
      // Missing, replaced, unreadable, or unsafe certificate files fail closed.
    }
  }

  const matches = {
    urlDatabasePathMatches,
    urlTlsVerifyFullMatches,
    urlCaPathMatches,
    expectedCaMaterialPresent,
    urlCaMaterialChecked,
    urlCaMaterialPresent,
    urlCaMaterialMatchesExpected
  };
  const verified = URL_MATCH_FIELDS.every((field) => matches[field] === true);
  return Object.freeze({ status: verified ? "verified" : "mismatch", verified, ...matches });
}

/**
 * Summarise the effective node-postgres Client parameters without returning any
 * connection values. The caller must build `effective` with the same pg Client
 * implementation and environment used by the configured Pool.
 */
export function summarizeBetterAuthConnectionTarget(effective, expected) {
  const expectedShapeValid = expected &&
    expected.host === "127.0.0.1" &&
    Number.isInteger(expected.port) && expected.port > 0 && expected.port <= 65535 &&
    typeof expected.database === "string" && /^[a-z][a-z0-9_]{1,62}$/.test(expected.database) &&
    EXPECTED_TEST_DATABASE_ROLES.has(expected.role) &&
    expected.tlsMode === "verify-full" &&
    typeof expected.rootCertificate === "string" && expected.rootCertificate.length > 0;

  const hostMatches = expectedShapeValid
    ? compareString(effective?.host, expected.host)
    : null;
  const portValue = typeof effective?.port === "number"
    ? effective.port
    : typeof effective?.port === "string" && /^\d{1,5}$/.test(effective.port)
      ? Number(effective.port)
      : null;
  const portMatches = expectedShapeValid && Number.isInteger(portValue)
    ? portValue === expected.port
    : null;
  const databaseNameMatches = expectedShapeValid
    ? compareString(effective?.database, expected.database)
    : null;
  const roleMatches = expectedShapeValid
    ? compareString(effective?.user, expected.role)
    : null;
  const tlsVerifyFullMatches = expectedShapeValid
    ? Boolean(effective?.ssl && typeof effective.ssl === "object" &&
      effective.ssl.rejectUnauthorized !== false && typeof effective.ssl.checkServerIdentity !== "function")
    : null;
  const trustedCertificateMatches = expectedShapeValid
    ? typeof effective?.ssl?.ca === "string" && effective.ssl.ca === expected.rootCertificate
    : null;
  const globalTlsVerificationEnabled = expectedShapeValid && typeof effective?.globalTlsVerificationEnabled === "boolean"
    ? effective.globalTlsVerificationEnabled
    : null;
  const passwordlessMatches = expectedShapeValid
    ? effective?.password === undefined || effective?.password === null || effective?.password === ""
    : null;
  const passwordFileMatches = expectedShapeValid && typeof effective?.passwordFileMatches === "boolean"
    ? effective.passwordFileMatches
    : null;

  const matches = {
    hostMatches,
    portMatches,
    databaseNameMatches,
    roleMatches,
    tlsVerifyFullMatches,
    trustedCertificateMatches,
    globalTlsVerificationEnabled,
    passwordlessMatches,
    passwordFileMatches
  };
  const values = MATCH_FIELDS.map((field) => matches[field]);
  const verified = values.every((value) => value === true);
  const status = verified
    ? "verified"
    : values.some((value) => value === false)
      ? "mismatch"
      : "unknown";

  return Object.freeze({ version: 1, status, verified, ...matches });
}

export function isValidBetterAuthConnectionTargetSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const allowedFields = ["version", "status", "verified", ...MATCH_FIELDS];
  if (Object.keys(value).length !== allowedFields.length ||
      Object.keys(value).some((field) => !allowedFields.includes(field))) return false;
  if (value.version !== 1 || !["verified", "mismatch", "unknown"].includes(value.status)) return false;
  if (typeof value.verified !== "boolean") return false;
  if (!MATCH_FIELDS.every((field) => value[field] === null || typeof value[field] === "boolean")) return false;
  const trueForAll = MATCH_FIELDS.every((field) => value[field] === true);
  return value.verified === trueForAll &&
    value.status === (trueForAll ? "verified" : MATCH_FIELDS.some((field) => value[field] === false) ? "mismatch" : "unknown");
}

/** Combine pre-parse URL evidence with post-parse node-postgres comparisons. */
export function combineBetterAuthTargetBoundaries(urlTarget, effectiveTarget, nodePostgresParsed) {
  const urlFields = Object.fromEntries(URL_MATCH_FIELDS.map((field) => [field,
    urlTarget?.[field] === true]));
  const urlTargetVerified = URL_MATCH_FIELDS.every((field) => urlFields[field] === true);
  const postFields = Object.fromEntries(MATCH_FIELDS.map((field) => [field,
    effectiveTarget?.[field] === true ? true : effectiveTarget?.[field] === false ? false : null]));
  const parsed = nodePostgresParsed === true;
  const verified = urlTargetVerified && parsed && MATCH_FIELDS.every((field) => postFields[field] === true);
  const hasFalse = !parsed || URL_MATCH_FIELDS.some((field) => urlFields[field] === false) ||
    MATCH_FIELDS.some((field) => postFields[field] === false);
  const status = verified ? "verified" : hasFalse ? "mismatch" : "unknown";
  return Object.freeze({
    version: 2,
    status,
    verified,
    urlTargetVerified,
    nodePostgresParsed: parsed,
    ...urlFields,
    ...postFields
  });
}

export function isValidBetterAuthTargetBoundarySummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const requiredFields = [
    "version", "status", "verified", "urlTargetVerified", "nodePostgresParsed",
    ...URL_MATCH_FIELDS, ...MATCH_FIELDS
  ];
  if (Object.keys(value).length !== requiredFields.length ||
      Object.keys(value).some((field) => !requiredFields.includes(field))) return false;
  if (value.version !== 2 || !["verified", "mismatch", "unknown"].includes(value.status) ||
      typeof value.verified !== "boolean" || typeof value.urlTargetVerified !== "boolean" ||
      typeof value.nodePostgresParsed !== "boolean") return false;
  if (!URL_MATCH_FIELDS.every((field) => typeof value[field] === "boolean")) return false;
  if (!MATCH_FIELDS.every((field) => value[field] === null || typeof value[field] === "boolean")) return false;

  const urlAllTrue = URL_MATCH_FIELDS.every((field) => value[field] === true);
  const effectiveAllTrue = MATCH_FIELDS.every((field) => value[field] === true);
  const effectiveAllUnavailable = MATCH_FIELDS.every((field) => value[field] === null);
  const stageOrderValid = value.nodePostgresParsed
    ? value.urlTargetVerified
    : effectiveAllUnavailable;
  const hasFalse = value.nodePostgresParsed === false ||
    URL_MATCH_FIELDS.some((field) => value[field] === false) ||
    MATCH_FIELDS.some((field) => value[field] === false);
  const expectedStatus = value.verified ? "verified" : hasFalse ? "mismatch" : "unknown";
  return value.urlTargetVerified === urlAllTrue &&
    stageOrderValid &&
    value.verified === (urlAllTrue && value.nodePostgresParsed && effectiveAllTrue) &&
    value.status === expectedStatus;
}
