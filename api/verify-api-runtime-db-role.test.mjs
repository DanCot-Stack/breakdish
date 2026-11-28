import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { fileURLToPath, URL as NodeURL } from "node:url";
import {
  PRIVILEGED_POSTGRES_ROLES,
  PROTECTED_DATABASE_OBJECTS,
  ROLE_CATALOG_SELECT,
  ROLE_VERIFY_TARGET_CONFIRMATION,
  ROLE_VERIFY_TIMEOUTS,
  createRuntimePgClientFactory,
  hasLiveApiServerProcess,
  main,
  readHiddenTargetInput,
  verifyApiRuntimeDatabaseRole
} from "./verify-api-runtime-db-role.mjs";

const URL_USER = "synthetic_runtime";
const URL_PASSWORD = "synthetic_password_value";
const URL_HOST = "db.example.invalid";
const URL_PORT = 5432;
const URL = `postgresql://${URL_USER}:${URL_PASSWORD}@${URL_HOST}:${URL_PORT}/breakdish?sslmode=require`;
const ENVIRONMENT = Object.freeze({
  RENDER: "true",
  RENDER_SERVICE_NAME: "breakdish-api",
  RENDER_SERVICE_TYPE: "web",
  RENDER_SERVICE_ID: "synthetic-service-id",
  RENDER_INSTANCE_ID: "synthetic-instance-id",
  DATABASE_URL: URL
});
const ENDPOINT = `${URL_HOST}:${URL_PORT}`;

function successfulCatalogRow() {
  return {
    database_matches_expected: true,
    session_role: URL_USER,
    effective_role: URL_USER,
    transaction_is_read_only: true,
    tls_is_active: true,
    runtime_role_can_login: true,
    runtime_role_is_not_superuser: true,
    runtime_role_does_not_bypass_rls: true,
    runtime_role_cannot_create_roles: true,
    runtime_role_cannot_create_databases: true,
    runtime_role_cannot_replicate: true,
    all_protected_objects_present: true,
    runtime_does_not_own_protected_objects: true,
    runtime_has_any_role_memberships: false,
    runtime_has_no_privileged_role_memberships: true
  };
}

function makeClient({ row = successfulCatalogRow(), connectError, queryError, rollbackError, connectionParameters } = {}) {
  const calls = [];
  const client = {
    connectionParameters: connectionParameters || {
      host: URL_HOST,
      port: URL_PORT,
      database: "breakdish",
      user: URL_USER,
      ssl: { rejectUnauthorized: true }
    },
    on() {},
    async connect() {
      if (connectError) throw connectError;
    },
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === "BEGIN READ ONLY" || sql === "ROLLBACK") {
        if (sql === "ROLLBACK" && rollbackError) throw rollbackError;
        return { rows: [] };
      }
      if (queryError) throw queryError;
      return { rows: [row] };
    },
    async end() { calls.push({ sql: "CLOSE" }); }
  };
  return { client, calls };
}

async function run(overrides = {}) {
  const state = { promptCalls: 0, factoryCalls: 0, connectAttempts: 0, mock: null };
  const result = await verifyApiRuntimeDatabaseRole({
    environment: ENVIRONMENT,
    args: [ROLE_VERIFY_TARGET_CONFIRMATION],
    promptHidden: overrides.promptHidden || (async () => {
      const values = overrides.promptValues || [ENDPOINT, null];
      return values[state.promptCalls++];
    }),
    liveApiProcessPresent: async () => true,
    createClient: async (options) => {
      state.factoryCalls += 1;
      state.options = options;
      state.mock = makeClient(overrides.clientOptions);
      return state.mock.client;
    },
    onConnectAttempt: () => { state.connectAttempts += 1; },
    ...overrides
  });
  return { result, state };
}

function assertBooleanOnlyResult(result) {
  assert.ok(Object.values(result).every((value) => typeof value === "boolean"));
}

