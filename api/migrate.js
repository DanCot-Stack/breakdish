import "dotenv/config";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runner as migrationRunner } from "node-pg-migrate";
import pg from "pg";

const renderSslParameters = new Set([
  "sslmode",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslpassword",
  "uselibpqcompat"
]);

const MIGRATION_NAME_PATTERN = /^[0-9]{3}_[a-z][a-z0-9_]{1,95}$/;
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const TLS_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
]);
const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNABORTED",
  "ECONNRESET",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
  "ETIMEDOUT"
]);

function getSafeIdentifier(errorChain, field) {
  for (const error of errorChain) {
    const value = error?.[field];
    if (typeof value === "string" && SAFE_IDENTIFIER_PATTERN.test(value)) return value;
  }
  return null;
}

function getSafePosition(errorChain, field) {
  for (const error of errorChain) {
    const value = error?.[field];
    if (typeof value === "string" && /^[1-9][0-9]{0,6}$/.test(value)) return Number(value);
    if (Number.isSafeInteger(value) && value > 0 && value <= 9_999_999) return value;
  }
  return null;
}

function getSafeSourceFile(errorChain) {
  for (const error of errorChain) {
    const value = error?.file;
    if (typeof value !== "string" || value.length > 1024) continue;
    const basename = value.split(/[\\/]/).at(-1);
    if (typeof basename === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(basename)) {
      return basename;
    }
  }
  return null;
}

function getSafeLine(errorChain) {
  for (const error of errorChain) {
    const value = error?.line;
    if (typeof value === "string" && /^[1-9][0-9]{0,6}$/.test(value)) return Number(value);
    if (Number.isSafeInteger(value) && value > 0 && value <= 9_999_999) return value;
  }
  return null;
}

function getSafeMigrationStep(errorChain) {
  for (const error of errorChain) {
    const annotatedStep = error?.breakDishMigrationStep;
    if (typeof annotatedStep === "string" && /^(?:015_(?:event_schema|acl_snapshot|api_grants|acl_verify)|018_(?:executor_preflight|owner_role_setup|harden_017_functions|audit_table_and_acl|audit_guard_trigger|append_only_triggers|profile_reader|profile_writer|final_owner_isolation)|020_(?:venue_audit_owner_transfer|venue_mapping_audit_preflight|venue_audit_owner_prepare|venue_mapping_audit_noop|venue_audit_owner_restore|venue_mapping_audit_postflight)|021_(?:event_creator_preflight|event_creator_ownership)|022_(?:event_admin_preflight|owner_or_super_admin_assignments)|023_(?:fixture_link_preflight|fixture_link_audit|fixture_link_guards|fixture_link_postflight)|024_(?:event_table_release_preflight|event_table_release_guard|event_audit_release_guard|event_table_release_postflight))$/.test(annotatedStep)) {
      return annotatedStep;
    }
    const queryStep = getMigrationStepMarker(error?.query);
    if (queryStep) return queryStep;
  }
  return null;
}

function getMigrationStepMarker(queryText) {
  if (typeof queryText !== "string" || queryText.length > 2_000_000) return null;
  const match = /^\s*\/\* BREAK_DISH_MIGRATION_STEP: ((?:015_(?:event_schema|acl_snapshot|api_grants|acl_verify)|018_(?:executor_preflight|owner_role_setup|harden_017_functions|audit_table_and_acl|audit_guard_trigger|append_only_triggers|profile_reader|profile_writer|final_owner_isolation)|020_(?:venue_audit_owner_transfer|venue_mapping_audit_preflight|venue_audit_owner_prepare|venue_mapping_audit_noop|venue_audit_owner_restore|venue_mapping_audit_postflight)|021_(?:event_creator_preflight|event_creator_ownership)|022_(?:event_admin_preflight|owner_or_super_admin_assignments)|023_(?:fixture_link_preflight|fixture_link_audit|fixture_link_guards|fixture_link_postflight)|024_(?:event_table_release_preflight|event_table_release_guard|event_audit_release_guard|event_table_release_postflight))) \*\//.exec(queryText);
  return match ? match[1] : null;
}

