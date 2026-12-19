import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const allowedTestDatabases = new Set([
  "breakdish_guest_opponents_test",
  "breakdish_guest_opponents_020_test",
  "breakdish_event_engine_025_test"
]);
const baselineSql = await readFile(
  new URL("./schema-candidates/match-runtime-test-permission-baseline.sql", import.meta.url),
  "utf8"
);
const flyerWorkflowCandidateSql = await readFile(
  new URL("./schema-candidates/flyer-workflow-candidate.sql", import.meta.url),
  "utf8"
);
function flyerWorkflowCandidateBody(sql) {
  const begins = [...sql.matchAll(/^BEGIN;\s*$/gimu)];
  const commits = [...sql.matchAll(/^COMMIT;\s*$/gimu)];
  if (begins.length !== 1 || commits.length !== 1 || begins[0].index >= commits[0].index ||
      sql.slice(commits[0].index + commits[0][0].length).trim() !== "") {
    throw new Error("Flyer candidate transaction envelope is missing or ambiguous.");
  }
  const body = sql.slice(0, begins[0].index) + sql.slice(begins[0].index + begins[0][0].length, commits[0].index);
  if (/^\s*(?:BEGIN|COMMIT);/imu.test(body)) {
    throw new Error("Flyer candidate body contains a nested transaction boundary.");
  }
  return body;
}
const flyerWorkflowCandidateBodySql = flyerWorkflowCandidateBody(flyerWorkflowCandidateSql);
const guestMatchParticipantLockCandidateSql = await readFile(
  new URL("./schema-candidates/guest-match-participant-lock-correction.sql", import.meta.url),
  "utf8"
);

const flyerCandidateRaiseLocations = new Map();
for (const match of flyerWorkflowCandidateSql.matchAll(/\bRAISE\s+EXCEPTION\s+'((?:''|[^'])*)'/gimu)) {
  const sourceLine = flyerWorkflowCandidateSql.slice(0, match.index).split("\n").length;
  const safeMessageKey = match[1].replace(/''/gu, "'");
  const lines = flyerCandidateRaiseLocations.get(safeMessageKey) ?? [];
  lines.push(sourceLine);
  flyerCandidateRaiseLocations.set(safeMessageKey, lines);
}

/**
 * Maps a PostgreSQL exception to the source location of an exact static
 * RAISE EXCEPTION literal in the reviewed Flyer candidate. The database
 * message itself is never returned or logged; unknown and dynamic messages
 * fail closed to a fixed identifier.
 */
export function mapFlyerCandidateFailureLocation(cause) {
  const message = typeof cause?.message === "string" ? cause.message : "";
  const lines = flyerCandidateRaiseLocations.get(message) ?? [];
  if (lines.length === 1) {
    return Object.freeze({ candidateGuard: `raise-line-${lines[0]}`, candidateLines: Object.freeze([...lines]) });
  }
  if (lines.length > 1) {
    return Object.freeze({ candidateGuard: "duplicate-raise-message", candidateLines: Object.freeze([...lines]) });
  }
  // PostgreSQL reports statement positions in characters, starting at 1.
  // Reinsert the removed transaction marker when mapping to the reviewed file.
  const position = Number(cause?.position);
  if (Number.isSafeInteger(position) && position > 0 && position <= [...flyerWorkflowCandidateBodySql].length) {
    const prefix = [...flyerWorkflowCandidateBodySql].slice(0, position - 1).join("");
    const begin = /^BEGIN;\s*$/imu.exec(flyerWorkflowCandidateSql);
    const line = prefix.split("\n").length + (prefix.length >= begin.index ? begin[0].split("\n").length - 1 : 0);
    return Object.freeze({ candidateGuard: "statement-position", candidateLines: Object.freeze([line]) });
  }
  return Object.freeze({
    candidateGuard: typeof cause?.code === "string" && /^[0-9A-Z]{5}$/u.test(cause.code)
      ? "unmapped-postgresql-error" : "unmapped-candidate-error",
    candidateLines: Object.freeze([])
  });
}

const flyerCandidateRelations = [...flyerWorkflowCandidateSql.matchAll(/^CREATE TABLE public\.([a-z_][a-z0-9_]*)/gimu)]
  .map((match) => match[1]);
const flyerCandidateNewFunctions = [...flyerWorkflowCandidateSql.matchAll(/^CREATE FUNCTION public\.([a-z_][a-z0-9_]*)/gimu)]
  .map((match) => match[1]);
const flyerCandidateFunctions = [...new Set([
  ...flyerCandidateNewFunctions,
  ...[...flyerWorkflowCandidateSql.matchAll(/^CREATE OR REPLACE FUNCTION public\.([a-z_][a-z0-9_]*)/gimu)]
    .map((match) => match[1])
])];
const flyerCandidateIndexes = [...flyerWorkflowCandidateSql.matchAll(/^CREATE (?:UNIQUE )?INDEX ([a-z_][a-z0-9_]*)/gimu)]
  .map((match) => match[1]);
const flyerCandidateTriggers = [...flyerWorkflowCandidateSql.matchAll(/^CREATE (?:CONSTRAINT )?TRIGGER ([a-z_][a-z0-9_]*)/gimu)]
  .map((match) => match[1]);
