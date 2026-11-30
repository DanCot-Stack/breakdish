import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, lstat, realpath, stat, statfs, access, readdir, readlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import {
  classifyDpkgAuditResult, classifyDpkgVerifyResult, getVerifiedPostgres16Build,
  parseDpkgPackageRecord, parseDpkgVerifyOutput, parsePostgresPackageVersion
} from "./postgres-package-evidence.mjs";
import { isVerifiedPostgres16Build } from "./run-event-engine-postgres.mjs";
import {
  collectRunnerPreflight,
  parseClusterInventory,
  parsePackageOwner,
  packageMetadataStatus,
  parsePackageState,
  parsePostgresVersion,
  summarizeListeners,
  diagnosticCommandIsAllowed,
  unexpectedFailureReport
} from "./runner-preflight-diagnostic.mjs";

const baseCommit = "bf357ff43c0ad7ead2a7c5930bbf42c3cafe84d1";
const baseTree = "6d3180b46afbf647c7b105c8085c30582a1838ca";
const candidateCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const version = "16.16-0ubuntu0.24.04.1";
const expectedChangedPaths = [
  "tools/ci-candidate/postgres-package-evidence.mjs",
  "tools/ci-candidate/run-event-engine-postgres.mjs",
  "tools/ci-candidate/gate4-preflight-diagnostic-manifest.json",
  "tools/ci-candidate/runner-preflight-diagnostic.mjs",
  "tools/ci-candidate/runner-preflight-diagnostic.test.mjs"
].sort();
const pgBin = "/usr/lib/postgresql/16/bin";
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function fakeStat({ file = false, directory = false, symlink = false, uid = 0, mode = 0o755 } = {}) {
  return {
    uid, mode,
    isFile: () => file,
    isDirectory: () => directory,
    isSymbolicLink: () => symlink
  };
}

function syntheticRun({ failInitdbOwner = false,
  integrityResult = { succeeded: true, exitCode: 0, stdout: "", stderr: "" },
  auditResult = { succeeded: true, exitCode: 0, stdout: "", stderr: "" } } = {}) {
  const calls = [];
  const expectedOpts = {
    initdb: "--pwfile --auth-local --auth-host --encoding --locale",
    pg_ctl: "start stop -D -o -w -t"
  };
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "/usr/bin/git" && args.join(" ") === "rev-parse HEAD") return { succeeded: true, stdout: `${candidateCommit}\n` };
    if (command === "/usr/bin/git" && args.join(" ") === "rev-parse HEAD^") return { succeeded: true, stdout: `${baseCommit}\n` };
    if (command === "/usr/bin/git" && args.join(" ") === `rev-parse ${baseCommit}^{tree}`) return { succeeded: true, stdout: `${baseTree}\n` };
    if (command === "/usr/bin/git" && args[0] === "diff-tree") {
      return { succeeded: true, stdout: expectedChangedPaths.map((item) =>
        `${item.endsWith("postgres-package-evidence.mjs") ? "A" : "M"}\t${item}`).join("\n") + "\n" };
    }
    if (command === "/usr/bin/pg_lsclusters") return { succeeded: true, stdout: "16 main 5432 down postgres /var/lib/postgresql/16/main /var/log/postgresql/postgresql-16-main.log\n" };
    if (command === "/usr/bin/dpkg-query" && args[0] === "-W") {
      return { succeeded: true, stdout: args[2] === "postgresql-common" ? "installed|257build1\n" : `installed|${version}\n` };
    }
    if (command === "/usr/bin/dpkg-query" && args[0] === "-S") {
      const filename = args.at(-1);
      const binary = filename.split(/[\\/]/u).at(-1);
      if (failInitdbOwner && binary === "initdb") return { succeeded: true, stdout: `unrelated-package:amd64: ${filename}\n` };
      const pkg = binary === "psql" ? "postgresql-client-16" : binary === "pg_lsclusters" ? "postgresql-common" : "postgresql-16";
      const qualifier = binary === "initdb" ? ":amd64" : "";
      return { succeeded: true, stdout: `${pkg}${qualifier}: ${filename}\n` };
    }
    if (command === "/usr/bin/dpkg" && args[0] === "--verify-format=rpm") return integrityResult;
    if (command === "/usr/bin/dpkg" && args[0] === "--audit") return auditResult;
    if (command === "/usr/bin/dpkg" && args[0] === "--print-architecture") return { succeeded: true, stdout: "amd64\n" };
    const name = command.split(/[\\/]/u).at(-1);
    if (["initdb", "pg_ctl", "postgres", "psql"].includes(name) && args[0] === "--version") {
      return { succeeded: true, stdout: `${name} (PostgreSQL) 16.16 (Ubuntu ${version})\n` };
    }
    if (["initdb", "pg_ctl"].includes(name) && args[0] === "--help") return { succeeded: true, stdout: expectedOpts[name] };
    return { succeeded: false, stdout: "", stderr: "synthetic command refused" };
  };
  return { run, calls };
}

