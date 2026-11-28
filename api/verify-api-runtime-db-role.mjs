import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * One-shot, read-only API runtime-role verification for the existing Render
 * breakdish-api live Web Shell. This script is not an API endpoint and never
 * runs migrations or writes. Running it opens one production database session;
 * that action still requires separate owner approval.
 */

export const ROLE_VERIFY_TARGET_CONFIRMATION = "--confirm-target=breakdish-db/breakdish";

export const ROLE_VERIFY_TIMEOUTS = Object.freeze({
  connect: 5000,
  statement: 5000,
  query: 7000,
  lock: 3000,
  idleTransaction: 5000,
  close: 5000
});

export const PROTECTED_DATABASE_OBJECTS = Object.freeze([
  "matches",
  "match_participants",
  "match_frames",
  "match_frame_players",
  "match_frame_events",
  "match_confirmations",
  "match_disputes",
  "match_dispute_resolutions",
  "match_audit_events",
  "match_audit_events_id_seq",
  "match_doubles_league_sides",
  "match_format_snapshots",
  "match_format_snapshot_frames",
  "match_venue_mapping_events",
  "match_guest_participants",
  "match_venue_mapping_events_id_seq"
]);

export const PRIVILEGED_POSTGRES_ROLES = Object.freeze([
  "pg_read_all_data",
  "pg_write_all_data",
  "pg_read_all_settings",
  "pg_read_all_stats",
  "pg_stat_scan_tables",
  "pg_monitor",
  "pg_signal_backend",
  "pg_checkpoint",
  "pg_maintain",
  "pg_use_reserved_connections",
  "pg_create_subscription",
  "pg_read_server_files",
  "pg_write_server_files",
  "pg_execute_server_program",
  "pg_database_owner"
]);

export const ROLE_CATALOG_SELECT = `
SELECT
  current_database() = $1::text AS database_matches_expected,
  session_user::text AS session_role,
  current_user::text AS effective_role,
  current_setting('transaction_read_only') = 'on' AS transaction_is_read_only,
  (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid()) IS TRUE AS tls_is_active,
  COALESCE((SELECT role_row.rolcanlogin FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname = session_user), false) AS runtime_role_can_login,
  COALESCE((SELECT NOT role_row.rolsuper FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname = session_user), false) AS runtime_role_is_not_superuser,
  COALESCE((SELECT NOT role_row.rolbypassrls FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname = session_user), false) AS runtime_role_does_not_bypass_rls,
  COALESCE((SELECT NOT role_row.rolcreaterole FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname = session_user), false) AS runtime_role_cannot_create_roles,
  COALESCE((SELECT NOT role_row.rolcreatedb FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname = session_user), false) AS runtime_role_cannot_create_databases,
  COALESCE((SELECT NOT role_row.rolreplication FROM pg_catalog.pg_roles role_row
    WHERE role_row.rolname = session_user), false) AS runtime_role_cannot_replicate,
  (SELECT count(DISTINCT relation_row.relname) = cardinality($2::text[])
     FROM pg_catalog.pg_class relation_row
     JOIN pg_catalog.pg_namespace namespace_row ON namespace_row.oid = relation_row.relnamespace
    WHERE namespace_row.nspname = 'public'
      AND relation_row.relname = ANY($2::text[])
      AND relation_row.relkind IN ('r','p','S')) AS all_protected_objects_present,
  NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_class relation_row
      JOIN pg_catalog.pg_namespace namespace_row ON namespace_row.oid = relation_row.relnamespace
      JOIN pg_catalog.pg_roles owner_row ON owner_row.oid = relation_row.relowner
      JOIN pg_catalog.pg_roles runtime_row ON runtime_row.rolname = session_user
     WHERE namespace_row.nspname = 'public'
       AND relation_row.relname = ANY($2::text[])
       AND relation_row.relkind IN ('r','p','S')
       AND (relation_row.relowner = runtime_row.oid
         OR pg_catalog.pg_has_role(runtime_row.oid, owner_row.oid, 'MEMBER'))
  ) AS runtime_does_not_own_protected_objects,
  EXISTS (
    SELECT 1
      FROM pg_catalog.pg_roles runtime_row
      JOIN pg_catalog.pg_roles member_row ON member_row.oid <> runtime_row.oid
     WHERE runtime_row.rolname = session_user
       AND pg_catalog.pg_has_role(runtime_row.oid, member_row.oid, 'MEMBER')
  ) AS runtime_has_any_role_memberships,
  NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_roles runtime_row
      JOIN pg_catalog.pg_roles privileged_row
        ON privileged_row.rolname = ANY($3::text[])
     WHERE runtime_row.rolname = session_user
       AND privileged_row.oid <> runtime_row.oid
       AND pg_catalog.pg_has_role(runtime_row.oid, privileged_row.oid, 'MEMBER')
  ) AS runtime_has_no_privileged_role_memberships`;

