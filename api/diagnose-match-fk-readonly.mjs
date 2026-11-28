import { pathToFileURL } from "node:url";

const migrationPrefix = [
  "001_initial_profiles_and_leagues",
  "002_league_membership_workflow",
  "003_seasons_divisions_teams",
  "004_auditable_team_signings",
  "005_protect_registration_history",
  "006_require_official_start_for_signings",
  "007_match_categories_and_practice_stats",
  "008_doubles_league_match_sides",
  "009_fixture_round_numbers",
  "010_platform_roles",
  "011_backup_super_admin",
  "012_test_only_practice_matches"
];

const relevantTables = [
  "matches",
  "match_format_snapshots",
  "match_format_snapshot_frames",
  "match_frames",
  "match_participants",
  "match_frame_players",
  "match_frame_events",
  "match_confirmations",
  "match_disputes",
  "match_dispute_resolutions",
  "match_audit_events"
];

const expectedForeignKeys = [
  ["matches", ["created_by"], "user", ["id"]],
  ["matches", ["tournament_event_id"], "tournament_events", ["id"]],
  ["matches", ["season_id", "league_id"], "seasons", ["id", "league_id"]],
  ["matches", ["division_id", "season_id"], "divisions", ["id", "season_id"]],
  ["matches", ["home_team_id", "league_id", "season_id"], "teams", ["id", "league_id", "season_id"]],
  ["matches", ["away_team_id", "league_id", "season_id"], "teams", ["id", "league_id", "season_id"]],
  ["match_format_snapshots", ["match_id"], "matches", ["id"]],
  ["match_format_snapshots", ["template_id"], "league_match_format_templates", ["id"]],
  ["match_format_snapshots", ["created_by"], "user", ["id"]],
  ["match_format_snapshot_frames", ["snapshot_id"], "match_format_snapshots", ["id"]],
  ["match_frames", ["match_id"], "matches", ["id"]],
  ["match_frames", ["completed_by"], "user", ["id"]],
  ["match_frames", ["snapshot_id", "frame_number"], "match_format_snapshot_frames", ["snapshot_id", "frame_number"]],
  ["match_participants", ["match_id"], "matches", ["id"]],
  ["match_participants", ["user_id"], "user", ["id"]],
  ["match_participants", ["team_registration_id"], "team_registrations", ["id"]],
  ["match_participants", ["added_by"], "user", ["id"]],
  ["match_frame_players", ["selected_by"], "user", ["id"]],
  ["match_frame_players", ["match_id", "frame_number"], "match_frames", ["match_id", "frame_number"]],
  ["match_frame_players", ["match_id", "user_id", "side"], "match_participants", ["match_id", "user_id", "side"]],
  ["match_frame_events", ["user_id"], "user", ["id"]],
  ["match_frame_events", ["recorded_by"], "user", ["id"]],
  ["match_confirmations", ["match_id"], "matches", ["id"]],
  ["match_confirmations", ["confirmed_by"], "user", ["id"]],
  ["match_disputes", ["match_id"], "matches", ["id"]],
  ["match_disputes", ["raised_by"], "user", ["id"]],
  ["match_disputes", ["match_id", "frame_number"], "match_frames", ["match_id", "frame_number"]],
  ["match_dispute_resolutions", ["dispute_id"], "match_disputes", ["id"]],
  ["match_dispute_resolutions", ["resolved_by"], "user", ["id"]],
  ["match_audit_events", ["match_id"], "matches", ["id"]],
  ["match_audit_events", ["actor_user_id"], "user", ["id"]]
];

const sslQueryOptions = new Set([
  "sslmode", "sslcert", "sslkey", "sslrootcert", "sslpassword", "uselibpqcompat"
]);
const privateEnvironmentKeys = [
  "DATABASE_URL", "BD_MATCH_DIAG_PLAYER_A_ID", "BD_MATCH_DIAG_PLAYER_B_ID", "BD_MATCH_DIAG_CREATOR_ID",
  "BD_MATCH_DIAG_URL_INPUT_LENGTH"
];