export function createMigrationStepDiagnosticQuery(originalQuery) {
  if (typeof originalQuery !== "function") throw new TypeError("A PostgreSQL query function is required.");
  return function (...args) {
    const queryText = typeof args[0] === "string" ? args[0] : args[0]?.text;
    const migrationStep = getMigrationStepMarker(queryText);
    const result = originalQuery.apply(this, args);
    if (!migrationStep || !result || typeof result.then !== "function") return result;
    return result.catch((error) => {
      if (error && typeof error === "object") {
        try {
          Object.defineProperty(error, "breakDishMigrationStep", {
            configurable: true,
            enumerable: false,
            value: migrationStep
          });
        } catch { /* Diagnostic metadata is optional; preserve the original failure. */ }
      }
      throw error;
    });
  };
}

function getSafeProceduralContext(errorChain) {
  const operations = new Set([
    "assignment", "CASE", "EXECUTE", "EXIT", "FOR", "FOREACH", "IF", "LOOP",
    "PERFORM", "RAISE", "RETURN", "SELECT", "SQL statement", "WHILE"
  ]);
  const frames = [];
  const seen = new Set();
  for (const error of errorChain) {
    if (typeof error?.where !== "string" || error.where.length > 16_384) continue;
    const pattern = /PL\/pgSQL function ([A-Za-z_][A-Za-z0-9_$]{0,62}|inline_code_block) line ([1-9][0-9]{0,5}) at ([A-Za-z ]{1,32})/g;
    for (const match of error.where.matchAll(pattern)) {
      const operation = match[3].trim();
      if (!operations.has(operation)) continue;
      const frame = {
        functionName: match[1],
        line: Number(match[2]),
        operation
      };
      const key = `${frame.functionName}:${frame.line}:${frame.operation}`;
      if (!seen.has(key)) {
        seen.add(key);
        frames.push(frame);
      }
      if (frames.length === 4) return frames;
    }
  }
  return frames.length > 0 ? frames : null;
}

export function parseMigrationStartLog(message) {
  if (typeof message !== "string") return null;
  const match = /^### MIGRATION ([0-9]{3}_[a-z][a-z0-9_]{1,95}) \((?:UP|DOWN)\) ###$/.exec(message);
  return match && MIGRATION_NAME_PATTERN.test(match[1]) ? match[1] : null;
}

export function summarizeMigrationFailure(error, { migrationName = null } = {}) {
  const errorChain = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current) && errorChain.length < 6) {
    seen.add(current);
    errorChain.push(current);
    current = current.cause;
  }

  let errorCode = null;
  for (const item of errorChain) {
    if (typeof item.code === "string" &&
        (/^[0-9A-Z]{5}$/.test(item.code) || TLS_ERROR_CODES.has(item.code) || CONNECTION_ERROR_CODES.has(item.code))) {
      errorCode = item.code;
      break;
    }
  }
  const sqlState = errorCode && /^[0-9A-Z]{5}$/.test(errorCode) ? errorCode : null;
  const position = getSafePosition(errorChain, "position");
  const internalPosition = getSafePosition(errorChain, "internalPosition");
  const failureCategory = sqlState ? "postgres" : TLS_ERROR_CODES.has(errorCode) ? "tls" :
    CONNECTION_ERROR_CODES.has(errorCode) ? "connection" : errorCode ? "migration" : "unknown";

  return {
    version: 1,
    failureCategory,
    migrationName: typeof migrationName === "string" && MIGRATION_NAME_PATTERN.test(migrationName)
      ? migrationName
      : null,
    errorCode,
    sqlState,
    schema: getSafeIdentifier(errorChain, "schema"),
    table: getSafeIdentifier(errorChain, "table"),
    column: getSafeIdentifier(errorChain, "column"),
    constraint: getSafeIdentifier(errorChain, "constraint"),
    sourceFile: getSafeSourceFile(errorChain),
    sourceLine: getSafeLine(errorChain),
    routine: getSafeIdentifier(errorChain, "routine"),
    migrationStep: getSafeMigrationStep(errorChain),
    proceduralContext: getSafeProceduralContext(errorChain),
    // PostgreSQL distinguishes an offset in the submitted statement from an
    // offset in an internal query. Keep them separate: treating
    // internalPosition as position can point outside the migration SQL.
    position,
    internalPosition,
    positionKind: position !== null ? "statement" : internalPosition !== null ? "internal" : null,
    internalQueryPresent: errorChain.some((item) => typeof item.internalQuery === "string" && item.internalQuery.length > 0)
  };
}

