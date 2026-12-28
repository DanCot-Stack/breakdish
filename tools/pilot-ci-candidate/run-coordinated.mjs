// Private pilot adaptation of tools/ci-candidate/run-event-engine-postgres.mjs.
// No entry point in the frozen Gate 4 workflow is changed or invoked.
import { files, materializePackage, verifyPackage, verifyScenario } from "./contract.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, readdir, rename, rm, stat, writeFile
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getVerifiedPostgres16Build, parseDpkgOwnerRecord, parseUbuntuRelease } from "../ci-candidate/postgres-package-evidence.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), "../..");
let apiRoot;
const pgBin = "/usr/lib/postgresql/16/bin";
const knownRunnerArchitectures = new Set(["amd64", "arm64", "armhf", "i386", "ppc64el", "s390x", "riscv64"]);
const databaseName = "breakdish_event_engine_025_test";
const rollbackDatabaseName = "breakdish_event_engine_m020_rollback_test";
const migrationRole = "breakdish_profile_migration_test";
const apiRole = "breakdish_api_runtime_test";
const authRole = "breakdish_super_admin_profile_test";
export const approvedCiBranch = "codex/pilot-disposable-db-01-04";
const expectedMigrations = Object.freeze([
  "001_initial_profiles_and_leagues", "002_league_membership_workflow",
  "003_seasons_divisions_teams", "004_auditable_team_signings",
  "005_protect_registration_history", "006_require_official_start_for_signings",
  "007_match_categories_and_practice_stats", "008_doubles_league_match_sides",
  "009_fixture_round_numbers", "010_platform_roles", "011_backup_super_admin",
  "012_test_only_practice_matches", "013_race_to_match_formats",
  "014_versioned_league_standings", "015_persisted_tournament_events",
  "016_practice_invitations", "017_verified_match_venues",
  "018_super_admin_player_profile_audit", "019_guest_opponents_and_casual_singles",
  "020_match_venue_audit_noop", "021_event_creator_ownership",
  "022_owner_managed_event_administrators", "023_event_fixture_match_link",
  "024_event_table_auto_release", "025_persisted_event_match_queue"
]);

export function isApprovedCiContext(env = process.env, platform = process.platform, uid = process.getuid?.()) {
  return platform === "linux" && Number.isSafeInteger(uid) && uid > 0 &&
    env.GITHUB_ACTIONS === "true" && env.RUNNER_OS === "Linux" &&
    env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === `refs/heads/${approvedCiBranch}` &&
    env.GITHUB_REPOSITORY === "DanCot-Stack/breakdish" &&
    env.GITHUB_ACTOR === "DanCot-Stack" && env.GITHUB_TRIGGERING_ACTOR === "DanCot-Stack" &&
    env.RUNNER_ENVIRONMENT === "github-hosted" && env.GITHUB_JOB === "pilot-disposable" &&
    env.GITHUB_WORKFLOW_REF === env.GITHUB_REPOSITORY +
      "/.github/workflows/breakdish-event-engine-postgres.yml@" + env.GITHUB_REF &&
    env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && /^[0-9a-f]{40}$/u.test(env.GITHUB_SHA ?? "") &&
    env.REVIEWED_COMMIT === env.GITHUB_SHA && /^[0-9a-f]{64}$/u.test(env.REVIEWED_MANIFEST_SHA256 ?? "") &&
    /^[1-9]\d*$/u.test(env.GITHUB_RUN_ID ?? "") && env.GITHUB_RUN_ATTEMPT === "1";
}

export function summarizePostgresClusterInventory(output) {
  if (typeof output !== "string") return { valid: false, count: 0, activeCount: 0 };
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  let activeCount = 0;
  const ports = new Set();
  for (const line of lines) {
    const fields = line.split(/\s+/u);
    if (fields.length !== 7 || !/^\d+$/u.test(fields[0]) || !fields[1] ||
        !/^\d+$/u.test(fields[2]) || Number(fields[2]) < 1 || Number(fields[2]) > 65535 ||
        !["online", "down"].includes(fields[3]) || !/^[a-z_][a-z0-9_-]*$/iu.test(fields[4]) ||
        !fields[5].startsWith("/") || !fields[6].startsWith("/") || ports.has(Number(fields[2]))) {
      return { valid: false, count: lines.length, activeCount };
    }
    ports.add(Number(fields[2]));
    if (fields[3] === "online") activeCount += 1;
  }
  return { valid: true, count: lines.length, activeCount };
}

export function isSafeTlsLoopbackTarget(connectionString) {
  try {
    const target = new URL(connectionString);
    const ca = target.searchParams.get("sslrootcert");
    const database = target.pathname.slice(1);
    return target.hostname === "127.0.0.1" && Number(target.port) > 0 && Number(target.port) !== 5432 &&
      ["postgres", apiRole, authRole, migrationRole].includes(target.username) &&
      ["postgres", databaseName, rollbackDatabaseName].includes(database) &&
      ca?.startsWith("/") && path.posix.normalize(ca) === ca && !ca.includes("\0") &&
      path.posix.basename(ca) === "root-ca.crt" &&
      connectionString === tlsUrl(target.username, database, Number(target.port), ca);
  } catch {
    return false;
  }
}

const stages = [
  "guest-match-owner-row-lock-probe", "flyer-predecessor-rollback-incomplete",
  "flyer-predecessor-candidate-verification-failed", "flyer-predecessor-candidate-rollback-unverified",
  "flyer-predecessor-rollback-verification-failed", "flyer-predecessor-candidate-apply-failed",
  "flyer-predecessor-candidate-not-installed", "flyer-predecessor-partial-or-unsafe-state",
  "flyer-predecessor-postflight-rollback-unverified", "flyer-predecessor-postflight-rollback-verification-failed",
  "flyer-predecessor-postflight-rollback-incomplete", "flyer-predecessor-postflight-failed"
];
const safeCodes = new Set(["ERR_ASSERTION", "ERR_TEST_FAILURE", "ERR_MODULE_NOT_FOUND", "ETIMEDOUT",
  "ECONNRESET", "ECONNREFUSED", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID"]);
function sqlState(value) {
  return typeof value === "string" && /^(?:0A000|2BP01|(?:[0-9]{2}|P0|XX|BD|HV|F0)[A-Z0-9]{3})$/u.test(value) ? value : null;
}

// Only fixed labels, validated code fields and a line from the selected test's
// own stack frame leave this process. Never echo a TAP record, path or SQL.
export function scenarioDiagnostic(result, index) {
  const file = files[index];
  assert(file, "unsupported-scenario");
  const text = result.stdout + "\n" + result.stderr;
  const markers = [...text.matchAll(/^[ \t]*(?:# )?BD_CANDIDATE_FAILURE ([1-6]) (begin|apply|commit) ([A-Z0-9]{5}|unknown) (\d{1,4}) (\d{1,4}) (acknowledged|unverified)\r?$/gmu)];
  if (index === 0 && markers.length === 1 && !result.timedOut && !result.truncated) {
    const [,ordinal,step,raw,statement,block,rollback] = markers[0];
    const candidate = ["player-pro-entitlements","match-scoring-control","flyer-attendance",
      "problem-reporting-notification","frame-one-visit-clearance","competitive-singles-invitations"][Number(ordinal)-1];
    const state = sqlState(raw);
    return { scenario:1, file, stage:"candidate-"+step, candidate:candidate+"-candidate.sql",
      code:state?"postgres":"test-failure",sqlState:state,statementLine:Number(statement)||null,
      blockLine:Number(block)||null,rollbackAcknowledged:rollback==="acknowledged",
      exitCode:Number.isInteger(result.code)?result.code:null };
  }
  const code = text.match(/^\s+code:\s+['"]?([A-Z_0-9]{1,64})['"]?\s*$/mu)?.[1];
  const state = sqlState(code) ?? sqlState(text.match(/"sqlState"\s*:\s*"([A-Z0-9]{5})"/u)?.[1]);
  const frame = text.split("\n").find(line => line.includes("/" + file + ":") &&
    !line.trimStart().startsWith("location:") && /:\d+:\d+\)?\s*$/u.test(line));
  // Only fixed application filenames and integer locations, never messages or paths.
  const app = text.match(/\/api\/(match-store\.js|tournament-store\.js|statistics-store\.js|practice-invitation-store\.js|competitive-singles-invitation-store\.js|event-draw-progression\.js):([1-9]\d{0,4}):\d+\)?\s*$/mu);
  const rejectedRelation = text.match(/\bpermission denied for (?:table|view|sequence) (leagues|seasons|divisions|teams|league_memberships|team_registrations|matches|match_audit_events|match_scoreboard|match_frame_players|match_frames|match_format_snapshots|match_format_snapshot_frames|match_guest_participants|tournament_events|tournament_event_draw_fixtures|venue_tables|venues|venue_location_verification_events|venue_location_verification_events_id_seq|venue_verification_events|platform_roles|practice_invitations)\b/u);
  const refusedField = text.match(/\brecord "(?:old|new|OLD|NEW)" has no field "(outcome_type|status|winner_side|forfeiting_side|match_id|created_by|frame_number)"/u);
  const line = frame?.match(/:([1-9]\d{0,5}):\d+\)?\s*$/u)?.[1];
  return {
    checkpoint: [...text.matchAll(/^# BD_STEP (schema|membership|awards|handover|practice|singles|flyer|report|recovery)\r?$/gmu)].at(-1)?.[1] ?? null,
    scenario: index + 1, file, stage: stages.find(stage => text.includes(stage)) ?? "scenario",
    code: result.timedOut ? "timeout" : result.truncated ? "output-limit" :
      safeCodes.has(code) ? code : state ? "postgres" : "test-failure",
    appFile: app?.[1] ?? null, appLine: app ? Number(app[2]) : null,
    deniedRelation: state === "42501" ? rejectedRelation?.[1] ?? null : null,
    missingField: state === "42703" ? refusedField?.[1] ?? null : null,
    sqlState: state, assertionLine: line ? Number(line) : null,
    ...(stages.some(stage => text.includes(stage)) ? {
      rollbackVerified: /"transactionRollbackVerified"\s*:\s*true/u.test(text),
      candidateLines: (text.match(/"candidateLines"\s*:\s*\[(\d{1,5}(?:,\d{1,5}){0,7})\]/u)?.[1] ?? "")
        .split(",").map(Number).filter(line => line > 0 && line <= 2700),
      failedCatalogChecks: ["candidateRelationsComplete","candidateRelationDefinitionsComplete","candidateFunctionsComplete","candidateNewFunctionsComplete","candidateIndexesComplete","candidateIndexDefinitionsComplete","candidateTriggersComplete","candidateTriggerDefinitionsComplete","candidateConstraintsComplete","candidateNamedConstraintsComplete","candidateConstraintDefinitionsComplete","candidateColumnsComplete","candidateColumnDefinitionsComplete","replacedConstraintCountMatches","candidateReplacementDefinitionsComplete","baseConstraintDefinitionsAbsent","candidateWriterRolePresent","candidateTableNumberIsNullable"].filter(name => text.includes('"complete.' + name + '"'))
    } : {}),
    exitCode: Number.isInteger(result.code) ? result.code : null
  };
}

function safeOutputTail(value, limit = 128_000) {
  return String(value).slice(-limit);
}

function run(command, args, { cwd = projectRoot, env = {}, timeoutMs = 180_000, label }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, shell: false, detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timedOut = false;
    let truncated = false;
    const timer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      if (!Number.isSafeInteger(child.pid) || child.pid <= 1) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      const forceTimer = setTimeout(() => {
        if (!finished) try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }, 2_000);
      forceTimer.unref();
    }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { truncated ||= stdout.length + chunk.length > 128_000; stdout = safeOutputTail(stdout + chunk); });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { truncated ||= stderr.length + chunk.length > 128_000; stderr = safeOutputTail(stderr + chunk); });
    child.once("error", (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(`${label}: process-start-failed`), { cause: error }));
    });
    child.once("close", (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: signal || timedOut || truncated ? 1 : code ?? 1, signal, stdout, stderr, truncated, timedOut });
    });
  });
}