function syntheticFs({ postgresProcess = false, unavailableProcessExe = false } = {}) {
  const defaultFs = { readFile, lstat, realpath, stat, statfs, access, readdir, readlink };
  const temp = "/tmp/runner-temp";
  return {
    ...defaultFs,
    readdir: async (directory) => directory === "/proc" ? (postgresProcess ? ["42"] : []) : defaultFs.readdir(directory),
    readlink: async (filename) => {
      if (filename === "/proc/42/exe" && unavailableProcessExe) throw Object.assign(new Error("synthetic unavailable proc link"), { code: "ENOENT" });
      if (filename === "/proc/42/exe") return `${pgBin}/postgres`;
      return defaultFs.readlink(filename);
    },
    readFile: async (filename, encoding) => {
      if (filename === "/proc/42/comm") return "postgres\n";
      if (filename === "/proc/net/tcp" || filename === "/proc/net/tcp6") return "  sl local_address rem_address st\n";
      if (filename === "/etc/os-release") return 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n';
      return defaultFs.readFile(filename, encoding);
    },
    lstat: async (filename) => {
      if (filename === "/proc/42") return fakeStat({ directory: true, uid: 1001, mode: 0o555 });
      if (filename.startsWith(pgBin) || filename === "/usr/bin/pg_lsclusters") return fakeStat({ file: true, uid: 0, mode: 0o755 });
      if (filename === temp) return fakeStat({ directory: true, uid: 1001, mode: 0o700 });
      return defaultFs.lstat(filename);
    },
    realpath: async (filename) => filename.startsWith(pgBin) || filename === "/usr/bin/pg_lsclusters" ? filename : filename === temp ? filename : defaultFs.realpath(filename),
    stat: async (filename) => filename === temp ? fakeStat({ directory: true, uid: 1001, mode: 0o700 }) : defaultFs.stat(filename),
    access: async (filename) => filename === temp ? undefined : defaultFs.access(filename),
    statfs: async (filename) => filename === temp ? { bavail: 1024 * 1024, bsize: 4096 } : defaultFs.statfs(filename)
  };
}

test("cluster parser summarizes all rows and rejects ambiguous inventory", () => {
  assert.deepEqual(parseClusterInventory(""), { valid: true, count: 0, activeCount: 0, ports: [], portAssignmentsUnique: true });
  assert.deepEqual(parseClusterInventory("16 main 5432 down postgres /var/lib/pg/data /var/log/pg.log\n"),
    { valid: true, count: 1, activeCount: 0, ports: [5432], portAssignmentsUnique: true });
  assert.deepEqual(parseClusterInventory("16 main 5432 online postgres /var/lib/pg/data /var/log/pg.log\n"),
    { valid: true, count: 1, activeCount: 1, ports: [5432], portAssignmentsUnique: true });
  assert.equal(parseClusterInventory("16 main 5432 down postgres /var/lib/pg/data /var/log/pg.log\n16 second 5432 down postgres /var/lib/postgresql/16/second /var/log/second.log").portAssignmentsUnique, false);
  assert.equal(parseClusterInventory("16 main unknown online").valid, false);
});