const RESULT_KEYS = Object.freeze([
  "renderServiceContextVerified",
  "liveApiProcessVerified",
  "explicitTargetConfirmationVerified",
  "confirmedDatabaseEndpointMatchesUrl",
  "connectionUrlValidated",
  "tlsVerificationConfigured",
  "databaseMatchesExpected",
  "sessionMatchesConnectionUser",
  "effectiveRoleMatchesSession",
  "transactionIsReadOnly",
  "tlsIsActive",
  "runtimeRoleCanLogin",
  "runtimeRoleIsNotSuperuser",
  "runtimeRoleDoesNotBypassRls",
  "runtimeRoleCannotCreateRoles",
  "runtimeRoleCannotCreateDatabases",
  "runtimeRoleCannotReplicate",
  "apiDatabaseRoleComparisonAvailable",
  "runtimeMatchesConfiguredApiRole",
  "independentGrantTargetComparisonAvailable",
  "independentGrantTargetInputValid",
  "runtimeMatchesIndependentGrantTarget",
  "runtimeMatchesIndependentGrantTarget",
  "allProtectedObjectsPresent",
  "runtimeDoesNotOwnProtectedObjects",
  "runtimeHasAnyRoleMemberships",
  "runtimeHasNoPrivilegedRoleMemberships",
  "readOnlyTransactionRolledBack",
  "connectionClosed",
  "databaseConnectionAttempted",
  "allRequiredChecksPassed"
]);

function emptyResult() {
  return Object.fromEntries(RESULT_KEYS.map((key) => [key, false]));
}

function isLiveBreakDishApiEnvironment(environment) {
  return environment.RENDER === "true" &&
    environment.RENDER_SERVICE_NAME === "breakdish-api" &&
    environment.RENDER_SERVICE_TYPE === "web" &&
    typeof environment.RENDER_SERVICE_ID === "string" && environment.RENDER_SERVICE_ID.length > 0 &&
    typeof environment.RENDER_INSTANCE_ID === "string" && environment.RENDER_INSTANCE_ID.length > 0;
}

function tlsVerificationWasNotDisabled(environment) {
  if (environment.NODE_TLS_REJECT_UNAUTHORIZED === "0") return false;
  return !/(?:^|\s)--tls-reject-unauthorized(?:=|\s+)0(?:\s|$)/u.test(environment.NODE_OPTIONS || "");
}

function hasConflictingPostgresEnvironment(environment) {
  return Object.entries(environment).some(([name, value]) =>
    /^PG[A-Z0-9_]*$/u.test(name) && typeof value === "string" && value !== "");
}

function parseDatabaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    if (!new Set(["postgres:", "postgresql:"]).has(url.protocol) ||
        !url.hostname || !url.username || !url.password || url.hash) return null;
    const database = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/gu, ""));
    if (!database) return null;

    const queryEntries = [...url.searchParams.entries()];
    if (queryEntries.some(([name]) => name.toLowerCase() !== "sslmode") || queryEntries.length > 1) return null;
    const configuredSslMode = queryEntries[0]?.[1]?.toLowerCase();
    if (configuredSslMode && !new Set(["require", "verify-ca", "verify-full"]).has(configuredSslMode)) return null;

    const port = url.port ? Number(url.port) : 5432;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    // The verifier supplies stricter certificate and hostname verification in
    // the Client options; strip only the URL's weaker/redundant sslmode token.
    url.search = "";
    return {
      database,
      host: url.hostname.toLowerCase(),
      port,
      urlUser: decodeURIComponent(url.username),
      connectionString: url.toString()
    };
  } catch {
    return null;
  }
}

function parseConfirmedHostPort(value) {
  if (typeof value !== "string" || !value || value !== value.trim() || /[\s/@?#]/u.test(value)) return null;
  let host;
  let portText;
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close < 0 || value[close + 1] !== ":") return null;
    host = value.slice(1, close);
    portText = value.slice(close + 2);
  } else {
    const separator = value.lastIndexOf(":");
    if (separator <= 0 || value.indexOf(":") !== separator) return null;
    host = value.slice(0, separator);
    portText = value.slice(separator + 1);
  }
  const port = Number(portText);
  if (!host || !/^\d{1,5}$/u.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: host.toLowerCase(), port };
}