function assert(condition, stage) {
  if (!condition) throw new Error(`acceptance-gate-failed:${stage}`);
}

async function execute(command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const error = new Error(`${options.label}:exit-${result.code}`);
    if (result.code === 1 && !result.signal && !result.truncated && !result.timedOut) {
      const markers = [...result.stderr.matchAll(/^BREAK_DISH_MIGRATION_DIAGNOSTIC (\{[^\n]+\})$/gmu)];
      if (markers.length === 1) {
        try { error.diagnostic = JSON.parse(markers[0][1]); } catch { /* Reject malformed evidence. */ }
      }
    }
    throw error;
  }
  return result;
}

function getPgModule() {
  const requireFromApi = createRequire(path.join(apiRoot, "package.json"));
  return requireFromApi("pg");
}

function tlsUrl(role, db, port, caPath) {
  const value = new URL(`postgresql://${role}@127.0.0.1:${port}/${encodeURIComponent(db)}`);
  value.searchParams.set("sslmode", "verify-full");
  value.searchParams.set("sslrootcert", caPath);
  return value.toString();
}

async function connect(pg, connectionString, credentials) {
  assert(isSafeTlsLoopbackTarget(connectionString), "tls-target-configuration");
  const target = new URL(connectionString);
  const caPath = target.searchParams.get("sslrootcert");
  const ca = caPath ? await readFile(caPath, "utf8") : "";
  assert(ca.length > 0, "tls-target-ca-present");
  const client = new pg.Client({
    host: target.hostname, port: Number(target.port), database: decodeURIComponent(target.pathname.slice(1)),
    user: target.username, password: credentials[target.username], connectionTimeoutMillis: 5_000,
    query_timeout: 8_000, statement_timeout: 8_000,
    ssl: { rejectUnauthorized: true, ca }
  });
  const parsed=client.connectionParameters;
  assert(parsed.host === "127.0.0.1" && Number(parsed.port) === Number(target.port) &&
    parsed.database === decodeURIComponent(target.pathname.slice(1)) &&
    parsed.user === decodeURIComponent(target.username) && parsed.ssl?.rejectUnauthorized === true &&
    parsed.ssl?.ca === ca, "node-postgres-tls-target-parse");
  await client.connect();
  if (client.connection.stream.authorized !== true) {
    await client.end();
    throw new Error("acceptance-gate-failed:peer-certificate");
  }
  return client;
}

async function withClient(pg, url, credentials, callback) {
  const client = await connect(pg, url, credentials);
  try { return await callback(client); }
  finally { await client.end(); }
}

async function choosePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object" && address.address === "127.0.0.1" && address.port > 0,
    "loopback-port-allocation");
  const { port } = address;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function provenAbsent(file) {
  return lstat(file).then(() => false, error => error.code === "ENOENT");
}

// This is an isolated GitHub VM. Only query PostgreSQL names and the new
// postmaster's process group. Never inspect other users' executable paths.
async function postgresProcessIds(group = null) {
  if (group !== null) assert(Number.isSafeInteger(group) && group > 1, "valid-postgres-process-group");
  const args = group === null ? ["-x", "postgres|postmaster"] : ["-g", String(group)];
  const result = await run("/usr/bin/pgrep", args, {
    label: "scoped-postgres-process-check", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeoutMs: 3000
  });
  return parsePostgresProcessIds(result);
}

// pgrep emits one decimal PID per line. Do not accept ambiguous output or
// interpret a timed-out command as proof that no process remains.
export function parsePostgresProcessIds(result) {
  assert(!result.timedOut && !result.truncated && !result.signal && result.stderr.trim() === "", "postgres-process-query");
  if (result.code === 1 && result.stdout === "") return [];
  const lines = result.stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
  assert(result.code === 0 && lines.every(line => /^[1-9]\d*$/u.test(line)), "postgres-process-query-result");
  const ids = lines.map(Number);
  assert(new Set(ids).size === ids.length && ids.every(id => Number.isSafeInteger(id) && id > 1), "postgres-process-query-result");
  return ids;
}

async function assertNoPostgresBeforeStart() {
  assert((await postgresProcessIds()).length === 0, "no-preexisting-postgres-process");
  const tcp = await readFile("/proc/net/tcp", "utf8");
  const tcp6 = await readFile("/proc/net/tcp6", "utf8");
  const listeners = [...tcp.split("\n"), ...tcp6.split("\n")].filter((line) => /\s0A\s/u.test(line));
  assert(!listeners.some((line) => /:1538\s/u.test(line)), "postgres-default-port-unclaimed");
}

// Cold dpkg ownership searches walk the installed package indexes. Allow a
// bounded search without retrying. Only emit classifications, never raw output.
export async function verifyBinaryOwner(query, name, packageName, file, architecture, environment) {
  const timeoutMs = 30_000;
  const started = performance.now();
  const owner = await query("/usr/bin/dpkg-query", ["-S", "--", file], {
    label: "postgres-binary-package-owner", timeoutMs, env: environment
  });
  const proof = parseDpkgOwnerRecord(owner.stdout, packageName, file, architecture);
  const reason = owner.timedOut ? "timeout" : owner.truncated ? "output-limit" :
    owner.signal ? "signal" : owner.code !== 0 ? "nonzero-exit" :
    !proof.unique ? "ambiguous-or-unparseable" : !proof.expectedPackage ? "unexpected-package" :
    !proof.exactPath ? "unexpected-path" : !proof.architectureMatches ? "wrong-architecture" : null;
  const diagnostic = {
    check: "package-owner", binary: name, elapsedMs: Math.round(performance.now() - started),
    timeoutMs, exitCode: Number.isInteger(owner.code) ? owner.code : null,
    timedOut: !!owner.timedOut, truncated: !!owner.truncated, stderrPresent: !!owner.stderr,
    lines: owner.stdout.split(/\r?\n/u).filter(line => line.trim()).length, ...proof, reason
  };
  if (reason) {
    console.error(JSON.stringify(diagnostic));
    assert(false, "runner-preflight-package-owner-" + name + "-" + reason);
  }
  console.log(JSON.stringify(diagnostic));
}