test("package owner parser accepts only one exact expected owner and validates architecture qualifiers", () => {
  const file = `${pgBin}/initdb`;
  assert.deepEqual(parsePackageOwner(`postgresql-16: ${file}\n`, "postgresql-16", file),
    { unique: true, expectedPackage: true, exactPath: true, architectureQualified: false, architectureMatches: false });
  assert.deepEqual(parsePackageOwner(`postgresql-16:amd64: ${file}\n`, "postgresql-16", file, "amd64"),
    { unique: true, expectedPackage: true, exactPath: true, architectureQualified: true, architectureMatches: true });
  assert.equal(parsePackageOwner("postgresql-common:all: /usr/bin/pg_lsclusters\n", "postgresql-common", "/usr/bin/pg_lsclusters", "amd64").architectureMatches, true);
  assert.equal(parsePackageOwner(`postgresql-16:arm64: ${file}\n`, "postgresql-16", file, "amd64").architectureMatches, false);
  assert.equal(parsePackageOwner(`postgresql-16: ${file}\n`, "postgresql-16", file, "amd64").architectureMatches, true);
  assert.equal(parsePackageOwner(`postgresql-15: ${file}\n`, "postgresql-16", file).expectedPackage, false);
  assert.equal(parsePackageOwner(`postgresql-16: ${file}\npostgresql-common: ${file}\n`, "postgresql-16", file).unique, false);
  assert.equal(parsePackageOwner(`postgresql-16: /other/path\n`, "postgresql-16", file).exactPath, false);
});

test("package state and tool versions require matching, verified Ubuntu PostgreSQL 16 builds", () => {
  const parsed = parsePackageState(`installed|${version}\n`);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.installed, true);
  assert.equal(parsed.status, "installed");
  assert.equal(parsed.version, version);
  assert.equal(parsed.distribution, "ubuntu-noble");
  assert.equal(parsed.postgres16, true);
  assert.equal(parsePackageState("unpacked|16.16-0ubuntu0.24.04.1").installed, false);
  assert.equal(parsePostgresVersion(`initdb (PostgreSQL) 16.16 (Ubuntu ${version})`, version).valid, true);
  assert.equal(parsePostgresVersion("initdb (PostgreSQL) 16.16 (Ubuntu 16.16-0ubuntu0.24.04.2)", version).valid, false);
  assert.equal(parsePostgresVersion("initdb (PostgreSQL) 17.1", version).valid, false);
});

test("PGDG snapshots remain recognized for diagnostics but fail acceptance suitability", () => {
  const snapshot = "16.16-1~20261129.0604.gc40b7879013.pgdg+1";
  assert.equal(parsePostgresPackageVersion(snapshot).recognized, true);
  assert.equal(parsePostgresPackageVersion(snapshot).distribution, "pgdg-snapshot");
  assert.equal(getVerifiedPostgres16Build(
    `postgres (PostgreSQL) 16.16 (Ubuntu ${snapshot})`,
    `psql (PostgreSQL) 16.16 (Ubuntu ${snapshot})`,
    `installed|${snapshot}`, `installed|${snapshot}`,
    'ID=ubuntu\nVERSION_ID="24.04"\n', "installed|297.pgdg24.04+1"
  ), null);
  assert.equal(packageMetadataStatus({ succeeded: true }, parseDpkgPackageRecord("broken metadata")), "package_metadata_unreadable");
});

test("acceptance runner shares strict stable-build suitability and rejects unapproved snapshots", () => {
  const pgdg = "16.16-1.pgdg24.04+1";
  const snapshot = "16.16-1~20261129.0604.gc40b7879013.pgdg+1";
  const noble = 'ID=ubuntu\nVERSION_ID="24.04"\n';
  assert.equal(isVerifiedPostgres16Build(
    `postgres (PostgreSQL) 16.16 (Ubuntu ${pgdg})`, `psql (PostgreSQL) 16.16 (Ubuntu ${pgdg})`,
    `installed|${pgdg}`, `installed|${pgdg}`, noble, "installed|297.pgdg24.04+1"
  ), true);
  assert.equal(isVerifiedPostgres16Build(
    `postgres (PostgreSQL) 16.16 (Ubuntu ${snapshot})`, `psql (PostgreSQL) 16.16 (Ubuntu ${snapshot})`,
    `installed|${snapshot}`, `installed|${snapshot}`, noble, "installed|297.pgdg24.04+1"
  ), false);
  assert.equal(isVerifiedPostgres16Build(
    `postgres (PostgreSQL) 16.16 (Ubuntu ${pgdg})`, `psql (PostgreSQL) 16.16 (Ubuntu ${pgdg})`,
    `installed|${pgdg}`, `installed|${pgdg}`, 'ID=ubuntu\nVERSION_ID="22.04"\n', "installed|297.pgdg24.04+1"
  ), false);
});

