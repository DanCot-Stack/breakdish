import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmod, lstat, mkdir, readFile, readlink, realpath, readdir, rename, rm, stat, writeFile
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  classifyDpkgAuditResult, classifyDpkgVerifyResult, getVerifiedPostgres16Build
} from "./postgres-package-evidence.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), "../..");
const apiRoot = path.join(projectRoot, "api");
const pgBin = "/usr/lib/postgresql/16/bin";
const databaseName = "breakdish_event_engine_025_test";
const rollbackDatabaseName = "breakdish_event_engine_m020_rollback_test";
const migrationPlainDatabaseName = "breakdish_migration_plain_test";
const migrationTlsDatabaseName = "breakdish_migration_tls_test";
const migrationRole = "breakdish_profile_migration_test";
const apiRole = "breakdish_api_runtime_test";
const authRole = "breakdish_super_admin_profile_test";
export const approvedCiBranch = "codex/ci-development-commissioning-2026-11-26";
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
  return platform === "linux" && uid !== undefined && uid !== 0 &&
    env.GITHUB_ACTIONS === "true" && env.RUNNER_OS === "Linux" &&
    env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === `refs/heads/${approvedCiBranch}` &&
    env.GITHUB_REPOSITORY === "DanCot-Stack/breakdish" &&
    env.GITHUB_JOB === "event-engine-postgres" && /^\d+$/.test(env.GITHUB_RUN_ID ?? "") &&
    /^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? "");
}

export function parseExactTapSummary(output) {
  const keys = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
  const result = {};
  for (const key of keys) {
    const matches = [...String(output).matchAll(new RegExp(`^# ${key} (\\d+)$`, "gmu"))];
    if (matches.length !== 1) return null;
    result[key] = Number(matches[0][1]);
  }
  return result;
}

export function summarizePostgresClusterInventory(output) {
  if (typeof output !== "string") return { valid: false, count: 0, activeCount: 0 };
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  let activeCount = 0;
  for (const line of lines) {
    const fields = line.split(/\s+/u);
    if (fields.length !== 7 || !/^\d+$/u.test(fields[0]) || !fields[1] ||
        !/^\d+$/u.test(fields[2]) || Number(fields[2]) < 1 || Number(fields[2]) > 65535 ||
        !["online", "down"].includes(fields[3]) || !fields[4] || !fields[5] || !fields[6]) {
      return { valid: false, count: lines.length, activeCount };
    }
    if (fields[3] === "online") activeCount += 1;
  }
  return { valid: true, count: lines.length, activeCount };
}

export function isVerifiedPostgres16Build(serverOutput, clientOutput, serverPackageInfo, clientPackageInfo, osRelease, commonPackageInfo) {
  return getVerifiedPostgres16Build(serverOutput, clientOutput, serverPackageInfo, clientPackageInfo, osRelease, commonPackageInfo) !== null;
}

export function isSafeTlsLoopbackTarget(connectionString) {
  try {
    const target = new URL(connectionString);
    const keys = [...target.searchParams.keys()].sort();
    return ["postgres:", "postgresql:"].includes(target.protocol) &&
      target.hostname === "127.0.0.1" && Number.isInteger(Number(target.port)) &&
      Number(target.port) >= 1 && Number(target.port) <= 65535 &&
      target.username.length > 0 && target.password === "" &&
      target.pathname.length > 1 && !target.hash &&
      keys.join(",") === "sslmode,sslrootcert" &&
      target.searchParams.getAll("sslmode").length === 1 &&
      target.searchParams.get("sslmode") === "verify-full" &&
      target.searchParams.getAll("sslrootcert").length === 1 &&
      target.searchParams.get("sslrootcert").startsWith("/");
  } catch {
    return false;
  }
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
    const timer = setTimeout(() => {
      if (finished) return;
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      const forceTimer = setTimeout(() => {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }, 2_000);
      forceTimer.unref();
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk) => { stdout = safeOutputTail(stdout + chunk); });
    child.stderr.on("data", (chunk) => { stderr = safeOutputTail(stderr + chunk); });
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
      resolve({ code: signal ? 1 : code ?? 1, signal, stdout, stderr });
    });
  });
}

function assert(condition, stage) {
  if (!condition) throw new Error(`acceptance-gate-failed:${stage}`);
}