test("source-defined target remains the DATABASE_URL login; API_DATABASE_ROLE is optional", async () => {
  const { result, state } = await run();
  assert.equal(result.renderServiceContextVerified, true);
  assert.equal(result.liveApiProcessVerified, true);
  assert.equal(result.sessionMatchesConnectionUser, true);
  assert.equal(result.effectiveRoleMatchesSession, true);
  assert.equal(result.apiDatabaseRoleComparisonAvailable, false);
  assert.equal(result.runtimeMatchesConfiguredApiRole, false);
  assert.equal(result.runtimeHasAnyRoleMemberships, false);
  assert.equal(result.allRequiredChecksPassed, true);
  assert.equal(state.connectAttempts, 1);
  assert.deepEqual(state.mock.calls.map(({ sql }) => sql), ["BEGIN READ ONLY", ROLE_CATALOG_SELECT, "ROLLBACK", "CLOSE"]);
  const selectParameters = state.mock.calls.find(({ sql }) => sql === ROLE_CATALOG_SELECT).values;
  assert.equal(selectParameters.length, 3);
  assert.equal(selectParameters.includes(URL_USER), false);
  assert.equal(selectParameters.includes(URL_PASSWORD), false);
  assert.equal(state.options.ssl.rejectUnauthorized, true);
  assert.equal(state.options.connectionTimeoutMillis, ROLE_VERIFY_TIMEOUTS.connect);
  assert.equal(state.options.statement_timeout, ROLE_VERIFY_TIMEOUTS.statement);
  assert.equal(state.options.query_timeout, ROLE_VERIFY_TIMEOUTS.query);
  assert.equal(state.options.lock_timeout, ROLE_VERIFY_TIMEOUTS.lock);
  assert.equal(state.options.idle_in_transaction_session_timeout, ROLE_VERIFY_TIMEOUTS.idleTransaction);
  assert.equal(JSON.stringify(result).includes(URL_USER), false);
  assert.equal(JSON.stringify(result).includes(URL_PASSWORD), false);
  assertBooleanOnlyResult(result);
});

test("configured API_DATABASE_ROLE is compared internally without exposing its value", async () => {
  const configuredRow = {
    ...successfulCatalogRow()
  };
  const { result } = await run({
    environment: { ...ENVIRONMENT, API_DATABASE_ROLE: URL_USER },
    clientOptions: { row: configuredRow }
  });
  assert.equal(result.apiDatabaseRoleComparisonAvailable, true);
  assert.equal(result.runtimeMatchesConfiguredApiRole, true);

  const mismatch = await run({ environment: { ...ENVIRONMENT, API_DATABASE_ROLE: "different_synthetic_role" } });
  assert.equal(mismatch.result.databaseConnectionAttempted, true);
  assert.equal(mismatch.result.runtimeMatchesConfiguredApiRole, false);
  assert.equal(mismatch.result.allRequiredChecksPassed, false);
  assertBooleanOnlyResult(mismatch.result);
});

test("an independently established target is compared privately; no target is guessed", async (t) => {
  await t.test("provided target matches", async () => {
    const row = {
      ...successfulCatalogRow()
    };
    const { result, state } = await run({ promptValues: [ENDPOINT, URL_USER], clientOptions: { row } });
    assert.equal(result.independentGrantTargetComparisonAvailable, true);
    assert.equal(result.independentGrantTargetInputValid, true);
    assert.equal(result.runtimeMatchesIndependentGrantTarget, true);
    assert.equal(result.allRequiredChecksPassed, true);
    const selectParameters = state.mock.calls.find(({ sql }) => sql === ROLE_CATALOG_SELECT).values;
    assert.equal(selectParameters.includes(URL_USER), false);
    assert.equal(JSON.stringify(result).includes(URL_USER), false);
    assertBooleanOnlyResult(result);
  });

  await t.test("different target is reported as Boolean mismatch", async () => {
    const row = {
      ...successfulCatalogRow()
    };
    const { result } = await run({ promptValues: [ENDPOINT, "different_synthetic_role"], clientOptions: { row } });
    assert.equal(result.runtimeMatchesIndependentGrantTarget, false);
    assert.equal(result.allRequiredChecksPassed, false);
    assertBooleanOnlyResult(result);
  });

  await t.test("invalid target fails before connection", async () => {
    const { result, state } = await run({ promptValues: [ENDPOINT, "role name with spaces"] });
    assert.equal(result.independentGrantTargetComparisonAvailable, true);
    assert.equal(result.independentGrantTargetInputValid, false);
    assert.equal(state.connectAttempts, 0);
    assert.equal(result.allRequiredChecksPassed, false);
  });
});