test("bounded dpkg verification classifier distinguishes findings from command failures", () => {
  const parsed = parseDpkgVerifyOutput("??5?????? /usr/lib/postgresql/16/bin/postgres\nmissing c /usr/bin/psql\n");
  assert.deepEqual(parsed, {
    valid: true, lineCount: 2, missingCount: 1, failedCheckCount: 1, indeterminateCount: 0, unparsedCount: 0
  });
  assert.equal(classifyDpkgVerifyResult({ succeeded: true, exitCode: 0, stdout: "", stderr: "" }).result, "clean");
  assert.equal(classifyDpkgVerifyResult({ succeeded: false, failureKind: "timeout", stdout: "", stderr: "" }).result, "timeout");
  assert.equal(classifyDpkgVerifyResult({ succeeded: false, failureKind: "execution_error", stdout: "", stderr: "" }).result, "execution_failure");
  assert.equal(classifyDpkgVerifyResult({ succeeded: false, exitCode: 1,
    stdout: "??5?????? /usr/lib/postgresql/16/bin/postgres\n", stderr: "" }).result, "integrity_discrepancy");
  assert.equal(classifyDpkgVerifyResult({ succeeded: false, exitCode: 1, stdout: "", stderr: "" }).result, "nonzero_exit_without_evidence");
  assert.equal(classifyDpkgVerifyResult({ succeeded: false, exitCode: 2, stdout: "private detail", stderr: "" }).result, "nonzero_exit");
  assert.equal(classifyDpkgVerifyResult({ succeeded: true, exitCode: 0, stdout: "unrecognised output", stderr: "" }).result, "unparsed_output");
  assert.equal(classifyDpkgAuditResult({ succeeded: true, exitCode: 0, stdout: "", stderr: "" }).result, "clean");
  assert.equal(classifyDpkgAuditResult({ succeeded: true, exitCode: 0, stdout: "private audit metadata", stderr: "" }).result, "metadata_audit_findings");
  assert.equal(classifyDpkgAuditResult({ succeeded: false, failureKind: "timeout", stdout: "", stderr: "" }).result, "timeout");
});

test("package query outcomes keep missing, malformed, timeout and execution failures distinct", () => {
  const installed = parseDpkgPackageRecord(`installed|${version}`);
  const malformed = parseDpkgPackageRecord("private malformed package metadata");
  assert.equal(packageMetadataStatus({ succeeded: true }, installed), "package_state_read");
  assert.equal(packageMetadataStatus({ succeeded: true }, malformed), "package_metadata_unreadable");
  assert.equal(packageMetadataStatus({ succeeded: false, failureKind: "timeout" }, malformed), "query_timeout");
  assert.equal(packageMetadataStatus({ succeeded: false, failureKind: "execution_error" }, malformed), "query_execution_failure");
  assert.equal(packageMetadataStatus({ succeeded: false, exitCode: 1, failureKind: "nonzero_exit" }, malformed), "query_nonzero_exit");
});

