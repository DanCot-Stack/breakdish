import assert from "node:assert/strict";
import test from "node:test";
import { createMigrationStepDiagnosticQuery, parseMigrationStartLog, summarizeMigrationFailure } from "./migrate.js";
import { up as migration015Up } from "./migrations/015_persisted_tournament_events.js";
import { up as migration018Up } from "./migrations/018_super_admin_player_profile_audit.js";
import { up as migration020Up } from "./migrations/020_match_venue_audit_noop.js";
import { up as migration021Up } from "./migrations/021_event_creator_ownership.js";
import { up as migration022Up } from "./migrations/022_owner_managed_event_administrators.js";
import { up as migration024Up } from "./migrations/024_event_table_auto_release.js";

test("migration start logs accept only the exact safe migration marker", () => {
  assert.equal(parseMigrationStartLog("### MIGRATION 013_race_to_match_formats (UP) ###"),
    "013_race_to_match_formats");
  assert.equal(parseMigrationStartLog("### MIGRATION 015_persisted_tournament_events (DOWN) ###"),
    "015_persisted_tournament_events");
  assert.equal(parseMigrationStartLog("DATABASE_URL=postgresql://private/path"), null);
  assert.equal(parseMigrationStartLog("### MIGRATION ../../private (UP) ###"), null);
  assert.equal(parseMigrationStartLog({ toString: () => "### MIGRATION 015_safe (UP) ###" }), null);
});

test("PostgreSQL migration diagnostics contain only allowlisted metadata", () => {
  const sentinel = "synthetic-secret-and-row-value";
  const cause = Object.assign(new Error(`raw message contains ${sentinel}`), {
    code: "23503",
    schema: "public",
    table: "match_frames",
    column: "match_id",
    constraint: "match_frames_match_id_fkey",
    file: "/usr/local/src/postgresql/backend/executor/execMain.c",
    line: "267",
    routine: "ExecConstraints",
    position: "267",
    internalPosition: "48073",
    internalQuery: `SELECT '${sentinel}'`,
    detail: `private value ${sentinel}`,
    query: `INSERT INTO private_data VALUES ('${sentinel}')`
  });
  const outer = new Error("wrapped failure", { cause });
  const diagnostic = summarizeMigrationFailure(outer, { migrationName: "015_persisted_tournament_events" });

  assert.deepEqual(diagnostic, {
    version: 1,
    failureCategory: "postgres",
    migrationName: "015_persisted_tournament_events",
    errorCode: "23503",
    sqlState: "23503",
    schema: "public",
    table: "match_frames",
    column: "match_id",
    constraint: "match_frames_match_id_fkey",
    sourceFile: "execMain.c",
    sourceLine: 267,
    routine: "ExecConstraints",
    migrationStep: null,
    proceduralContext: null,
    position: 267,
    internalPosition: 48073,
    positionKind: "statement",
    internalQueryPresent: true
  });
  assert.equal(JSON.stringify(diagnostic).includes(sentinel), false);
  assert.equal(Object.hasOwn(diagnostic, "message"), false);
  assert.equal(Object.hasOwn(diagnostic, "query"), false);
  assert.equal(Object.hasOwn(diagnostic, "internalQuery"), false);
  assert.equal(JSON.stringify(diagnostic).includes("/usr/local/src/postgresql"), false);
});