async function execute(command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const sqlState = (result.stderr + result.stdout).match(/\b(?:SQLSTATE\s*[:=]?\s*)?([0-9A-Z]{5})\b/u)?.[1] ?? null;
    const error = new Error(`${options.label}: exit-${result.code}${sqlState ? ` sqlstate-${sqlState}` : ""}`);
    error.exitCode = result.code;
    error.sqlState = sqlState;
    error.output = `${result.stdout}\n${result.stderr}`;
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

function migrationCompatibilityUrl(databaseName, port) {
  const value = new URL(`postgresql://postgres@127.0.0.1:${port}/${encodeURIComponent(databaseName)}`);
  // The migration test first verifies the supplied local URL directly. Its
  // forced-TLS case must then override this deliberately plaintext URL.
  value.searchParams.set("sslmode", "disable");
  return value.toString();
}

async function connect(pg, connectionString, password) {
  assert(isSafeTlsLoopbackTarget(connectionString), "tls-target-configuration");
  const target = new URL(connectionString);
  const caPath = target.searchParams.get("sslrootcert");
  const ca = caPath ? await readFile(caPath, "utf8") : "";
  assert(ca.length > 0, "tls-target-ca-present");
  const client = new pg.Client({
    connectionString, password, connectionTimeoutMillis: 5_000,
    query_timeout: 8_000, statement_timeout: 8_000,
    ssl: { rejectUnauthorized: true, ca }
  });
  const parsed=client.connectionParameters;
  assert(parsed.host === "127.0.0.1" && Number(parsed.port) === Number(target.port) &&
    parsed.database === decodeURIComponent(target.pathname.slice(1)) &&
    parsed.user === decodeURIComponent(target.username) && parsed.ssl?.rejectUnauthorized === true &&
    parsed.ssl?.ca === ca, "node-postgres-tls-target-parse");
  await client.connect();
  return client;
}

async function withClient(pg, url, password, callback) {
  const client = await connect(pg, url, password);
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

async function assertNoPostgresBeforeStart() {
  const procEntries = await readdir("/proc", { withFileTypes: true });
  for (const entry of procEntries) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue;
    const procDirectory = `/proc/${entry.name}`;
    let exe = null;
    try {
      exe = await readlink(`${procDirectory}/exe`);
    } catch {}
    if (!await lstat(procDirectory).then(() => true).catch(() => false)) continue;
    if (exe === null) {
      const comm = await readFile(`${procDirectory}/comm`, "utf8").catch(() => null);
      assert(typeof comm === "string" && comm.trim().length > 0,
        "preexisting-process-identity-unreadable");
      assert(!["postgres", "postmaster"].includes(comm.trim()), "no-uninspectable-postgres-process");
    } else {
      assert(!["postgres", "postmaster"].includes(path.basename(exe)), "no-preexisting-postgres-process");
    }
  }
  const tcp = await readFile("/proc/net/tcp", "utf8");
  const tcp6 = await readFile("/proc/net/tcp6", "utf8");
  const listeners = [...tcp.split("\n"), ...tcp6.split("\n")].filter((line) => /\s0A\s/u.test(line));
  assert(!listeners.some((line) => /:1538\s/u.test(line)), "postgres-default-port-unclaimed");
}

async function verifyPostgres16Runner() {
  assert(isApprovedCiContext(), "approved-github-workflow-dispatch-context");
  const probeEnvironment = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

  const inventoryResult = await run("/usr/bin/pg_lsclusters", ["--no-header"], {
    label: "postgres-cluster-inventory", timeoutMs: 3_000, env: probeEnvironment
  });
  assert(inventoryResult.code === 0, "runner-preflight-cluster-inventory-command");
  const inventory = summarizePostgresClusterInventory(inventoryResult.stdout);
  assert(inventory.valid, "runner-preflight-cluster-inventory-ambiguous");
  assert(inventory.activeCount === 0, "runner-preflight-preexisting-cluster-active");
  await assertNoPostgresBeforeStart();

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

  const binaries = [
    ["initdb", "postgresql-16"],
    ["pg_ctl", "postgresql-16"],
    ["postgres", "postgresql-16"],
    ["psql", "postgresql-client-16"]
  ];
  for (const [name, packageName] of binaries) {
    const file = path.join(pgBin, name);
    const info = await lstat(file);
    assert(info.isFile() && !info.isSymbolicLink() && info.uid === 0 &&
      (info.mode & 0o111) !== 0 && (info.mode & 0o022) === 0,
      "runner-preflight-binary-" + name);
    const owner = await run("/usr/bin/dpkg-query", ["-S", "--", file], {
      label: "postgres-binary-package-owner", timeoutMs: 3_000, env: probeEnvironment
    });
    assert(owner.code === 0 && owner.stdout.trim() === packageName + ": " + file,
      "runner-preflight-package-owner-" + name);
  }

  const integrity = await run("/usr/bin/dpkg", ["--verify-format=rpm", "--verify", "postgresql-16", "postgresql-client-16", "postgresql-common"], {
    label: "postgres-package-integrity", timeoutMs: 30_000, env: probeEnvironment
  });
  const integrityEvidence = classifyDpkgVerifyResult({
    succeeded: integrity.code === 0, exitCode: integrity.code, signal: integrity.signal,
    failureKind: integrity.signal ? "timeout" : undefined, stdout: integrity.stdout, stderr: integrity.stderr
  });
  const metadataAuditRaw = await run("/usr/bin/dpkg", ["--audit", "postgresql-16", "postgresql-client-16", "postgresql-common"], {
    label: "postgres-package-metadata-audit", timeoutMs: 10_000, env: probeEnvironment
  });
  const metadataAudit = classifyDpkgAuditResult({
    succeeded: metadataAuditRaw.code === 0, exitCode: metadataAuditRaw.code, signal: metadataAuditRaw.signal,
    failureKind: metadataAuditRaw.signal ? "timeout" : undefined, stdout: metadataAuditRaw.stdout, stderr: metadataAuditRaw.stderr
  });
  assert(integrityEvidence.clean && metadataAudit.clean,
    "runner-preflight-package-integrity");

  const serverVersion = await run(path.join(pgBin, "postgres"), ["--version"], {
    label: "postgres-server-version", timeoutMs: 3_000, env: probeEnvironment
  });
  const clientVersion = await run(path.join(pgBin, "psql"), ["--version"], {
    label: "postgres-client-version", timeoutMs: 3_000, env: probeEnvironment
  });
  assert(serverVersion.code === 0 && clientVersion.code === 0 &&
    isVerifiedPostgres16Build(serverVersion.stdout, clientVersion.stdout, serverPackage, clientPackage, osRelease, commonPackage),
    "runner-preflight-postgresql16-build");

  console.log("postgresRunnerPreflight=verified postgresMajor=16 preexistingClusterDetected=" +
    (inventory.count > 0) + " preexistingClustersInactive=true binariesVerified=true processIdentityClear=true");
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
  const clockTicks = Number((await run("getconf", ["CLK_TCK"], { label: "clock-tick-check", timeoutMs: 2_000 })).stdout.trim());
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
  const procEntries = await readdir("/proc", { withFileTypes: true });
  const groupProcesses = [];
  for (const entry of procEntries) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue;
    try {
      const snapshot = await basicProcessSnapshot(Number(entry.name));
      if (snapshot.pgrp === process.pgrp) {
        assert(snapshot.exe === process.exe && snapshot.uid === expectedUid,
          "postgres-child-group-owner-and-executable");
        groupProcesses.push(Number(entry.name));
      }
    } catch (error) {
      if (error.message.startsWith("acceptance-gate-failed:")) throw error;
    }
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
  return { pid, pgrp: process.pgrp };
}

function cleanChildEnvironment(extra = {}) {
  const allow = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "RUNNER_TEMP", "RUNNER_OS", "CI", "GITHUB_ACTIONS"];
  const env = Object.fromEntries(allow.filter((key) => typeof process.env[key] === "string")
    .map((key) => [key, process.env[key]]));
  return { ...env, NODE_ENV: "test", ...extra };
}