function isSafeRoleIdentifier(role) {
  return typeof role === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(role);
}

function pgClientOptions(connection, environment) {
  return {
    connectionString: connection.connectionString,
    ssl: Object.freeze({ rejectUnauthorized: true }),
    connectionTimeoutMillis: ROLE_VERIFY_TIMEOUTS.connect,
    statement_timeout: ROLE_VERIFY_TIMEOUTS.statement,
    query_timeout: ROLE_VERIFY_TIMEOUTS.query,
    lock_timeout: ROLE_VERIFY_TIMEOUTS.lock,
    idle_in_transaction_session_timeout: ROLE_VERIFY_TIMEOUTS.idleTransaction,
    application_name: "breakdish-readonly-role-preflight"
  };
}

function pgConfigurationMatches(client, connection) {
  const parameters = client?.connectionParameters;
  return Boolean(parameters &&
    String(parameters.host).toLowerCase() === connection.host &&
    Number(parameters.port) === connection.port &&
    parameters.database === connection.database &&
    typeof parameters.user === "string" && parameters.user.length > 0 &&
    parameters.ssl?.rejectUnauthorized === true &&
    parameters.ssl?.checkServerIdentity === undefined);
}

function readOnlyCatalogResult(row, { urlUser, configuredApiRole, independentGrantTarget }) {
  if (typeof row?.session_role !== "string" || !row.session_role ||
      typeof row?.effective_role !== "string" || !row.effective_role) return null;
  const mapping = {
    database_matches_expected: "databaseMatchesExpected",
    transaction_is_read_only: "transactionIsReadOnly",
    tls_is_active: "tlsIsActive",
    runtime_role_can_login: "runtimeRoleCanLogin",
    runtime_role_is_not_superuser: "runtimeRoleIsNotSuperuser",
    runtime_role_does_not_bypass_rls: "runtimeRoleDoesNotBypassRls",
    runtime_role_cannot_create_roles: "runtimeRoleCannotCreateRoles",
    runtime_role_cannot_create_databases: "runtimeRoleCannotCreateDatabases",
    runtime_role_cannot_replicate: "runtimeRoleCannotReplicate",
    all_protected_objects_present: "allProtectedObjectsPresent",
    runtime_does_not_own_protected_objects: "runtimeDoesNotOwnProtectedObjects",
    runtime_has_any_role_memberships: "runtimeHasAnyRoleMemberships",
    runtime_has_no_privileged_role_memberships: "runtimeHasNoPrivilegedRoleMemberships"
  };
  const output = {};
  for (const [sourceKey, outputKey] of Object.entries(mapping)) {
    if (typeof row?.[sourceKey] !== "boolean") return null;
    output[outputKey] = row[sourceKey];
  }
  output.sessionMatchesConnectionUser = row.session_role === urlUser;
  output.effectiveRoleMatchesSession = row.effective_role === row.session_role;
  output.runtimeMatchesConfiguredApiRole = Boolean(configuredApiRole && row.session_role === configuredApiRole);
  output.runtimeMatchesIndependentGrantTarget = Boolean(
    independentGrantTarget && row.session_role === independentGrantTarget
  );
  return output;
}

async function closeClientBounded(client, timeoutMs = ROLE_VERIFY_TIMEOUTS.close) {
  if (!client || typeof client.end !== "function") return false;
  let timer;
  const endPromise = Promise.resolve().then(() => client.end()).then(() => true, () => false);
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const closed = await Promise.race([endPromise, timeoutPromise]);
  if (timer) clearTimeout(timer);
  if (!closed) {
    try { client.connection?.stream?.destroy(); } catch { /* Close only this verifier's socket. */ }
  }
  return closed;
}

/**
 * Execute with injectable environment, prompt, process probe and client factory.
 * Tests pass only synthetic values and mock clients; this module has no
 * production defaults outside the CLI entrypoint.
 */