test("migration 018 privilege failures expose safe SQLSTATE and context without raw PostgreSQL details", () => {
  const privateValue = "synthetic-role-secret-and-private-row";
  const diagnostic = summarizeMigrationFailure(Object.assign(
    new Error(`raw error contains ${privateValue}`),
    {
      code: "42501",
      schema: "public",
      routine: "aclcheck_error",
      where: "PL/pgSQL function inline_code_block line 24 at RAISE",
      query: `DO $body$ BEGIN RAISE EXCEPTION '${privateValue}'; END $body$;`,
      detail: privateValue
    }
  ), { migrationName: "018_super_admin_player_profile_audit" });

  assert.equal(diagnostic.failureCategory, "postgres");
  assert.equal(diagnostic.sqlState, "42501");
  assert.equal(diagnostic.migrationName, "018_super_admin_player_profile_audit");
  assert.equal(diagnostic.schema, "public");
  assert.equal(diagnostic.routine, "aclcheck_error");
  assert.deepEqual(diagnostic.proceduralContext, [
    { functionName: "inline_code_block", line: 24, operation: "RAISE" }
  ]);
  assert.equal(JSON.stringify(diagnostic).includes(privateValue), false);
  assert.equal(Object.hasOwn(diagnostic, "query"), false);
  assert.equal(Object.hasOwn(diagnostic, "detail"), false);
});