async function checkDatabaseIdentity(pg, url, password, expectedPort, expectedName, expectedRole) {
  return withClient(pg, url, password, async (client) => {
    const result = await client.query(`
      SELECT current_database() AS database_name, session_user AS session_user,
             current_user AS current_user, inet_server_addr()::text AS server_address,
             inet_server_port() AS server_port,
             (SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_catalog.pg_backend_pid()) AS tls_active,
             current_setting('server_version_num')::integer AS server_version_num
    `);
    const row = result.rows[0];
    assert(row.database_name === expectedName && row.session_user === expectedRole &&
      row.current_user === expectedRole && row.server_address === "127.0.0.1" &&
      Number(row.server_port) === expectedPort && row.tls_active === true &&
      Number(row.server_version_num) >= 160000 && Number(row.server_version_num) < 170000,
    "database-tls-and-loopback-identity");
    return row;
  });
}

async function verifyLedger(pg, url, password, expectedNames, stage) {
  return withClient(pg, url, password, async (client) => {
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

async function runMigration({ url, password, args, role = null, apiDatabaseRole = apiRole, extra = {} }) {
  const environment = cleanChildEnvironment({
    DATABASE_URL: url,
    PGPASSWORD: password,
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: path.join(process.env.RUNNER_TEMP, "breakdish-no-env-file"),
    BREAKDISH_MIGRATION_DIAGNOSTICS: "1",
    ...(apiDatabaseRole ? { API_DATABASE_ROLE: apiDatabaseRole } : {}),
    ...(role ? { SUPER_ADMIN_PROFILE_DATABASE_ROLE: role } : {}),
    ...extra
  });
  return execute(process.execPath, [path.join(apiRoot, "migrate.js"), ...args], {
    cwd: apiRoot, env: environment, label: `migrate-${args.join("-")}`, timeoutMs: 240_000
  });
}

async function prepareMigration018(pg, url, password) {
  await withClient(pg, url, password, async (client) => {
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

async function prepareMigration019(pg, url, password) {
  await withClient(pg, url, password, async (client) => {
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
        NOT pg_catalog.pg_has_role($2,$1,'MEMBER') AS roles_separate,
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

async function runMigration020FailureProof(pg, adminUrl, profileUrl, password, rootCa) {
  await withClient(pg, tlsUrl("postgres", "postgres", Number(new URL(adminUrl).port), rootCa), password,
    async (client) => {
      await client.query(`CREATE DATABASE ${rollbackDatabaseName} TEMPLATE ${databaseName}`);
    });
  const failureUrl = tlsUrl(migrationRole, rollbackDatabaseName, Number(new URL(adminUrl).port), rootCa);
  await withClient(pg, tlsUrl("postgres", rollbackDatabaseName, Number(new URL(adminUrl).port), rootCa), password,
    async (client) => { await client.query(migration020FailureFixture); });

  let diagnostic = null;
  try {
    await runMigration({ url: failureUrl, password, args: ["up", "1"], apiDatabaseRole: apiRole });
  } catch (error) {
    const match = error.output?.match(/BREAK_DISH_MIGRATION_DIAGNOSTIC (\{[^\n]+\})/u);
    try { diagnostic = match ? JSON.parse(match[1]) : null; } catch { diagnostic = null; }
  }
  assert(diagnostic?.migrationName === "020_match_venue_audit_noop" &&
    diagnostic?.sqlState === "BD020" && diagnostic?.sourceFile === "pl_exec.c" &&
    diagnostic?.routine === "exec_stmt_raise", "migration-020-injected-failure-observed");

  const rollbackUrl = tlsUrl("postgres", rollbackDatabaseName, Number(new URL(adminUrl).port), rootCa);
  await withClient(pg, rollbackUrl, password, async (client) => {
    const ledger = await client.query(`SELECT id,name FROM public.breakdish_app_migrations ORDER BY id`);
    const names = ledger.rows.map((row) => row.name);
    assert(names.length === 19 && names.every((name, index) => name === expectedMigrations[index]),
      "migration-020-failure-ledger-rollback");
    const state = await client.query(`
      SELECT
        NOT pg_catalog.pg_has_role($1,$2,'SET') AS executor_set_revoked,
        pg_catalog.pg_has_role($1,$2,'MEMBER WITH ADMIN OPTION') AS executor_admin_option_preserved,
        NOT pg_catalog.pg_has_role($1,$2,'USAGE') AS executor_inherit_disabled,
        NOT pg_catalog.has_schema_privilege($2,'public','CREATE') AS owner_schema_create_revoked,
        NOT (pg_catalog.has_table_privilege($2,'public.match_venue_mapping_events','INSERT') OR
          pg_catalog.has_any_column_privilege($2,'public.match_venue_mapping_events','INSERT')) AS owner_audit_insert_revoked,
        pg_catalog.has_column_privilege($1,'public.match_venue_mapping_events','reason','INSERT WITH GRANT OPTION') AS executor_grant_option_preserved,
        NOT (pg_catalog.has_table_privilege($3,'public.match_venue_mapping_events','INSERT') OR
          pg_catalog.has_any_column_privilege($3,'public.match_venue_mapping_events','INSERT')) AS api_audit_insert_denied
    `, [migrationRole,"breakdish_profile_fn_owner",apiRole]);
    const row = state.rows[0];
    assert(Object.values(row).every((value) => value === true), "migration-020-seven-rollback-assertions");
    const noPartialObjects = await client.query(`
      SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname='breakdish_test_fail_m020_after_function_replace') AS fixture_absent,
        NOT EXISTS (SELECT 1 FROM public.breakdish_app_migrations WHERE name=$1) AS migration020_absent
    `, [expectedMigrations[19]]);
    assert(noPartialObjects.rows[0].fixture_absent && noPartialObjects.rows[0].migration020_absent,
      "migration-020-failure-no-partial-ddl");
  });
  await withClient(pg, tlsUrl("postgres", "postgres", Number(new URL(adminUrl).port), rootCa), password,
    async (client) => { await client.query(`DROP DATABASE ${rollbackDatabaseName}`); });
  return { diagnostic, assertions: 7 };
}

async function verifyExactTap(runResult) {
  const tap = `${runResult.stdout}\n${runResult.stderr}`;
  const summary = parseExactTapSummary(tap);
  const titles = [
    "guarded Migrations 001–025: venue audit and persisted guest Casual Singles/Practice regression workflow",
    "guarded Migrations 001–025: event owners, saved fixtures, Main/Plate results and shared table queue"
  ];
  assert(runResult.code === 0 && summary?.tests === 2 && summary.pass === 2 && summary.fail === 0 &&
    summary.skipped === 0 && summary.cancelled === 0 && summary.todo === 0 &&
    titles.every((title) => tap.includes(title)), "exact-two-integration-scenarios-no-skips");
  return summary;
}

export function isExactMigrationRunnerCompatibilityPass(runResult) {
  const tap = `${runResult.stdout}\n${runResult.stderr}`;
  const summary = parseExactTapSummary(tap);
  const titles = [
    "migration runner preserves local non-TLS compatibility and applies only the requested count",
    "migration runner connects over verified TLS when URL SSL options request plaintext",
    "migration runner rejects a TLS server signed by an untrusted certificate"
  ];
  return runResult.code === 0 && summary?.tests === 7 && summary.pass === 7 && summary.fail === 0 &&
    summary.skipped === 0 && summary.cancelled === 0 && summary.todo === 0 &&
    titles.every((title) => tap.includes(title));
}

export function migrationExecutorShapeIsSafe(row) {
  return row?.migrationRoleExact === true && row?.apiRoleExact === true &&
    row?.migrationApiRolesSeparate === true && row?.migrationObjectsOwned === true &&
    row?.schemaCreate === true;
}

async function prepareMigrations021To025(pg, adminUrl, password) {
  const adminPort = Number(new URL(adminUrl).port);
  await withClient(pg, adminUrl, password, async (client) => {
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
          NOT pg_catalog.pg_has_role($1,$2,'MEMBER') AND
            NOT pg_catalog.pg_has_role($2,$1,'MEMBER') AS migration_api_roles_separate,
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
      await client.query(`ALTER TABLE public.tournament_event_draw_fixtures OWNER TO ${migrationRole}`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });

  return withClient(pg, tlsUrl("postgres", databaseName, adminPort,
    new URL(adminUrl).searchParams.get("sslrootcert")), password, async (client) => {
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
        NOT pg_catalog.pg_has_role($1,$2,'MEMBER') AND
          NOT pg_catalog.pg_has_role($2,$1,'MEMBER') AS migration_api_roles_separate,
        (SELECT count(*)=7 AND bool_and(proc.prosecdef IS FALSE AND proc.proowner=role_row.oid)
          FROM expected JOIN pg_catalog.pg_proc proc
            ON proc.oid=pg_catalog.to_regprocedure(expected.signature)
          CROSS JOIN pg_catalog.pg_roles role_row WHERE role_row.rolname=$1) AS migration_objects_owned,
        pg_catalog.has_schema_privilege($1,'public','CREATE') AS schema_create
    `, [migrationRole, apiRole]);
    const row = verified.rows[0];
    assert(migrationExecutorShapeIsSafe(row), "migration-021-025-executor-identity-postflight");
    return row;
  });
}

async function verifyMigrationRunnerCompatibilityTap(runResult) {
  assert(isExactMigrationRunnerCompatibilityPass(runResult), "migration-runner-seven-tests-zero-skips");
  const tap = `${runResult.stdout}\n${runResult.stderr}`;
  const summary = parseExactTapSummary(tap);
  return summary;
}

async function runPostgresAcceptance() {
  assert(isApprovedCiContext(), "approved-github-main-workflow-dispatch-context");
  assert(typeof process.env.RUNNER_TEMP === "string" && path.isAbsolute(process.env.RUNNER_TEMP),
    "runner-temp-path-present");
  assert(process.getuid() !== 0, "non-root-postgres-runner-user");
  await migrationFilesMatch();
  await verifyPostgres16Runner();

  const runId = process.env.GITHUB_RUN_ID;
  const attempt = process.env.GITHUB_RUN_ATTEMPT;
  const instanceId = randomUUID();
  const runnerTempStat = await lstat(process.env.RUNNER_TEMP);
  assert(runnerTempStat.isDirectory()&&!runnerTempStat.isSymbolicLink(),"runner-temp-directory-type");
  const runnerTemp = await realpath(process.env.RUNNER_TEMP);
  const runnerStat = await stat(runnerTemp);
  assert(runnerStat.uid === process.getuid(), "runner-temp-owner");
  const runRoot = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(path.join(runnerTemp, `breakdish-event-pg-${runId}-${attempt}-`)));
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
  let password;
  let pg;
  try {
    await mkdir(sslDirectory, { mode: 0o700 });
    password = randomBytes(48).toString("base64url");
    pg = getPgModule();
    port = await choosePort();
    assert(port !== 5432, "non-default-disposable-port");
    const passwordPath = path.join(runRoot,"initdb-password.txt");
    await writeFile(passwordPath, `${password}\n`, { flag: "wx", mode: 0o600 });
    await execute(path.join(pgBin,"initdb"), ["-D",dataDirectory,"-U","postgres","--pwfile",passwordPath,
      "--auth-local=peer","--auth-host=scram-sha-256","--encoding=UTF8","--locale=C"], {
      env: cleanChildEnvironment(), label: "initdb-fresh-private-cluster", timeoutMs: 60_000
    });
    const dataStat = await lstat(dataDirectory);
    assert(dataStat.isDirectory() && !dataStat.isSymbolicLink() && dataStat.uid === process.getuid() &&
      (dataStat.mode & 0o077) === 0, "private-data-directory-identity");

    const caKey = path.join(sslDirectory,"ca.key");
    const caCert = path.join(sslDirectory,"ca.crt");
    const untrustedCaKey = path.join(sslDirectory,"untrusted-ca.key");
    const untrustedCaCert = path.join(sslDirectory,"untrusted-ca.crt");
    const serverKey = path.join(sslDirectory,"server.key");
    const serverCsr = path.join(sslDirectory,"server.csr");
    const serverCert = path.join(sslDirectory,"server.crt");
    const extensionFile = path.join(sslDirectory,"server.ext");
    await writeFile(extensionFile, "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n", { flag: "wx", mode: 0o600 });
    await execute("openssl",["req","-x509","-newkey","rsa:3072","-nodes","-keyout",caKey,
      "-out",caCert,"-days","2","-sha256","-subj","/CN=BREAK-DISH ephemeral CI root"], {
      env: cleanChildEnvironment(),label:"generate-ephemeral-ca",timeoutMs:30_000
    });
    await execute("openssl",["req","-x509","-newkey","rsa:3072","-nodes","-keyout",untrustedCaKey,
      "-out",untrustedCaCert,"-days","2","-sha256","-subj","/CN=BREAK-DISH unrelated CI root"], {
      env: cleanChildEnvironment(),label:"generate-untrusted-test-ca",timeoutMs:30_000
    });
    await execute("openssl",["req","-newkey","rsa:3072","-nodes","-keyout",serverKey,
      "-out",serverCsr,"-subj","/CN=127.0.0.1"], {
      env:cleanChildEnvironment(),label:"generate-loopback-server-key",timeoutMs:30_000
    });
    await execute("openssl",["x509","-req","-in",serverCsr,"-CA",caCert,"-CAkey",caKey,
      "-CAcreateserial","-out",serverCert,"-days","2","-sha256","-extfile",extensionFile], {
      env:cleanChildEnvironment(),label:"sign-loopback-server-certificate",timeoutMs:30_000
    });
    await chmod(caKey,0o600); await chmod(untrustedCaKey,0o600); await chmod(untrustedCaCert,0o600);
    await chmod(serverKey,0o600); await chmod(caCert,0o600); await chmod(serverCert,0o600);
    const san = await run("openssl",["x509","-in",serverCert,"-noout","-ext","subjectAltName"], {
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
      `hostnossl ${migrationPlainDatabaseName} postgres 127.0.0.1/32 scram-sha-256`,
      `hostnossl ${migrationTlsDatabaseName} postgres 127.0.0.1/32 scram-sha-256`,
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
    const externalIdentity = await checkDatabaseIdentity(pg,adminUrl,password,port,"postgres","postgres");
    assert(externalIdentity.server_version_num >= 160000 && externalIdentity.server_version_num < 170000,
      "postgres-server-version-16");

    const createDbUrl = tlsUrl("postgres","postgres",port,path.join(dataDirectory,"root-ca.crt"));
    await withClient(pg,createDbUrl,password,async (client)=>{
      await client.query(`CREATE ROLE ${apiRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
      await client.query(`CREATE ROLE ${authRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
      await client.query(`CREATE ROLE ${migrationRole} LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
      await client.query(`CREATE DATABASE ${databaseName} OWNER postgres`);
      await client.query(`CREATE DATABASE ${migrationPlainDatabaseName} OWNER postgres`);
      await client.query(`CREATE DATABASE ${migrationTlsDatabaseName} OWNER postgres`);
    });
    const databaseUrl = tlsUrl("postgres",databaseName,port,path.join(dataDirectory,"root-ca.crt"));
    const runtimeUrl = tlsUrl(apiRole,databaseName,port,path.join(dataDirectory,"root-ca.crt"));
    const commonEnv = cleanChildEnvironment({
      DATABASE_URL:databaseUrl, PGPASSWORD:password, NODE_ENV:"test",
      DOTENV_CONFIG_PATH:path.join(runRoot,"no-env-file"),
      BETTER_AUTH_SECRET:"breakdish-isolated-ci-only-auth-secret-which-is-long-enough",
      BETTER_AUTH_URL:"http://127.0.0.1:3001", ALLOWED_ORIGINS:"http://127.0.0.1:5500"
    });

    const migrationPlainUrl=migrationCompatibilityUrl(migrationPlainDatabaseName,port);
    const migrationTlsUrl=migrationCompatibilityUrl(migrationTlsDatabaseName,port);
    for (const [name,url] of [
      [migrationPlainDatabaseName,migrationPlainUrl], [migrationTlsDatabaseName,migrationTlsUrl]
    ]) {
      const target=tlsUrl("postgres",name,port,path.join(dataDirectory,"root-ca.crt"));
      await checkDatabaseIdentity(pg,target,password,port,name,"postgres");
      const authTargetEnv=cleanChildEnvironment({...commonEnv,DATABASE_URL:target,API_DATABASE_ROLE:""});
      await execute("pnpm",["exec","auth","migrate","--config","./auth.js","--yes"],{
        cwd:apiRoot,env:authTargetEnv,label:`better-auth-schema-${name}`,timeoutMs:120_000
      });
      const prep=await withClient(pg,target,password,(client)=>client.query(`
        SELECT current_database() AS database_name,
          to_regclass('public."user"') IS NOT NULL AS auth_user_exists,
          to_regclass('public.breakdish_app_migrations') IS NOT NULL AS application_migration_ledger_exists
      `));
      assert(prep.rows[0]?.database_name===name&&prep.rows[0]?.auth_user_exists===true&&
        prep.rows[0]?.application_migration_ledger_exists===false,`migration-compatibility-database-prepared-${name}`);
    }
    assert(migrationPlainUrl.includes(`${migrationPlainDatabaseName}?sslmode=disable`)&&
      migrationTlsUrl.includes(`${migrationTlsDatabaseName}?sslmode=disable`),"migration-compatibility-local-targets");
    const migrationCompatibilityEnv=cleanChildEnvironment({
      ...commonEnv,
      MIGRATION_RUNNER_PLAIN_TEST_DATABASE_URL:migrationPlainUrl,
      MIGRATION_RUNNER_TLS_TEST_DATABASE_URL:migrationTlsUrl,
      MIGRATION_RUNNER_TEST_PASSWORD:password,
      MIGRATION_RUNNER_UNTRUSTED_CA_FILE:untrustedCaCert
    });
    const migrationCompatibility=await run(process.execPath,["--test","--test-reporter=tap","migrate.test.js"],{
      cwd:apiRoot,env:migrationCompatibilityEnv,label:"migration-runner-compatibility-tests",timeoutMs:240_000
    });
    const migrationCompatibilitySummary=await verifyMigrationRunnerCompatibilityTap(migrationCompatibility);

    await execute("pnpm",["exec","auth","migrate","--config","./auth.js","--yes"],{
      cwd:apiRoot,env:commonEnv,label:"better-auth-schema-preparation",timeoutMs:120_000
    });
    await execute(process.execPath,[path.join(apiRoot,"migrate.js"),"up","17"],{
      cwd:apiRoot,env:cleanChildEnvironment({...commonEnv,API_DATABASE_ROLE:""}),
      label:"application-migrations-001-017",timeoutMs:240_000
    });
    await verifyLedger(pg,databaseUrl,password,expectedMigrations.slice(0,17),"exact-ledger-001-017");

    const profileMigrationUrl=tlsUrl(migrationRole,databaseName,port,path.join(dataDirectory,"root-ca.crt"));
    await prepareMigration018(pg,databaseUrl,password);
    await runMigration({url:profileMigrationUrl,password,args:["up","1"],role:apiRole,apiDatabaseRole:apiRole});
    await verifyLedger(pg,databaseUrl,password,expectedMigrations.slice(0,18),"exact-ledger-001-018");
    await prepareMigration019(pg,databaseUrl,password);
    await runMigration({url:profileMigrationUrl,password,args:["up","1"],apiDatabaseRole:apiRole});
    await verifyLedger(pg,databaseUrl,password,expectedMigrations.slice(0,19),"exact-ledger-001-019");

    const failureProof=await runMigration020FailureProof(pg,databaseUrl,profileMigrationUrl,password,path.join(dataDirectory,"root-ca.crt"));
    assert(failureProof.assertions===7,"migration-020-failure-assertion-count");
    await withClient(pg,databaseUrl,password,async(client)=>{
      await client.query(`GRANT INSERT (match_id,old_venue_id,new_venue_id,actor_user_id,reason)
        ON public.match_venue_mapping_events TO ${migrationRole} WITH GRANT OPTION`);
      await client.query(`REVOKE INSERT (match_id,old_venue_id,new_venue_id,actor_user_id,reason)
        ON public.match_venue_mapping_events FROM breakdish_profile_fn_owner`);
    });
    await runMigration({url:profileMigrationUrl,password,args:["up","1"],apiDatabaseRole:apiRole});
    const ledger020=await verifyLedger(pg,databaseUrl,password,expectedMigrations.slice(0,20),"exact-ledger-001-020");
    assert(ledger020.length===20,"migration020-applied-once");
    await withClient(pg,databaseUrl,password,async(client)=>{
      const restored=await client.query(`SELECT
        NOT pg_catalog.pg_has_role($1,'breakdish_profile_fn_owner','SET') AS set_revoked,
        pg_catalog.pg_has_role($1,'breakdish_profile_fn_owner','MEMBER WITH ADMIN OPTION') AS admin_kept,
        NOT pg_catalog.pg_has_role($1,'breakdish_profile_fn_owner','USAGE') AS inherit_disabled,
        NOT pg_catalog.has_schema_privilege('breakdish_profile_fn_owner','public','CREATE') AS schema_create_revoked`,[migrationRole]);
      assert(Object.values(restored.rows[0]).every(Boolean),"migration020-success-permission-restoration");
    });

    const migrationExecutor = await prepareMigrations021To025(pg,databaseUrl,password);
    const eventMigrations = await runMigration({url:profileMigrationUrl,password,args:["up","5"],apiDatabaseRole:apiRole});
    assert(eventMigrations.code === 0 && migrationExecutor.migrationRoleExact === true,
      "migrations-021-025-non-superuser-executor");
    await verifyLedger(pg,databaseUrl,password,expectedMigrations,"exact-ledger-001-025");
    const runtimeInfo=await checkDatabaseIdentity(pg,runtimeUrl,password,port,databaseName,apiRole);
    assert(runtimeInfo.tls_active===true,"runtime-role-tls-and-target");

    const scenarioEnv=cleanChildEnvironment({
      NODE_ENV:"test", DOTENV_CONFIG_PATH:path.join(runRoot,"no-env-file"),
      TEST_DATABASE_URL:databaseUrl, RUNTIME_DATABASE_URL:runtimeUrl, PGPASSWORD:password,
      BREAKDISH_HARNESS_TEST_DATABASE_NAME:databaseName,
      BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY:"1",
      NODE_EXTRA_CA_CERTS:path.join(dataDirectory,"root-ca.crt")
    });
    const scenarios=await run(process.execPath,["--test","--test-concurrency=1","--test-reporter=tap",
      "guest-opponents-migration-019.integration.test.js","event-engine-migrations-001-025.integration.test.js"],{
      cwd:apiRoot,env:scenarioEnv,label:"two-exact-001-025-scenarios",timeoutMs:600_000
    });
    const scenarioSummary=await verifyExactTap(scenarios);
    successfulAcceptance=true;
    console.log(JSON.stringify({
      status:"pass", postgresqlMajor:16, pinnedBuild:"16.15-0ubuntu0.24.04.1",
      betterAuthPrepared:true, migrationsApplied:25, migrationLedgerVerified:true,
      migrationRunnerCompatibility:migrationCompatibilitySummary,
      migration020FailureRollbackAssertions:7, scenarios:scenarioSummary,
      productionConnectionUsed:false, cleanupPending:true
    }));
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
        if (current && current.pid===postmaster.pid && current.pgrp===postmaster.pgrp) {
          const stopped=await run(path.join(pgBin,"pg_ctl"),["-D",dataDirectory,"-m","fast","-w","-t","25","stop"],{
            env:cleanChildEnvironment(),label:"stop-run-owned-postgres",timeoutMs:35_000
          }).catch(()=>({code:1}));
          if(stopped.code===0){
            const pidExists=await lstat(`/proc/${postmaster.pid}`).then(()=>true).catch(()=>false);
            const pidFileExists=await lstat(path.join(dataDirectory,"postmaster.pid")).then(()=>true).catch(()=>false);
            let postgresProcessRemains=false;
            for(const entry of await readdir("/proc",{withFileTypes:true})){
              if(!entry.isDirectory()||!/^\d+$/u.test(entry.name))continue;
              const processPath=`/proc/${entry.name}`;
              const exe=await readlink(`${processPath}/exe`).catch(()=>null);
              if(!await lstat(processPath).then(()=>true).catch(()=>false))continue;
              if(exe===null){
                const comm=await readFile(`${processPath}/comm`,"utf8").catch(()=>null);
                if(typeof comm!=="string"||comm.trim().length===0){postgresProcessRemains=true;continue;}
                if(comm.trim()==="postgres"||comm.trim()==="postmaster")postgresProcessRemains=true;
              }else if(path.basename(exe)==="postgres"||path.basename(exe)==="postmaster")postgresProcessRemains=true;
            }
            const socket=net.createConnection({host:"127.0.0.1",port});
            const portClosed=await new Promise((resolve)=>{
              const timer=setTimeout(()=>{socket.destroy();resolve(false);},2_000);
              socket.once("error",()=>{clearTimeout(timer);resolve(true);});
              socket.once("connect",()=>{clearTimeout(timer);socket.destroy();resolve(false);});
            });
            stopVerified=!pidExists&&!pidFileExists&&portClosed&&!postgresProcessRemains;
          }
        }
      }
    }
    const markerNow=JSON.parse(await readFile(markerPath,"utf8").catch(()=>"null"));
    const markerStat=await lstat(markerPath).catch(()=>null);
    const rootStat=await lstat(runRoot).catch(()=>null);
    const cleanupIdentity=markerStat?.isFile()&&!markerStat.isSymbolicLink()&&rootStat?.isDirectory()&&
      !rootStat.isSymbolicLink()&&rootStat.uid===process.getuid()&&(rootStat.mode&0o777)===0o700&&
      markerStat.uid===process.getuid()&&(markerStat.mode&0o777)===0o600&&
      markerNow?.runId===runId&&markerNow?.attempt===attempt&&markerNow?.instanceId===instanceId&&
      (!postgresStartAttempted||!postmaster||
        (markerNow?.pid===postmaster.pid&&markerNow?.pgrp===postmaster.pgrp&&markerNow?.port===port&&
         markerNow?.dataDirectory===dataDirectory&&markerNow?.executable===path.join(pgBin,"postgres")))&&
      path.dirname(await realpath(runRoot).catch(()=>""))===runnerTemp;
    if ((!postgresStartAttempted||stopVerified)&&cleanupIdentity) {
      await rm(runRoot,{recursive:true,force:false});
      cleanupVerified=!(await lstat(runRoot).then(()=>true).catch(()=>false));
    }
    console.log(JSON.stringify({
      postgresShutdownVerified:!postgresStartAttempted||stopVerified,
      temporaryRunDirectoryRemoved:cleanupVerified,
      retainedRunDirectory:cleanupVerified?false:true,
      productionConnectionUsed:false
    }));
    if (postmaster&&!stopVerified) throw new Error("cleanup-gate-failed:postgres-identity-or-shutdown-unverified");
    if (!cleanupVerified) throw new Error("cleanup-gate-failed:temporary-directory-identity-unverified");
    if(!successfulAcceptance) console.log("acceptanceStatus=failed");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const operation = process.argv.length === 3 && process.argv[2] === "--verify-postgresql16-runner"
    ? verifyPostgres16Runner()
    : process.argv.length === 2
      ? runPostgresAcceptance()
      : Promise.reject(new Error("acceptance-gate-failed:unsupported-runner-mode"));
  operation.catch((error) => {
    const stage = typeof error?.message === "string" && /^[-a-z0-9:]+$/u.test(error.message)
      ? error.message : "acceptance-failed:internal-or-command-error";
    console.error(JSON.stringify({status:"fail",failureStage:stage,productionConnectionUsed:false}));
    process.exitCode=1;
  });
}

