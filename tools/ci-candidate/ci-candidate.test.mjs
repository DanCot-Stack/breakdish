import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createSourceTestEnvironment,
  isAcceptedSourceSummary,
  listSourceTestFiles,
  parseTapSummary,
  readSourceTestManifest,
  requiredSourceTestFiles
} from "./run-source-regression.mjs";
import {
  approvedCiBranch,
  isApprovedCiContext,
  isSafeTlsLoopbackTarget,
  isVerifiedPostgres16Build,
  isExactMigrationRunnerCompatibilityPass,
  migrationExecutorShapeIsSafe,
  parseExactTapSummary,
  summarizePostgresClusterInventory
} from "./run-event-engine-postgres.mjs";
import { canonicalPublicationBytes, sha256CanonicalPublicationContent } from "./publication-integrity.mjs";

const candidateWorkflow = new URL("./source-regression.yml.inactive", import.meta.url);
const candidateDirectory = path.dirname(fileURLToPath(import.meta.url));
const activeWorkflow = path.resolve(candidateDirectory, "../../.github/workflows/break-dish-source-regression.yml");

async function readWorkflowArtifacts() {
  const candidate = await readFile(candidateWorkflow, "utf8");
  let active = null;
  try { active = await readFile(activeWorkflow, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return { candidate, active };
}

test("source candidate is inert, manual-only and least-privilege", async () => {
  const { candidate, active } = await readWorkflowArtifacts();
  assert.match(candidateWorkflow.pathname, /tools\/ci-candidate\/source-regression\.yml\.inactive$/u);
  assert.match(candidate, /INACTIVE CANDIDATE/u);
  assert.match(candidate, /workflow_dispatch:/u);
  assert.doesNotMatch(candidate, /^\s*(?:push|pull_request):/mu);
  assert.match(candidate, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/codex\/ci-development-commissioning-2026-11-26'/u);
  assert.match(candidate, /permissions:\s*\n\s+contents:\s+read/u);
  assert.match(candidate, /persist-credentials:\s+false/u);
  assert.match(candidate, /timeout-minutes:\s+30/u);
  assert.doesNotMatch(candidate, /\$\{\{\s*secrets\./u);
  assert.doesNotMatch(candidate, /DATABASE_URL|RESEND_API_KEY|RENDER_API_KEY|PAYMENT/u);
  assert.doesNotMatch(candidate, /^\s*(?:services:|postgres:|deploy:)|^\s*uses:\s*actions\/(?:upload-artifact|cache)@/mu);
  assert.doesNotMatch(candidate, /(^|\n)\s*cache:\s*true/u);
  if (active !== null) assert.equal(active, candidate, "The active workflow must be copied byte-for-byte from this candidate.");
});

test("active-workflow drift path is resolved from the decoded native file URL", () => {
  assert.equal(path.dirname(activeWorkflow), path.resolve(candidateDirectory, "../../.github/workflows"));
  assert.equal(path.basename(activeWorkflow), "break-dish-source-regression.yml");
});

test("action pins, Node/pnpm versions, lockfile and lifecycle-script policy are exact", async () => {
  const { candidate } = await readWorkflowArtifacts();
  assert.match(candidate, /actions\/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10\s+# v6\.0\.3/u);
  assert.match(candidate, /actions\/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38\s+# v6\.5\.0/u);
  assert.match(candidate, /pnpm\/setup@fbda4c85fc2e1e08721cd8763afea8f48d60f024\s+# v3\.0\.0/u);
  assert.match(candidate, /node-version:\s*24\.11\.1/u);
  assert.match(candidate, /version:\s*11\.25\.0/u);
  assert.match(candidate, /install:\s*false/u);
  assert.match(candidate, /cache:\s*false/u);
  assert.match(candidate, /pnpm --dir api install --frozen-lockfile --ignore-scripts/u);
  assert.match(candidate, /pnpm --version.*11\.25\.0/u);
  const apiPackage = JSON.parse(await readFile(new URL("../../api/package.json", import.meta.url), "utf8"));
  assert.equal(apiPackage.engines.node, ">=22.12.0 <25.0.0");
  assert.equal(Object.keys(apiPackage.scripts).some((name) => /^(?:preinstall|install|postinstall)$/u.test(name)), false);
});

test("source test manifest is explicit, complete, ordered and protects required suites", async () => {
  const manifest = await readSourceTestManifest();
  const files = await listSourceTestFiles();
  assert.equal(manifest.version, 1);
  assert.deepEqual(files, manifest.tests);
  assert.ok(files.length > 20);
  assert.ok(requiredSourceTestFiles.length >= 10);
  assert.ok(requiredSourceTestFiles.every((file) => files.includes(file)));
  assert.ok(files.includes("api/match-store.test.js"));
  assert.ok(files.includes("event-public-draws.test.mjs"));
  assert.ok(files.every((file) => !/(?:^|[-.])integration\.test\./u.test(file)));
  assert.ok(files.every((file) => /\.test\.(?:js|mjs)$/u.test(file)));
});

test("source test summary reports tests, pass, failure, cancellation, skips and todo", () => {
  assert.deepEqual(parseTapSummary([
    "TAP version 13", "1..2", "ok 1 - first", "ok 2 - second",
    "# tests 2", "# pass 2", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"
  ].join("\n")), { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.equal(parseTapSummary("# tests 2\n# pass 2\n# fail 0"), null);
});

test("source workflow accepts only a clean complete run with the three documented database skips", () => {
  const passing = { tests: 909, pass: 906, fail: 0, cancelled: 0, skipped: 3, todo: 0 };
  assert.equal(isAcceptedSourceSummary(0, passing), true);
  for (const summary of [
    { ...passing, fail: 1, pass: 905, skipped: 3 },
    { ...passing, cancelled: 1 },
    { ...passing, skipped: 4, pass: 905 },
    { ...passing, skipped: 2, pass: 907 },
    { ...passing, todo: 1 },
    { ...passing, tests: 910 },
    null
  ]) assert.equal(isAcceptedSourceSummary(0, summary), false);
  assert.equal(isAcceptedSourceSummary(1, passing), false);
});

test("canonical publication hashing normalizes only CRLF text while keeping binary bytes exact", () => {
  const lf = Buffer.from("line one\nline two\n", "utf8");
  const crlf = Buffer.from("line one\r\nline two\r\n", "utf8");
  assert.equal(sha256CanonicalPublicationContent("sample.mjs", lf), sha256CanonicalPublicationContent("sample.mjs", crlf));
  assert.equal(canonicalPublicationBytes(".gitignore", crlf).toString("utf8"), lf.toString("utf8"));
  assert.equal(sha256CanonicalPublicationContent(".gitignore", lf), sha256CanonicalPublicationContent(".gitignore", crlf));
  assert.deepEqual(canonicalPublicationBytes("image.png", Buffer.from([0x00, 0x0d, 0x0a, 0xff])),
    Buffer.from([0x00, 0x0d, 0x0a, 0xff]));
  assert.notEqual(sha256CanonicalPublicationContent("image.png", Buffer.from([0x00, 0x0d, 0x0a, 0xff])),
    sha256CanonicalPublicationContent("image.png", Buffer.from([0x00, 0x0a, 0xff])));
  assert.equal(sha256CanonicalPublicationContent("sample.mjs", Buffer.from("same\rline\n", "utf8")),
    sha256CanonicalPublicationContent("sample.mjs", Buffer.from("same\rline\n", "utf8")));
});

test("source test child receives only the fixed non-secret runtime environment allowlist", () => {
  const environment = createSourceTestEnvironment({
    PATH: "/usr/bin", HOME: "/home/runner", RUNNER_TEMP: "/tmp/runner",
    GITHUB_ACTIONS: "true", NODE_ENV: "production", DATABASE_URL: "postgres://do-not-pass",
    TEST_DATABASE_URL: "postgres://do-not-pass", RUNTIME_DATABASE_URL: "postgres://do-not-pass",
    GITHUB_TOKEN: "do-not-pass", RESEND_API_KEY: "do-not-pass", RENDER_API_KEY: "do-not-pass",
    AWS_SECRET_ACCESS_KEY: "do-not-pass", PAYMENT_PROVIDER_KEY: "do-not-pass"
  });
  assert.deepEqual(environment, {
    PATH: "/usr/bin", HOME: "/home/runner", RUNNER_TEMP: "/tmp/runner",
    GITHUB_ACTIONS: "true", CI: "true", NODE_ENV: "test"
  });
  assert.equal(Object.keys(environment).some((key) => /DATABASE|TOKEN|KEY|SECRET|PASSWORD/u.test(key)), false);
});

test("PostgreSQL acceptance candidate remains inactive and uses a manual, read-only, pinned Linux job", async () => {
  const workflowPath = new URL("./event-engine-postgres.yml.inactive", import.meta.url);
  const workflow = await readFile(workflowPath, "utf8");
  assert.match(workflowPath.pathname, /event-engine-postgres\.yml\.inactive$/u);
  assert.match(workflow, /INACTIVE CANDIDATE/u);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.doesNotMatch(workflow, /^\s*(?:push|pull_request):/mu);
  assert.match(workflow, /contents:\s*read/u);
  assert.match(workflow, /persist-credentials:\s*false/u);
  assert.match(workflow, /runs-on:\s*ubuntu-24\.04/u);
  assert.match(workflow, /timeout-minutes:\s*55/u);
  assert.match(workflow, /github\.ref == 'refs\/heads\/codex\/ci-development-commissioning-2026-11-26'/u);
  assert.match(workflow, /Verify preinstalled PostgreSQL 16 binaries and isolated runner state/u);
  assert.match(workflow, /bash -n tools\/ci-candidate\/install-postgresql16-runner\.sh/u);
  assert.match(workflow, /run: bash tools\/ci-candidate\/install-postgresql16-runner\.sh/u);
  assert.match(workflow, /run-event-engine-postgres\.mjs/u);
  assert.doesNotMatch(workflow, /secrets\.|DATABASE_URL:|RENDER|upload-artifact|actions\/cache/u);
  assert.doesNotMatch(workflow, /^\s*services:|^\s*postgres:/mu);
});

test("the runner-local PostgreSQL method matches the owner-accepted commissioning scope", async () => {
  const workflow = await readFile(new URL("./event-engine-postgres.yml.inactive", import.meta.url), "utf8");
  const review = await readFile(new URL("./README.md", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^\s*services:|^\s*postgres:/mu,
    "The current candidate uses a runner-owned process, not a GitHub Actions service container.");
  assert.match(review, /The owner has accepted runner-local PostgreSQL as an acceptable CI architecture in principle/u);
  assert.match(review, /A PostgreSQL services container is not required merely as a design preference/u);
  assert.match(workflow, /INACTIVE CANDIDATE/u);
});

test("legacy PostgreSQL installer path is a read-only verifier shim", async () => {
  const installer = await readFile(new URL("./install-postgresql16-runner.sh", import.meta.url), "utf8");
  assert.match(installer, /read-only verifier/u);
  assert.match(installer, /--verify-postgresql16-runner/u);
  assert.doesNotMatch(installer, /apt-get|debconf|sudo|policy-rc\.d|systemctl|pg_ctlcluster|pg_ctl.*stop|kill -9|pkill/u);
});

test("existing PostgreSQL clusters are accepted only when their inventory is unambiguous and down", () => {
  assert.deepEqual(summarizePostgresClusterInventory(""), { valid: true, count: 0, activeCount: 0 });
  assert.deepEqual(summarizePostgresClusterInventory(
    "16 main 5432 down postgres /var/lib/postgresql/16/main /var/log/postgresql/postgresql-16-main.log\n"
  ), { valid: true, count: 1, activeCount: 0 });
  assert.deepEqual(summarizePostgresClusterInventory([
    "15 main 5432 down postgres /var/lib/postgresql/15/main /var/log/postgresql/postgresql-15-main.log",
    "16 main 5433 down postgres /var/lib/postgresql/16/main /var/log/postgresql/postgresql-16-main.log"
  ].join("\n")), { valid: true, count: 2, activeCount: 0 });
  assert.equal(summarizePostgresClusterInventory(
    "16 main 5432 online postgres /var/lib/postgresql/16/main /var/log/postgresql/postgresql-16-main.log"
  ).activeCount, 1);
  assert.equal(summarizePostgresClusterInventory("16 main unknown online").valid, false);
  assert.equal(summarizePostgresClusterInventory("16 main 5432 starting postgres /var/lib/pg /var/log/pg.log").valid, false);
});

test("preinstalled server and client must be package-verified matching PostgreSQL 16 builds", () => {
  const server = "postgres (PostgreSQL) 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)";
  const client = "psql (PostgreSQL) 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1)";
  const installed = "installed|16.16-0ubuntu0.24.04.1";
  assert.equal(isVerifiedPostgres16Build(server, client, installed, installed), true);
  assert.equal(isVerifiedPostgres16Build(server, client.replace("16.16", "16.15"), installed, installed), false);
  assert.equal(isVerifiedPostgres16Build(server, client, "unpacked|16.16-0ubuntu0.24.04.1", installed), false);
  assert.equal(isVerifiedPostgres16Build(server, client, installed, "installed|16.16-0ubuntu0.24.04.2"), false);
  assert.equal(isVerifiedPostgres16Build(server.replace("Ubuntu ", "Debian "), client, installed, installed), false);
});

test("PostgreSQL TLS target rejects remote, plaintext, duplicate and ambiguous endpoints", () => {
  const safe = "postgresql://test_role@127.0.0.1:54321/test_db?sslmode=verify-full&sslrootcert=%2Ftmp%2Ftest-ca.crt";
  assert.equal(isSafeTlsLoopbackTarget(safe), true);
  assert.equal(isSafeTlsLoopbackTarget(safe.replace("127.0.0.1", "db.example.test")), false);
  assert.equal(isSafeTlsLoopbackTarget(safe.replace("verify-full", "disable")), false);
  assert.equal(isSafeTlsLoopbackTarget(safe + "&sslmode=disable"), false);
  assert.equal(isSafeTlsLoopbackTarget(safe.replace(":54321", "")), false);
  assert.equal(isSafeTlsLoopbackTarget(safe.replace("postgresql://test_role@", "postgresql://test_role:secret@")), false);
});

test("PostgreSQL runner continues to use a fresh runner-temp instance and only run-owned cleanup", async () => {
  const harness = await readFile(new URL("./run-event-engine-postgres.mjs", import.meta.url), "utf8");
  assert.match(harness, /mkdtemp\(path\.join\(runnerTemp/u);
  assert.match(harness, /const dataDirectory = path\.join\(runRoot, "data"\)/u);
  assert.match(harness, /path\.dirname\(await realpath\(runRoot\).*===runnerTemp/u);
  assert.match(harness, /if \(\(!postgresStartAttempted\|\|stopVerified\)&&cleanupIdentity\)/u);
  assert.match(harness, /await rm\(runRoot,\{recursive:true,force:false\}\)/u);
  assert.doesNotMatch(harness, /\/var\/lib\/postgresql\/16\/main/u);
});

test("Linux PostgreSQL harness fails closed outside the exact hosted manual development branch", () => {
  assert.equal(approvedCiBranch, "codex/ci-development-commissioning-2026-11-26");
  assert.equal(isApprovedCiContext({}, "win32", 1000), false);
  assert.equal(isApprovedCiContext({
    GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "DanCot-Stack/breakdish",
    GITHUB_JOB: "event-engine-postgres", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1"
  }, "linux", 1000), false);
  assert.equal(isApprovedCiContext({
    GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/codex/ci-development-commissioning-2026-11-26", GITHUB_REPOSITORY: "DanCot-Stack/breakdish",
    GITHUB_JOB: "event-engine-postgres", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1"
  }, "linux", 1000), true);
  assert.equal(isApprovedCiContext({
    GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "DanCot-Stack/breakdish",
    GITHUB_JOB: "event-engine-postgres", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1"
  }, "linux", 1000), false);
  assert.equal(isApprovedCiContext({
    GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "DanCot-Stack/breakdish",
    GITHUB_JOB: "event-engine-postgres", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1"
  }, "linux", 0), false);
});

test("Linux PostgreSQL source contract binds a fresh TLS loopback instance and exact 001–025 acceptance", async () => {
  const harness = await readFile(new URL("./run-event-engine-postgres.mjs", import.meta.url), "utf8");
  const installer = await readFile(new URL("./install-postgresql16-runner.sh", import.meta.url), "utf8");
  for (const required of [
    "breakdish_event_engine_025_test", "breakdish_event_engine_m020_rollback_test",
    "breakdish_migration_plain_test", "breakdish_migration_tls_test",
    "breakdish_profile_migration_test", "breakdish_api_runtime_test", "breakdish_super_admin_profile_test",
    "--auth-host=scram-sha-256", "listen_addresses = '127.0.0.1'", "sslmode", "verify-full",
    "subjectAltName=IP:127.0.0.1", "inet_server_addr()", "pg_stat_ssl", "postmaster.pid",
    "exact-migration-register-001-025", "020_match_venue_audit_noop",
    "migration-020-seven-rollback-assertions", "BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY",
    "preexisting-process-identity-unreadable", "no-uninspectable-postgres-process",
    "migration-021-025-role-and-object-preflight", "migration-021-025-executor-identity-postflight",
    "`hostnossl ${migrationPlainDatabaseName} postgres 127.0.0.1/32 scram-sha-256`,",
    "`hostnossl ${migrationTlsDatabaseName} postgres 127.0.0.1/32 scram-sha-256`,",
    "MIGRATION_RUNNER_PLAIN_TEST_DATABASE_URL", "MIGRATION_RUNNER_TLS_TEST_DATABASE_URL",
    "MIGRATION_RUNNER_UNTRUSTED_CA_FILE", "MIGRATION_RUNNER_TEST_PASSWORD",
    "migration-runner-compatibility-tests", "migrate.test.js", "verifyMigrationRunnerCompatibilityTap",
    "prepareMigrations021To025", "ALTER TABLE public.tournament_event_draw_fixtures OWNER TO ${migrationRole}",
    "migration-021-025-role-and-object-preflight", "migration-021-025-executor-identity-postflight",
    "runMigration({url:profileMigrationUrl,password,args:[\"up\",\"5\"],apiDatabaseRole:apiRole})",
    "migrations-021-025-non-superuser-executor",
    "guest-opponents-migration-019.integration.test.js", "event-engine-migrations-001-025.integration.test.js",
    "summary?.tests === 2", "summary.pass === 2", "summary.skipped === 0", "summary.cancelled === 0",
    "productionConnectionUsed:false", "cleanup-gate-failed"
  ]) assert.ok(harness.includes(required), `Expected source contract token: ${required}`);
  assert.doesNotMatch(harness, /runMigration\(\{url:databaseUrl,password,args:\["up","5"\],apiDatabaseRole:null\}\)/,
    "The 021–025 migration tail must not bypass its executor preflights as postgres.");
  assert.match(harness, /pg_lsclusters/u);
  assert.match(harness, /dpkg-query/u);
  assert.match(harness, /dpkg.*--verify/u);
  assert.match(harness, /runner-preflight-preexisting-cluster-active/u);
  assert.match(harness, /preexisting-process-identity-unreadable/u);
  assert.match(installer, /--verify-postgresql16-runner/u);
  assert.doesNotMatch(installer, /apt-get|debconf|sudo|policy-rc\.d|pg_ctl.*stop|systemctl|pg_ctlcluster/u);
  assert.match(harness, /isSafeTlsLoopbackTarget\(connectionString\)/u);
  assert.match(harness, /isVerifiedPostgres16Build\(serverVersion\.stdout, clientVersion\.stdout, serverPackage, clientPackage\)/u);
  assert.doesNotMatch(harness, /render\.com|DATABASE_URL.*render|process\.env\.RENDER/u);
  assert.doesNotMatch(installer, /DROP DATABASE|pg_ctl.*stop|kill -9|pkill/u);
});

test("event-engine CI TAP parser requires a complete exact two-pass, zero-skip report", () => {
  assert.deepEqual(parseExactTapSummary([
    "TAP version 13", "1..2", "ok 1 - synthetic one", "ok 2 - synthetic two",
    "# tests 2", "# pass 2", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"
  ].join("\n")), { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.equal(parseExactTapSummary("# tests 2\n# pass 2\n# fail 0"), null);
  assert.notDeepEqual(parseExactTapSummary([
    "# tests 2", "# pass 1", "# fail 0", "# cancelled 0", "# skipped 1", "# todo 0"
  ].join("\n")), { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
});

test("migration runner compatibility acceptance requires all seven tests and all three former database skips", () => {
  const titles = [
    "migration runner preserves local non-TLS compatibility and applies only the requested count",
    "migration runner connects over verified TLS when URL SSL options request plaintext",
    "migration runner rejects a TLS server signed by an untrusted certificate"
  ];
  const summary = [
    "TAP version 13", "1..7", ...titles.map((title, index) => `ok ${index + 1} - ${title}`),
    "# tests 7", "# pass 7", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"
  ].join("\n");
  assert.equal(isExactMigrationRunnerCompatibilityPass({ code: 0, stdout: summary, stderr: "" }), true);
  assert.equal(isExactMigrationRunnerCompatibilityPass({ code: 1, stdout: summary, stderr: "" }), false);
  assert.equal(isExactMigrationRunnerCompatibilityPass({
    code: 0, stdout: summary.replace("# skipped 0", "# skipped 3"), stderr: ""
  }), false);
  assert.equal(isExactMigrationRunnerCompatibilityPass({
    code: 0, stdout: summary.replace("# pass 7", "# pass 4").replace("# skipped 0", "# skipped 3"), stderr: ""
  }), false);
});

test("Migration 021–025 executor evidence is fail-closed and excludes superuser or API-role overlap", () => {
  const safe = {
    migrationRoleExact: true,
    apiRoleExact: true,
    migrationApiRolesSeparate: true,
    migrationObjectsOwned: true,
    schemaCreate: true
  };
  assert.equal(migrationExecutorShapeIsSafe(safe), true);
  for (const key of Object.keys(safe)) {
    assert.equal(migrationExecutorShapeIsSafe({ ...safe, [key]: false }), false,
      `${key} must be positively established before Migration 021 starts.`);
    assert.equal(migrationExecutorShapeIsSafe({ ...safe, [key]: null }), false,
      `${key} cannot remain unknown.`);
  }
  assert.equal(migrationExecutorShapeIsSafe(null), false);
});

test("Gate 2 and Gate 3 history plus the current Gate 4 runner overlay are cross-platform hash verified", async () => {
  const manifest = await readFile(new URL("./publication-manifest.md", import.meta.url), "utf8");
  const hashFile = await readFile(new URL("./publication-sha256-2026-11-27.txt", import.meta.url), "utf8");
  const baseCanonicalHashFile = await readFile(new URL("./publication-sha256-gate2-canonical-2026-11-28.txt", import.meta.url), "utf8");
  const correctionManifest = await readFile(new URL("./publication-manifest-gate3-correction-2026-11-28.md", import.meta.url), "utf8");
  const correctionHashFile = await readFile(new URL("./publication-sha256-gate3-correction-2026-11-28.txt", import.meta.url), "utf8");
  const runnerCorrectionManifest = await readFile(new URL("./publication-manifest-gate4-runner-correction-2026-11-28.md", import.meta.url), "utf8");
  const runnerCorrectionHashFile = await readFile(new URL("./publication-sha256-gate4-runner-correction-2026-11-28.txt", import.meta.url), "utf8");
  const rows = manifest.split(/\r?\n/u).filter((line) => /^\|\s*\d+\s*\|/u.test(line)).map((line) => {
    const columns = line.split("|").map((column) => column.trim());
    return {
      number: Number(columns[1]),
      projectPath: columns[2].replace(/^<code>|<\/code>$/gu, ""),
      workflow: columns[3]
    };
  });
  assert.equal(rows.length, 263);
  assert.deepEqual(rows.map((row) => row.number), Array.from({ length: rows.length }, (_value, index) => index + 1));
  assert.equal(new Set(rows.map((row) => row.projectPath)).size, rows.length);
  assert.ok(rows.some((row) => row.projectPath === "contact.html" && row.workflow === "source only"),
    "The navigation test enumerates all root HTML pages, so the contact route belongs in the closure.");
  assert.ok(rows.some((row) => row.projectPath === "api/event-match-identity-policy.mjs" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "api/event-match-identity-policy.test.mjs" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "api/event-progression-correction.js" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "api/event-progression-correction.test.js" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "api/shadow-flyer-policy.mjs" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "api/shadow-flyer-policy.test.mjs" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "tools/ci-candidate/publication-manifest.md" && row.workflow === "source only"));
  assert.ok(rows.some((row) => row.projectPath === "tools/ci-candidate/publication-sha256-2026-11-27.txt" && row.workflow === "source only"));
  assert.equal(rows.filter((row) => row.workflow === "PostgreSQL only" || row.workflow === "source + PostgreSQL").length, 61);

  const hashes = hashFile.trimEnd().split(/\r?\n/u).map((line) => {
    const separator = line.indexOf("  ");
    assert.ok(separator === 64, "Each integrity row must use one SHA-256 and one project-relative path.");
    return { sha256: line.slice(0, separator), projectPath: line.slice(separator + 2) };
  });
  assert.deepEqual(hashes.map((row) => row.projectPath), rows.map((row) => row.projectPath)
    .filter((projectPath) => projectPath !== "tools/ci-candidate/publication-sha256-2026-11-27.txt"),
  "The original approved Gate 2 integrity list is preserved byte-for-byte as historical evidence.");

  const parseHashList = (contents) => contents.trimEnd().split(/\r?\n/u).map((line) => {
    const separator = line.indexOf("  ");
    assert.equal(separator, 64, "Each integrity row must contain one SHA-256 and one project-relative path.");
    return { sha256: line.slice(0, separator), projectPath: line.slice(separator + 2) };
  });
  const baseCanonicalHashes = parseHashList(baseCanonicalHashFile);
  assert.equal(baseCanonicalHashes.length, 289, "The canonical baseline covers the complete exact Gate 2 Git tree.");
  assert.equal(new Set(baseCanonicalHashes.map((row) => row.projectPath)).size, baseCanonicalHashes.length);
  assert.ok(rows.every((row) => baseCanonicalHashes.some((item) => item.projectPath === row.projectPath)),
    "The complete baseline digest set includes every historical Gate 2 manifest path.");

  const correctionRows = correctionManifest.split(/\r?\n/u)
    .filter((line) => /^\|\s*\d+\s*\|/u.test(line)).map((line) => {
      const columns = line.split("|").map((column) => column.trim());
      return {
        number: Number(columns[1]),
        projectPath: columns[2].replace(/^<code>|<\/code>$/gu, ""),
        change: columns[3],
        purpose: columns[4],
        frontendDisposition: columns[5]
      };
    });
  assert.ok(correctionRows.length >= 15, "The correction snapshot records the required direct and transitive files.");
  assert.deepEqual(correctionRows.map((row) => row.number), correctionRows.map((_row, index) => index + 1));
  assert.equal(new Set(correctionRows.map((row) => row.projectPath)).size, correctionRows.length);
  for (const required of [
    "password-reset.html", "super-admin.html", "super-admin.css", "venue-finder.mjs", "feature-nav.mjs",
    "match-preview.html", "tools/ci-candidate/README.md", "tools/local-account-browser-acceptance.mjs", "tools/website-preview-server.mjs",
    "visual-review/super-admin/super-admin-preview.css", "api/better-auth-connection-target.test.js",
    "api/better-auth-target-marker.test.js", "api/server.test.js", "match-scoreboard-ui.test.mjs"
  ]) assert.ok(correctionRows.some((row) => row.projectPath === required), `Correction manifest includes ${required}.`);
  for (const internalPreview of ["match-preview.html", "visual-review/super-admin/super-admin-preview.css"]) {
    assert.equal(correctionRows.find((row) => row.projectPath === internalPreview)?.frontendDisposition, "Excluded from frontend package");
  }
  const correctionHashes = parseHashList(correctionHashFile);
  assert.deepEqual(correctionHashes.map((row) => row.projectPath), correctionRows.map((row) => row.projectPath)
    .filter((projectPath) => projectPath !== "tools/ci-candidate/publication-sha256-gate3-correction-2026-11-28.txt"),
  "Correction hashes cover every listed overlay file except the digest file itself.");

  const runnerCorrectionRows = runnerCorrectionManifest.split(/\r?\n/u)
    .filter((line) => /^\|\s*\d+\s*\|/u.test(line)).map((line) => {
      const columns = line.split("|").map((column) => column.trim());
      return {
        number: Number(columns[1]),
        projectPath: columns[2].replace(/^<code>|<\/code>$/gu, ""),
        change: columns[3],
        purpose: columns[4]
      };
    });
  const runnerCorrectionPaths = [
    ".github/workflows/breakdish-event-engine-postgres.yml",
    "tools/ci-candidate/event-engine-postgres.yml.inactive",
    "tools/ci-candidate/install-postgresql16-runner.sh",
    "tools/ci-candidate/run-event-engine-postgres.mjs",
    "tools/ci-candidate/ci-candidate.test.mjs",
    "tools/ci-candidate/publication-integrity.mjs",
    "tools/ci-candidate/publication-manifest-gate4-runner-correction-2026-11-28.md",
    "tools/ci-candidate/publication-sha256-gate4-runner-correction-2026-11-28.txt"
  ];
  assert.deepEqual(runnerCorrectionRows.map((row) => row.projectPath), runnerCorrectionPaths,
    "The current runner-fix overlay contains only its exact reviewed source, test and integrity files.");
  assert.deepEqual(runnerCorrectionRows.map((row) => row.number),
    runnerCorrectionRows.map((_row, index) => index + 1));
  assert.equal(new Set(runnerCorrectionRows.map((row) => row.projectPath)).size, runnerCorrectionRows.length);
  const runnerCorrectionHashes = parseHashList(runnerCorrectionHashFile);
  assert.deepEqual(runnerCorrectionHashes.map((row) => row.projectPath),
    runnerCorrectionPaths.filter((projectPath) =>
      projectPath !== "tools/ci-candidate/publication-sha256-gate4-runner-correction-2026-11-28.txt"),
    "The Gate 4 digest covers every overlay file except its own digest list.");

  const root = path.resolve(candidateDirectory, "../..");
  const ownerProfilePath = /[A-Z]:\\Users\\(?!test(?:er)?(?:-user)?\\|example\\|placeholder\\|\$[A-Z_]+\\)[^\\\s"']+/iu;
  const correctionPathSet = new Set(correctionRows.map((row) => row.projectPath));
  const runnerCorrectionPathSet = new Set(runnerCorrectionRows.map((row) => row.projectPath));
  const expectedCurrentHashes = new Map([
    ...baseCanonicalHashes.filter((row) =>
      !correctionPathSet.has(row.projectPath) && !runnerCorrectionPathSet.has(row.projectPath))
      .map((row) => [row.projectPath, row.sha256]),
    ...correctionHashes.filter((row) => !runnerCorrectionPathSet.has(row.projectPath))
      .map((row) => [row.projectPath, row.sha256]),
    ...runnerCorrectionHashes.map((row) => [row.projectPath, row.sha256])
  ]);
  for (const [projectPath, expected] of expectedCurrentHashes) {
    const absolute = path.resolve(root, projectPath);
    assert.ok(absolute.startsWith(`${root}${path.sep}`), "Manifest paths must stay within the project.");
    const contents = await readFile(absolute);
    if (!contents.includes(0)) {
      assert.doesNotMatch(contents.toString("utf8"), ownerProfilePath,
        `The public CI closure must not disclose a workstation user-profile path: ${projectPath}`);
    }
    assert.equal(sha256CanonicalPublicationContent(projectPath, contents), expected, projectPath);
  }
});