test("Migration 024 table-release phases receive fixed sanitized diagnostic categories", async () => {
  const previousRole = process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE = "breakdish_api_migration_diagnostic_test";
  const statements = [];
  try {
    migration024Up({ sql: (statement) => statements.push(String(statement)) });
  } finally {
    if (previousRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = previousRole;
  }
  const expectedSteps = [
    "024_event_table_release_preflight",
    "024_event_table_release_guard",
    "024_event_audit_release_guard",
    "024_event_table_release_postflight"
  ];
  assert.deepEqual(statements.map((statement) => /^\s*\/\* BREAK_DISH_MIGRATION_STEP: ([A-Za-z0-9_]+) \*\//.exec(statement)?.[1] ?? null), expectedSteps);
  for (let index = 0; index < statements.length; index += 1) {
    const failed = Object.assign(new Error("private sql and actor values"), { code: "42501", query: statements[index] });
    const query = createMigrationStepDiagnosticQuery(async () => { throw failed; });
    await assert.rejects(query(statements[index]), (error) => {
      const safe = summarizeMigrationFailure(error, { migrationName: "024_event_table_auto_release" });
      assert.equal(safe.sqlState, "42501");
      assert.equal(safe.migrationStep, expectedSteps[index]);
      assert.doesNotMatch(JSON.stringify(safe), /private sql|actor values/i);
      return true;
    });
  }
});

test("22023 diagnostics identify a safe PostgreSQL routine and source line without exposing raw details", () => {
  const sentinel = "private-value-and-connection-secret";
  const diagnostic = summarizeMigrationFailure(Object.assign(new Error(`raw ${sentinel}`), {
    code: "22023",
    file: "C:\\private\\postgres\\src\\backend\\utils\\adt\\jsonfuncs.c",
    line: "1245",
    routine: "jsonb_array_length",
    position: "789",
    detail: sentinel,
    query: `SELECT '${sentinel}'`
  }), { migrationName: "015_persisted_tournament_events" });

  assert.equal(diagnostic.sqlState, "22023");
  assert.equal(diagnostic.sourceFile, "jsonfuncs.c");
  assert.equal(diagnostic.sourceLine, 1245);
  assert.equal(diagnostic.routine, "jsonb_array_length");
  assert.equal(diagnostic.position, 789);
  assert.equal(JSON.stringify(diagnostic).includes(sentinel), false);
  assert.equal(JSON.stringify(diagnostic).includes("C:\\\\private"), false);
});

test("migration 015 diagnostics expose only a marked step and allowlisted PL/pgSQL context", () => {
  const sentinel = "private query text and parameters";
  const diagnostic = summarizeMigrationFailure(Object.assign(new Error(`raw ${sentinel}`), {
    code: "22023",
    routine: "jsonb_array_length",
    breakDishMigrationStep: "015_acl_verify",
    query: `private SQL text ${sentinel}`,
    where: `PL/pgSQL function inline_code_block line 18 at IF\nSQL statement "SELECT '${sentinel}'"`
  }), { migrationName: "015_persisted_tournament_events" });

  assert.equal(diagnostic.migrationStep, "015_acl_verify");
  assert.deepEqual(diagnostic.proceduralContext, [
    { functionName: "inline_code_block", line: 18, operation: "IF" }
  ]);
  assert.equal(JSON.stringify(diagnostic).includes(sentinel), false);
  assert.equal(JSON.stringify(diagnostic).includes("SELECT"), false);

  const markedQueryDiagnostic = summarizeMigrationFailure(Object.assign(new Error("private"), {
    code: "22023",
    query: "/* BREAK_DISH_MIGRATION_STEP: 015_acl_snapshot */ DO $tag$ BEGIN NULL; END $tag$;"
  }));
  assert.equal(markedQueryDiagnostic.migrationStep, "015_acl_snapshot");

  const invalidStepDiagnostic = summarizeMigrationFailure(Object.assign(new Error("private"), {
    code: "22023",
    breakDishMigrationStep: "015_secret_and_parameters"
  }));
  assert.equal(invalidStepDiagnostic.migrationStep, null);
});

test("migration 015 UP labels each discrete SQL phase with a stable non-sensitive marker", () => {
  const previousApiRole = process.env.API_DATABASE_ROLE;
  delete process.env.API_DATABASE_ROLE;
  const statements = [];
  try {
    migration015Up({ sql: (statement) => statements.push(statement) });
  } finally {
    if (previousApiRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = previousApiRole;
  }

  const markers = statements.map((statement) => {
    const match = /^\s*\/\* BREAK_DISH_MIGRATION_STEP: (015_[a-z_]{1,48}) \*\//.exec(statement);
    return match?.[1] ?? null;
  });
  assert.deepEqual(markers, ["015_event_schema", "015_acl_snapshot", "015_acl_verify"]);
  assert.equal(statements.some((statement) => /BREAK_DISH_MIGRATION_STEP: 015_api_grants/.test(statement)), false);
});

test("migration 018 labels privilege-sensitive phases and reports only the named failed phase", async () => {
  const previousRole = process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
  process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = "breakdish_profile_api_diagnostic_test";
  const statements = [];
  try {
    migration018Up({ sql: (statement) => statements.push(statement) });
  } finally {
    if (previousRole === undefined) delete process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE;
    else process.env.SUPER_ADMIN_PROFILE_DATABASE_ROLE = previousRole;
  }

  const expectedSteps = [
    "018_executor_preflight",
    "018_owner_role_setup",
    "018_harden_017_functions",
    "018_audit_table_and_acl",
    "018_audit_guard_trigger",
    "018_append_only_triggers",
    "018_profile_reader",
    "018_profile_writer",
    "018_final_owner_isolation"
  ];
  const markerPattern = /^\s*\/\* BREAK_DISH_MIGRATION_STEP: (018_[a-z0-9_]+) \*\//;
  const markers = statements.map((statement) => markerPattern.exec(statement)?.[1] ?? null);
  assert.deepEqual(markers, expectedSteps);

  for (const step of expectedSteps) {
    const privateText = "synthetic-private-sql-and-role";
    const failure = Object.assign(new Error(privateText), {
      code: "42501",
      file: "aclchk.c",
      routine: "aclcheck_error",
      query: `/* BREAK_DISH_MIGRATION_STEP: ${step} */ SELECT '${privateText}'`
    });
    const query = createMigrationStepDiagnosticQuery(async () => { throw failure; });
    await assert.rejects(query(statements[expectedSteps.indexOf(step)]), (error) => {
      const diagnostic = summarizeMigrationFailure(error, {
        migrationName: "018_super_admin_player_profile_audit"
      });
      assert.equal(diagnostic.sqlState, "42501");
      assert.equal(diagnostic.migrationStep, step);
      assert.equal(diagnostic.routine, "aclcheck_error");
      assert.equal(JSON.stringify(diagnostic).includes(privateText), false);
      return true;
    });
  }
});

test("migration 020 exposes only its six allowlisted venue-audit phases", async () => {
  const previousRole = process.env.API_DATABASE_ROLE;
  process.env.API_DATABASE_ROLE = "breakdish_api_runtime_diagnostic_test";
  const statements = [];
  try {
    migration020Up({ sql: (statement) => statements.push(statement) });
  } finally {
    if (previousRole === undefined) delete process.env.API_DATABASE_ROLE;
    else process.env.API_DATABASE_ROLE = previousRole;
  }
  const expectedSteps = [
    "020_venue_audit_owner_transfer",
    "020_venue_mapping_audit_preflight",
    "020_venue_audit_owner_prepare",
    "020_venue_mapping_audit_noop",
    "020_venue_audit_owner_restore",
    "020_venue_mapping_audit_postflight"
  ];
  assert.deepEqual(statements.map((statement) => {
    const match = /^\s*\/\* BREAK_DISH_MIGRATION_STEP: (020_[a-z0-9_]+) \*\//.exec(statement);
    return match?.[1] ?? null;
  }), expectedSteps);

  for (const step of expectedSteps) {
    const failure = Object.assign(new Error("synthetic private SQL"), {
      code: "42501",
      query: `/* BREAK_DISH_MIGRATION_STEP: ${step} */ SELECT 'synthetic private SQL'`
    });
    const query = createMigrationStepDiagnosticQuery(async () => { throw failure; });
    await assert.rejects(query(statements[expectedSteps.indexOf(step)]), (error) => {
      const diagnostic = summarizeMigrationFailure(error, {
        migrationName: "020_match_venue_audit_noop"
      });
      assert.equal(diagnostic.sqlState, "42501");
      assert.equal(diagnostic.migrationStep, step);
      assert.equal(JSON.stringify(diagnostic).includes("synthetic private SQL"), false);
      return true;
    });
  }
});

test("migration 021 exposes only its fixed, sanitised owner-preflight and replacement phases", async () => {
  const statements = [];
  migration021Up({ sql: (statement) => statements.push(statement) });
  const expectedSteps = ["021_event_creator_preflight", "021_event_creator_ownership"];
  assert.deepEqual(statements.map((statement) => {
    const match = /^\s*\/\* BREAK_DISH_MIGRATION_STEP: (021_[a-z0-9_]+) \*\//.exec(statement);
    return match?.[1] ?? null;
  }), expectedSteps);
  for (let index = 0; index < statements.length; index += 1) {
    const failure = Object.assign(new Error("synthetic private SQL and actor value"), {
      code: "42501",
      query: statements[index]
    });
    const query = createMigrationStepDiagnosticQuery(async () => { throw failure; });
    await assert.rejects(query(statements[index]), (error) => {
      const diagnostic = summarizeMigrationFailure(error, { migrationName: "021_event_creator_ownership" });
      assert.equal(diagnostic.sqlState, "42501");
      assert.equal(diagnostic.migrationStep, expectedSteps[index]);
      assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic private SQL|actor value/);
      return true;
    });
  }
});

test("migration 022 exposes only its fixed, sanitised owner-or-Super-Admin phases",async()=>{
  const statements=[];
  migration022Up({sql:(statement)=>statements.push(statement)});
  const expectedSteps=["022_event_admin_preflight","022_owner_or_super_admin_assignments"];
  assert.deepEqual(statements.map(statement=>{
    const match=/^\s*\/\* BREAK_DISH_MIGRATION_STEP: (022_[a-z0-9_]+) \*\//.exec(statement);
    return match?.[1]??null;
  }),expectedSteps);
  for(let index=0;index<statements.length;index+=1){
    const failure=Object.assign(new Error("synthetic private SQL and actor value"),{code:"42501",query:statements[index]});
    const query=createMigrationStepDiagnosticQuery(async()=>{throw failure;});
    await assert.rejects(query(statements[index]),error=>{
      const diagnostic=summarizeMigrationFailure(error,{migrationName:"022_owner_managed_event_administrators"});
      assert.equal(diagnostic.sqlState,"42501");
      assert.equal(diagnostic.migrationStep,expectedSteps[index]);
      assert.doesNotMatch(JSON.stringify(diagnostic),/synthetic private SQL|actor value/);
      return true;
    });
  }
});

test("migration-step query wrapper annotates only allowlisted migration SQL failures", async () => {
  const privateText = "private SQL and bind-like value";
  const markedFailure = Object.assign(new Error(privateText), { code: "22023" });
  const wrapped = createMigrationStepDiagnosticQuery(async (query) => {
    if (query.includes("015_acl_verify")) throw markedFailure;
    throw Object.assign(new Error(privateText), { code: "22023" });
  });

  await assert.rejects(
    wrapped("/* BREAK_DISH_MIGRATION_STEP: 015_acl_verify */ DO $body$ BEGIN NULL; END $body$;"),
    (error) => {
      assert.equal(error, markedFailure);
      assert.equal(error.breakDishMigrationStep, "015_acl_verify");
      assert.equal(Object.keys(error).includes("breakDishMigrationStep"), false);
      assert.equal(summarizeMigrationFailure(error).migrationStep, "015_acl_verify");
      return true;
    }
  );

  await assert.rejects(
    wrapped(`SELECT '${privateText}'`),
    (error) => {
      assert.equal(error.breakDishMigrationStep, undefined);
      assert.equal(summarizeMigrationFailure(error).migrationStep, null);
      assert.equal(JSON.stringify(summarizeMigrationFailure(error)).includes(privateText), false);
      return true;
    }
  );
});

test("unsafe PostgreSQL source locations and lines are omitted", () => {
  const diagnostic = summarizeMigrationFailure(Object.assign(new Error("private"), {
    code: "22023",
    file: "C:\\private\\secret file.c",
    line: "0",
    routine: "routine; SELECT secret"
  }));
  assert.equal(diagnostic.sourceFile, null);
  assert.equal(diagnostic.sourceLine, null);
  assert.equal(diagnostic.routine, null);
});

test("internal PostgreSQL positions are not misreported as submitted-statement positions", () => {
  const sentinel = "private internal SQL";
  const diagnostic = summarizeMigrationFailure(Object.assign(new Error("private"), {
    code: "42601",
    internalPosition: "48073",
    internalQuery: `SELECT '${sentinel}'`
  }), { migrationName: "014_versioned_league_standings" });

  assert.equal(diagnostic.position, null);
  assert.equal(diagnostic.internalPosition, 48073);
  assert.equal(diagnostic.positionKind, "internal");
  assert.equal(diagnostic.internalQueryPresent, true);
  assert.equal(JSON.stringify(diagnostic).includes(sentinel), false);
});

test("connection failures and malformed error metadata are safely classified", () => {
  const connection = summarizeMigrationFailure(Object.assign(new Error("private url"), { code: "ECONNREFUSED" }));
  assert.equal(connection.failureCategory, "connection");
  assert.equal(connection.errorCode, "ECONNREFUSED");
  assert.equal(connection.migrationName, null);
  assert.equal(connection.sqlState, null);

  const malformed = summarizeMigrationFailure(Object.assign(new Error("private values"), {
    code: "SECRET_VALUE",
    schema: "contains a space",
    table: "safe_table; DROP TABLE x",
    constraint: "x".repeat(90),
    position: "0"
  }), { migrationName: "C:\\private\\path" });
  assert.equal(malformed.failureCategory, "unknown");
  assert.equal(malformed.errorCode, null);
  assert.equal(malformed.schema, null);
  assert.equal(malformed.table, null);
  assert.equal(malformed.constraint, null);
  assert.equal(malformed.position, null);
  assert.equal(malformed.internalPosition, null);
  assert.equal(malformed.positionKind, null);
  assert.equal(malformed.internalQueryPresent, false);
  assert.equal(malformed.migrationName, null);
});