test("server-reported login and effective role must match the API connection", async (t) => {
  for (const row of [
    { ...successfulCatalogRow(), session_role: "different_synthetic_login" },
    { ...successfulCatalogRow(), effective_role: "different_synthetic_effective_role" }
  ]) {
    await t.test("identity mismatch remains sanitized", async () => {
      const { result } = await run({ clientOptions: { row } });
      assert.equal(result.sessionMatchesConnectionUser && result.effectiveRoleMatchesSession, false);
      assert.equal(result.allRequiredChecksPassed, false);
      assertBooleanOnlyResult(result);
    });
  }
});

test("missing service markers, target confirmation, live process, or TLS safety fail before connect", async (t) => {
  const cases = [
    { name: "not Render", environment: { ...ENVIRONMENT, RENDER: "false" } },
    { name: "wrong service", environment: { ...ENVIRONMENT, RENDER_SERVICE_NAME: "other-service" } },
    { name: "global TLS disabled", environment: { ...ENVIRONMENT, NODE_TLS_REJECT_UNAUTHORIZED: "0" } },
    { name: "PostgreSQL option override", environment: { ...ENVIRONMENT, PGOPTIONS: "-c role=synthetic" } },
    { name: "wrong target argument", args: ["--confirm-target=other/db"] },
    { name: "no live API process", liveApiProcessPresent: async () => false }
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const { result, state } = await run({ ...scenario });
      assert.equal(result.databaseConnectionAttempted, false);
      assert.equal(state.connectAttempts, 0);
      assert.equal(result.allRequiredChecksPassed, false);
      assertBooleanOnlyResult(result);
    });
  }
});

test("unconfirmed endpoint and wrong database target fail without connecting", async (t) => {
  for (const [name, environment, promptValue] of [
    ["endpoint mismatch", ENVIRONMENT, "other.example.invalid:5432"],
    ["wrong database", { ...ENVIRONMENT, DATABASE_URL: URL.replace("/breakdish?", "/other?" ) }, ENDPOINT],
    ["missing database URL", { ...ENVIRONMENT, DATABASE_URL: "" }, ENDPOINT],
    ["URL option outside allowlist", { ...ENVIRONMENT, DATABASE_URL: `${URL}&options=-c%20role=x` }, ENDPOINT]
  ]) {
    await t.test(name, async () => {
      const { result, state } = await run({
        environment,
        promptHidden: async () => promptValue
      });
      assert.equal(result.databaseConnectionAttempted, false);
      assert.equal(state.connectAttempts, 0);
      assert.equal(result.allRequiredChecksPassed, false);
      assertBooleanOnlyResult(result);
    });
  }
});

test("role attributes, protected ownership, memberships, and privileged memberships fail closed", async (t) => {
  for (const key of [
    "runtime_role_is_not_superuser",
    "runtime_role_does_not_bypass_rls",
    "runtime_role_cannot_create_roles",
    "runtime_role_cannot_create_databases",
    "runtime_role_cannot_replicate",
    "all_protected_objects_present",
    "runtime_does_not_own_protected_objects",
    "runtime_has_no_privileged_role_memberships"
  ]) {
    await t.test(key, async () => {
      const row = { ...successfulCatalogRow(), [key]: false };
      const { result } = await run({ clientOptions: { row } });
      assert.equal(result.allRequiredChecksPassed, false);
      assertBooleanOnlyResult(result);
    });
  }
  const membership = await run({ clientOptions: { row: { ...successfulCatalogRow(), runtime_has_any_role_memberships: true } } });
  assert.equal(membership.result.runtimeHasAnyRoleMemberships, true);
  assert.equal(membership.result.allRequiredChecksPassed, false);
});

test("query or TLS connection failure reports only booleans and still closes its client", async (t) => {
  for (const clientOptions of [
    { connectError: new Error("synthetic password and SQLSTATE must not surface") },
    { queryError: new Error("synthetic SQL detail must not surface") },
    { rollbackError: new Error("synthetic rollback detail must not surface") }
  ]) {
    await t.test("sanitized failure", async () => {
      const { result, state } = await run({ clientOptions });
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(URL_PASSWORD), false);
      assert.equal(serialized.includes("synthetic"), false);
      assertBooleanOnlyResult(result);
      assert.equal(result.connectionClosed, true);
      assert.equal(result.allRequiredChecksPassed, false);
      if (clientOptions.rollbackError) assert.equal(result.readOnlyTransactionRolledBack, false);
    });
  }
});