test("unexpected assembly ReferenceErrors report only sanitized source coordinates", () => {
  const failure = new ReferenceError("private path /home/runner/work/breakdish/secret-value is not defined");
  failure.stack = "ReferenceError: private path /home/runner/work/breakdish/secret-value is not defined\n    at assemble (file:///home/runner/work/breakdish/breakdish/tools/ci-candidate/runner-preflight-diagnostic.mjs:522:19)";
  const report = unexpectedFailureReport(failure, "preflight-result-assembly");

  assert.equal(report.failureStage, "preflight-result-assembly");
  assert.equal(report.failureType, "ReferenceError");
  assert.equal(report.failureCode, null);
  assert.equal(report.failureLine, 522);
  assert.equal(report.failureColumn, 19);
  assert.equal(report.diagnosticCompleted, false);
  assert.equal(report.allIndependentChecksCollected, false);
  assert.equal(report.productionConnectionUsed, false);
  assert.equal(report.databaseAcceptanceInvoked, false);
  assert.equal(report.databaseConnectionAttempted, false);
  assert.equal(report.databaseInitialized, false);
  assert.equal(report.postgresStarted, false);
  assert.equal(report.migrationsExecuted, false);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /private path|runner\/work|secret-value|breakdish\.mjs/u);
});

test("unexpected failures without a trustworthy source frame retain null coordinates", () => {
  const report = unexpectedFailureReport({ name: "ReferenceError", message: "sensitive", stack: "ReferenceError: sensitive" }, "preflight-result-assembly");
  assert.equal(report.failureLine, null);
  assert.equal(report.failureColumn, null);
  assert.doesNotMatch(JSON.stringify(report), /sensitive/u);
});

test("port summary checks default and inventory ports without emitting addresses", () => {
  const line = "  0: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 100000 1 0000000000000000 100 0 0 10 0\n";
  assert.deepEqual(summarizeListeners([`  sl local_address rem_address st\n${line}`, "  sl local_address rem_address st\n"], [5432, 5544]),
    { readable: true, defaultPostgresPortListeners: 1, relevantPortListeners: 1, occupiedRelevantPortCount: 1, occupiedPorts: [5432] });
  assert.equal(summarizeListeners(null).readable, false);
});