function clearPrivateEnvironment() {
  for (const key of privateEnvironmentKeys) delete process.env[key];
}

function normalizeDatabaseUrl(value) {
  if (typeof value !== "string") return "";
  let normalized = value.trim();
  if (normalized.length >= 2 &&
      ((normalized.startsWith("\"") && normalized.endsWith("\"")) ||
        (normalized.startsWith("'") && normalized.endsWith("'")))) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized;
}

function inspectTarget(rawUrl, environment = process.env) {
  const rawLength = typeof rawUrl === "string" ? rawUrl.length : null;
  const trimmedUrl = typeof rawUrl === "string" ? rawUrl.trim() : "";
  const hasOuterQuotes = trimmedUrl.length >= 2 &&
    ((trimmedUrl.startsWith("\"") && trimmedUrl.endsWith("\"")) ||
      (trimmedUrl.startsWith("'") && trimmedUrl.endsWith("'")));
  const normalizedUrl = normalizeDatabaseUrl(rawUrl);
  const lengthMarker = environment.BD_MATCH_DIAG_URL_INPUT_LENGTH;
  const expectedInputLength = typeof lengthMarker === "string" && /^\d+$/.test(lengthMarker)
    ? Number(lengthMarker)
    : null;
  const checks = {
    hasDatabaseUrl: typeof rawUrl === "string" && rawUrl.length > 0,
    inputLengthMatchesPowerShellCapture: expectedInputLength === null ? null : expectedInputLength === rawLength,
    hasOuterWhitespace: typeof rawUrl === "string" && rawUrl !== rawUrl.trim(),
    hasOuterQuotes,
    hasControlCharacters: typeof rawUrl === "string" && /[\p{Cc}\p{Cf}]/u.test(rawUrl),
    postgresProtocol: /^postgres(?:ql)?:\/\//i.test(normalizedUrl),
    userinfoHasUnescapedUrlDelimiter: false,
    urlSyntaxValid: false,
    databaseNameMatchesBreakdish: null,
    externalHostPatternMatches: false,
    localHostPatternMatches: false,
    localTestMode: environment.NODE_ENV === "test",
    localTestDatabasePatternMatches: false,
    localExpectedDatabaseMatches: false,
    credentialsPresent: false
  };
  const reasons = [];

  if (!checks.hasDatabaseUrl) {
    return { accepted: false, failure: "input", checks, reasons: ["database-url-missing"] };
  }
  if (checks.hasControlCharacters) {
    return { accepted: false, failure: "input", checks, reasons: ["url-contains-control-characters"] };
  }
  if (checks.inputLengthMatchesPowerShellCapture === false) {
    return { accepted: false, failure: "input", checks, reasons: ["input-length-mismatch"] };
  }

  let parsed;
  let databaseName;
  try {
    parsed = new URL(normalizedUrl);
    checks.urlSyntaxValid = true;
  } catch (error) {
    const rawAuthority = inspectRawAuthority(normalizedUrl);
    if (rawAuthority) {
      checks.externalHostPatternMatches = rawAuthority.externalHostPatternMatches;
      checks.localHostPatternMatches = rawAuthority.localHostPatternMatches;
      checks.databaseNameMatchesBreakdish = rawAuthority.databaseNameMatchesBreakdish;
      checks.credentialsPresent = rawAuthority.credentialsPresent;
      checks.localTestDatabasePatternMatches = rawAuthority.localTestDatabasePatternMatches;
      checks.userinfoHasUnescapedUrlDelimiter = rawAuthority.userinfoHasUnescapedUrlDelimiter;
    }
    return {
      accepted: false,
      failure: "target",
      checks,
      reasons: [checks.userinfoHasUnescapedUrlDelimiter
        ? "url-credential-contains-unescaped-delimiter"
        : "url-parser-rejected"],
      parserErrorCode: error?.code === "ERR_INVALID_URL" ? "ERR_INVALID_URL" : "OTHER"
    };
  }
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+|\/+$/g, ""));
  } catch {
    return { accepted: false, failure: "target", checks, reasons: ["database-path-encoding-invalid"] };
  }

  checks.postgresProtocol = ["postgres:", "postgresql:"].includes(parsed.protocol);
  checks.databaseNameMatchesBreakdish = databaseName === "breakdish";
  checks.localHostPatternMatches = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  checks.externalHostPatternMatches = !checks.localHostPatternMatches &&
    parsed.hostname !== "render.com" && parsed.hostname.endsWith(".render.com");
  checks.credentialsPresent = Boolean(parsed.username && parsed.password);
  checks.localTestDatabasePatternMatches = /^breakdish_[a-z0-9_]+_test$/i.test(databaseName);
  checks.localExpectedDatabaseMatches = Boolean(environment.BREAKDISH_DIAGNOSTIC_EXPECTED_DATABASE) &&
    environment.BREAKDISH_DIAGNOSTIC_EXPECTED_DATABASE === databaseName;

  const localTest = checks.postgresProtocol && checks.localHostPatternMatches &&
    checks.localTestMode && checks.localTestDatabasePatternMatches && checks.localExpectedDatabaseMatches;
  const renderProduction = checks.postgresProtocol && checks.externalHostPatternMatches &&
    checks.databaseNameMatchesBreakdish && checks.credentialsPresent;

  if (localTest || renderProduction) {
    return { accepted: true, failure: null, checks, reasons: [] };
  }

  if (!checks.postgresProtocol) reasons.push("unsupported-url-protocol");
  if (checks.localHostPatternMatches) {
    if (!checks.localTestMode) reasons.push("local-target-requires-test-mode");
    if (!checks.localTestDatabasePatternMatches) reasons.push("local-database-name-not-test-scoped");
    if (!checks.localExpectedDatabaseMatches) reasons.push("local-database-does-not-match-explicit-test-target");
  } else {
    if (!checks.externalHostPatternMatches) reasons.push("external-host-not-render-scoped");
    if (!checks.databaseNameMatchesBreakdish) reasons.push("production-database-name-mismatch");
    if (!checks.credentialsPresent) reasons.push("database-authentication-fields-missing");
  }

  return { accepted: false, failure: "target", checks, reasons };
}