test("node-postgres effective connection target and TLS options must match the parsed URL", async () => {
  const { result, state } = await run({
    clientOptions: {
      connectionParameters: {
        host: "different.example.invalid",
        port: URL_PORT,
        database: "breakdish",
        user: URL_USER,
        ssl: { rejectUnauthorized: false }
      }
    }
  });
  assert.equal(result.databaseConnectionAttempted, false);
  assert.equal(result.tlsVerificationConfigured, false);
  assert.equal(result.connectionClosed, true);
  assert.equal(result.allRequiredChecksPassed, false);
  assert.equal(state.connectAttempts, 0);
  assertBooleanOnlyResult(result);
});

test("catalog statement is one allowlisted SELECT with no mutating SQL", () => {
  assert.match(ROLE_CATALOG_SELECT.trim(), /^SELECT\b/u);
  assert.doesNotMatch(ROLE_CATALOG_SELECT, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT|REVOKE|CALL|DO)\b/iu);
  assert.ok(PROTECTED_DATABASE_OBJECTS.includes("matches"));
  assert.ok(PROTECTED_DATABASE_OBJECTS.includes("match_audit_events"));
  assert.ok(PROTECTED_DATABASE_OBJECTS.includes("match_venue_mapping_events"));
  assert.ok(PRIVILEGED_POSTGRES_ROLES.includes("pg_read_all_data"));
  assert.ok(PRIVILEGED_POSTGRES_ROLES.includes("pg_write_all_data"));
});

test("/proc process probe recognizes only a node server.js child and fails on unreadable proc", () => {
  const files = new Map([
    ["/synthetic-proc/100/cmdline", Buffer.from("node\0server.js\0")],
    ["/synthetic-proc/101/cmdline", Buffer.from("node\0worker.js\0")]
  ]);
  assert.equal(hasLiveApiServerProcess({
    procRoot: "/synthetic-proc",
    ownPid: 999,
    readDirectory: () => ["100", "101", "999", "self"],
    readFile: (path) => files.get(path)
  }), true);
  assert.equal(hasLiveApiServerProcess({
    procRoot: "/synthetic-proc",
    ownPid: 100,
    readDirectory: () => ["100", "101"],
    readFile: (path) => files.get(path)
  }), false);
  assert.equal(hasLiveApiServerProcess({ procRoot: "/unavailable", readDirectory: () => { throw new Error("unavailable"); } }), false);
});

test("temporary script resolves pg only from the verified API package working directory", () => {
  assert.equal(createRuntimePgClientFactory({ cwd: "/synthetic/not-the-api" }), null);
  const apiDirectory = fileURLToPath(new NodeURL(".", import.meta.url));
  const createClient = createRuntimePgClientFactory({ cwd: apiDirectory });
  assert.equal(typeof createClient, "function");
  const client = createClient({ connectionString: URL.replace("?sslmode=require", ""), ssl: { rejectUnauthorized: true } });
  assert.equal(client.connectionParameters.database, "breakdish");
  assert.equal(client.connectionParameters.user, URL_USER);
  assert.equal(client.connectionParameters.host, URL_HOST);
  assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
  assert.equal(client._connected, false);
});

test("hidden target entry does not echo typed data", async () => {
  class FakeInput extends EventEmitter {
    isTTY = true;
    mode = null;
    setRawMode(value) { this.mode = value; }
    pause() {}
    resume() { queueMicrotask(() => this.emit("data", Buffer.from(`${ENDPOINT}\r`))); }
  }
  const input = new FakeInput();
  let printed = "";
  const value = await readHiddenTargetInput({
    stdin: input,
    stdout: { write: (part) => { printed += part; } },
    prompt: "target: "
  });
  assert.equal(value, ENDPOINT);
  assert.equal(printed.includes(ENDPOINT), false);
  assert.equal(input.mode, false);
});

test("CLI refusal is sanitized and does not load credentials or connect", async () => {
  let output = "";
  const exitCode = await main({
    environment: { DATABASE_URL: URL },
    args: [],
    stdout: { write: (value) => { output += value; } },
    createClient: () => { throw new Error("must not be called"); }
  });
  assert.equal(exitCode, 1);
  const parsed = JSON.parse(output);
  assertBooleanOnlyResult(parsed);
  assert.equal(parsed.databaseConnectionAttempted, false);
  assert.equal(output.includes(URL_PASSWORD), false);
});