const flyerCandidateConstraintObjects = [
  ["competition_entries", "competition_entry_identity_kind_check"],
  ["competition_entries", "competition_entry_identity_shape_check"],
  ["match_frame_players", "match_frame_players_identity_check"],
  ["match_frame_players", "match_frame_players_event_entry_fk"],
  ["venue_tables", "venue_tables_label_valid"],
  ["venue_tables", "venue_tables_manufacturer_valid"],
  ["venue_tables", "venue_tables_model_valid"],
  ["tournament_events", "tournament_events_mode_allowed"],
  ["matches", "matches_confirmation_mode_check"],
  ["matches", "matches_event_organizer_attestation_scope_check"]
];
const flyerCandidateConstraintDefinitions = [...flyerWorkflowCandidateSql.matchAll(
  /ADD CONSTRAINT ([a-z_][a-z0-9_]*)\s+([\s\S]*?)(?=,\s*ADD CONSTRAINT [a-z_][a-z0-9_]*|;)/gimu
)].map((match) => {
  const priorSql = flyerWorkflowCandidateSql.slice(0, match.index);
  const tableMatches = [...priorSql.matchAll(/ALTER TABLE public\.([a-z_][a-z0-9_]*)/gimu)];
  const tableName = tableMatches.at(-1)?.[1];
  assert.ok(tableName, `Flyer candidate constraint ${match[1]} must be attached to a named public table.`);
  return { tableName, constraintName: match[1], definition: match[2].trim() };
});
assert.deepEqual(
  flyerCandidateConstraintDefinitions.map(({ tableName, constraintName }) => [tableName, constraintName]).sort(),
  flyerCandidateConstraintObjects.map(([tableName, constraintName]) => [tableName, constraintName]).sort(),
  "Flyer candidate constraint definitions must match the reviewed table/name register."
);
const flyerCandidateReplacedConstraintObjects = flyerCandidateConstraintObjects.filter(([, name]) =>
  ["match_frame_players_identity_check", "matches_confirmation_mode_check"].includes(name)
);
export function buildFlyerCandidateConstraintCatalogParameters() {
  return Object.freeze({
    candidateTableNames: Object.freeze(flyerCandidateConstraints.map(([tableName]) => tableName)),
    candidateConstraintNames: Object.freeze(flyerCandidateConstraints.map(([, constraintName]) => constraintName)),
    replacedTableNames: Object.freeze(flyerCandidateReplacedConstraintObjects.map(([tableName]) => tableName)),
    replacedConstraintNames: Object.freeze(flyerCandidateReplacedConstraintObjects.map(([, constraintName]) => constraintName))
  });
}
const flyerCandidateConstraintNames = flyerCandidateConstraintObjects.map(([, name]) => name);
assert.deepEqual(
  [...flyerWorkflowCandidateSql.matchAll(/ADD CONSTRAINT ([a-z_][a-z0-9_]*)/gimu)].map((match) => match[1]),
  flyerCandidateConstraintNames,
  "Flyer candidate constraint inventory must match its reviewed table/name register."
);
const flyerCandidateConstraints = flyerCandidateConstraintObjects.filter(([, name]) =>
  !flyerCandidateReplacedConstraintObjects.some(([, replacedName]) => replacedName === name)
);
const flyerCandidateColumns = [
  { tableName: "competition_entries", columnName: "event_entrant_identity_kind", type: "character varying(12)", notNull: true, default: "'registered'" },
  { tableName: "competition_entries", columnName: "guest_display_name", type: "character varying(80)", notNull: false, default: null },
  { tableName: "competition_entries", columnName: "guest_recording_provenance", type: "character varying(32)", notNull: false, default: null },
  { tableName: "match_frame_players", columnName: "event_entry_id", type: "uuid", notNull: false, default: null },
  { tableName: "venue_tables", columnName: "table_label", type: "character varying(80)", notNull: true, default: null },
  { tableName: "venue_tables", columnName: "table_label_normalized", type: "character varying(80)", notNull: false, default: null },
  { tableName: "venue_tables", columnName: "table_manufacturer", type: "character varying(120)", notNull: false, default: null },
  { tableName: "venue_tables", columnName: "table_model", type: "character varying(120)", notNull: false, default: null },
  { tableName: "tournament_events", columnName: "event_mode", type: "character varying(16)", notNull: true, default: "'official'" }
];
const flyerCandidateIndexSpecs = [...flyerWorkflowCandidateSql.matchAll(
  /^(CREATE (?:UNIQUE )?INDEX [a-z_][a-z0-9_]*[\s\S]*?;)/gimu
)].map((match) => {
  const statement = match[1].trim().replace(/;$/, "");
  const name = statement.match(/^CREATE (?:UNIQUE )?INDEX ([a-z_][a-z0-9_]*)/iu)?.[1];
  const target = statement.match(/\bON\s+public\.([a-z_][a-z0-9_]*)\s*\(([^()]*)\)\s*(?:WHERE\s+([\s\S]*))?$/iu);
  assert.ok(name && target, `Flyer candidate index statement must have a supported explicit shape: ${statement}`);
  return {
    name,
    tableName: target[1],
    unique: /^CREATE UNIQUE INDEX/iu.test(statement),
    columns: target[2].split(",").map((column) => column.trim()),
    predicate: target[3]?.trim() ?? null,
    expectedDefinition: statement.replace(
      new RegExp(`\\bON\\s+public\\.${target[1]}\\s*\\(`, "iu"),
      `ON public.${target[1]} USING btree (`
    )
  };
});
const flyerCandidateTriggerSpecs = [...flyerWorkflowCandidateSql.matchAll(
  /^(CREATE (?:CONSTRAINT )?TRIGGER [a-z_][a-z0-9_]*[\s\S]*?;)/gimu
)].map((match) => {
  const statement = match[1].trim().replace(/;$/, "");
  const name = statement.match(/^CREATE (?:CONSTRAINT )?TRIGGER ([a-z_][a-z0-9_]*)/iu)?.[1];
  const tableName = statement.match(/\bON\s+public\.([a-z_][a-z0-9_]*)/iu)?.[1];
  const functionName = statement.match(/\bEXECUTE FUNCTION\s+public\.([a-z_][a-z0-9_]*)\s*\(/iu)?.[1];
  assert.ok(name && tableName && functionName,
    `Flyer candidate trigger statement must name its table and function: ${statement}`);
  return { name, tableName, functionName, expectedDefinition: statement };
});
assert.deepEqual(flyerCandidateTriggers.sort(), flyerCandidateTriggerSpecs.map(({ name }) => name).sort(),
  "Flyer candidate trigger statements must match the reviewed trigger-name inventory.");
const flyerCandidateWriterFunctions = [...flyerWorkflowCandidateSql.matchAll(
  /^ALTER FUNCTION public\.([a-z_][a-z0-9_]*)\([^\n]*\) OWNER TO breakdish_flyer_state_writer;/gimu
)].map((match) => match[1]);

export function buildFlyerCandidateInspectQueryParameters() {
  const constraints = buildFlyerCandidateConstraintCatalogParameters();
  return Object.freeze([
    flyerCandidateRelations,
    flyerCandidateFunctions,
    flyerCandidateIndexes,
    flyerCandidateTriggers,
    constraints.candidateTableNames,
    flyerCandidateColumns.map(({ tableName }) => tableName),
    flyerCandidateColumns.map(({ columnName }) => columnName),
    flyerCandidateNewFunctions,
    constraints.replacedTableNames,
    constraints.candidateConstraintNames,
    constraints.replacedConstraintNames,
    flyerCandidateConstraintObjects.map(([tableName]) => tableName),
    flyerCandidateConstraintNames,
    flyerCandidateColumns.map(({ tableName }) => tableName),
    flyerCandidateColumns.map(({ columnName }) => columnName)
  ].map((values) => Object.freeze([...values])));
}

export function normalizeSqlDefinition(value) {
  // Compare PostgreSQL's deparsed DDL with the candidate. Never fold case,
  // whitespace or punctuation inside quoted values (especially regexes).
  return String(value ?? "")
    .replace(/'(?:''|[^'])*'/gu, literal => "'" + Buffer.from(literal).toString("hex") + "'")
    .toLowerCase()
    .replace(/\bpublic\./giu, "")
    .replace(/::(?:character varying|varchar|text|boolean|smallint|integer|bigint|uuid)\b(?:\[\])?/giu, "")
    .replace(/\bin\s*\(([^()]*)\)/gu, "= any (array[$1])")
    .replace(/\b(char_length\((?:btrim\([a-z_]+\)|[a-z_]+)\)|[a-z_]+)\s+between\s+(\d+)\s+and\s+(\d+)/gu,
      "($1 >= $2 and $1 <= $3)")
    .replace(/\b(before|after) ((?:insert|delete|update)(?: or (?:insert|delete|update))+)(?= on )/gu,
      (_, when, events) => when + " " + events.split(" or ").sort().join(" or "))
    .replace(/[\s()"]+/gu, "");
}

/**
 * Prepare the single-use permission baseline only after the caller verifies the
 * disposable loopback target. The advisory lock and exact postflight make this
 * safe when integration files are launched in separate Node test processes or
 * in an unspecified order against the same isolated database.
 */
export async function installMatchRuntimeTestPermissionBaseline(
  adminPool, runtimePool, expectedDatabase, expectedMigrations
) {
  assert.ok(allowedTestDatabases.has(expectedDatabase), "Only the named disposable BREAK DISH test databases are allowed.");
  assert.ok(Array.isArray(expectedMigrations) && expectedMigrations.length >= 19 && expectedMigrations.length <= 25,
    "The exact selector migration ledger is required before installing test permissions.");
  const client = await adminPool.connect();
  let transactionOpen = false;
  let installed = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'");
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock(1886417004,25)");
    const identity = await client.query(`
      SELECT current_database() AS database_name,session_user::text AS session_role,
        current_user::text AS effective_role,
        (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migration_names
    `);
    assert.equal(identity.rows[0]?.database_name, expectedDatabase);
    assert.equal(identity.rows[0]?.session_role, "postgres");
    assert.equal(identity.rows[0]?.effective_role, "postgres");
    assert.deepEqual(identity.rows[0]?.migration_names, expectedMigrations,
      "The migration ledger must match the complete expected selector before permission setup.");

    const existingWriters = await client.query(`
      SELECT count(*)::integer AS count FROM pg_catalog.pg_roles
      WHERE rolname IN ('breakdish_match_audit_writer_test','breakdish_match_correction_writer_test')
    `);
    if (existingWriters.rows[0]?.count === 0) {
      await client.query(baselineSql);
      await client.query(guestMatchParticipantLockCandidateSql);
      installed = true;
    } else {
      assert.equal(existingWriters.rows[0]?.count, 2,
        "A partial pre-existing permission baseline is ambiguous and must fail closed.");
      await verifyExistingBaseline(client);
    }
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  await assertMatchRuntimeTestPermissionBoundary(adminPool, runtimePool);
  return { installed };
}

/**
 * Establishes or verifies the Flyer workflow predecessor independently for
 * every disposable integration scenario. The exact 001–025 identity is
 * checked before candidate SQL is read or executed. A wholly absent candidate
 * receives an injected-rollback proof before installation; partial state is
 * rejected and a complete state is reused only after its catalog and role
 * boundary are verified.
 */
export async function ensureFlyerWorkflowTestCandidate(adminPool, expectedDatabase, expectedMigrations) {
  assert.equal(expectedDatabase, "breakdish_event_engine_025_test",
    "The Flyer workflow candidate is limited to its named disposable database.");
  assert.ok(Array.isArray(expectedMigrations) && expectedMigrations.length === 25,
    "The exact complete migration ledger is required before Flyer candidate setup.");

  const identity = await adminPool.query(`
    SELECT current_database() AS database_name, session_user::text AS session_role,
      current_user::text AS effective_role,
      (SELECT array_agg(name ORDER BY id) FROM public.breakdish_app_migrations) AS migrations
  `);
  assert.equal(identity.rows[0]?.database_name, expectedDatabase,
    "The Flyer workflow candidate rejected a different disposable database.");
  assert.equal(identity.rows[0]?.session_role, "postgres",
    "The Flyer workflow candidate requires the isolated administrative test login.");
  assert.equal(identity.rows[0]?.effective_role, "postgres",
    "The Flyer workflow candidate requires the isolated administrative effective role.");
  assert.deepEqual(identity.rows[0]?.migrations, expectedMigrations,
    "The exact ordered 001–025 migration ledger is required before Flyer candidate setup.");

  const setupLock = await adminPool.connect();
  let applyClient = null;
  let applyTransactionOpen = false;
  let setupLockAcquired = false;
  try {
    const lock = await setupLock.query("SELECT pg_catalog.pg_try_advisory_lock(1886417004,26) AS acquired");
    assert.equal(lock.rows[0]?.acquired, true,
      "Another integration scenario is preparing the Flyer predecessor; stop instead of racing DDL.");
    setupLockAcquired = true;

    let state = await inspectFlyerWorkflowCandidateState(adminPool);
    let installed = false;
    if (state.isAbsent) {
    const injectionPoint = "ALTER TABLE public.competition_entries\n";
    const injectedSql = flyerWorkflowCandidateSql.replace(
      injectionPoint,
      `SELECT 1/0; -- disposable-candidate-rollback-proof\n${injectionPoint}`
    );
    assert.notEqual(injectedSql, flyerWorkflowCandidateSql,
      "Flyer candidate rollback injection point must remain explicit and reviewable.");

    const rollbackClient = await adminPool.connect();
    try {
      await assert.rejects(rollbackClient.query(injectedSql),
        (error) => error?.code === "22012",
        "Flyer workflow candidate must roll back at the injected transactional boundary.");
      await rollbackClient.query("ROLLBACK");
    } finally {
      rollbackClient.release();
    }

      state = await inspectFlyerWorkflowCandidateState(adminPool);
      if (!state.isAbsent) throw flyerPredecessorError("flyer-predecessor-rollback-incomplete", state.counts);

      applyClient = await adminPool.connect();
      try {
        await applyClient.query("BEGIN");
        applyTransactionOpen = true;
        await applyClient.query(flyerWorkflowCandidateBodySql);
        installed = true;
        state = await inspectFlyerWorkflowCandidateState(applyClient);
        if (!state.isComplete) {
          throw flyerPredecessorError("flyer-predecessor-candidate-verification-failed", {
            ...state.counts,
            installationAttempted: true
          });
        }
      } catch (cause) {
        let transactionRollbackVerified = false;
        if (applyTransactionOpen) try {
          await applyClient.query("ROLLBACK");
          transactionRollbackVerified = true;
          applyTransactionOpen = false;
        } catch {}
        if (!transactionRollbackVerified) {
          const failure = flyerPredecessorError("flyer-predecessor-candidate-rollback-unverified", {
            installationAttempted: true
          });
          failure.diagnostic.transactionRollbackVerified = false;
          throw failure;
        }
        let rollbackState;
        try {
          // Both admin slots are leased. Verify on the independent advisory-lock
          // session, outside the rolled-back transaction, without a third lease.
          rollbackState = await inspectFlyerWorkflowCandidateState(setupLock);
        } catch (rollbackCause) {
          throw flyerPredecessorError("flyer-predecessor-rollback-verification-failed", {
            installationAttempted: true,
            transactionRollbackVerified: true
          }, rollbackCause);
        }
        if (!rollbackState.isAbsent) {
          throw flyerPredecessorError("flyer-predecessor-rollback-incomplete", rollbackState.counts);
        }
        if (cause?.code === "flyer-predecessor-candidate-verification-failed") {
          cause.diagnostic.transactionRollbackVerified = true;
          cause.message = cause.stage + " " + JSON.stringify(cause.diagnostic);
          throw cause;
        }
        const failure = flyerPredecessorError("flyer-predecessor-candidate-apply-failed", undefined, cause);
        failure.diagnostic = {
          ...failure.diagnostic,
          ...mapFlyerCandidateFailureLocation(cause),
          transactionRollbackVerified: true
        };
        failure.message = failure.stage + " " + JSON.stringify(failure.diagnostic);
        throw failure;
      }
    }

    if (!state.isComplete) {
      throw flyerPredecessorError(state.isAbsent
        ? "flyer-predecessor-candidate-not-installed"
        : "flyer-predecessor-partial-or-unsafe-state", {
          ...state.counts,
          installationAttempted: installed
        });
    }

    const boundary = await (applyClient ?? adminPool).query(`
    WITH writer AS (
      SELECT * FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer'
    ), api_role AS (
      SELECT * FROM pg_catalog.pg_roles WHERE rolname='breakdish_api_runtime_test'
    ), owned_writer_functions AS (
      SELECT p.* FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      JOIN writer w ON w.oid=p.proowner
      WHERE n.nspname='public'
    )
    SELECT
      (SELECT count(*)::integer FROM writer WHERE NOT rolcanlogin AND NOT rolsuper AND
        NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls) AS safe_writer_count,
      (SELECT count(*)::integer FROM api_role WHERE NOT rolsuper AND NOT rolcreatedb AND
        NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls) AS safe_api_role_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_auth_members membership
        WHERE membership.roleid=(SELECT oid FROM writer) OR membership.member=(SELECT oid FROM writer) OR
              membership.roleid=(SELECT oid FROM api_role) OR membership.member=(SELECT oid FROM api_role)) AS membership_count,
      (SELECT count(*)::integer FROM owned_writer_functions
        WHERE proname=ANY($1::text[]) AND prosecdef AND
          pg_catalog.array_to_string(proconfig,';') LIKE '%search_path=pg_catalog, public, pg_temp%') AS hardened_function_count,
      (SELECT count(*)::integer FROM owned_writer_functions) AS all_writer_function_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_class relation_row
        WHERE relation_row.relowner=(SELECT oid FROM writer)) AS writer_owned_relation_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_namespace schema_row
        WHERE schema_row.nspowner=(SELECT oid FROM writer)) AS writer_owned_schema_count,
      NOT pg_catalog.has_schema_privilege('breakdish_flyer_state_writer','public','CREATE') AS writer_schema_create_revoked,
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','DELETE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservations','SELECT') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.physical_table_reservations','SELECT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','DELETE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','SELECT') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.physical_table_reservation_events','SELECT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_players','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_players','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_players','DELETE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.physical_table_reservation_players','SELECT') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.physical_table_reservation_players','SELECT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.league_memberships','UPDATE') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.league_memberships','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','DELETE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','SELECT') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.tournament_event_guest_entry_events','SELECT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_metadata_events','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_metadata_events','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_metadata_events','DELETE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_lifecycle_events','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_lifecycle_events','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_lifecycle_events','DELETE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_tables','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_tables','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_tables','DELETE') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.venue_tables','INSERT') AND
      NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.venue_table_events','INSERT') AND
      pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_tables','id','UPDATE') AND
      NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid='public.venue_tables'::regclass
        AND a.attnum>0 AND NOT a.attisdropped AND a.attname<>'id'
        AND pg_catalog.has_column_privilege('breakdish_api_runtime_test',a.attrelid,a.attnum,'UPDATE')) AND
      pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','venue_id','SELECT') AND
      pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','mode','SELECT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','INSERT') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','UPDATE') AND
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.venue_table_inventory_settings','DELETE') AND
      NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_tables','table_manufacturer','UPDATE') AND
      NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.venue_tables','table_model','UPDATE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_resolve_guest_entry_action(uuid,uuid,text,uuid,text,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_update_venue_table_metadata(uuid,uuid,text,text,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_set_venue_table_inventory_mode(uuid,text,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_register_venue_table(uuid,integer,text,text,text,text,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_deactivate_venue_table(uuid,uuid,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_assign_league_table(uuid,uuid,timestamptz,timestamptz,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_release_league_table(uuid,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_complete_league_table(uuid,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_map_league_venue(uuid,uuid,text)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_list_available_league_tables(uuid,timestamptz,timestamptz)','EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        'public.breakdish_candidate_get_league_table_booking(uuid)','EXECUTE') AS runtime_scoped_mutation_boundary_verified,
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.tournament_events','SELECT') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.competition_entries','SELECT') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.league_memberships','SELECT') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.team_registrations','SELECT') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_location_verification_events','SELECT') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.match_scoreboard','match_id','SELECT') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.match_scoreboard','winner_side','SELECT') AND
      NOT pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.match_scoreboard','SELECT') AND
      EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid='public.breakdish_guard_tournament_event_match_queue()'::regprocedure
                AND NOT p.prosecdef AND strpos(p.prosrc,'fixture_row.draw_kind')>0
                AND strpos(p.prosrc,'draw_row.draw_kind')=0) AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.tournament_event_guest_entry_events','SELECT') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.league_memberships','id','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.matches','venue_id','UPDATE') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.league_memberships','SELECT') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_tables','INSERT') AND
      NOT EXISTS (SELECT 1 FROM unnest(ARRAY['venue_table_id','actor_user_id','action','reason']) AS c(col)
        WHERE NOT pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_events',c.col,'INSERT')) AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_tables','active','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_tables','table_manufacturer','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_tables','table_model','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_inventory_settings','mode','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_inventory_settings','updated_by','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.venue_table_inventory_settings','updated_at','UPDATE') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_table_metadata_events','INSERT') AND
      pg_catalog.has_table_privilege('breakdish_flyer_state_writer','public.venue_table_lifecycle_events','INSERT') AND
      pg_catalog.has_sequence_privilege('breakdish_flyer_state_writer','public.venue_table_lifecycle_events_id_seq','USAGE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.tournament_event_draw_fixtures','id','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.tournament_event_draws','id','UPDATE') AND
      pg_catalog.has_column_privilege('breakdish_flyer_state_writer','public.competition_entries','id','UPDATE') AND
      pg_catalog.has_function_privilege('breakdish_flyer_state_writer',
        'public.breakdish_event_has_permission(uuid,text,text)','EXECUTE') AS writer_authorization_reads_verified
  `, [flyerCandidateWriterFunctions]);
    assert.deepEqual(boundary.rows[0], {
    safe_writer_count: 1,
    safe_api_role_count: 1,
    membership_count: 0,
    hardened_function_count: flyerCandidateWriterFunctions.length,
    all_writer_function_count: flyerCandidateWriterFunctions.length,
    writer_owned_relation_count: 0,
    writer_owned_schema_count: 0,
    writer_schema_create_revoked: true,
    runtime_scoped_mutation_boundary_verified: true,
    writer_authorization_reads_verified: true
    }, "The Flyer candidate is reusable only with its verified least-privilege writer boundary.");

    if (applyClient) {
      await applyClient.query("COMMIT");
      applyTransactionOpen = false;
      installed = true;
    }

    return { installed, reused: !installed };
  } catch (cause) {
    if (applyTransactionOpen && applyClient) {
      let rollbackVerified = false;
      try {
        await applyClient.query("ROLLBACK");
        applyTransactionOpen = false;
        rollbackVerified = true;
      } catch {}
      if (!rollbackVerified) {
        throw flyerPredecessorError("flyer-predecessor-postflight-rollback-unverified", {
          installationAttempted: true
        });
      }
      let rollbackState;
      try {
        rollbackState = await inspectFlyerWorkflowCandidateState(setupLock);
      } catch (rollbackCause) {
        throw flyerPredecessorError("flyer-predecessor-postflight-rollback-verification-failed", {
          installationAttempted: true,
          transactionRollbackVerified: true
        }, rollbackCause);
      }
      if (!rollbackState.isAbsent) {
        throw flyerPredecessorError("flyer-predecessor-postflight-rollback-incomplete", rollbackState.counts);
      }
      throw flyerPredecessorError("flyer-predecessor-postflight-failed", {
        installationAttempted: true,
        transactionRollbackVerified: true
      }, cause);
    }
    throw cause;
  } finally {
    if (applyTransactionOpen && applyClient) {
      await applyClient.query("ROLLBACK").catch(() => {});
      applyTransactionOpen = false;
    }
    applyClient?.release();
    if (setupLockAcquired) {
      await setupLock.query("SELECT pg_catalog.pg_advisory_unlock(1886417004,26)").catch(() => {});
    }
    setupLock.release();
  }
}

async function inspectFlyerWorkflowCandidateState(adminPool) {
  const result = await adminPool.query(`
    SELECT
      (SELECT count(*)::integer FROM unnest($1::text[]) AS expected(name)
        WHERE pg_catalog.to_regclass('public.'||expected.name) IS NOT NULL) AS relation_count,
      coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'name',expected.name,'kind',relation_row.relkind,'persistence',relation_row.relpersistence
        ) ORDER BY expected.name)
        FROM unnest($1::text[]) AS expected(name)
        LEFT JOIN pg_catalog.pg_class relation_row
          ON relation_row.oid=pg_catalog.to_regclass('public.'||expected.name)), '[]'::jsonb) AS relation_specs,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname=ANY($2::text[])) AS function_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname=ANY($8::text[])) AS new_function_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind='i' AND c.relname=ANY($3::text[])) AS index_count,
      coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'name',index_class.relname,'table_name',table_class.relname,
          'unique',index_state.indisunique,'valid',index_state.indisvalid,'ready',index_state.indisready,
          'primary',index_state.indisprimary,'has_expressions',index_state.indexprs IS NOT NULL,
          'definition',pg_catalog.pg_get_indexdef(index_state.indexrelid)
        ) ORDER BY index_class.relname,table_class.relname)
        FROM pg_catalog.pg_index index_state
        JOIN pg_catalog.pg_class index_class ON index_class.oid=index_state.indexrelid
        JOIN pg_catalog.pg_namespace index_namespace ON index_namespace.oid=index_class.relnamespace
        JOIN pg_catalog.pg_class table_class ON table_class.oid=index_state.indrelid
        WHERE index_namespace.nspname='public' AND index_class.relname=ANY($3::text[])), '[]'::jsonb) AS index_specs,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND t.tgname=ANY($4::text[]) AND NOT t.tgisinternal) AS trigger_count,
      coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'name',t.tgname,'table_name',c.relname,'function_name',p.proname,
          'enabled',t.tgenabled,'internal',t.tgisinternal,'definition',pg_catalog.pg_get_triggerdef(t.oid)
        ) ORDER BY t.tgname,c.relname)
        FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        WHERE n.nspname='public' AND t.tgname=ANY($4::text[])), '[]'::jsonb) AS trigger_specs,
      (SELECT count(*)::integer FROM unnest($5::text[],$10::text[]) AS expected(table_name,constraint_name)
        JOIN pg_catalog.pg_class c ON c.relname=expected.table_name
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace AND n.nspname='public'
        JOIN pg_catalog.pg_constraint con ON con.conrelid=c.oid AND con.conname=expected.constraint_name) AS constraint_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid=con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND con.conname=ANY($13::text[])) AS named_constraint_count,
      coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'table_name',c.relname,'name',con.conname,'type',con.contype,
          'definition',pg_catalog.pg_get_constraintdef(con.oid),
          'validated',con.convalidated,'deferrable',con.condeferrable,'deferred',con.condeferred
        ) ORDER BY expected.constraint_name)
        FROM unnest($12::text[],$13::text[]) AS expected(table_name,constraint_name)
        JOIN pg_catalog.pg_class c ON c.relname=expected.table_name
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace AND n.nspname='public'
        JOIN pg_catalog.pg_constraint con ON con.conrelid=c.oid AND con.conname=expected.constraint_name), '[]'::jsonb) AS constraint_specs,
      (SELECT count(*)::integer FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid=con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN unnest($9::text[],$11::text[]) AS expected(table_name,constraint_name)
          ON expected.table_name=c.relname AND expected.constraint_name=con.conname
        WHERE n.nspname='public') AS replaced_constraint_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid=con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND (
          (con.conname='matches_confirmation_mode_check' AND
            c.relname='matches' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%event_organizer_attestation%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%both_sides%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%owner_attestation%' AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), '''[^'']*''')=3) OR
          (con.conname='match_frame_players_identity_check' AND
            c.relname='match_frame_players' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%event_entry_id%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%user_id%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%guest_participant_id%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%is_bye%' AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' or ')=3 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' and ')=12 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is not null')=1 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is null')=3 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is not null')=1 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is null')=3 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'event_entry_id is not null')=1 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'event_entry_id is null')=3 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = false')=3 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = true')=1)
        )) AS replaced_candidate_definition_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid=con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND (
          (con.conname='matches_confirmation_mode_check' AND
            c.relname='matches' AND
            pg_catalog.pg_get_constraintdef(con.oid) NOT LIKE '%event_organizer_attestation%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%both_sides%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%owner_attestation%' AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), '''[^'']*''')=2) OR
          (con.conname='match_frame_players_identity_check' AND
            c.relname='match_frame_players' AND
            pg_catalog.pg_get_constraintdef(con.oid) NOT LIKE '%event_entry_id%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%user_id%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%guest_participant_id%' AND
            pg_catalog.pg_get_constraintdef(con.oid) LIKE '%is_bye%' AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' or ')=2 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' and ')=6 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is not null')=1 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is null')=2 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is not null')=1 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is null')=2 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = false')=2 AND
            pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = true')=1)
        )) AS replaced_base_definition_count,
      coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'table_name',expected.table_name,'name',expected.constraint_name,
          'present',con.oid IS NOT NULL,
          'matches_base_definition',CASE
            WHEN con.oid IS NULL THEN false
            WHEN expected.constraint_name='matches_confirmation_mode_check' THEN
              EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='matches'
                AND column_name='confirmation_mode' AND data_type='character varying' AND character_maximum_length=20 AND is_nullable='NO') AND
              pg_catalog.pg_get_constraintdef(con.oid) NOT LIKE '%event_organizer_attestation%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%both_sides%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%owner_attestation%' AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), '''[^'']*''')=2
            WHEN expected.constraint_name='match_frame_players_identity_check' THEN
              pg_catalog.pg_get_constraintdef(con.oid) NOT LIKE '%event_entry_id%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%user_id%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%guest_participant_id%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%is_bye%' AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' or ')=2 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' and ')=6 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is not null')=1 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is null')=2 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is not null')=1 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is null')=2 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = false')=2 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = true')=1
            ELSE false END,
          'matches_candidate_definition',CASE
            WHEN con.oid IS NULL THEN false
            WHEN expected.constraint_name='matches_confirmation_mode_check' THEN
              EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='matches'
                AND column_name='confirmation_mode' AND data_type='character varying' AND character_maximum_length=32 AND is_nullable='NO') AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%event_organizer_attestation%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%both_sides%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%owner_attestation%' AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), '''[^'']*''')=3
            WHEN expected.constraint_name='match_frame_players_identity_check' THEN
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%event_entry_id%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%user_id%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%guest_participant_id%' AND
              pg_catalog.pg_get_constraintdef(con.oid) LIKE '%is_bye%' AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' or ')=3 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), ' and ')=12 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is not null')=1 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'user_id is null')=3 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is not null')=1 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'guest_participant_id is null')=3 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'event_entry_id is not null')=1 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'event_entry_id is null')=3 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = false')=3 AND
              pg_catalog.regexp_count(lower(pg_catalog.pg_get_constraintdef(con.oid)), 'is_bye = true')=1
            ELSE false END
        ) ORDER BY expected.constraint_name)
        FROM unnest($9::text[],$11::text[]) AS expected(table_name,constraint_name)
        LEFT JOIN pg_catalog.pg_namespace n ON n.nspname='public'
        LEFT JOIN pg_catalog.pg_class c ON c.relname=expected.table_name AND c.relnamespace=n.oid
        LEFT JOIN pg_catalog.pg_constraint con ON con.conrelid=c.oid AND con.conname=expected.constraint_name), '[]'::jsonb) AS replaced_constraint_specs,
      (SELECT count(*)::integer FROM unnest($6::text[],$7::text[]) AS expected(table_name,column_name)
        JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass('public.'||expected.table_name)
        JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname=expected.column_name
          AND a.attnum>0 AND NOT a.attisdropped) AS added_column_count,
      coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'table_name',expected.table_name,'name',expected.column_name,
          'type',pg_catalog.format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull,
          'default',pg_catalog.pg_get_expr(default_row.adbin,default_row.adrelid),
          'identity',a.attidentity,'generated',a.attgenerated
        ) ORDER BY expected.table_name,expected.column_name)
        FROM unnest($14::text[],$15::text[]) AS expected(table_name,column_name)
        JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass('public.'||expected.table_name)
        JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname=expected.column_name
          AND a.attnum>0 AND NOT a.attisdropped
        LEFT JOIN pg_catalog.pg_attrdef default_row ON default_row.adrelid=c.oid AND default_row.adnum=a.attnum), '[]'::jsonb) AS column_specs,
      (SELECT count(*)::integer FROM pg_catalog.pg_roles WHERE rolname='breakdish_flyer_state_writer') AS writer_role_count,
      (SELECT NOT a.attnotnull FROM pg_catalog.pg_attribute a
        WHERE a.attrelid='public.venue_tables'::regclass AND a.attname='table_number'
          AND a.attnum>0 AND NOT a.attisdropped) AS table_number_nullable
  `, buildFlyerCandidateInspectQueryParameters());
  const state = result.rows[0];
  const relationSpecs = Array.isArray(state.relation_specs) ? state.relation_specs : [];
  const candidateRelationDefinitionCount = flyerCandidateRelations.filter((expectedName) => {
    const actual = relationSpecs.filter((item) => item.name === expectedName);
    return actual.length === 1 && actual[0].kind === "r" && actual[0].persistence === "p";
  }).length;
  const triggerSpecs = Array.isArray(state.trigger_specs) ? state.trigger_specs : [];
  const triggerDefinitionCount = flyerCandidateTriggerSpecs.filter((expected) => {
    const actual = triggerSpecs.filter((item) => item.name === expected.name);
    return actual.length === 1 && actual[0].table_name === expected.tableName &&
      actual[0].function_name === expected.functionName && actual[0].enabled === "O" &&
      actual[0].internal === false &&
      normalizeSqlDefinition(actual[0].definition) === normalizeSqlDefinition(expected.expectedDefinition);
  }).length;
  const indexSpecs = Array.isArray(state.index_specs) ? state.index_specs : [];
  const indexDefinitionCount = flyerCandidateIndexSpecs.filter((expected) => {
    const actual = indexSpecs.filter((item) => item.name === expected.name);
    return actual.length === 1 && actual[0].table_name === expected.tableName &&
      actual[0].unique === expected.unique && actual[0].valid === true && actual[0].ready === true &&
      actual[0].primary === false && actual[0].has_expressions === false &&
      normalizeSqlDefinition(actual[0].definition) === normalizeSqlDefinition(expected.expectedDefinition);
  }).length;
  const constraintSpecs = Array.isArray(state.constraint_specs) ? state.constraint_specs : [];
  const candidateConstraintDefinitionCount = flyerCandidateConstraintDefinitions.filter((expected) => {
    const actual = constraintSpecs.filter((item) => item.name === expected.constraintName &&
      item.table_name === expected.tableName);
    const expectedType = /^FOREIGN KEY\b/iu.test(expected.definition) ? "f" : "c";
    return actual.length === 1 && actual[0].type === expectedType && actual[0].validated === true &&
      actual[0].deferrable === false && actual[0].deferred === false &&
      normalizeSqlDefinition(actual[0].definition) === normalizeSqlDefinition(expected.definition);
  }).length;
  const columnSpecs = Array.isArray(state.column_specs) ? state.column_specs : [];
  const candidateColumnDefinitionCount = flyerCandidateColumns.filter((expected) => {
    const actual = columnSpecs.filter((item) => item.name === expected.columnName &&
      item.table_name === expected.tableName);
    return actual.length === 1 && actual[0].type === expected.type &&
      actual[0].not_null === expected.notNull &&
      (expected.default === null ? actual[0].default === null
        : normalizeSqlDefinition(actual[0].default) === normalizeSqlDefinition(expected.default)) &&
      actual[0].identity === "" && actual[0].generated === "";
  }).length;

  // Report failed catalog invariants by name in bounded disposable-test
  // diagnostics. Counts alone made an unsafe or merely incomplete predecessor
  // indistinguishable, while silently repairing partial state would be unsafe.
  const absentChecks = {
    candidateRelationsAbsent: state.relation_count === 0,
    candidateFunctionsAbsent: state.new_function_count === 0,
    candidateIndexesAbsent: state.index_count === 0,
    candidateTriggersAbsent: state.trigger_count === 0,
    candidateConstraintsAbsent: state.constraint_count === 0,
    candidateColumnsAbsent: state.added_column_count === 0,
    candidateWriterRoleAbsent: state.writer_role_count === 0,
    replacedConstraintCountMatches: state.replaced_constraint_count === flyerCandidateReplacedConstraintObjects.length,
    originalConstraintDefinitionsMatch: state.replaced_base_definition_count === flyerCandidateReplacedConstraintObjects.length,
    candidateReplacementDefinitionsAbsent: state.replaced_candidate_definition_count === 0,
    baseNamedConstraintCountMatches: state.named_constraint_count === flyerCandidateReplacedConstraintObjects.length,
    originalTableNumberIsRequired: state.table_number_nullable === false
  };
  const completeChecks = {
    candidateRelationsComplete: state.relation_count === flyerCandidateRelations.length,
    candidateRelationDefinitionsComplete: relationSpecs.length === flyerCandidateRelations.length &&
      candidateRelationDefinitionCount === flyerCandidateRelations.length,
    candidateFunctionsComplete: state.function_count === flyerCandidateFunctions.length,
    candidateNewFunctionsComplete: state.new_function_count === flyerCandidateNewFunctions.length,
    candidateIndexesComplete: state.index_count === flyerCandidateIndexes.length,
    candidateIndexDefinitionsComplete: indexSpecs.length === flyerCandidateIndexes.length && indexDefinitionCount === flyerCandidateIndexes.length,
    candidateTriggersComplete: state.trigger_count === flyerCandidateTriggers.length,
    candidateTriggerDefinitionsComplete: triggerSpecs.length === flyerCandidateTriggers.length && triggerDefinitionCount === flyerCandidateTriggers.length,
    candidateConstraintsComplete: state.constraint_count === flyerCandidateConstraints.length,
    candidateNamedConstraintsComplete: state.named_constraint_count === flyerCandidateConstraintObjects.length,
    candidateConstraintDefinitionsComplete: constraintSpecs.length === flyerCandidateConstraintObjects.length && candidateConstraintDefinitionCount === flyerCandidateConstraintObjects.length,
    candidateColumnsComplete: state.added_column_count === flyerCandidateColumns.length,
    candidateColumnDefinitionsComplete: columnSpecs.length === flyerCandidateColumns.length && candidateColumnDefinitionCount === flyerCandidateColumns.length,
    replacedConstraintCountMatches: state.replaced_constraint_count === flyerCandidateReplacedConstraintObjects.length,
    candidateReplacementDefinitionsComplete: state.replaced_candidate_definition_count === flyerCandidateReplacedConstraintObjects.length,
    baseConstraintDefinitionsAbsent: state.replaced_base_definition_count === 0,
    candidateWriterRolePresent: state.writer_role_count === 1,
    candidateTableNumberIsNullable: state.table_number_nullable === true
  };
  const isAbsent = Object.values(absentChecks).every(Boolean);
  const isComplete = Object.values(completeChecks).every(Boolean);
  const invariantFailures = isAbsent || isComplete ? [] : [
    ...Object.entries(absentChecks).filter(([, passed]) => !passed).map(([name]) => `absent.${name}`),
    ...Object.entries(completeChecks).filter(([, passed]) => !passed).map(([name]) => `complete.${name}`)
  ];
  return {
    isAbsent,
    isComplete,
    installed: false,
    counts: {
      ...state,
      relation_definition_count: candidateRelationDefinitionCount,
      trigger_definition_count: triggerDefinitionCount,
      index_definition_count: indexDefinitionCount,
      candidate_constraint_definition_count: candidateConstraintDefinitionCount,
      candidate_column_definition_count: candidateColumnDefinitionCount,
      invariant_failures: invariantFailures
    }
  };
}

function flyerPredecessorError(stage, counts, cause) {
  const error = new Error(stage);
  error.code = stage;
  error.stage = stage;
  if (counts) {
    error.diagnostic = {
      relationCount: counts.relation_count,
      functionCount: counts.function_count,
      newFunctionCount: counts.new_function_count,
      indexCount: counts.index_count,
      triggerCount: counts.trigger_count,
      triggerDefinitionCount: counts.trigger_definition_count,
      indexDefinitionCount: counts.index_definition_count,
      namedConstraintCount: counts.named_constraint_count,
      candidateConstraintCount: counts.constraint_count,
      candidateConstraintDefinitionCount: counts.candidate_constraint_definition_count,
      candidateColumnDefinitionCount: counts.candidate_column_definition_count,
      replacedConstraintCount: counts.replaced_constraint_count,
      replacedBaseDefinitionCount: counts.replaced_base_definition_count,
      replacedCandidateDefinitionCount: counts.replaced_candidate_definition_count,
      replacedConstraintSpecs: Array.isArray(counts.replaced_constraint_specs)
        ? counts.replaced_constraint_specs.map((item) => ({
          tableName: flyerCandidateReplacedConstraintObjects.some(([tableName, name]) =>
            tableName === item?.table_name && name === item?.name) ? item.table_name : "unexpected",
          name: flyerCandidateReplacedConstraintObjects.some(([tableName, name]) =>
            tableName === item?.table_name && name === item?.name) ? item.name : "unexpected",
          present: item?.present === true,
          matchesBaseDefinition: item?.matches_base_definition === true,
          matchesCandidateDefinition: item?.matches_candidate_definition === true
        })) : [],
      addedColumnCount: counts.added_column_count,
      writerRoleCount: counts.writer_role_count,
      nullableTableNumber: counts.table_number_nullable,
      relationSpecs: Array.isArray(counts.relation_specs) ? counts.relation_specs.map((item) => ({
        name: flyerCandidateRelations.includes(item?.name) ? item.name : "unexpected",
        kind: typeof item?.kind === "string" && /^[a-z]$/u.test(item.kind) ? item.kind : null,
        persistence: typeof item?.persistence === "string" && /^[ptu]$/u.test(item.persistence)
          ? item.persistence : null
      })) : [],
      invariantFailures: Array.isArray(counts.invariant_failures) ? counts.invariant_failures : [],
      installationAttempted: counts.installationAttempted === true,
      ...(counts.transactionRollbackVerified === undefined ? {} : {
        transactionRollbackVerified: counts.transactionRollbackVerified === true
      })
    };
  }
  if (cause) {
    error.diagnostic = {
      ...error.diagnostic,
      causeType: typeof cause?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,39}$/u.test(cause.name)
        ? cause.name : "UnknownError",
      sqlState: typeof cause?.code === "string" && /^[0-9A-Z]{5}$/u.test(cause.code)
        ? cause.code : null
    };
  }
  if (error.diagnostic) error.message = stage + " " + JSON.stringify(error.diagnostic);
  return error;
}

async function verifyExistingBaseline(client) {
  const result = await client.query(`
    WITH writer_roles AS (
      SELECT r.* FROM pg_catalog.pg_roles r
      WHERE r.rolname IN ('breakdish_match_audit_writer_test','breakdish_match_correction_writer_test')
    ), protected_functions AS (
      SELECT p.*,n.nspname,owner_role.rolname AS owner_name
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
      WHERE n.nspname='public' AND p.proname IN (
        'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row',
        'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event',
        'breakdish_delete_match_snapshot_frames'
      )
    )
    SELECT
      (SELECT count(*)::integer FROM writer_roles) AS writer_count,
      (SELECT count(*)::integer FROM writer_roles r WHERE
        NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND
        NOT r.rolreplication AND NOT r.rolbypassrls AND NOT r.rolinherit AND
        NOT pg_catalog.has_schema_privilege(r.oid,'public','CREATE') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid) AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner=r.oid) AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspowner=r.oid) AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.proowner=r.oid AND p.oid NOT IN
          (SELECT f.oid FROM protected_functions f))
      ) AS safe_writer_count,
      (SELECT count(*)::integer FROM protected_functions) AS function_count,
      (SELECT count(*)::integer FROM protected_functions p WHERE p.prosecdef AND
        pg_catalog.array_to_string(p.proconfig,';') LIKE '%search_path=pg_catalog, public, pg_temp%' AND
        p.owner_name=CASE WHEN p.proname IN (
          'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row'
        ) THEN 'breakdish_match_audit_writer_test' ELSE 'breakdish_match_correction_writer_test' END
      ) AS safe_function_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p
        WHERE p.oid=pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_players(uuid,smallint,smallint)')
          OR p.oid=pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_event(uuid,smallint)')
          OR p.oid=pg_catalog.to_regprocedure('public.breakdish_delete_match_snapshot_frames(uuid,uuid)')
      ) AS exact_correction_signature_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled='O' AND p.proname='breakdish_match_audit_row'
      ) AS row_audit_trigger_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled='O' AND p.proname='breakdish_audit_dispute_resolution'
      ) AS dispute_trigger_count,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgenabled='O' AND p.proname='breakdish_audit_money_match_row'
      ) AS money_trigger_count,
      NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','INSERT') AND
        (SELECT count(*)::integer FROM pg_catalog.pg_attribute a
         WHERE a.attrelid='public.match_audit_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
           AND pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events',a.attname,'INSERT'))=6 AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
         WHERE a.attrelid='public.match_audit_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
           AND a.attname NOT IN ('match_id','frame_number','actor_user_id','action_type','previous_value','new_value')
           AND pg_catalog.has_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events',a.attname,'INSERT')) AS audit_writer_insert_columns_exact,
      NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_audit_writer_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_audit_writer_test','public.match_audit_events','TRUNCATE') AND
        pg_catalog.has_sequence_privilege('breakdish_match_audit_writer_test','public.match_audit_events_id_seq','USAGE') AND
        pg_catalog.has_sequence_privilege('breakdish_match_audit_writer_test','public.match_audit_events_id_seq','SELECT') AS audit_writer_append_only,
      pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_players','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','match_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','frame_number','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players','side','SELECT') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid='public.match_frame_players'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND a.attname NOT IN ('match_id','frame_number','side') AND
            pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_players',a.attname,'SELECT')) AS player_correction_scope_exact,
      pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_frame_events','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','match_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events','frame_number','SELECT') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid='public.match_frame_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND a.attname NOT IN ('match_id','frame_number') AND
            pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_frame_events',a.attname,'SELECT')) AS event_correction_scope_exact,
      pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshots','id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshots','match_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','snapshot_id','SELECT') AND
        pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames','frame_number','SELECT') AND
        NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid='public.match_format_snapshot_frames'::regclass AND a.attnum>0 AND NOT a.attisdropped
            AND a.attname NOT IN ('snapshot_id','frame_number') AND
            pg_catalog.has_column_privilege('breakdish_match_correction_writer_test','public.match_format_snapshot_frames',a.attname,'SELECT')) AS snapshot_correction_scope_exact,
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','INSERT') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_audit_events','INSERT') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_any_column_privilege('breakdish_api_runtime_test','public.match_audit_events','UPDATE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_audit_events','TRUNCATE') AS runtime_audit_immutable,
      NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_frame_players','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_frame_events','DELETE') AND
        NOT pg_catalog.has_table_privilege('breakdish_api_runtime_test','public.match_format_snapshot_frames','DELETE') AS runtime_direct_correction_denied,
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_players(uuid,smallint,smallint)'),'EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_event(uuid,smallint)'),'EXECUTE') AND
      pg_catalog.has_function_privilege('breakdish_api_runtime_test',
        pg_catalog.to_regprocedure('public.breakdish_delete_match_snapshot_frames(uuid,uuid)'),'EXECUTE') AS scoped_corrections_granted,
      NOT EXISTS (
        SELECT 1 FROM protected_functions f CROSS JOIN LATERAL
          pg_catalog.aclexplode(coalesce(f.proacl,pg_catalog.acldefault('f',f.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE'
      ) AS no_public_execute
  `);
  assert.deepEqual(result.rows[0], {
    writer_count: 2, safe_writer_count: 2, function_count: 6, safe_function_count: 6,
    exact_correction_signature_count: 3, row_audit_trigger_count: 9, dispute_trigger_count: 1,
    money_trigger_count: 2, audit_writer_insert_columns_exact: true, audit_writer_append_only: true,
    player_correction_scope_exact: true, event_correction_scope_exact: true,
    snapshot_correction_scope_exact: true, runtime_audit_immutable: true, runtime_direct_correction_denied: true,
    scoped_corrections_granted: true, no_public_execute: true
  }, "An existing baseline is reused only when its full permission, function, trigger and signature contract matches.");
  await verifyGuestMatchLockCandidate(client, { ownsProbeClient: false });
}

async function verifyGuestMatchLockCandidate(client, { ownsProbeClient = false } = {}) {
  const guestGuard = await client.query(`
    SELECT owner_role.rolname AS owner_name, owner_role.rolcanlogin AS owner_can_login,
      p.prosecdef AS is_security_definer,
      pg_catalog.array_to_string(p.proconfig,';') AS function_config,
      pg_catalog.has_table_privilege(owner_role.oid,'public.matches','SELECT') AS owner_has_table_select,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','id','SELECT') AS owner_can_read_match_id,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','created_by','SELECT') AS owner_can_read_creator,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','match_type','SELECT') AS owner_can_read_match_type,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','confirmation_mode','SELECT') AS owner_can_read_confirmation_mode,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','started_at','SELECT') AS owner_can_read_started_at,
      NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute match_column
        WHERE match_column.attrelid='public.matches'::regclass AND match_column.attnum>0
          AND NOT match_column.attisdropped
          AND match_column.attname NOT IN ('id','created_by','match_type','confirmation_mode','started_at')
          AND pg_catalog.has_column_privilege(owner_role.oid,'public.matches',match_column.attname,'SELECT'))
        AS owner_other_match_columns_unreadable,
      pg_catalog.has_table_privilege(owner_role.oid,'public.matches','UPDATE') AS owner_has_table_update,
      pg_catalog.has_column_privilege(owner_role.oid,'public.matches','id','UPDATE') AS owner_can_lock_match_row,
      NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute match_column
        WHERE match_column.attrelid='public.matches'::regclass AND match_column.attnum>0
          AND NOT match_column.attisdropped AND match_column.attname<>'id'
          AND pg_catalog.has_column_privilege(owner_role.oid,'public.matches',match_column.attname,'UPDATE'))
        AS owner_other_match_columns_read_only,
      NOT pg_catalog.has_column_privilege(owner_role.oid,'public.matches','created_by','UPDATE') AS owner_cannot_update_creator,
      NOT pg_catalog.has_column_privilege('breakdish_api_runtime_test','public.matches','created_by','UPDATE') AS runtime_cannot_update_creator,
      EXISTS (SELECT 1 FROM pg_catalog.pg_constraint fk
        WHERE fk.conrelid='public.match_guest_participants'::regclass
          AND fk.confrelid='public.matches'::regclass AND fk.contype='f' AND fk.confdeltype='r'
          AND (SELECT a.attname FROM pg_catalog.pg_attribute a
            WHERE a.attrelid=fk.conrelid AND a.attnum=fk.conkey[1])='match_id') AS parent_delete_restricted,
      (SELECT count(*)::integer FROM pg_catalog.pg_trigger t
        JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        WHERE NOT t.tgisinternal AND t.tgdeferrable AND t.tginitdeferred AND
          ((c.oid='public.matches'::regclass AND t.tgname='matches_guest_identity_consistency') OR
           (c.oid='public.match_guest_participants'::regclass AND t.tgname='match_guest_participants_identity_consistency'))
      ) AS deferred_guest_identity_guard_count,
      position('for update' IN lower(pg_catalog.pg_get_functiondef(p.oid))) > 0 AS uses_full_parent_row_lock,
      position('select id created_by match_type confirmation_mode started_at into match_row from public.matches where id = new.match_id for update' IN
        pg_catalog.regexp_replace(lower(pg_catalog.pg_get_functiondef(p.oid)), '[[:space:],]+', ' ', 'g')) > 0 AS reads_expected_match,
      position('actor_id IS DISTINCT FROM match_row.created_by' IN pg_catalog.pg_get_functiondef(p.oid)) > 0 AS checks_creator,
      position('NEW.recorded_by IS DISTINCT FROM match_row.created_by' IN pg_catalog.pg_get_functiondef(p.oid)) > 0 AS checks_recorder
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
    WHERE n.nspname='public' AND p.proname='breakdish_guard_guest_participant'
      AND NOT (owner_role.rolinherit OR owner_role.rolsuper OR owner_role.rolcreatedb OR owner_role.rolcreaterole
        OR owner_role.rolreplication OR owner_role.rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=owner_role.oid OR roleid=owner_role.oid)
      AND NOT pg_catalog.has_schema_privilege(owner_role.oid,'public','CREATE')
      AND (SELECT count(*) FROM pg_catalog.pg_proc owned WHERE owned.proowner=owner_role.oid)=1
      AND NOT pg_catalog.has_any_column_privilege('breakdish_guest_match_fn_owner','public.matches','UPDATE')
      AND pg_catalog.pg_get_function_identity_arguments(p.oid)=''
  `);
  assert.deepEqual(guestGuard.rows[0], {
    owner_name: "breakdish_guest_lock_owner_test",
    owner_can_login: false,
    is_security_definer: true,
    function_config: "search_path=pg_catalog, public, pg_temp",
    owner_has_table_select: false,
    owner_can_read_match_id: true,
    owner_can_read_creator: true,
    owner_can_read_match_type: true,
    owner_can_read_confirmation_mode: true,
    owner_can_read_started_at: true,
    owner_other_match_columns_unreadable: true,
    owner_has_table_update: false,
    owner_can_lock_match_row: true,
    owner_other_match_columns_read_only: true,
    owner_cannot_update_creator: true,
    runtime_cannot_update_creator: true,
    parent_delete_restricted: true,
    deferred_guest_identity_guard_count: 2,
    uses_full_parent_row_lock: true,
    reads_expected_match: true,
    checks_creator: true,
    checks_recorder: true
  }, "The no-login guard owner remains read-only; a restrictive match FK blocks parent deletion, deferred identity checks remain active, and neither the function owner nor application role can rewrite match attribution.");

  // Re-run the real privilege-sensitive statement after metadata validation,
  // including when a previous integration process installed the baseline.
  // A no-row predicate performs no data mutation or row lock. When given a
  // Pool, use a bounded transaction so SET LOCAL ROLE applies to the probe;
  // when given the setup transaction's client, leave commit/rollback to its
  // caller.
  const probeClient = ownsProbeClient ? await client.connect() : client;
  let probeTransactionOpen = false;
  try {
    if (ownsProbeClient) {
      await probeClient.query("BEGIN");
      probeTransactionOpen = true;
    }
    await probeClient.query("SET LOCAL ROLE breakdish_guest_lock_owner_test");
    await probeClient.query(`SELECT id,created_by,match_type,confirmation_mode,started_at
      FROM public.matches WHERE false FOR UPDATE`);
    await probeClient.query("RESET ROLE");
    if (probeTransactionOpen) {
      await probeClient.query("COMMIT");
      probeTransactionOpen = false;
    }
  } catch (cause) {
    if (probeTransactionOpen) await probeClient.query("ROLLBACK").catch(() => {});
    const sqlState = typeof cause?.code === "string" && /^[0-9A-Z]{5}$/u.test(cause.code)
      ? cause.code : null;
    const failure = new Error(`guest-match-owner-row-lock-probe ${JSON.stringify({ sqlState })}`);
    failure.code = "guest-match-owner-row-lock-probe";
    failure.sqlState = sqlState;
    throw failure;
  } finally {
    if (ownsProbeClient) probeClient.release();
  }
}

export async function assertMatchRuntimeTestPermissionBoundary(adminPool, runtimePool) {
  const correctionSignatures = await adminPool.query(`
    SELECT
      pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_players(uuid,smallint,smallint)') IS NOT NULL AS player_delete_function,
      pg_catalog.to_regprocedure('public.breakdish_delete_match_frame_event(uuid,smallint)') IS NOT NULL AS event_delete_function,
      pg_catalog.to_regprocedure('public.breakdish_delete_match_snapshot_frames(uuid,uuid)') IS NOT NULL AS snapshot_delete_function
  `);
  assert.deepEqual(correctionSignatures.rows[0], {
    player_delete_function: true, event_delete_function: true, snapshot_delete_function: true
  }, "Exact scoped correction signatures must exist before privilege checks resolve them.");

  const roles = await adminPool.query(`
    SELECT runtime.rolsuper,runtime.rolcreatedb,runtime.rolcreaterole,runtime.rolbypassrls,
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=runtime.oid OR roleid=runtime.oid) AS any_membership,
      EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relowner=runtime.oid AND c.oid IN (
        'public.matches'::regclass,'public.match_frame_players'::regclass,'public.match_audit_events'::regclass
      )) AS owns_protected_object,
      pg_catalog.has_column_privilege(runtime.oid,'public.matches','match_type','INSERT') AS match_create_column,
      pg_catalog.has_column_privilege(runtime.oid,'public.match_frames','winner_side','UPDATE') AS frame_score_column,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','INSERT') OR
        pg_catalog.has_any_column_privilege(runtime.oid,'public.match_audit_events','INSERT') AS direct_audit_insert,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','UPDATE') OR
        pg_catalog.has_any_column_privilege(runtime.oid,'public.match_audit_events','UPDATE') AS direct_audit_update,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','DELETE') OR
        pg_catalog.has_table_privilege(runtime.oid,'public.match_audit_events','TRUNCATE') AS direct_audit_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_frame_players','DELETE') AS direct_player_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_frame_events','DELETE') AS direct_event_delete,
      pg_catalog.has_table_privilege(runtime.oid,'public.match_format_snapshot_frames','DELETE') AS direct_snapshot_delete,
      pg_catalog.has_function_privilege(runtime.oid,'public.breakdish_delete_match_frame_players(uuid,smallint,smallint)','EXECUTE') AS scoped_player_delete,
      pg_catalog.has_function_privilege(runtime.oid,'public.breakdish_delete_match_frame_event(uuid,smallint)','EXECUTE') AS scoped_event_delete,
      pg_catalog.has_function_privilege(runtime.oid,'public.breakdish_delete_match_snapshot_frames(uuid,uuid)','EXECUTE') AS scoped_snapshot_delete,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
       WHERE n.nspname='public' AND p.proname IN (
         'breakdish_match_audit_row','breakdish_audit_dispute_resolution','breakdish_audit_money_match_row'
       ) AND p.prosecdef AND owner_role.rolname='breakdish_match_audit_writer_test') AS audit_writer_functions,
      (SELECT count(*)::integer FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=p.proowner
       WHERE n.nspname='public' AND p.proname IN (
         'breakdish_delete_match_frame_players','breakdish_delete_match_frame_event','breakdish_delete_match_snapshot_frames'
       ) AND p.prosecdef AND owner_role.rolname='breakdish_match_correction_writer_test') AS correction_writer_functions
    FROM pg_catalog.pg_roles runtime WHERE runtime.rolname='breakdish_api_runtime_test'
  `);
  assert.equal(roles.rowCount, 1);
  assert.deepEqual(roles.rows[0], {
    rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false,
    any_membership: false, owns_protected_object: false, match_create_column: true,
    frame_score_column: true, direct_audit_insert: false, direct_audit_update: false,
    direct_audit_delete: false, direct_player_delete: false, direct_event_delete: false,
    direct_snapshot_delete: false, scoped_player_delete: true, scoped_event_delete: true,
    scoped_snapshot_delete: true, audit_writer_functions: 3, correction_writer_functions: 3
  });
  await verifyGuestMatchLockCandidate(adminPool, { ownsProbeClient: true });

  for (const [label, sql] of [
    ["audit_insert", "INSERT INTO public.match_audit_events(match_id,actor_user_id,action_type) VALUES(gen_random_uuid(),'permission-check','permission-check')"],
    ["audit_update", "UPDATE public.match_audit_events SET action_type='permission-check' WHERE false"],
    ["audit_delete", "DELETE FROM public.match_audit_events WHERE false"],
    ["player_delete", "DELETE FROM public.match_frame_players WHERE false"],
    ["frame_event_delete", "DELETE FROM public.match_frame_events WHERE false"],
    ["snapshot_frame_delete", "DELETE FROM public.match_format_snapshot_frames WHERE false"]
  ]) {
    await assert.rejects(runtimePool.query(sql), (error) => error?.code === "42501",
      `The API runtime role must be denied direct ${label}.`);
  }
}

export { baselineSql as matchRuntimeTestPermissionBaselineSql };