test("workflow is manual, read-only and diagnostic-only with no database acceptance command", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/breakdish-event-engine-postgres.yml", import.meta.url), "utf8");
  const source = await readFile(new URL("./runner-preflight-diagnostic.mjs", import.meta.url), "utf8");
  assert.match(workflow, /workflow_dispatch:/u);
  assert.doesNotMatch(workflow, /^\s*(push|pull_request|schedule):/mu);
  assert.match(workflow, /permissions:\s*\n\s+contents:\s*read/u);
  assert.match(workflow, /actions\/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10/u);
  assert.doesNotMatch(workflow, /setup-node|pnpm|npm install|apt-get|sudo|initdb|pg_ctl|psql|systemctl/u);
  assert.match(workflow, /node --test tools\/ci-candidate\/runner-preflight-diagnostic\.test\.mjs/u);
  assert.match(workflow, /node tools\/ci-candidate\/runner-preflight-diagnostic\.mjs/u);
  assert.match(workflow, /nodeRuntimeVerified/u);
  assert.match(workflow, /github\.ref == 'refs\/heads\/codex\/ci-development-commissioning-2026-11-26'/u);
  assert.doesNotMatch(workflow, /run-event-engine-postgres\.mjs|migrate\.js|DATABASE_URL|secrets\.|render\.com|upload-artifact/u);
  assert.doesNotMatch(source, /pg\.Client|pg_ctlcluster|systemctl|apt-get|CREATE DATABASE|import\s*\([^)]*run-event-engine-postgres/u);
  assert.match(source, /databaseAcceptanceInvoked: false/u);
  assert.match(source, /databaseConnectionAttempted: false/u);
  assert.match(source, /tlsRuntimeNotTested: true/u);
  assert.equal(diagnosticCommandIsAllowed("/usr/lib/postgresql/16/bin/initdb", ["--help"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/lib/postgresql/16/bin/initdb", ["--version"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/lib/postgresql/16/bin/initdb", ["-D", "/tmp/db"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/lib/postgresql/16/bin/pg_ctl", ["start", "-D", "/tmp/db"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/lib/postgresql/16/bin/psql", ["postgresql://anything"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/bin/apt-get", ["install", "postgresql-16"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/bin/dpkg", ["--verify-format=rpm", "--verify", "postgresql-16", "postgresql-client-16", "postgresql-common"]), true);
  assert.equal(diagnosticCommandIsAllowed("/usr/bin/dpkg", ["--audit", "postgresql-16", "postgresql-client-16", "postgresql-common"]), true);
  assert.equal(diagnosticCommandIsAllowed("/usr/bin/dpkg", ["--install", "postgresql.deb"]), false);
  assert.equal(diagnosticCommandIsAllowed("/usr/bin/dpkg", ["--configure", "--pending"]), false);
});

test("read-only diagnostics collect independent package and file checks after an owner mismatch", async () => {
  const synthetic = syntheticRun({ failInitdbOwner: true });
  const report = await collectRunnerPreflight({
    env: {
      GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "DanCot-Stack/breakdish", GITHUB_REF: "refs/heads/codex/ci-development-commissioning-2026-11-26",
      GITHUB_SHA: candidateCommit,
      RUNNER_TEMP: "/tmp/runner-temp"
    },
    platform: "linux", uid: 1001, run: synthetic.run, fsApi: syntheticFs(), candidateRoot: repoRoot
  });
  assert.equal(report.diagnosticOnly, true);
  assert.equal(report.candidateSnapshot.verified, true);
  assert.equal(report.allIndependentChecksCollected, true);
  assert.equal(report.packages.integrityQuerySucceeded, true);
  assert.equal(report.binaries.initdb.ownerQuerySucceeded, true);
  assert.equal(report.binaries.initdb.architectureQualifiedOwner, true);
  assert.equal(report.binaries.initdb.expectedPackage, false);
  assert.equal(report.binaries.initdb.ownerArchitectureMatchesRunner, true);
  assert.equal(report.binaries.pg_ctl.versionQuerySucceeded, true);
  assert.equal(report.clusterInventoryUtility.expectedPackage, true);
  assert.equal(report.temporaryDirectory.writableAndSearchable, true);
  assert.equal(report.runnerEnvironmentChecksPassed, false);
  assert.equal(report.databaseAcceptanceInvoked, false);
  assert.equal(report.databaseConnectionAttempted, false);
  assert.equal(report.tlsRuntimeNotTested, true);
  assert.equal(report.productionConnectionUsed, false);
  assert.equal(synthetic.calls.some((call) => call.includes("--pwfile") || call.includes("start")), false);
  assert.equal(synthetic.calls.some((call) => call[0] === "/usr/bin/pg_lsclusters"), true);
  assert.equal(synthetic.calls.filter((call) => call[0] === "/usr/bin/dpkg-query" && call[1] === "-S").length, 5);
});

test("full synthetic preflight aggregates runner checks but cannot enter database acceptance", async () => {
  const synthetic = syntheticRun();
  const report = await collectRunnerPreflight({
    env: {
      GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "DanCot-Stack/breakdish", GITHUB_REF: "refs/heads/codex/ci-development-commissioning-2026-11-26",
      GITHUB_SHA: candidateCommit, RUNNER_TEMP: "/tmp/runner-temp"
    },
    platform: "linux", uid: 1001, run: synthetic.run, fsApi: syntheticFs(), candidateRoot: repoRoot
  });
  assert.equal(report.runnerEnvironmentChecksPassed, true);
  assert.equal(report.allIndependentChecksCollected, true);
  assert.equal(report.clusterInventory.totalClusters, 1);
  assert.equal(report.clusterInventory.activeClusters, 0);
  assert.equal(report.relevantPorts.occupiedRelevantPortCount, 0);
  assert.equal(report.packages.integrityClean, true);
  assert.equal(report.binaries.initdb.expectedPackage, true);
  assert.equal(report.binaries.initdb.ownerArchitectureMatchesRunner, true);
  assert.equal(report.binaries.initdb.metadataOnly, true);
  assert.equal(report.binaries.initdb.packageVersionOnly, true);
  assert.equal(report.binaries.initdb.versionQuerySucceeded, null);
  assert.equal(synthetic.calls.some((call) => call[0].endsWith("/initdb")), false);
  assert.equal(report.temporaryDirectory.atLeast512MiBFree, true);
  assert.equal(report.tlsRuntimeNotTested, true);
  assert.equal(report.databaseAcceptanceInvoked, false);
  assert.equal(report.databaseConnectionAttempted, false);
  assert.equal(report.databaseInitialized, false);
  assert.equal(report.postgresStarted, false);
  assert.equal(report.migrationsExecuted, false);
  assert.equal(report.productionConnectionUsed, false);
  assert.equal(synthetic.calls.some((call) => call[0].endsWith("/psql") && call.length > 1 && call[1] !== "--version"), false);
  assert.equal(synthetic.calls.some((call) => call[0].endsWith("/pg_ctl") && call[1] !== "--version" && call[1] !== "--help"), false);
});

test("preflight reports bounded package integrity and audit outcomes without raw output", async () => {
  const scenarios = [
    {
      options: { integrityResult: { succeeded: false, exitCode: 1, stdout: "??5?????? /private/runner/path/postgres\n", stderr: "private diagnostic detail" } },
      verify: "integrity_discrepancy", audit: "clean"
    },
    {
      options: { integrityResult: { succeeded: false, failureKind: "timeout", failureCode: "ETIMEDOUT", stdout: "", stderr: "private timeout" } },
      verify: "timeout", audit: "clean"
    },
    {
      options: { integrityResult: { succeeded: false, failureKind: "execution_error", failureCode: "EACCES", stdout: "", stderr: "private execution error" } },
      verify: "execution_failure", audit: "clean"
    },
    {
      options: { auditResult: { succeeded: true, exitCode: 0, stdout: "package metadata has a private path", stderr: "" } },
      verify: "clean", audit: "metadata_audit_findings"
    }
  ];
  for (const scenario of scenarios) {
    const synthetic = syntheticRun(scenario.options);
    const report = await collectRunnerPreflight({
      env: {
        GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: "DanCot-Stack/breakdish",
        GITHUB_REF: "refs/heads/codex/ci-development-commissioning-2026-11-26",
        GITHUB_SHA: candidateCommit, RUNNER_TEMP: "/tmp/runner-temp"
      },
      platform: "linux", uid: 1001, run: synthetic.run, fsApi: syntheticFs(), candidateRoot: repoRoot
    });
    assert.equal(report.allIndependentChecksCollected, true);
    assert.equal(report.packages.integrity.result, scenario.verify);
    assert.equal(report.packages.metadataAudit.result, scenario.audit);
    assert.equal(report.runnerEnvironmentChecksPassed, false);
    assert.equal(report.databaseAcceptanceInvoked, false);
    assert.equal(report.databaseConnectionAttempted, false);
    assert.equal(report.databaseInitialized, false);
    assert.equal(report.postgresStarted, false);
    assert.equal(report.migrationsExecuted, false);
    assert.equal(report.productionConnectionUsed, false);
    assert.doesNotMatch(JSON.stringify(report), /private\/runner|private diagnostic detail|private timeout|private execution error|private path/u);
  }
});

test("wrong execution context stops before inspecting the host", async () => {
  const calls = [];
  const result = await collectRunnerPreflight({
    env: {}, platform: "win32", uid: undefined,
    run: async (...args) => { calls.push(args); throw new Error("must not run"); },
    fsApi: new Proxy({}, { get() { throw new Error("must not inspect host"); } })
  });
  assert.equal(result.githubContextVerified, false);
  assert.equal(result.runnerEnvironmentChecksPassed, false);
  assert.equal(result.databaseConnectionAttempted, false);
  assert.equal(result.productionConnectionUsed, false);
  assert.deepEqual(calls, []);
});

test("default filesystem dependencies initialize on an invalid context without host access", async () => {
  const result = await collectRunnerPreflight({ env: {}, platform: "win32", uid: 1001 });
  assert.equal(result.diagnosticCompleted, true);
  assert.equal(result.githubContextVerified, false);
  assert.equal(result.runnerEnvironmentChecksPassed, false);
  assert.equal(result.allIndependentChecksCollected, false);
  assert.equal(result.databaseAcceptanceInvoked, false);
  assert.equal(result.databaseConnectionAttempted, false);
  assert.equal(result.databaseInitialized, false);
  assert.equal(result.postgresStarted, false);
  assert.equal(result.migrationsExecuted, false);
  assert.equal(result.productionConnectionUsed, false);
});

test("CLI entry point emits a bounded invalid-context report without inspecting the host", () => {
  const modulePath = fileURLToPath(new URL("./runner-preflight-diagnostic.mjs", import.meta.url));
  const env = { GITHUB_ACTIONS: "false" };
  for (const key of ["PATH", "SystemRoot", "WINDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawnSync(process.execPath, [modulePath], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 1);
  assert.equal(child.stderr, "");
  const report = JSON.parse(child.stdout.trim());
  assert.equal(report.diagnosticOnly, true);
  assert.equal(report.diagnosticCompleted, true);
  assert.equal(report.githubContextVerified, false);
  assert.equal(report.databaseAcceptanceInvoked, false);
  assert.equal(report.databaseConnectionAttempted, false);
  assert.equal(report.databaseInitialized, false);
  assert.equal(report.postgresStarted, false);
  assert.equal(report.migrationsExecuted, false);
  assert.equal(report.productionConnectionUsed, false);
  assert.doesNotMatch(child.stdout, /DATABASE_URL|postgres(?:ql)?:\/\/|password|credential|secret/u);
});

test("unexpected read exceptions report a sanitized stage, type and allowlisted code", async () => {
  const synthetic = syntheticRun();
  const fsApi = syntheticFs();
  const originalReadFile = fsApi.readFile;
  fsApi.readFile = (filename, encoding) => {
    if (filename === "/proc/net/tcp") {
      throw Object.assign(new TypeError("private diagnostic detail /runner/private/token-value"), { code: "EIO" });
    }
    return originalReadFile(filename, encoding);
  };
  const report = await collectRunnerPreflight({
    env: {
      GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "DanCot-Stack/breakdish", GITHUB_REF: "refs/heads/codex/ci-development-commissioning-2026-11-26",
      GITHUB_SHA: candidateCommit, RUNNER_TEMP: "/tmp/runner-temp"
    },
    platform: "linux", uid: 1001, run: synthetic.run, fsApi, candidateRoot: repoRoot
  });
  assert.equal(report.diagnosticCompleted, false);
  assert.equal(report.failureStage, "tcp-listener-snapshot");
  assert.equal(report.failureType, "TypeError");
  assert.equal(report.failureCode, "EIO");
  assert.equal(report.runnerEnvironmentChecksPassed, false);
  assert.equal(report.databaseAcceptanceInvoked, false);
  assert.equal(report.databaseConnectionAttempted, false);
  assert.equal(report.databaseInitialized, false);
  assert.equal(report.postgresStarted, false);
  assert.equal(report.migrationsExecuted, false);
  assert.equal(report.productionConnectionUsed, false);
  assert.doesNotMatch(JSON.stringify(report), /private diagnostic detail|runner\/private|token-value/u);
});

test("a detected PostgreSQL process is reported without exposing process details", async () => {
  const input = {
    env: {
      GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "DanCot-Stack/breakdish", GITHUB_REF: "refs/heads/codex/ci-development-commissioning-2026-11-26",
      GITHUB_SHA: candidateCommit, RUNNER_TEMP: "/tmp/runner-temp"
    },
    platform: "linux", uid: 1001, candidateRoot: repoRoot
  };
  for (const fsApi of [syntheticFs({ postgresProcess: true }), syntheticFs({ postgresProcess: true, unavailableProcessExe: true })]) {
    const synthetic = syntheticRun();
    const report = await collectRunnerPreflight({ ...input, run: synthetic.run, fsApi });
    assert.deepEqual(report.postgresProcesses, { inspected: true, postgresCount: 1, noneDetected: false });
    assert.equal(report.allIndependentChecksCollected, true);
    assert.equal(report.runnerEnvironmentChecksPassed, false);
    assert.equal(JSON.stringify(report).includes("/proc/42"), false);
    assert.equal(report.databaseConnectionAttempted, false);
    assert.equal(report.productionConnectionUsed, false);
  }
});