async function verifyPostgres16Runner() {
  assert(isApprovedCiContext(), "approved-github-workflow-dispatch-context");
  const probeEnvironment = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

  const packageInfo = async (name) => {
    const format = "-f=" + "$" + "{db:Status-Status}|$" + "{Version}";
    const result = await run("/usr/bin/dpkg-query", ["-W", format, name], {
      label: "postgres-package-state", timeoutMs: 3_000, env: probeEnvironment
    });
    assert(result.code === 0, "runner-preflight-package-state");
    return result.stdout.trim();
  };
  const serverPackage = await packageInfo("postgresql-16");
  const clientPackage = await packageInfo("postgresql-client-16");
  const commonPackage = await packageInfo("postgresql-common");
  const osRelease = await readFile("/etc/os-release", "utf8");
  assert(parseUbuntuRelease(osRelease).valid, "runner-preflight-ubuntu-24-04");
  const architectureResult = await run("/usr/bin/dpkg", ["--print-architecture"], {
    label: "postgres-runner-architecture", timeoutMs: 3_000, env: probeEnvironment
  });
  const runnerArchitecture = architectureResult.stdout.trim();
  assert(architectureResult.code === 0 && knownRunnerArchitectures.has(runnerArchitecture), "runner-preflight-architecture");

  const binaries = [
    ["initdb", "postgresql-16"],
    ["pg_ctl", "postgresql-16"],
    ["postgres", "postgresql-16"],
    ["psql", "postgresql-client-16"],
    ["pg_lsclusters", "postgresql-common"]
  ];
  for (const [name, packageName] of binaries) {
    const file = name === "pg_lsclusters" ? "/usr/bin/pg_lsclusters" : path.join(pgBin, name);
    const info = await lstat(file);
    assert(info.isFile() && !info.isSymbolicLink() && await realpath(file) === file && info.uid === 0 &&
      (info.mode & 0o111) !== 0 && (info.mode & 0o022) === 0,
      "runner-preflight-binary-" + name);
    await verifyBinaryOwner(run, name, packageName, file, runnerArchitecture, probeEnvironment);
  }

  const integrity = await run("/usr/bin/dpkg", ["--verify", "postgresql-16", "postgresql-client-16"], {
    label: "postgres-package-integrity", timeoutMs: 30_000, env: probeEnvironment
  });
  assert(integrity.code === 0 && integrity.stdout.trim() === "" && integrity.stderr.trim() === "",
    "runner-preflight-package-integrity");

  const inventoryResult = await run("/usr/bin/pg_lsclusters", ["--no-header"], {
    label: "postgres-cluster-inventory", timeoutMs: 3_000, env: probeEnvironment
  });
  assert(inventoryResult.code === 0, "runner-preflight-cluster-inventory-command");
  const inventory = summarizePostgresClusterInventory(inventoryResult.stdout);
  assert(inventory.valid, "runner-preflight-cluster-inventory-ambiguous");
  assert(inventory.activeCount === 0, "runner-preflight-preexisting-cluster-active");
  await assertNoPostgresBeforeStart();

  const serverVersion = await run(path.join(pgBin, "postgres"), ["--version"], {
    label: "postgres-server-version", timeoutMs: 3_000, env: probeEnvironment
  });
  const clientVersion = await run(path.join(pgBin, "psql"), ["--version"], {
    label: "postgres-client-version", timeoutMs: 3_000, env: probeEnvironment
  });
  const verifiedBuild = getVerifiedPostgres16Build(serverVersion.stdout, clientVersion.stdout,
    serverPackage, clientPackage, osRelease, commonPackage);
  assert(serverVersion.code === 0 && clientVersion.code === 0 && verifiedBuild,
    "runner-preflight-postgresql16-build");

  console.log("postgresRunnerPreflight=verified postgresMajor=16 preexistingClusterDetected=" +
    (inventory.count > 0) + " preexistingClustersInactive=true binariesVerified=true processIdentityClear=true " +
    "build=" + verifiedBuild.packageVersion + " distribution=" + verifiedBuild.distribution);
  return verifiedBuild;
}

function parseProcStat(text) {
  const close = text.lastIndexOf(")");
  const fields = text.slice(close + 2).trim().split(/\s+/u);
  return { pgrp: Number(fields[2]), startTicks: Number(fields[19]) };
}

async function processSnapshot(pid, expectedDataDirectory) {
  const exe = await realpath(`/proc/${pid}/exe`);
  const args = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const uidLine = status.split("\n").find((line) => line.startsWith("Uid:"));
  const statData = parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"));
  const procStat = await readFile("/proc/stat", "utf8");
  const bootTime = Number(procStat.match(/^btime\s+(\d+)$/mu)?.[1]);
  const clockTicks = Number((await run("/usr/bin/getconf", ["CLK_TCK"], { label: "clock-tick-check", timeoutMs: 2_000 })).stdout.trim());
  return {
    exe, args, uid: Number(uidLine?.trim().split(/\s+/u)[1]),
    pgrp: statData.pgrp,
    startedAtSeconds: bootTime + statData.startTicks / clockTicks,
    expectedDataDirectory
  };
}

async function basicProcessSnapshot(pid) {
  const exe = await realpath(`/proc/${pid}/exe`);
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const uidLine = status.split("\n").find((line) => line.startsWith("Uid:"));
  const statData = parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"));
  return { exe, uid:Number(uidLine?.trim().split(/\s+/u)[1]), pgrp:statData.pgrp };
}

async function verifyPostmasterIdentity(dataDirectory, port, expectedUid, expectedPgCtl) {
  const pidPath = path.join(dataDirectory, "postmaster.pid");
  const pidStat = await lstat(pidPath);
  assert(pidStat.isFile() && !pidStat.isSymbolicLink(), "postmaster-pid-file-type");
  const lines = (await readFile(pidPath, "utf8")).trimEnd().split("\n");
  const pid = Number(lines[0]);
  assert(Number.isSafeInteger(pid) && pid > 1 && lines[1] === dataDirectory &&
    Number(lines[3]) === port && lines[5] === "127.0.0.1", "postmaster-pid-file-identity");
  const process = await processSnapshot(pid, dataDirectory);
  assert(process.exe === path.join(pgBin, "postgres") && process.uid === expectedUid &&
    process.args[0] === process.exe && process.args.includes("-D") &&
    process.args[process.args.indexOf("-D") + 1] === dataDirectory, "postmaster-process-identity");
  const pidFileStart = Number(lines[2]);
  assert(Number.isFinite(pidFileStart) && Math.abs(pidFileStart - process.startedAtSeconds) <= 2,
    "postmaster-start-identity");
  const status = await run(expectedPgCtl, ["-D", dataDirectory, "status"], {
    cwd: projectRoot, env: cleanChildEnvironment(), label: "pg-ctl-status", timeoutMs: 5_000
  });
  assert(status.code === 0 && status.stdout.includes(`PID: ${pid}`), "pg-ctl-process-identity");
  const groupProcesses = await postgresProcessIds(process.pgrp);
  for (const child of groupProcesses) {
    const snapshot = await basicProcessSnapshot(child);
    assert(snapshot.pgrp === process.pgrp && snapshot.exe === process.exe && snapshot.uid === expectedUid,
      "postgres-child-group-owner-and-executable");
  }
  assert(groupProcesses.includes(pid), "postgres-child-group-includes-postmaster");
  const tcpTables = await Promise.all(["/proc/net/tcp","/proc/net/tcp6"].map((file)=>readFile(file,"utf8")));
  const targetPort = port.toString(16).toUpperCase().padStart(4,"0");
  const listenerRows=[];
  for (const [tableIndex,table] of tcpTables.entries()) {
    for (const line of table.split("\n").slice(1)) {
      const fields=line.trim().split(/\s+/u);
      if(fields.length<10||fields[3]!=="0A"||!fields[1].toUpperCase().endsWith(`:${targetPort}`))continue;
      const address=fields[1].split(":")[0].toUpperCase();
      if(tableIndex===0)assert(address==="0100007F","listener-bound-only-to-ipv4-loopback");
      else assert(false,"unexpected-ipv6-postgres-listener");
      listenerRows.push({inode:fields[9]});
    }
  }
  assert(listenerRows.length===1,"exactly-one-loopback-listener");
  let listenerOwnedByGroup=false;
  for(const groupPid of groupProcesses){
    let fds=[];
    try{fds=await readdir(`/proc/${groupPid}/fd`);}catch{continue;}
    for(const fd of fds){
      const target=await readlink(`/proc/${groupPid}/fd/${fd}`).catch(()=>"");
      if(listenerRows.some((row)=>target===`socket:[${row.inode}]`))listenerOwnedByGroup=true;
    }
  }
  assert(listenerOwnedByGroup,"loopback-listener-owned-by-run-postgres-process-group");
  return { pid, pgrp: process.pgrp, startedAtSeconds: process.startedAtSeconds };
}

function cleanChildEnvironment(extra = {}) {
  const allow = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "RUNNER_TEMP", "RUNNER_OS", "CI", "GITHUB_ACTIONS"];
  const env = Object.fromEntries(allow.filter((key) => typeof process.env[key] === "string")
    .map((key) => [key, process.env[key]]));
  return { ...env, NODE_ENV: "test", ...extra };
}

async function checkDatabaseIdentity(pg, url, credentials, expectedPort, expectedName, expectedRole) {
  return withClient(pg, url, credentials, async (client) => {
    const result = await client.query(`
      SELECT current_database() AS database_name, session_user AS login_role,
             current_user AS effective_role, host(inet_server_addr()) AS server_address,
             inet_server_port() AS server_port,
             (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid()) AS tls_active,
             current_setting('server_version_num')::integer AS server_version_num
    `);
    const row = result.rows[0];
    assert(row.database_name === expectedName && row.login_role === expectedRole &&
      row.effective_role === expectedRole && row.server_address === "127.0.0.1" &&
      Number(row.server_port) === expectedPort && row.tls_active === true &&
      Number(row.server_version_num) >= 160000 && Number(row.server_version_num) < 170000,
    "database-tls-and-loopback-identity");
    return row;
  });
}

async function verifyLedger(pg, url, credentials, expectedNames, stage) {
  return withClient(pg, url, credentials, async (client) => {
    const result = await client.query(`
      SELECT id, name FROM public.breakdish_app_migrations ORDER BY id
    `);
    const observed = result.rows.map((row) => row.name);
    assert(observed.length === expectedNames.length &&
      observed.every((name, index) => name === expectedNames[index]) &&
      result.rows.every((row, index) => Number(row.id) === index + 1), stage);
    return observed;
  });
}