function inspectRawAuthority(value) {
  const match = /^(postgres(?:ql)?:\/\/)(.*)@([a-z0-9.-]+)(?::\d+)?\/([^/?#]+)(?:[?#][\s\S]*)?$/i.exec(value);
  if (!match) return null;
  const userInfo = match[2];
  const host = match[3].toLowerCase();
  let databaseName = "";
  try {
    databaseName = decodeURIComponent(match[4]);
  } catch {
    return null;
  }
  const colon = userInfo.indexOf(":");
  return {
    externalHostPatternMatches: host !== "render.com" && host.endsWith(".render.com"),
    localHostPatternMatches: ["localhost", "127.0.0.1", "::1"].includes(host),
    databaseNameMatchesBreakdish: databaseName === "breakdish",
    localTestDatabasePatternMatches: /^breakdish_[a-z0-9_]+_test$/i.test(databaseName),
    credentialsPresent: colon > 0 && colon < userInfo.length - 1,
    userinfoHasUnescapedUrlDelimiter: /[/?#]/.test(userInfo)
  };
}

function targetConfig(rawUrl, environment = process.env) {
  const assessment = inspectTarget(rawUrl, environment);
  if (!assessment.accepted) return assessment;

  const parsed = new URL(rawUrl);
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+|\/+$/g, ""));
  const localTest = assessment.checks.localHostPatternMatches;
  const connectionUrl = new URL(normalizeDatabaseUrl(rawUrl));
  for (const key of [...connectionUrl.searchParams.keys()]) {
    if (sslQueryOptions.has(key.toLowerCase())) connectionUrl.searchParams.delete(key);
  }

  return {
    ...assessment,
    connectionString: connectionUrl.toString(),
    databaseName,
    localTest,
    expectedTls: !localTest
  };
}

function accountInputs() {
  const values = {
    playerA: process.env.BD_MATCH_DIAG_PLAYER_A_ID,
    playerB: process.env.BD_MATCH_DIAG_PLAYER_B_ID,
    creator: process.env.BD_MATCH_DIAG_CREATOR_ID
  };
  const valid = Object.values(values).every((value) =>
    typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\p{Cc}\p{Cf}]/u.test(value)
  );
  return valid ? values : null;
}

function safeFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code)) return "dns";
  if (["ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code)) return "timeout";
  if (code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") ||
      ["CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT"].includes(code)) return "tls";
  if (["28P01", "28000"].includes(code)) return "authentication";
  if (["42P01", "42703", "3D000", "3F000"].includes(code)) return "schema";
  if (code === "42501") return "permissions";
  if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "08000", "08001", "08004", "08006"].includes(code)) return "connection";
  return "other";
}

function fkKey(sourceTable, sourceColumns, targetTable, targetColumns) {
  return JSON.stringify([sourceTable, sourceColumns, targetTable, targetColumns]);
}

async function runDiagnostic() {
  const target = targetConfig(process.env.DATABASE_URL);
  const accounts = accountInputs();
  if (!target.accepted || !accounts) {
    clearPrivateEnvironment();
    console.log(JSON.stringify({
      failure: !target.accepted ? target.failure : "input",
      ...(target.failure === "target" || target.failure === "input" ? {
        targetChecks: target.checks,
        targetReasons: target.reasons,
        ...(target.parserErrorCode ? { urlParserErrorCode: target.parserErrorCode } : {})
      } : {})
    }));
    process.exitCode = 1;
    return;
  }

  let Client;
  try {
    ({ Client } = await import("pg"));
  } catch {
    clearPrivateEnvironment();
    console.log(JSON.stringify({ failure: "module" }));
    process.exitCode = 1;
    return;
  }

  const client = new Client({
    connectionString: target.connectionString,
    ssl: target.localTest ? false : { rejectUnauthorized: true },
    connectionTimeoutMillis: 8_000,
    query_timeout: 8_000
  });
  let connected = false;
  let transactionStarted = false;
  let transactionRolledBack = false;
  let result;
  let failure;

  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN READ ONLY");
    transactionStarted = true;

    const identity = (await client.query(`
      SELECT current_database() AS database_name,
        current_setting('server_version') AS postgres_version,
        (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS tls_encrypted,
        current_setting('transaction_read_only') AS transaction_read_only
    `)).rows[0];

    const appliedRows = await client.query(
      "SELECT name FROM public.breakdish_app_migrations ORDER BY run_on ASC, name ASC"
    );
    const applied = appliedRows.rows.map((row) => row.name);
    const appliedSet = new Set(applied);
    const missingMigrations = migrationPrefix.filter((name) => !appliedSet.has(name));
    const hasUnexpectedPre012 = applied.some((name) => {
      if (migrationPrefix.includes(name)) return false;
      const match = /^(\d{3})_/.exec(name);
      return !match || Number(match[1]) <= 12;
    });
    const migrationHistoryThrough012 = missingMigrations.length === 0 && !hasUnexpectedPre012;

    const accountsResult = await client.query(`
      SELECT
        EXISTS (SELECT 1 FROM public."user" WHERE id = $1) AS player_a,
        EXISTS (SELECT 1 FROM public."user" WHERE id = $2) AS player_b,
        EXISTS (SELECT 1 FROM public."user" WHERE id = $3) AS creator
    `, [accounts.playerA, accounts.playerB, accounts.creator]);

    const foreignKeyRows = await client.query(`
      SELECT c.conname AS constraint_name,
        source_table.relname AS source_table,
        json_agg(source_column.attname::text ORDER BY source_key.ordinality) AS source_columns,
        target_table.relname AS target_table,
        json_agg(target_column.attname::text ORDER BY source_key.ordinality) AS target_columns
      FROM pg_constraint c
      JOIN pg_class source_table ON source_table.oid = c.conrelid
      JOIN pg_namespace source_schema ON source_schema.oid = source_table.relnamespace
      JOIN pg_class target_table ON target_table.oid = c.confrelid
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS source_key(attnum, ordinality) ON true
      JOIN LATERAL unnest(c.confkey) WITH ORDINALITY AS target_key(attnum, ordinality)
        ON target_key.ordinality = source_key.ordinality
      JOIN pg_attribute source_column ON source_column.attrelid = source_table.oid AND source_column.attnum = source_key.attnum
      JOIN pg_attribute target_column ON target_column.attrelid = target_table.oid AND target_column.attnum = target_key.attnum
      WHERE c.contype = 'f' AND source_schema.nspname = 'public'
        AND source_table.relname = ANY($1::text[])
      GROUP BY c.conname, source_table.relname, target_table.relname
      ORDER BY source_table.relname, c.conname
    `, [relevantTables]);
    const actualForeignKeys = foreignKeyRows.rows.map((row) => ({
      name: row.constraint_name,
      sourceTable: row.source_table,
      sourceColumns: row.source_columns,
      targetTable: row.target_table,
      targetColumns: row.target_columns
    }));
    const actualFkSet = new Set(actualForeignKeys.map((fk) => fkKey(
      fk.sourceTable, fk.sourceColumns, fk.targetTable, fk.targetColumns
    )));
    const expectedFkSet = new Set(expectedForeignKeys.map(([sourceTable, sourceColumns, targetTable, targetColumns]) =>
      fkKey(sourceTable, sourceColumns, targetTable, targetColumns)
    ));
    const missingForeignKeys = expectedForeignKeys
      .filter(([sourceTable, sourceColumns, targetTable, targetColumns]) =>
        !actualFkSet.has(fkKey(sourceTable, sourceColumns, targetTable, targetColumns)))
      .map(([sourceTable, sourceColumns, targetTable, targetColumns]) => ({
        sourceTable, sourceColumns, targetTable, targetColumns
      }));
    const unexpectedForeignKeys = actualForeignKeys.filter((fk) => !expectedFkSet.has(fkKey(
      fk.sourceTable, fk.sourceColumns, fk.targetTable, fk.targetColumns
    )));

    const testColumns = await client.query(`
      SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'matches'
        AND column_name IN ('test_only','test_request_key')
    `);
    const columnMap = new Map(testColumns.rows.map((row) => [row.column_name, row]));
    const testOnlyColumn = columnMap.get("test_only");
    const requestKeyColumn = columnMap.get("test_request_key");
    const migration012ColumnsMatch = Boolean(testOnlyColumn && requestKeyColumn) &&
      testOnlyColumn.data_type === "boolean" && testOnlyColumn.is_nullable === "NO" &&
      /false/i.test(testOnlyColumn.column_default || "") &&
      requestKeyColumn.data_type === "uuid" && requestKeyColumn.is_nullable === "YES";

    const migration012Constraints = await client.query(`
      SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = 'public.matches'::regclass
        AND conname IN ('matches_test_only_practice_only','matches_test_request_key_consistency')
    `);
    const constraintByName = new Map(migration012Constraints.rows.map((row) => [row.conname, row.definition.toLowerCase()]));
    const practiceConstraint = constraintByName.get("matches_test_only_practice_only") || "";
    const requestKeyConstraint = constraintByName.get("matches_test_request_key_consistency") || "";
    const migration012ConstraintsMatch = practiceConstraint.includes("test_only") &&
      practiceConstraint.includes("match_type") && practiceConstraint.includes("practice") &&
      requestKeyConstraint.includes("test_only") && requestKeyConstraint.includes("test_request_key");

    const index = await client.query(`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'matches'
        AND indexname = 'matches_test_request_key_unique'
    `);
    const migration012IndexDefinition = index.rows[0]?.indexdef?.toLowerCase() || "";
    const migration012IndexMatch = index.rows.length === 1 &&
      /create unique index/i.test(migration012IndexDefinition) &&
      migration012IndexDefinition.includes("test_request_key") &&
      /where\s+test_only/i.test(migration012IndexDefinition);

    const trigger = await client.query(`
      SELECT t.tgenabled, p.proname, pg_get_functiondef(p.oid) AS function_definition
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'public.matches'::regclass AND t.tgname = 'matches_test_only_guard'
        AND NOT t.tgisinternal
    `);
    const triggerFunction = trigger.rows[0]?.function_definition?.toLowerCase() || "";
    const migration012TriggerMatch = trigger.rows.length === 1 &&
      ["O", "A"].includes(trigger.rows[0].tgenabled) &&
      trigger.rows[0].proname === "breakdish_test_practice_match_guard" &&
      triggerFunction.includes("platform_roles") && triggerFunction.includes("super_admin") &&
      triggerFunction.includes("test_request_key");

    const views = await client.query(`
      SELECT c.relname FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'v'
        AND c.relname = ANY($1::text[])
    `, [["match_scoreboard", "match_player_statistics", "practice_player_statistics", "official_competitive_player_statistics"]]);
    const expectedViews = ["match_scoreboard", "match_player_statistics", "practice_player_statistics", "official_competitive_player_statistics"];
    const foundViews = new Set(views.rows.map((row) => row.relname));
    const missingViews = expectedViews.filter((name) => !foundViews.has(name));
    const scoreboardTestOnlyColumn = await client.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'match_scoreboard' AND column_name = 'test_only'
    `);
    const statsViewDefinition = await client.query("SELECT pg_get_viewdef('public.match_player_statistics'::regclass, true) AS definition");
    const statsDefinition = statsViewDefinition.rows[0].definition.toLowerCase();
    const statisticsViewExcludesTestMatches = statsDefinition.includes("test_only") && statsDefinition.includes("false");

    const tlsEncrypted = identity.tls_encrypted === true;
    const readOnly = identity.transaction_read_only === "on";
    const identityMatches = identity.database_name === target.databaseName;
    result = {
      database: identity.database_name,
      postgresVersion: identity.postgres_version,
      tlsEncrypted,
      transactionReadOnly: readOnly,
      migrationEntryCount: applied.length,
      migration012Applied: appliedSet.has(migrationPrefix.at(-1)),
      migrationHistoryThrough012,
      missingMigrations,
      accountExists: {
        playerA: accountsResult.rows[0].player_a,
        playerB: accountsResult.rows[0].player_b,
        creator: accountsResult.rows[0].creator
      },
      foreignKeys: actualForeignKeys,
      schema: {
        identityMatches,
        migration012ColumnsMatch,
        migration012ConstraintsMatch,
        migration012IndexMatch,
        migration012TriggerMatch,
        scoreboardTestOnlyColumn: scoreboardTestOnlyColumn.rowCount === 1,
        statisticsViewExcludesTestMatches,
        requiredForeignKeysMatch: missingForeignKeys.length === 0 && unexpectedForeignKeys.length === 0,
        missingForeignKeys,
        unexpectedForeignKeys,
        requiredViewsPresent: missingViews.length === 0,
        missingViews
      }
    };

    if (!identityMatches || !readOnly || (target.expectedTls && !tlsEncrypted) ||
        !migrationHistoryThrough012 || !result.migration012Applied ||
        !migration012ColumnsMatch || !migration012ConstraintsMatch || !migration012IndexMatch ||
        !migration012TriggerMatch || scoreboardTestOnlyColumn.rowCount !== 1 || !statisticsViewExcludesTestMatches ||
        missingForeignKeys.length || unexpectedForeignKeys.length || missingViews.length) {
      process.exitCode = 1;
    }
  } catch (error) {
    failure = safeFailure(error);
  } finally {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
        transactionRolledBack = true;
      } catch {
        failure = "rollback";
      }
    }
    if (connected) {
      try {
        await client.end();
      } catch {
        if (!failure) failure = "connection-close";
      }
    }
    clearPrivateEnvironment();
  }

  if (failure) {
    console.log(JSON.stringify({ failure }));
    process.exitCode = 1;
    return;
  }
  if (!transactionRolledBack) {
    console.log(JSON.stringify({ failure: "rollback" }));
    process.exitCode = 1;
    return;
  }
  result.transactionRolledBack = true;
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  runDiagnostic().catch(() => {
    clearPrivateEnvironment();
    console.log(JSON.stringify({ failure: "other" }));
    process.exitCode = 1;
  });
}

export { inspectTarget, runDiagnostic };