export async function verifyApiRuntimeDatabaseRole({
  environment = process.env,
  args = [],
  promptHidden = async () => null,
  liveApiProcessPresent = async () => false,
  createClient,
  clientFactory,
  onConnectAttempt = () => {}
} = {}) {
  const result = emptyResult();
  const finish = () => {
    const requiredKeys = [
      "renderServiceContextVerified", "liveApiProcessVerified", "explicitTargetConfirmationVerified",
      "confirmedDatabaseEndpointMatchesUrl", "connectionUrlValidated", "tlsVerificationConfigured",
      "databaseConnectionAttempted",
      "databaseMatchesExpected", "sessionMatchesConnectionUser", "effectiveRoleMatchesSession",
      "transactionIsReadOnly", "tlsIsActive", "runtimeRoleCanLogin", "runtimeRoleIsNotSuperuser",
      "runtimeRoleDoesNotBypassRls", "runtimeRoleCannotCreateRoles", "runtimeRoleCannotCreateDatabases",
      "runtimeRoleCannotReplicate", "allProtectedObjectsPresent", "runtimeDoesNotOwnProtectedObjects",
      "runtimeHasNoPrivilegedRoleMemberships", "readOnlyTransactionRolledBack", "connectionClosed"
    ];
    const configuredRoleOkay = !result.apiDatabaseRoleComparisonAvailable ||
      result.runtimeMatchesConfiguredApiRole;
    const independentGrantTargetOkay = !result.independentGrantTargetComparisonAvailable ||
      (result.independentGrantTargetInputValid && result.runtimeMatchesIndependentGrantTarget);
    result.allRequiredChecksPassed = requiredKeys.every((key) => result[key]) &&
      result.runtimeHasAnyRoleMemberships === false && configuredRoleOkay && independentGrantTargetOkay;
    return Object.freeze({ ...result });
  };

  result.renderServiceContextVerified = isLiveBreakDishApiEnvironment(environment);
  if (!result.renderServiceContextVerified || args.length !== 1 || args[0] !== ROLE_VERIFY_TARGET_CONFIRMATION ||
      !tlsVerificationWasNotDisabled(environment) || hasConflictingPostgresEnvironment(environment)) return finish();

  try {
    result.liveApiProcessVerified = await liveApiProcessPresent();
  } catch {
    result.liveApiProcessVerified = false;
  }
  if (!result.liveApiProcessVerified) return finish();

  const connection = parseDatabaseUrl(environment.DATABASE_URL);
  if (!connection || connection.database !== "breakdish") return finish();
  result.connectionUrlValidated = true;

  let expectedEndpointText;
  try {
    expectedEndpointText = await promptHidden("Enter the verified breakdish-db endpoint host:port (input hidden): ");
  } catch {
    return finish();
  }
  const expectedEndpoint = parseConfirmedHostPort(expectedEndpointText);
  result.explicitTargetConfirmationVerified = expectedEndpoint !== null;
  result.confirmedDatabaseEndpointMatchesUrl = Boolean(expectedEndpoint &&
    expectedEndpoint.host === connection.host && expectedEndpoint.port === connection.port);
  if (!result.confirmedDatabaseEndpointMatchesUrl) return finish();

  let independentGrantTarget = null;
  try {
    independentGrantTarget = await promptHidden(
      "Optional: enter an independently verified grant-target role for private comparison, or press Enter to skip: "
    );
  } catch {
    return finish();
  }
  if (typeof independentGrantTarget === "string" && independentGrantTarget.length > 0) {
    result.independentGrantTargetComparisonAvailable = true;
    result.independentGrantTargetInputValid = isSafeRoleIdentifier(independentGrantTarget);
    if (!result.independentGrantTargetInputValid) return finish();
  }

  const configuredApiRole = typeof environment.API_DATABASE_ROLE === "string" && environment.API_DATABASE_ROLE !== ""
    ? environment.API_DATABASE_ROLE
    : null;
  result.apiDatabaseRoleComparisonAvailable = configuredApiRole !== null;
  if (configuredApiRole && !isSafeRoleIdentifier(configuredApiRole)) return finish();

  let client;
  let transactionStarted = false;
  try {
    const factory = createClient || clientFactory;
    if (typeof factory !== "function") throw new Error("client-factory-unavailable");
    client = await factory(pgClientOptions(connection, environment));
    if (typeof client?.on === "function") client.on("error", () => {});
    if (!pgConfigurationMatches(client, connection) || client.connectionParameters.user !== connection.urlUser) {
      throw new Error("connection-configuration-check-failed");
    }
    result.tlsVerificationConfigured = true;

    onConnectAttempt();
    result.databaseConnectionAttempted = true;
    await client.connect();
    await client.query("BEGIN READ ONLY");
    transactionStarted = true;

    const queryResult = await client.query(ROLE_CATALOG_SELECT, [
      "breakdish",
      [...PROTECTED_DATABASE_OBJECTS],
      [...PRIVILEGED_POSTGRES_ROLES]
    ]);
    const row = readOnlyCatalogResult(queryResult?.rows?.length === 1 ? queryResult.rows[0] : null, {
      urlUser: connection.urlUser,
      configuredApiRole,
      independentGrantTarget
    });
    if (!row) throw new Error("catalog-result-shape-invalid");
    Object.assign(result, row);
  } catch {
    // Database, TLS and SQL diagnostics are deliberately not surfaced.
  } finally {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
        result.readOnlyTransactionRolledBack = true;
      } catch {
        result.readOnlyTransactionRolledBack = false;
      }
    }
    if (client) result.connectionClosed = await closeClientBounded(client);
  }

  return finish();
}