function isRenderPostgresHost(url) {
  return url.hostname.toLowerCase().endsWith(".render.com");
}

export function buildMigrationDatabaseConfig(databaseUrl, { forceRenderTls = false } = {}) {
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error("Invalid PostgreSQL database URL.");
  }

  if (!new Set(["postgres:", "postgresql:"]).has(url.protocol)) {
    throw new Error("Invalid PostgreSQL database URL.");
  }

  const config = {
    connectionString: databaseUrl,
    connectionTimeoutMillis: 10000
  };

  if (!isRenderPostgresHost(url) && !forceRenderTls) return config;

  for (const parameter of [...url.searchParams.keys()]) {
    if (renderSslParameters.has(parameter.toLowerCase())) {
      url.searchParams.delete(parameter);
    }
  }

  return {
    ...config,
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true }
  };
}

export function parseMigrationCount(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : null;
}

export async function runApplicationMigrations({
  databaseUrl,
  direction,
  count,
  forceRenderTls = false,
  onMigrationStart
}) {
  if (!new Set(["up", "down"]).has(direction)) {
    throw new Error("Invalid migration direction.");
  }
  if (count !== undefined && (!Number.isSafeInteger(count) || count < 1)) {
    throw new Error("Invalid migration count.");
  }

  const migrationOptions = {
    databaseUrl: buildMigrationDatabaseConfig(databaseUrl, { forceRenderTls }),
    direction,
    ...(count === undefined ? {} : { count }),
    dir: fileURLToPath(new URL("./migrations", import.meta.url)),
    migrationsTable: "breakdish_app_migrations",
    createSchema: false,
    // node-pg-migrate logs raw connection errors by default. Keep log output
    // suppressed while observing only its fixed migration-start marker for
    // opt-in, allowlisted failure diagnostics.
    log: (message) => {
      const migrationName = parseMigrationStartLog(message);
      if (migrationName && typeof onMigrationStart === "function") onMigrationStart(migrationName);
    }
  };
  const diagnosticsEnabled = process.env.BREAKDISH_MIGRATION_DIAGNOSTICS === "1";
  const clientPrototype = pg.Client?.prototype;
  const originalQuery = clientPrototype?.query;
  let diagnosticQuery = null;
  if (diagnosticsEnabled && typeof originalQuery === "function") {
    diagnosticQuery = createMigrationStepDiagnosticQuery(originalQuery);
    clientPrototype.query = diagnosticQuery;
  }
  try {
    return await migrationRunner(migrationOptions);
  } finally {
    if (diagnosticQuery && clientPrototype.query === diagnosticQuery) {
      clientPrototype.query = originalQuery;
    }
  }
}

async function main() {
  const [direction, countArgument, ...extraArguments] = process.argv.slice(2);
  const count = parseMigrationCount(countArgument);

  if (!new Set(["up", "down"]).has(direction) || extraArguments.length > 0 ||
      (countArgument !== undefined && count === null)) {
    console.error("Usage: node migrate.js <up|down> [positive-migration-count]");
    process.exitCode = 2;
    return;
  }
  if (!process.env.DATABASE_URL?.trim()) {
    console.error("DATABASE_URL is required to run migrations.");
    process.exitCode = 2;
    return;
  }

  let currentMigrationName = null;
  try {
    await runApplicationMigrations({
      databaseUrl: process.env.DATABASE_URL,
      direction,
      count,
      onMigrationStart: (migrationName) => { currentMigrationName = migrationName; }
    });
    console.log("BREAK DISH application migrations completed successfully.");
  } catch (error) {
    console.error("BREAK DISH application database migration failed.");
    if (process.env.BREAKDISH_MIGRATION_DIAGNOSTICS === "1") {
      console.error(`BREAK_DISH_MIGRATION_DIAGNOSTIC ${JSON.stringify(
        summarizeMigrationFailure(error, { migrationName: currentMigrationName })
      )}`);
    }
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) await main();