async function migrationFilesMatch() {
  const names = (await readdir(path.join(apiRoot, "migrations"), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /^\d{3}_[a-z][a-z0-9_]+\.js$/u.test(entry.name))
    .map((entry) => entry.name.slice(0, -3)).sort();
  assert(names.length === expectedMigrations.length &&
    names.every((name, index) => name === expectedMigrations[index]), "exact-migration-register-001-025");
}

async function runMigration({ url, credentials, args, role = null, apiDatabaseRole = apiRole }) {
  const environment = cleanChildEnvironment({
    DATABASE_URL: url,
    PGPASSWORD: credentials[migrationRole],
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: path.join(apiRoot, "../no-env-file"),
    BREAKDISH_MIGRATION_DIAGNOSTICS: "1",
    ...(apiDatabaseRole ? { API_DATABASE_ROLE: apiDatabaseRole } : {}),
    ...(role ? { SUPER_ADMIN_PROFILE_DATABASE_ROLE: role } : {})
  });
  assert(isSafeTlsLoopbackTarget(url) && new URL(url).username === migrationRole,"migration-target");
  return execute(process.execPath, [path.join(apiRoot, "migrate.js"), ...args], {
    cwd: apiRoot, env: environment, label: `migrate-${args.join("-")}`, timeoutMs: 240_000
  });
}

// Only the disposable 025 database reaches this point. Migration 018 moved
// the two 017 definers away from the owner of the venue tables. Preserve
// their locked reads without adding any right to either application login.
async function installVenueGuardOwner(pg, url, credentials) {
  await withClient(pg, url, credentials, async client => {
    await client.query("BEGIN");
    try {
      const before = await client.query(`
        SELECT current_database() = $1::name AND current_user = 'postgres'
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='breakdish_venue_guard_test')
          AND count(*) = 2 AND bool_and(p.prosecdef AND p.proowner=$2::regrole
            AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']
            AND NOT pg_catalog.has_function_privilege($3::name,p.oid,'EXECUTE')
            AND NOT pg_catalog.has_function_privilege($4::name,p.oid,'EXECUTE')) AS expected,
          bool_and(pg_catalog.has_column_privilege(p.proowner,'public.venues','postcode','SELECT')) AS previous_read,
          bool_and(pg_catalog.has_any_column_privilege(p.proowner,'public.venues','UPDATE')) AS previous_lock
        FROM pg_catalog.pg_proc p
        WHERE p.oid IN ('public.breakdish_guard_venue_location_verification()'::regprocedure,
                        'public.breakdish_guard_match_venue_mapping()'::regprocedure)
      `, [databaseName,migrationRole,apiRole,authRole]);
      const original = before.rows[0];
      assert(original?.expected === true, "venue-guard-identity");
      console.log(JSON.stringify({venueGuardBefore:{postcodeRead:original.previous_read,lock:original.previous_lock}}));
      await client.query(`
        CREATE ROLE breakdish_venue_guard_test NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
          NOINHERIT NOREPLICATION NOBYPASSRLS;
        GRANT USAGE ON SCHEMA public TO breakdish_venue_guard_test;
        GRANT SELECT (user_id,role) ON public.platform_roles TO breakdish_venue_guard_test;
        GRANT SELECT (id,postcode,verification_status), UPDATE (id) ON public.venues TO breakdish_venue_guard_test;
        GRANT SELECT (id,venue_id,status) ON public.venue_location_verification_events TO breakdish_venue_guard_test;
        ALTER FUNCTION public.breakdish_guard_venue_location_verification() OWNER TO breakdish_venue_guard_test;
        ALTER FUNCTION public.breakdish_guard_match_venue_mapping() OWNER TO breakdish_venue_guard_test;
      `);
      // A SHARE lock requires UPDATE on a column. No principal can log in
      // as this owner or inherit its key privilege. Neither function writes.
      const proof = await client.query(`
        SELECT NOT (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit
          OR r.rolreplication OR r.rolbypassrls OR pg_catalog.has_schema_privilege(r.oid,'public','CREATE'))
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE r.oid IN (m.roleid,m.member))
          AND (SELECT count(*)=2 FROM pg_catalog.pg_proc p
            WHERE p.oid IN ('public.breakdish_guard_venue_location_verification()'::regprocedure,
                            'public.breakdish_guard_match_venue_mapping()'::regprocedure)
              AND p.proowner=r.oid AND p.prosecdef
              AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']
              AND NOT pg_catalog.has_function_privilege($1::name,p.oid,'EXECUTE')
              AND NOT pg_catalog.has_function_privilege($2::name,p.oid,'EXECUTE'))
          AND NOT EXISTS (
            SELECT FROM pg_catalog.pg_attribute a
            WHERE a.attrelid IN ('public.venues'::regclass,'public.platform_roles'::regclass,
              'public.venue_location_verification_events'::regclass)
              AND a.attnum>0 AND NOT a.attisdropped AND (
                pg_catalog.has_column_privilege(r.oid,a.attrelid,a.attnum,'SELECT') IS DISTINCT FROM
                  CASE a.attrelid WHEN 'public.venues'::regclass THEN a.attname IN ('id','postcode','verification_status')
                    WHEN 'public.platform_roles'::regclass THEN a.attname IN ('user_id','role')
                    ELSE a.attname IN ('id','venue_id','status') END
                OR pg_catalog.has_column_privilege(r.oid,a.attrelid,a.attnum,'UPDATE') IS DISTINCT FROM
                  (a.attrelid='public.venues'::regclass AND a.attname='id')
                OR pg_catalog.has_column_privilege(r.oid,a.attrelid,a.attnum,'INSERT,REFERENCES')
                OR pg_catalog.has_table_privilege(r.oid,a.attrelid,'DELETE,TRUNCATE,TRIGGER')
              ))
          AND NOT pg_catalog.has_any_column_privilege(r.oid,'public.match_venue_mapping_events','INSERT,UPDATE')
          AS isolated
        FROM pg_catalog.pg_roles r WHERE r.rolname='breakdish_venue_guard_test'
      `,[apiRole,authRole]);
      assert(proof.rows[0]?.isolated === true, "venue-guard-privileges");
      await client.query("COMMIT");
      console.log(JSON.stringify({venueGuardOwnerVerified:true}));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

async function prepareMigration018(pg, url, credentials) {
  await withClient(pg, url, credentials, async (client) => {
    await client.query(`
      GRANT CONNECT ON DATABASE ${databaseName} TO ${migrationRole};
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO ${migrationRole};
      GRANT USAGE, CREATE ON SCHEMA public TO ${migrationRole};
      ALTER TABLE public."user" OWNER TO ${migrationRole};
      ALTER TABLE public.player_profiles OWNER TO ${migrationRole};
      ALTER TABLE public.platform_roles OWNER TO ${migrationRole};
      ALTER TABLE public.breakdish_app_migrations OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_guard_venue_location_verification() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_guard_match_venue_mapping() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_record_match_venue_mapping() OWNER TO ${migrationRole};
    `);
  });
}

async function prepareMigration019(pg, url, credentials) {
  await withClient(pg, url, credentials, async (client) => {
    await client.query(`
      GRANT INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
        ON public.match_venue_mapping_events TO ${migrationRole} WITH GRANT OPTION;
      ALTER TABLE public.matches OWNER TO ${migrationRole};
      ALTER TABLE public.match_participants OWNER TO ${migrationRole};
      ALTER TABLE public.match_format_snapshots OWNER TO ${migrationRole};
      ALTER TABLE public.match_format_snapshot_frames OWNER TO ${migrationRole};
      ALTER TABLE public.match_frames OWNER TO ${migrationRole};
      ALTER TABLE public.match_frame_players OWNER TO ${migrationRole};
      ALTER TABLE public.practice_invitations OWNER TO ${migrationRole};
      ALTER TABLE public.match_audit_events OWNER TO ${migrationRole};
      ALTER SEQUENCE public.match_audit_events_id_seq OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_record_match_venue_mapping() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_check_bye_pairing() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_validate_frame_completion() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_match_state_transition() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_guard_practice_match_invitation() OWNER TO ${migrationRole};
      ALTER FUNCTION public.breakdish_verify_practice_match_invitation() OWNER TO ${migrationRole};
      REVOKE INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
        ON public.match_venue_mapping_events FROM breakdish_profile_fn_owner;
    `);
    const result = await client.query(`
      SELECT
        (SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND rolcreaterole AND
          NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
         FROM pg_catalog.pg_roles WHERE rolname=$1) AS migration_role_exact,
        (SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND
          NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
         FROM pg_catalog.pg_roles WHERE rolname=$2) AS api_role_exact,
        NOT pg_catalog.pg_has_role($2::name,$1::name,'MEMBER') AS roles_separate,
        EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
          JOIN pg_catalog.pg_roles r ON r.oid=p.proowner WHERE n.nspname='public'
            AND p.proname='breakdish_record_match_venue_mapping' AND p.prosecdef
            AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
            AND r.rolname=$1) AS venue_function_owner_verified,
        (SELECT count(*)=5 FROM pg_catalog.unnest(ARRAY['match_id','old_venue_id','new_venue_id','actor_user_id','reason']) col(name)
          WHERE pg_catalog.has_column_privilege($1,'public.match_venue_mapping_events',col.name,'INSERT WITH GRANT OPTION'))
          AS exact_audit_columns
    `, [migrationRole, apiRole]);
    const row = result.rows[0];
    assert(row.migration_role_exact && row.api_role_exact && row.roles_separate &&
      row.venue_function_owner_verified && row.exact_audit_columns, "migration-019-role-and-audit-prerequisites");
  });
}

const migration020FailureFixture = `
GRANT INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events TO ${migrationRole} WITH GRANT OPTION;
REVOKE INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events FROM breakdish_profile_fn_owner;
CREATE FUNCTION public.breakdish_test_fail_m020_after_function_replace() RETURNS event_trigger
  LANGUAGE plpgsql AS $$ BEGIN
    IF TG_TAG='CREATE FUNCTION' AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_event_trigger_ddl_commands()
      WHERE object_identity='public.breakdish_record_match_venue_mapping()'
    ) THEN
      RAISE EXCEPTION 'Synthetic Migration 020 rollback assertion.' USING ERRCODE='BD020';
    END IF;
  END; $$;
CREATE EVENT TRIGGER breakdish_test_fail_m020_after_function_replace
  ON ddl_command_end WHEN TAG IN ('CREATE FUNCTION')
  EXECUTE FUNCTION public.breakdish_test_fail_m020_after_function_replace();`;

async function runMigration020FailureProof(pg, adminUrl, credentials, rootCa) {
  await withClient(pg, tlsUrl("postgres", "postgres", Number(new URL(adminUrl).port), rootCa), credentials,
    async (client) => {
      await client.query(`CREATE DATABASE ${rollbackDatabaseName} TEMPLATE ${databaseName}`);
    });
  const failureUrl = tlsUrl(migrationRole, rollbackDatabaseName, Number(new URL(adminUrl).port), rootCa);
  const port = Number(new URL(adminUrl).port);
  const rollbackUrl = tlsUrl("postgres", rollbackDatabaseName, port, rootCa);
  await checkDatabaseIdentity(pg,rollbackUrl,credentials,port,rollbackDatabaseName,"postgres");
  await checkDatabaseIdentity(pg,failureUrl,credentials,port,rollbackDatabaseName,migrationRole);
  await verifyLedger(pg,rollbackUrl,credentials,expectedMigrations.slice(0,19),"failure-clone-prefix");
  // The trigger belongs to the fixture, outside the deliberately failed transaction.
  // Compare the actual venue writer and its owner to the pre-failure snapshot.
  const writerQuery = `SELECT pg_catalog.pg_get_functiondef(p.oid) AS definition, p.proowner, p.proacl::text
    FROM pg_catalog.pg_proc p WHERE p.oid='public.breakdish_record_match_venue_mapping()'::regprocedure`;
  const original = await withClient(pg,rollbackUrl,credentials,async client => {
    await client.query(migration020FailureFixture);
    return (await client.query(writerQuery)).rows[0];
  });
  assert(original?.definition && original.proowner, "migration-020-writer-snapshot");

  let diagnostic = null;
  try {
    await runMigration({ url: failureUrl, credentials, args: ["up", "1"], apiDatabaseRole: apiRole });
  } catch (error) {
    diagnostic = error.diagnostic;
  }
  assert(diagnostic?.migrationName === "020_match_venue_audit_noop" &&
    diagnostic?.sqlState === "BD020" && diagnostic?.sourceFile === "pl_exec.c" &&
    diagnostic?.routine === "exec_stmt_raise", "migration-020-injected-failure-observed");

  await checkDatabaseIdentity(pg,rollbackUrl,credentials,port,rollbackDatabaseName,"postgres");
  await verifyLedger(pg,rollbackUrl,credentials,expectedMigrations.slice(0,19),"migration-020-failure-ledger-rollback");
  await withClient(pg, rollbackUrl, credentials, async (client) => {
    const restored = (await client.query(writerQuery)).rows[0];
    assert(restored?.definition === original.definition && restored.proowner === original.proowner &&
      restored.proacl === original.proacl, "migration-020-failure-no-partial-ddl");
    const state = await client.query(`
      SELECT
        NOT pg_catalog.pg_has_role($1::name,$2::name,'SET') AS executor_set_revoked,
        pg_catalog.pg_has_role($1::name,$2::name,'MEMBER WITH ADMIN OPTION') AS executor_admin_option_preserved,
        NOT pg_catalog.pg_has_role($1::name,$2::name,'USAGE') AS executor_inherit_disabled,
        NOT pg_catalog.has_schema_privilege($2,'public','CREATE') AS owner_schema_create_revoked,
        NOT (pg_catalog.has_table_privilege($2,'public.match_venue_mapping_events','INSERT') OR
          pg_catalog.has_any_column_privilege($2,'public.match_venue_mapping_events','INSERT')) AS owner_audit_insert_revoked,
        pg_catalog.has_column_privilege($1,'public.match_venue_mapping_events','reason','INSERT WITH GRANT OPTION') AS executor_grant_option_preserved,
        NOT (pg_catalog.has_table_privilege($3,'public.match_venue_mapping_events','INSERT') OR
          pg_catalog.has_any_column_privilege($3,'public.match_venue_mapping_events','INSERT')) AS api_audit_insert_denied
    `, [migrationRole,"breakdish_profile_fn_owner",apiRole]);
    const row = state.rows[0];
    assert(Object.keys(row).length === 7 && Object.values(row).every(value => value === true),
      "migration-020-seven-rollback-assertions");
  });
  await withClient(pg, tlsUrl("postgres", "postgres", Number(new URL(adminUrl).port), rootCa), credentials,
    async (client) => { await client.query(`DROP DATABASE ${rollbackDatabaseName}`); });
  return { diagnostic, assertions: 7 };
}

export function migrationExecutorShapeIsSafe(row) {
  return row?.migration_role_exact === true && row?.api_role_exact === true &&
    row?.migration_api_roles_separate === true && row?.migration_objects_owned === true &&
    row?.schema_create === true && row?.fixture_owned === true && row?.references_exact === true;
}

async function prepareMigrations021To025(pg, adminUrl, credentials) {
  const adminPort = Number(new URL(adminUrl).port);
  await withClient(pg, adminUrl, credentials, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='8s'");
      const before = await client.query(`
        WITH expected(signature) AS (VALUES
          ('public.breakdish_event_has_permission(uuid,text,text)'),
          ('public.breakdish_guard_tournament_event()'),
          ('public.breakdish_validate_tournament_event_audit()'),
          ('public.breakdish_validate_event_assignment()'),
          ('public.breakdish_audit_event_assignment()'),
          ('public.breakdish_immutable_tournament_history()'),
          ('public.breakdish_validate_tournament_table_assignment()')
        )
        SELECT
          (SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND rolcreaterole AND
             NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
             FROM pg_catalog.pg_roles WHERE rolname=$1) AS migration_role_exact,
          (SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND
             NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
             FROM pg_catalog.pg_roles WHERE rolname=$2) AS api_role_exact,
          NOT pg_catalog.pg_has_role($1::name,$2::name,'MEMBER') AND
            NOT pg_catalog.pg_has_role($2::name,$1::name,'MEMBER') AS migration_api_roles_separate,
          (SELECT count(*)=7 AND bool_and(proc.prosecdef IS FALSE)
             FROM expected LEFT JOIN pg_catalog.pg_proc proc
               ON proc.oid=pg_catalog.to_regprocedure(expected.signature)) AS prerequisite_functions_present,
          pg_catalog.to_regclass('public.tournament_event_draw_fixtures') IS NOT NULL AS fixture_table_present
      `, [migrationRole, apiRole]);
      const row = before.rows[0];
      assert(row?.migration_role_exact === true && row?.api_role_exact === true &&
        row?.migration_api_roles_separate === true && row?.prerequisite_functions_present === true &&
        row?.fixture_table_present === true, "migration-021-025-role-and-object-preflight");

      await client.query(`GRANT CREATE ON SCHEMA public TO ${migrationRole}`);
      for (const signature of [
        "public.breakdish_event_has_permission(uuid,text,text)",
        "public.breakdish_guard_tournament_event()",
        "public.breakdish_validate_tournament_event_audit()",
        "public.breakdish_validate_event_assignment()",
        "public.breakdish_audit_event_assignment()",
        "public.breakdish_immutable_tournament_history()",
        "public.breakdish_validate_tournament_table_assignment()"
      ]) {
        await client.query(`ALTER FUNCTION ${signature} OWNER TO ${migrationRole}`);
      }
      // 023/025 reference exactly these parent keys. The 025 audit writer looks
      // up only creator and assignment fields through the invoker permission function.
      await client.query(`
        ALTER TABLE public.tournament_event_draw_fixtures OWNER TO ${migrationRole};
        GRANT REFERENCES (id) ON public.tournament_events, public.tournament_event_draws,
          public.tournament_table_assignments TO ${migrationRole};
        GRANT SELECT (id, created_by) ON public.tournament_events TO ${migrationRole};
        GRANT SELECT (event_id, user_id, revoked_at, permissions)
          ON public.tournament_event_assignments TO ${migrationRole};
      `);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });

  return withClient(pg, tlsUrl(migrationRole, databaseName, adminPort,
    new URL(adminUrl).searchParams.get("sslrootcert")), credentials, async (client) => {
    const verified = await client.query(`
      WITH expected(signature) AS (VALUES
        ('public.breakdish_event_has_permission(uuid,text,text)'),
        ('public.breakdish_guard_tournament_event()'),
        ('public.breakdish_validate_tournament_event_audit()'),
        ('public.breakdish_validate_event_assignment()'),
        ('public.breakdish_audit_event_assignment()'),
        ('public.breakdish_immutable_tournament_history()'),
        ('public.breakdish_validate_tournament_table_assignment()')
      )
      SELECT
        (SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND rolcreaterole AND
          NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
          FROM pg_catalog.pg_roles WHERE rolname=$1) AS migration_role_exact,
        (SELECT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND
          NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
          FROM pg_catalog.pg_roles WHERE rolname=$2) AS api_role_exact,
        NOT pg_catalog.pg_has_role($1::name,$2::name,'MEMBER') AND
          NOT pg_catalog.pg_has_role($2::name,$1::name,'MEMBER') AS migration_api_roles_separate,
        (SELECT count(*)=7 AND bool_and(proc.prosecdef IS FALSE AND proc.proowner=role_row.oid)
          FROM expected JOIN pg_catalog.pg_proc proc
            ON proc.oid=pg_catalog.to_regprocedure(expected.signature)
          CROSS JOIN pg_catalog.pg_roles role_row WHERE role_row.rolname=$1) AS migration_objects_owned,
        current_user = $1 AND session_user = $1 AND
          pg_catalog.has_schema_privilege($1,'public','CREATE') AS schema_create,
        (SELECT relowner = ($1::text)::regrole FROM pg_catalog.pg_class
          WHERE oid = 'public.tournament_event_draw_fixtures'::regclass) AS fixture_owned,
        (SELECT bool_and(pg_catalog.has_column_privilege($1,relation_name,'id','REFERENCES') AND
              NOT pg_catalog.has_table_privilege($1,relation_name,'REFERENCES'))
          FROM (VALUES ('public.tournament_events'),('public.tournament_event_draws'),
                       ('public.tournament_table_assignments')) refs(relation_name)) AS references_exact
    `, [migrationRole, apiRole]);
    const row = verified.rows[0];
    assert(migrationExecutorShapeIsSafe(row), "migration-021-025-executor-identity-postflight");
    return row;
  });
}

export function selectedScenario(value) {
  assert(files.length === 3 && ["1","2","3"].includes(value), "approved-scenario");
  const index = Number(value) - 1;
  return {index, file:files[index]};
}

async function runPostgresAcceptance() {
  const {index,file} = selectedScenario(process.env.REVIEWED_SCENARIO);
  assert(isApprovedCiContext(), "approved-pilot-dispatch");
  assert(process.cwd() === projectRoot && process.env.GITHUB_WORKSPACE === projectRoot &&
    await realpath(projectRoot) === projectRoot && process.version === "v24.11.1", "checkout-and-runtime");
  assert(!Object.keys(process.env).some(key => /^(?:PG[A-Z_]+|.*DATABASE_URL|NODE_OPTIONS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|RESEND_API_KEY|GITHUB_TOKEN|GH_TOKEN|BETTER_AUTH_SECRET|DOTENV_CONFIG_.*)$/u.test(key)),
    "no-inherited-runtime-overrides");
  assert(typeof process.env.RUNNER_TEMP === "string" && path.isAbsolute(process.env.RUNNER_TEMP),
    "runner-temp-path-present");
  const reviewedHash = process.env.REVIEWED_MANIFEST_SHA256;
  const inputs = await verifyPackage(projectRoot, reviewedHash);
  console.log(JSON.stringify({sourceManifestVerified:true, manifestEntries:inputs.size-1, manifestSha256:reviewedHash, commit:process.env.GITHUB_SHA}));
  const verifiedPostgresBuild = await verifyPostgres16Runner();

  const runId = process.env.GITHUB_RUN_ID;
  const attempt = process.env.GITHUB_RUN_ATTEMPT;
  const instanceId = randomUUID();
  const runnerTempStat = await lstat(process.env.RUNNER_TEMP);
  assert(runnerTempStat.isDirectory()&&!runnerTempStat.isSymbolicLink(),"runner-temp-directory-type");
  const runnerTemp = await realpath(process.env.RUNNER_TEMP);
  const runnerStat = await stat(runnerTemp);
  assert(runnerStat.uid === process.getuid() && runnerTemp === process.env.RUNNER_TEMP &&
    runnerTemp !== "/" && !runnerTemp.startsWith(projectRoot + "/") && runnerTemp !== projectRoot, "runner-temp-owner");
  const runRoot = await mkdtemp(path.join(runnerTemp, `breakdish-pilot-pg-${runId}-${attempt}-`));
  const resolvedRunRoot = await realpath(runRoot);
  assert(path.dirname(resolvedRunRoot) === runnerTemp && !resolvedRunRoot.includes("\0"), "unique-private-run-root");
  await chmod(runRoot, 0o700);
  const rootInfo = await lstat(runRoot);
  assert(rootInfo.isDirectory() && !rootInfo.isSymbolicLink() && rootInfo.uid === process.getuid() &&
    (rootInfo.mode & 0o777) === 0o700, "private-run-root-identity");
  const markerPath = path.join(runRoot, "owner-marker.json");
  let marker = { version: 1, runId, attempt, instanceId, runner: process.env.GITHUB_REPOSITORY };
  await writeFile(markerPath, JSON.stringify(marker), { flag: "wx", mode: 0o600 });
  const dataDirectory = path.join(runRoot, "data");
  const sslDirectory = path.join(runRoot, "tls");
  let postmaster = null;
  let postgresStartAttempted = false;
  let cleanupVerified = false;
  let port = null;
  let successfulAcceptance = false;
  try {
    const sourceRoot = path.join(runRoot, "source");
    await materializePackage(inputs, sourceRoot);
    apiRoot = path.join(sourceRoot, "api");
    const version = await execute("pnpm", ["--version"], {
      cwd: apiRoot, env: cleanChildEnvironment(), label: "pnpm-version", timeoutMs: 30_000
    });
    assert(version.stdout.trim() === "11.25.0", "pnpm-version");
    await execute("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: apiRoot, env: cleanChildEnvironment(), label: "frozen-dependencies", timeoutMs: 240_000
    });
    await verifyPackage(sourceRoot, reviewedHash);
    await migrationFilesMatch();
    await assertNoPostgresBeforeStart();
    await mkdir(sslDirectory, { mode: 0o700 });
    const credentials = Object.freeze(Object.fromEntries(["postgres", apiRole, authRole, migrationRole].map(
      role => [role, randomBytes(48).toString("base64url")]
    )));
    const pg = getPgModule();
    port = await choosePort();
    assert(port !== 5432, "non-default-disposable-port");
    const passwordPath = path.join(runRoot,"initdb-password.txt");
    await writeFile(passwordPath, `${credentials.postgres}\n`, { flag: "wx", mode: 0o600 });
    await execute(path.join(pgBin,"initdb"), ["-D",dataDirectory,"-U","postgres","--pwfile",passwordPath,
      "--auth-local=peer","--auth-host=scram-sha-256","--encoding=UTF8","--locale=C"], {
      env: cleanChildEnvironment(), label: "initdb-fresh-private-cluster", timeoutMs: 60_000
    });
    const dataStat = await lstat(dataDirectory);
    assert(dataStat.isDirectory() && !dataStat.isSymbolicLink() && dataStat.uid === process.getuid() &&
      (dataStat.mode & 0o077) === 0, "private-data-directory-identity");

    const caKey = path.join(sslDirectory,"ca.key");
    const caCert = path.join(sslDirectory,"ca.crt");
    const serverKey = path.join(sslDirectory,"server.key");
    const serverCsr = path.join(sslDirectory,"server.csr");
    const serverCert = path.join(sslDirectory,"server.crt");
    const extensionFile = path.join(sslDirectory,"server.ext");
    await writeFile(extensionFile, "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n", { flag: "wx", mode: 0o600 });
    await execute("/usr/bin/openssl",["req","-x509","-newkey","rsa:3072","-nodes","-keyout",caKey,
      "-out",caCert,"-days","2","-sha256","-subj","/CN=BREAK-DISH ephemeral CI root"], {
      env: cleanChildEnvironment(),label:"generate-ephemeral-ca",timeoutMs:30_000
    });
    await execute("/usr/bin/openssl",["req","-newkey","rsa:3072","-nodes","-keyout",serverKey,
      "-out",serverCsr,"-subj","/CN=127.0.0.1"], {
      env:cleanChildEnvironment(),label:"generate-loopback-server-key",timeoutMs:30_000
    });
    await execute("/usr/bin/openssl",["x509","-req","-in",serverCsr,"-CA",caCert,"-CAkey",caKey,
      "-CAcreateserial","-out",serverCert,"-days","2","-sha256","-extfile",extensionFile], {
      env:cleanChildEnvironment(),label:"sign-loopback-server-certificate",timeoutMs:30_000
    });
    await chmod(caKey,0o600);
    await chmod(serverKey,0o600); await chmod(caCert,0o600); await chmod(serverCert,0o600);
    const san = await run("/usr/bin/openssl",["x509","-in",serverCert,"-noout","-ext","subjectAltName"], {
      env:cleanChildEnvironment(),label:"certificate-san-inspection",timeoutMs:5_000
    });
    assert(san.code===0 && san.stdout.includes("IP Address:127.0.0.1"),"certificate-loopback-ip-san");

    await writeFile(path.join(dataDirectory,"postgresql.conf"),[
      "listen_addresses = '127.0.0.1'", `port = ${port}`, "unix_socket_directories = ''",
      "ssl = on", "ssl_min_protocol_version = 'TLSv1.2'", "ssl_cert_file = '"+serverCert.replaceAll("'","''")+"'",
      "ssl_key_file = '"+serverKey.replaceAll("'","''")+"'", "password_encryption = 'scram-sha-256'",
      "max_connections = 60", "statement_timeout = '8s'", "lock_timeout = '3s'",
      "idle_in_transaction_session_timeout = '8s'", "fsync = off", "synchronous_commit = off",
      "full_page_writes = off", "log_min_messages = warning", "log_connections = on", "log_disconnections = on"
    ].join("\n")+"\n",{flag:"w",mode:0o600});
    await writeFile(path.join(dataDirectory,"pg_hba.conf"),[
      "local all all peer",
      `hostssl all all 127.0.0.1/32 scram-sha-256`,
      "host all all 0.0.0.0/0 reject", "host all all ::/0 reject", "hostssl all all ::/0 reject"
    ].join("\n")+"\n",{flag:"w",mode:0o600});
    const caContents = await readFile(caCert,"utf8");
    await writeFile(path.join(dataDirectory,"server.crt"),await readFile(serverCert),{flag:"wx",mode:0o600});
    await writeFile(path.join(dataDirectory,"server.key"),await readFile(serverKey),{flag:"wx",mode:0o600});
    await writeFile(path.join(dataDirectory,"root-ca.crt"),caContents,{flag:"wx",mode:0o600});
    postgresStartAttempted=true;
    await execute(path.join(pgBin,"pg_ctl"),["-D",dataDirectory,"-l",path.join(runRoot,"postgres.log"),
      "-w","-t","30","start"],{env:cleanChildEnvironment(),label:"start-run-owned-postgres",timeoutMs:40_000});
    const identity = await verifyPostmasterIdentity(dataDirectory,port,process.getuid(),path.join(pgBin,"pg_ctl"));
    postmaster=identity;
    const originalMarkerStat=await lstat(markerPath);
    assert(originalMarkerStat.isFile()&&!originalMarkerStat.isSymbolicLink()&&
      originalMarkerStat.uid===process.getuid()&&(originalMarkerStat.mode&0o777)===0o600,
      "run-owner-marker-before-identity-bind");
    const processStat=await processSnapshot(identity.pid,dataDirectory);
    const certificateHash=createHash("sha256").update(await readFile(serverCert)).digest("hex");
    marker={...marker,pid:identity.pid,pgrp:identity.pgrp,port,dataDirectory,
      executable:processStat.exe,processStartEpochSeconds:processStat.startedAtSeconds,
      serverCertificateSha256:certificateHash};
    const nextMarkerPath=path.join(runRoot,"owner-marker.next.json");
    await writeFile(nextMarkerPath,JSON.stringify(marker),{flag:"wx",mode:0o600});
    const nextMarkerStat=await lstat(nextMarkerPath);
    assert(nextMarkerStat.isFile()&&!nextMarkerStat.isSymbolicLink()&&nextMarkerStat.uid===process.getuid()&&
      (nextMarkerStat.mode&0o777)===0o600,"run-owner-marker-after-identity-bind");
    await rename(nextMarkerPath,markerPath);
    const adminUrl = tlsUrl("postgres","postgres",port,path.join(dataDirectory,"root-ca.crt"));
    const externalIdentity = await checkDatabaseIdentity(pg,adminUrl,credentials,port,"postgres","postgres");
    assert(externalIdentity.server_version_num >= 160000 && externalIdentity.server_version_num < 170000,
      "postgres-server-version-16");

    await withClient(pg,adminUrl,credentials,async (client)=>{
      await client.query(`CREATE ROLE ${apiRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${credentials[apiRole]}'`);
      await client.query(`CREATE ROLE ${authRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${credentials[authRole]}'`);
      await client.query(`CREATE ROLE ${migrationRole} LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${credentials[migrationRole]}'`);
      await client.query(`CREATE DATABASE ${databaseName} OWNER postgres`);
    });
    const databaseUrl = tlsUrl("postgres",databaseName,port,path.join(dataDirectory,"root-ca.crt"));
    const runtimeUrl = tlsUrl(apiRole,databaseName,port,path.join(dataDirectory,"root-ca.crt"));
    const commonEnv = cleanChildEnvironment({
      DATABASE_URL:databaseUrl, PGPASSWORD:credentials.postgres, NODE_ENV:"test",
      DOTENV_CONFIG_PATH:path.join(runRoot,"no-env-file"),
      BETTER_AUTH_SECRET:randomBytes(48).toString("base64url"), BETTER_AUTH_TELEMETRY:"0", BETTER_AUTH_TELEMETRY_DISABLED:"1",
      BETTER_AUTH_URL:"http://127.0.0.1:3001", ALLOWED_ORIGINS:"http://127.0.0.1:5500"
    });

    await checkDatabaseIdentity(pg,databaseUrl,credentials,port,databaseName,"postgres");
    await checkDatabaseIdentity(pg,runtimeUrl,credentials,port,databaseName,apiRole);
    await checkDatabaseIdentity(pg,tlsUrl(authRole,databaseName,port,path.join(dataDirectory,"root-ca.crt")),
      credentials,port,databaseName,authRole);
    await execute(process.execPath,[path.join(apiRoot,"node_modules/auth/dist/index.mjs"),"migrate","--config","./auth.js","--yes"],{
      cwd:apiRoot,env:commonEnv,label:"better-auth-schema-preparation",timeoutMs:120_000
    });
    const authReady = await withClient(pg,databaseUrl,credentials,client => client.query(`
      SELECT to_regclass('public."user"') IS NOT NULL AND
        to_regclass('public.breakdish_app_migrations') IS NULL AS verified`));
    assert(authReady.rows[0]?.verified === true, "auth-before-migrations");
    await execute(process.execPath,[path.join(apiRoot,"migrate.js"),"up","17"],{
      cwd:apiRoot,env:cleanChildEnvironment({...commonEnv,API_DATABASE_ROLE:apiRole}),
      label:"application-migrations-001-017",timeoutMs:240_000
    });
    await verifyLedger(pg,databaseUrl,credentials,expectedMigrations.slice(0,17),"exact-ledger-001-017");

    const profileMigrationUrl=tlsUrl(migrationRole,databaseName,port,path.join(dataDirectory,"root-ca.crt"));
    await checkDatabaseIdentity(pg,profileMigrationUrl,credentials,port,databaseName,migrationRole);
    await prepareMigration018(pg,databaseUrl,credentials);
    await runMigration({url:profileMigrationUrl,credentials,args:["up","1"],role:authRole,apiDatabaseRole:null});
    await verifyLedger(pg,databaseUrl,credentials,expectedMigrations.slice(0,18),"exact-ledger-001-018");
    await prepareMigration019(pg,databaseUrl,credentials);
    await runMigration({url:profileMigrationUrl,credentials,args:["up","1"],apiDatabaseRole:apiRole});
    await verifyLedger(pg,databaseUrl,credentials,expectedMigrations.slice(0,19),"exact-ledger-001-019");

    const failureProof=await runMigration020FailureProof(pg,databaseUrl,credentials,path.join(dataDirectory,"root-ca.crt"));
    assert(failureProof.assertions===7,"migration-020-failure-assertion-count");
    await withClient(pg,databaseUrl,credentials,async(client)=>{
      await client.query(`GRANT INSERT (match_id,old_venue_id,new_venue_id,actor_user_id,reason)
        ON public.match_venue_mapping_events TO ${migrationRole} WITH GRANT OPTION`);
      await client.query(`REVOKE INSERT (match_id,old_venue_id,new_venue_id,actor_user_id,reason)
        ON public.match_venue_mapping_events FROM breakdish_profile_fn_owner`);
    });
    await runMigration({url:profileMigrationUrl,credentials,args:["up","1"],apiDatabaseRole:apiRole});
    const ledger020=await verifyLedger(pg,databaseUrl,credentials,expectedMigrations.slice(0,20),"exact-ledger-001-020");
    assert(ledger020.length===20,"migration020-applied-once");
    await withClient(pg,databaseUrl,credentials,async(client)=>{
      const restored=await client.query(`SELECT
        NOT pg_catalog.pg_has_role($1,'breakdish_profile_fn_owner','SET') AS set_revoked,
        pg_catalog.pg_has_role($1::name,'breakdish_profile_fn_owner','MEMBER WITH ADMIN OPTION') AS admin_kept,
        NOT pg_catalog.pg_has_role($1,'breakdish_profile_fn_owner','USAGE') AS inherit_disabled,
        NOT pg_catalog.has_schema_privilege('breakdish_profile_fn_owner','public','CREATE') AS schema_create_revoked`,[migrationRole]);
      assert(Object.values(restored.rows[0]).every(Boolean),"migration020-success-permission-restoration");
    });

    const migrationExecutor = await prepareMigrations021To025(pg,databaseUrl,credentials);
    const eventMigrations = await runMigration({url:profileMigrationUrl,credentials,args:["up","5"],apiDatabaseRole:apiRole});
    assert(eventMigrations.code === 0 && migrationExecutor.migration_role_exact === true,
      "migrations-021-025-non-superuser-executor");
    await verifyLedger(pg,databaseUrl,credentials,expectedMigrations,"exact-ledger-001-025");
    await withClient(pg,databaseUrl,credentials,client => client.query(`
      REVOKE REFERENCES (id) ON public.tournament_events, public.tournament_event_draws,
        public.tournament_table_assignments FROM ${migrationRole}
    `));
    const privilegeRestoration = await withClient(pg,databaseUrl,credentials,client => client.query(`
      SELECT bool_and(NOT pg_catalog.has_column_privilege($1::name,relation_name,'id','REFERENCES')) AS restored
      FROM (VALUES ('public.tournament_events'),('public.tournament_event_draws'),
        ('public.tournament_table_assignments')) refs(relation_name)`, [migrationRole]));
    assert(privilegeRestoration.rows[0]?.restored === true, "references-revoked");
    const runtimeInfo=await checkDatabaseIdentity(pg,runtimeUrl,credentials,port,databaseName,apiRole);
    assert(runtimeInfo.tls_active===true,"runtime-role-tls-and-target");

    await installVenueGuardOwner(pg, databaseUrl, credentials);

    // Both test pools read password-free URLs. Only the two required role
    // entries exist in this private passfile, restricted by host, port and DB.
    const scenarioPassfile = path.join(runRoot,"scenario.pgpass");
    await writeFile(scenarioPassfile, ["postgres",apiRole].map(role =>
      `127.0.0.1:${port}:${databaseName}:${role}:${credentials[role]}\n`).join(""),
      { flag:"wx",mode:0o600 });
    const scenarioEnv=cleanChildEnvironment({
      NODE_ENV:"test", DOTENV_CONFIG_PATH:path.join(runRoot,"no-env-file"),
      TEST_DATABASE_URL:databaseUrl, RUNTIME_DATABASE_URL:runtimeUrl, PGPASSFILE:scenarioPassfile,
      BREAKDISH_HARNESS_TEST_DATABASE_NAME:databaseName,
      BREAKDISH_COORDINATED_DB_01_04_ONLY:"1",
      NODE_EXTRA_CA_CERTS:path.join(dataDirectory,"root-ca.crt")
    });
    const fresh = await withClient(pg,databaseUrl,credentials,client => client.query(`
      SELECT NOT EXISTS (SELECT FROM public.matches) AND NOT EXISTS (SELECT FROM public.tournament_events)
        AND NOT EXISTS (SELECT FROM public."user") AS verified`));
    assert(fresh.rows[0]?.verified === true, "fresh-application-store");
    // One GitHub-hosted VM, private cluster and exact migration ledger per scenario.
    // No continuation in a failed database and no retries.
    console.log(JSON.stringify({scenario:index+1,migrationLedgerVerified:true,migrationsApplied:25,
      migration020FailureRollbackAssertions:failureProof.assertions}));
    {
      await verifyPackage(sourceRoot, reviewedHash);
      await checkDatabaseIdentity(pg,databaseUrl,credentials,port,databaseName,"postgres");
      await checkDatabaseIdentity(pg,runtimeUrl,credentials,port,databaseName,apiRole);
      await verifyLedger(pg,databaseUrl,credentials,expectedMigrations,"exact-ledger-before-scenario");
      console.log(JSON.stringify({scenario:index + 1, file, status:"starting"}));
      const result = await run(process.execPath,["--test","--test-concurrency=1","--test-reporter=tap",file],{
        cwd:apiRoot,env:scenarioEnv,label:"pilot-scenario-" + (index + 1),timeoutMs:300_000
      });
      try {
        verifyScenario(result,index);
      } catch (error) {
        console.error(JSON.stringify(scenarioDiagnostic(result,index)));
        throw error;
      }
    }
    const scenarioSummary={scenario:index+1,file,tests:1,pass:1,fail:0,cancelled:0,skipped:0,todo:0};
    await verifyLedger(pg,databaseUrl,credentials,expectedMigrations,"exact-ledger-after-scenarios");
    await verifyPackage(sourceRoot, reviewedHash);
    await verifyPackage(projectRoot, reviewedHash);
    successfulAcceptance = {
      postgresqlMajor:verifiedPostgresBuild.major,
      verifiedBuild:verifiedPostgresBuild.packageVersion, packageDistribution:verifiedPostgresBuild.distribution,
      betterAuthPrepared:true, migrationsApplied:25, migrationLedgerVerified:true,
      migration020FailureRollbackAssertions:failureProof.assertions, scenarios:scenarioSummary
    };
  } finally {
    let stopVerified=false;
    if (postgresStartAttempted && postmaster) {
      const markerNow=JSON.parse(await readFile(markerPath,"utf8").catch(()=>"null"));
      const markerStat=await lstat(markerPath).catch(()=>null);
      const identityStillMatches=markerStat?.isFile() && !markerStat.isSymbolicLink() &&
        markerNow?.runId===runId && markerNow?.attempt===attempt && markerNow?.instanceId===instanceId &&
        markerNow?.runner==="DanCot-Stack/breakdish" &&
        markerStat.uid===process.getuid()&&(markerStat.mode&0o777)===0o600&&
        markerNow?.pid===postmaster.pid&&markerNow?.pgrp===postmaster.pgrp&&
        markerNow?.port===port&&markerNow?.dataDirectory===dataDirectory&&
        markerNow?.executable===path.join(pgBin,"postgres")&&
        await realpath(runRoot).then((p)=>p===resolvedRunRoot).catch(()=>false);
      if (identityStillMatches) {
        const current=await verifyPostmasterIdentity(dataDirectory,port,process.getuid(),path.join(pgBin,"pg_ctl")).catch(()=>null);
        if (current && current.pid===postmaster.pid && current.pgrp===postmaster.pgrp &&
            markerNow.processStartEpochSeconds===current.startedAtSeconds &&
            current.startedAtSeconds===postmaster.startedAtSeconds &&
            markerNow.serverCertificateSha256===createHash("sha256").update(await readFile(path.join(sslDirectory,"server.crt"))).digest("hex")) {
          const stopped=await run(path.join(pgBin,"pg_ctl"),["-D",dataDirectory,"-m","fast","-w","-t","25","stop"],{
            env:cleanChildEnvironment(),label:"stop-run-owned-postgres",timeoutMs:35_000
          }).catch(()=>({code:1}));
          if(stopped.code===0){
            const pidAbsent=await provenAbsent(`/proc/${postmaster.pid}`);
            const pidFileAbsent=await provenAbsent(path.join(dataDirectory,"postmaster.pid"));
            const postgresProcessRemains=(await postgresProcessIds(postmaster.pgrp)).length>0 || (await postgresProcessIds()).length>0;
            const socket=net.createConnection({host:"127.0.0.1",port});
            const portClosed=await new Promise((resolve)=>{
              const timer=setTimeout(()=>{socket.destroy();resolve(false);},2_000);
              socket.once("error",(error)=>{clearTimeout(timer);resolve(error.code==="ECONNREFUSED");});
              socket.once("connect",()=>{clearTimeout(timer);socket.destroy();resolve(false);});
            });
            stopVerified=pidAbsent&&pidFileAbsent&&portClosed&&!postgresProcessRemains;
          }
        }
      }
    }
    const markerNow=JSON.parse(await readFile(markerPath,"utf8").catch(()=>"null"));
    const markerStat=await lstat(markerPath).catch(()=>null);
    const rootStat=await lstat(runRoot).catch(()=>null);
    const cleanupIdentity=markerStat?.isFile()&&!markerStat.isSymbolicLink()&&rootStat?.isDirectory()&&
      !rootStat.isSymbolicLink()&&rootStat.uid===process.getuid()&&(rootStat.mode&0o777)===0o700&&
      rootStat.ino===rootInfo.ino&&rootStat.dev===rootInfo.dev&&markerNow?.runner==="DanCot-Stack/breakdish"&&
      markerStat.uid===process.getuid()&&(markerStat.mode&0o777)===0o600&&
      markerNow?.runId===runId&&markerNow?.attempt===attempt&&markerNow?.instanceId===instanceId&&
      (!postgresStartAttempted||!postmaster||
        (markerNow?.pid===postmaster.pid&&markerNow?.pgrp===postmaster.pgrp&&markerNow?.port===port&&
         markerNow?.dataDirectory===dataDirectory&&markerNow?.executable===path.join(pgBin,"postgres")))&&
      path.dirname(await realpath(runRoot).catch(()=>""))===runnerTemp;
    if ((!postgresStartAttempted||stopVerified)&&cleanupIdentity) {
      await rm(runRoot,{recursive:true,force:false});
      cleanupVerified=await provenAbsent(runRoot);
    }
    console.log(JSON.stringify({
      scenario:index+1,postgresShutdownVerified:!postgresStartAttempted||stopVerified,
      temporaryRunDirectoryRemoved:cleanupVerified,
      retainedRunDirectory:cleanupVerified?false:true,
      productionConnectionUsed:false
    }));
    if (postmaster&&!stopVerified) throw new Error("cleanup-gate-failed:postgres-identity-or-shutdown-unverified");
    if (!cleanupVerified) throw new Error("cleanup-gate-failed:temporary-directory-identity-unverified");
    if(!successfulAcceptance) console.log("acceptanceStatus=failed");
  }
  console.log(JSON.stringify({...successfulAcceptance, status:"pass",cleanupVerified:true,productionConnectionUsed:false}));
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const operation = process.argv.length === 2
    ? runPostgresAcceptance()
    : Promise.reject(new Error("acceptance-gate-failed:unsupported-runner-mode"));
  operation.catch((error) => {
    const stage = typeof error?.message === "string" && /^(?:(?:acceptance-gate-failed:|cleanup-gate-failed:|pilot-refused-)[-a-z0-9]{1,90}|[-a-z0-9]{1,90}:exit-\d+)$/u.test(error.message)
      ? error.message : "acceptance-failed:internal-or-command-error";
    console.error(JSON.stringify({status:"fail",failureStage:stage,
      migration:expectedMigrations.includes(error.diagnostic?.migrationName) ? error.diagnostic.migrationName : null,
      sqlState:sqlState(error.diagnostic?.sqlState) ?? sqlState(error.code),
      code:safeCodes.has(error.code) ? error.code : null,productionConnectionUsed:false}));
    process.exitCode=1;
  });
}