export async function readHiddenTargetInput({
  stdin = process.stdin,
  stdout = process.stdout,
  prompt = ""
} = {}) {
  if (!stdin?.isTTY || typeof stdin.setRawMode !== "function" || typeof stdin.on !== "function") return null;
  stdout.write(prompt);
  return new Promise((resolve) => {
    let value = "";
    let complete = false;
    const finish = (result) => {
      if (complete) return;
      complete = true;
      stdin.removeListener("data", onData);
      try { stdin.setRawMode(false); } catch { /* Fail closed through the returned value. */ }
      stdin.pause?.();
      stdout.write("\n");
      resolve(result);
    };
    const onData = (chunk) => {
      const input = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      for (const character of input) {
        if (character === "\u0003") return finish(null);
        if (character === "\r" || character === "\n") return finish(value || null);
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (/^[\x21-\x7e]$/u.test(character) && value.length < 255) value += character;
      }
    };
    try {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onData);
    } catch {
      finish(null);
    }
  });
}

export function hasLiveApiServerProcess({
  procRoot = "/proc",
  ownPid = process.pid,
  readDirectory,
  readFile
} = {}) {
  const listDirectory = readDirectory || readdirSync;
  const loadFile = readFile || readFileSync;
  let entries;
  try {
    entries = listDirectory(procRoot);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry) || Number(entry) === ownPid) continue;
    try {
      const argv = loadFile(`${procRoot}/${entry}/cmdline`).toString("utf8").split("\0").filter(Boolean);
      const executable = argv[0]?.split("/").pop();
      if (executable !== "node") continue;
      if (argv.slice(1).some((argument) => /(?:^|\/)server\.js$/u.test(argument))) return true;
    } catch {
      // Processes can exit while enumerated. A missing match fails the gate.
    }
  }
  return false;
}

export function createRuntimePgClientFactory({ cwd = process.cwd() } = {}) {
  try {
    const packagePath = resolve(cwd, "package.json");
    const metadata = JSON.parse(readFileSync(packagePath, "utf8"));
    if (metadata.name !== "break-dish-contact-api" || metadata.scripts?.start !== "node server.js") return null;
    const { Client } = createRequire(packagePath)("pg");
    if (typeof Client !== "function") return null;
    return (options) => new Client(options);
  } catch {
    return null;
  }
}

function cliArgumentIsConfirmed(args) {
  return args.length === 1 && args[0] === ROLE_VERIFY_TARGET_CONFIRMATION;
}

export async function main({
  environment = process.env,
  args = process.argv.slice(2),
  stdout = process.stdout,
  promptHidden = (text) => readHiddenTargetInput({ prompt: text }),
  liveApiProcessPresent = async () => hasLiveApiServerProcess(),
  createClient
} = {}) {
  let result;
  try {
    if (!cliArgumentIsConfirmed(args)) {
      result = emptyResult();
    } else {
      const runtimeClientFactory = createClient || createRuntimePgClientFactory();
      if (!runtimeClientFactory) throw new Error("verified-api-package-context-unavailable");
      result = await verifyApiRuntimeDatabaseRole({
        environment,
        args,
        promptHidden,
        liveApiProcessPresent,
        createClient: runtimeClientFactory
      });
    }
  } catch {
    result = emptyResult();
  }
  const allPassed = result.allRequiredChecksPassed === true;
  stdout.write(`${JSON.stringify(result)}\n`);
  return allPassed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const exitCode = await main();
  process.exitCode = exitCode;
}
