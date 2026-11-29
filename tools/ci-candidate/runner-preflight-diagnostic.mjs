import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, readFile, readdir, readlink, realpath, stat, statfs } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "../..");
const baselineCommit = "bcf48333f0e63a7516cdd62515a0810ce8e93862";
const baselineTree = "fa892f84b56de78f4ddc6a0b35df0abf9ab99ba3";
const approvedBranch = "codex/ci-development-commissioning-2026-11-26";
const manifestPath = "tools/ci-candidate/gate4-preflight-diagnostic-manifest.json";
const expectedPaths = [
  "tools/ci-candidate/runner-preflight-diagnostic.mjs",
  "tools/ci-candidate/runner-preflight-diagnostic.test.mjs",
  manifestPath
].sort();
const allowedFailureStages = new Set([
  "candidate-snapshot-verification", "postgres-cluster-inventory", "server-package-query",
  "client-package-query", "common-package-query", "package-integrity-query",
  "runner-architecture-query", "process-inventory", "tcp-listener-snapshot",
  "tcp6-listener-snapshot", "runner-temp-inspection", "cluster-tool-inspection",
  "binary-initdb-inspection", "binary-pg_ctl-inspection", "binary-postgres-inspection",
  "binary-psql-inspection", "preflight-result-assembly", "diagnostic-entrypoint"
]);
const allowedFailureTypes = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "SystemError"]);
const allowedFailureCodes = new Set([
  "EACCES", "E2BIG", "EIO", "EISDIR", "EINVAL", "EMFILE", "ENFILE", "ENOENT", "ENOSPC",
  "ENOTDIR", "EPERM", "ETIMEDOUT", "ENAMETOOLONG", "ERR_INVALID_ARG_TYPE", "ERR_OUT_OF_RANGE",
  "ERR_MODULE_NOT_FOUND", "ERR_INVALID_URL"
]);

function sanitizedFailureLocation(error) {
  if (typeof error?.stack !== "string") return { line: null, column: null };
  for (const frame of error.stack.split(/\r?\n/u).slice(1)) {
    const match = frame.match(/:(\d+):(\d+)\)?\s*$/u);
    if (!match) continue;
    const line = Number(match[1]);
    const column = Number(match[2]);
    if (Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column > 0) {
      return { line, column };
    }
  }
  return { line: null, column: null };
}
const binaryDefinitions = Object.freeze({
  initdb: { package: "postgresql-16", metadataOnly: true },
  pg_ctl: { package: "postgresql-16", args: ["--version"], helpArgs: ["--help"], required: ["start", "stop", "-D", "-o", "-w", "-t"] },
  postgres: { package: "postgresql-16", args: ["--version"] },
  psql: { package: "postgresql-client-16", args: ["--version"] }
});
const packageVersions = Object.freeze({
  postgresql16: "postgresql-16",
  client16: "postgresql-client-16"
});
const knownArchitectures = new Set(["amd64", "arm64", "armhf", "i386", "ppc64el", "s390x", "riscv64"]);
const fixedBin = "/usr/lib/postgresql/16/bin";
const commandTimeoutMs = 5000;
const minimumTempBytes = 512 * 1024 * 1024;
const safeCommands = new Set([
  "/usr/bin/git", "/usr/bin/pg_lsclusters", "/usr/bin/dpkg-query", "/usr/bin/dpkg",
  ...Object.keys(binaryDefinitions).filter((name) => name !== "initdb").map((name) => path.posix.join(fixedBin, name))
]);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

class DiagnosticStageFailure extends Error {
  constructor(stage, cause) {
    super("diagnostic-stage-failed");
    this.name = "DiagnosticStageFailure";
    this.stage = allowedFailureStages.has(stage) ? stage : "preflight-result-assembly";
    this.failureType = allowedFailureTypes.has(cause?.name) ? cause.name : "Error";
    this.failureCode = allowedFailureCodes.has(cause?.code) ? cause.code : null;
    Object.assign(this, sanitizedFailureLocation(cause));
  }
}

async function atDiagnosticStage(stage, operation) {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof DiagnosticStageFailure) throw cause;
    throw new DiagnosticStageFailure(stage, cause);
  }
}

export function unexpectedFailureReport(error, fallbackStage = "diagnostic-entrypoint") {
  const stage = allowedFailureStages.has(error?.stage) ? error.stage : fallbackStage;
  const failureType = allowedFailureTypes.has(error?.failureType)
    ? error.failureType
    : allowedFailureTypes.has(error?.name) ? error.name : "Error";
  const failureCode = allowedFailureCodes.has(error?.failureCode)
    ? error.failureCode
    : allowedFailureCodes.has(error?.code) ? error.code : null;
  const parsedLocation = sanitizedFailureLocation(error);
  const failureLine = Number.isSafeInteger(error?.line) && error.line > 0 ? error.line : parsedLocation.line;
  const failureColumn = Number.isSafeInteger(error?.column) && error.column > 0 ? error.column : parsedLocation.column;
  return {
    diagnosticOnly: true,
    diagnosticCompleted: false,
    allIndependentChecksCollected: false,
    failureStage: stage,
    failureType,
    failureCode,
    failureLine,
    failureColumn,
    productionConnectionUsed: false,
    databaseAcceptanceInvoked: false,
    databaseConnectionAttempted: false,
    databaseInitialized: false,
    postgresStarted: false,
    migrationsExecuted: false,
    runnerEnvironmentChecksPassed: false
  };
}

export function parseClusterInventory(output) {
  if (typeof output !== "string") return { valid: false, count: 0, activeCount: 0, ports: [], portAssignmentsUnique: false };
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  let activeCount = 0;
  const ports = [];
  for (const line of lines) {
    const fields = line.split(/\s+/u);
    if (fields.length !== 7 || !/^\d+$/u.test(fields[0]) || !/^[a-z0-9_-]+$/iu.test(fields[1]) ||
        !/^\d+$/u.test(fields[2]) || Number(fields[2]) < 1 || Number(fields[2]) > 65535 ||
        !["online", "down"].includes(fields[3]) || !/^[a-z_][a-z0-9_-]*$/iu.test(fields[4]) ||
        !fields[5].startsWith("/") || !fields[6].startsWith("/")) {
      return { valid: false, count: lines.length, activeCount, ports, portAssignmentsUnique: false };
    }
    if (fields[3] === "online") activeCount += 1;
    ports.push(Number(fields[2]));
  }
  return { valid: true, count: lines.length, activeCount, ports, portAssignmentsUnique: new Set(ports).size === ports.length };
}

export function parsePackageState(output) {
  if (typeof output !== "string") return { valid: false, installed: false, version: null };
  const match = output.trim().match(/^installed\|(16\.\d+-0ubuntu0\.24\.04\.\d+)$/u);
  return match
    ? { valid: true, installed: true, version: match[1] }
    : { valid: false, installed: false, version: null };
}

export function parseInstalledPackageState(output) {
  if (typeof output !== "string") return { valid: false, installed: false, version: null };
  const match = output.trim().match(/^installed\|([a-z0-9.+:~_-]{1,80})$/iu);
  return match ? { valid: true, installed: true, version: match[1] } : { valid: false, installed: false, version: null };
}

export function parsePackageOwner(output, expectedPackage, expectedPath, expectedArchitecture) {
  if (typeof output !== "string") return { unique: false, expectedPackage: false, exactPath: false, architectureQualified: false, architectureMatches: false };
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return { unique: false, expectedPackage: false, exactPath: false, architectureQualified: false, architectureMatches: false };
  const match = lines[0].match(/^([a-z0-9.+-]+)(?::([a-z0-9][a-z0-9-]*))?: (\/[^\r\n]+)$/iu);
  if (!match) return { unique: false, expectedPackage: false, exactPath: false, architectureQualified: false, architectureMatches: false };
  const architectureIsKnown = knownArchitectures.has(expectedArchitecture);
  return {
    unique: true,
    expectedPackage: match[1] === expectedPackage,
    exactPath: match[3] === expectedPath,
    architectureQualified: Boolean(match[2]),
    architectureMatches: architectureIsKnown && (!match[2] || match[2] === "all" || match[2] === expectedArchitecture)
  };
}

export function parsePostgresVersion(output, packageVersion) {
  if (typeof output !== "string" || typeof packageVersion !== "string") return { valid: false, major: null, minor: null };
  const match = output.trim().match(/\b(?:PostgreSQL\)\s*|version\s+)(16)\.(\d+) \(Ubuntu ([^)]+)\)$/u);
  const packageMatch = packageVersion.match(/^16\.(\d+)-0ubuntu0\.24\.04\.\d+$/u);
  const valid = Boolean(match && packageMatch && match[2] === packageMatch[1] && match[3] === packageVersion);
  return { valid, major: match ? Number(match[1]) : null, minor: match ? Number(match[2]) : null, build: match?.[3] ?? null };
}

export function summarizeListeners(tcpContents, relevantPorts = [5432]) {
  if (!Array.isArray(tcpContents) || tcpContents.length !== 2 || tcpContents.some((item) => typeof item !== "string")) {
    return { readable: false, defaultPostgresPortListeners: 0, relevantPortListeners: 0, occupiedRelevantPortCount: 0, occupiedPorts: [] };
  }
  const listeners = [];
  for (const contents of tcpContents) {
    for (const line of contents.split(/\r?\n/u).slice(1)) {
      const fields = line.trim().split(/\s+/u);
      if (fields.length < 4) continue;
      const local = fields[1].match(/^[0-9A-Fa-f]+:([0-9A-Fa-f]{4})$/u);
      if (fields[3] !== "0A" || !local) continue;
      const port = Number.parseInt(local[1], 16);
      if (relevantPorts.includes(port)) listeners.push(port);
    }
  }
  return {
    readable: true,
    defaultPostgresPortListeners: listeners.filter((port) => port === 5432).length,
    relevantPortListeners: listeners.length,
    occupiedRelevantPortCount: new Set(listeners).size,
    occupiedPorts: [...new Set(listeners)]
  };
}

function safeCommandResult(result) {
  if (!result || typeof result !== "object") return { succeeded: false, stdout: "", stderr: "" };
  return {
    succeeded: result.succeeded === true,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : ""
  };
}

async function safeRun(run, command, args) {
  try { return safeCommandResult(await run(command, args)); }
  catch { return { succeeded: false, stdout: "", stderr: "" }; }
}

export function diagnosticCommandIsAllowed(command, args) {
  if (!safeCommands.has(command) || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return false;
  if (command === "/usr/bin/git") return new Set([
    "rev-parse\u0000HEAD", "rev-parse\u0000HEAD^", `rev-parse\u0000${baselineCommit}^{tree}`,
    "diff-tree\u0000--no-commit-id\u0000--name-status\u0000-r\u0000HEAD^\u0000HEAD"
  ]).has(args.join("\u0000"));
  if (command === "/usr/bin/pg_lsclusters") return args.length === 1 && args[0] === "--no-header";
  if (command === "/usr/bin/dpkg") return JSON.stringify(args) === JSON.stringify(["--verify", "postgresql-16", "postgresql-client-16", "postgresql-common"]) ||
    JSON.stringify(args) === JSON.stringify(["--print-architecture"]);
  if (command === "/usr/bin/dpkg-query") {
    if (args.length === 3 && args[0] === "-W" && args[1] === "-f=${db:Status-Status}|${Version}" &&
        ["postgresql-16", "postgresql-client-16", "postgresql-common"].includes(args[2])) return true;
    return args.length === 3 && args[0] === "-S" && args[1] === "--" &&
      (["/usr/bin/pg_lsclusters", ...Object.keys(binaryDefinitions).map((name) => path.posix.join(fixedBin, name))].includes(args[2]));
  }
  const name = path.posix.basename(command);
  const definition = binaryDefinitions[name];
  return Boolean(definition && (JSON.stringify(args) === JSON.stringify(definition.args) ||
    (definition.helpArgs && JSON.stringify(args) === JSON.stringify(definition.helpArgs))));
}

async function defaultRun(command, args) {
  if (!diagnosticCommandIsAllowed(command, args)) return { succeeded: false, stdout: "", stderr: "" };
  try {
    const result = await execFile(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: commandTimeoutMs,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }
    });
    return { succeeded: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      succeeded: false,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : ""
    };
  }
}

function exactContext(env, platform, uid) {
  return platform === "linux" && Number.isInteger(uid) && uid > 0 &&
    env.GITHUB_ACTIONS === "true" && env.RUNNER_OS === "Linux" &&
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.GITHUB_REPOSITORY === "DanCot-Stack/breakdish" &&
    env.GITHUB_REF === `refs/heads/${approvedBranch}`;
}

async function verifyCandidateSnapshot(run, fsApi, candidateRoot, env) {
  const manifestResult = await fsApi.readFile(path.join(candidateRoot, manifestPath)).then((bytes) => ({ ok: true, bytes })).catch(() => ({ ok: false }));
  let manifest;
  try {
    if (!manifestResult.ok) throw new Error("manifest");
    manifest = JSON.parse(manifestResult.bytes.toString("utf8"));
  } catch {
    return { verified: false, headCommitVerified: false, baselineVerified: false, treeVerified: false, changedPathsExact: false, fileHashesVerified: false };
  }

  const allowedManifestKeys = ["baseCommit", "baseTree", "files", "paths"].sort();
  const keysExact = JSON.stringify(Object.keys(manifest).sort()) === JSON.stringify(allowedManifestKeys);
  const fileRows = Array.isArray(manifest.files) ? manifest.files : [];
  const paths = Array.isArray(manifest.paths) ? manifest.paths : [];
  const filePaths = fileRows.map((row) => row?.path).sort();
  const expectedHashPaths = expectedPaths.filter((value) => value !== manifestPath).sort();
  const pathsExact = JSON.stringify([...paths].sort()) === JSON.stringify(expectedPaths);
  const fileListExact = JSON.stringify(filePaths) === JSON.stringify(expectedHashPaths) && fileRows.length === expectedHashPaths.length;
  const headCommit = await safeRun(run, "/usr/bin/git", ["rev-parse", "HEAD"]);
  const baseCommit = await safeRun(run, "/usr/bin/git", ["rev-parse", "HEAD^"]);
  const baseTree = await safeRun(run, "/usr/bin/git", ["rev-parse", `${baselineCommit}^{tree}`]);
  const pathDiff = await safeRun(run, "/usr/bin/git", ["diff-tree", "--no-commit-id", "--name-status", "-r", "HEAD^", "HEAD"]);
  const diffRows = pathDiff.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const changedPathsExact = pathDiff.succeeded && diffRows.length === expectedPaths.length &&
    diffRows.every((row) => row.startsWith("M\t")) &&
    JSON.stringify(diffRows.map((row) => row.split(/\s+/u).slice(1).join(" ")).sort()) === JSON.stringify(expectedPaths);
  const baselineVerified = keysExact && manifest.baseCommit === baselineCommit && baseCommit.succeeded && baseCommit.stdout.trim() === baselineCommit;
  const treeVerified = keysExact && manifest.baseTree === baselineTree && baseTree.succeeded && baseTree.stdout.trim() === baselineTree;
  const headCommitVerified = headCommit.succeeded && /^[a-f0-9]{40}$/u.test(headCommit.stdout.trim()) &&
    env.GITHUB_SHA === headCommit.stdout.trim();
  let fileHashesVerified = fileListExact && pathsExact;
  if (fileHashesVerified) {
    for (const row of fileRows) {
      if (!row || typeof row !== "object" || Array.isArray(row) ||
          JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(["path", "sha256"]) ||
          typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(row.sha256)) {
        fileHashesVerified = false;
        continue;
      }
      const bytes = await fsApi.readFile(path.join(candidateRoot, row.path)).catch(() => null);
      if (!bytes || sha256(bytes) !== row.sha256) fileHashesVerified = false;
    }
  }
  return {
    verified: headCommitVerified && baselineVerified && treeVerified && changedPathsExact && fileHashesVerified,
    headCommitVerified,
    baselineVerified,
    treeVerified,
    changedPathsExact,
    fileHashesVerified
  };
}

async function inspectProcesses(fsApi) {
  let entries;
  try { entries = await fsApi.readdir("/proc"); }
  catch { return { inspected: false, postgresCount: 0, noneDetected: false }; }
  let postgresCount = 0;
  let inspected = true;
  for (const pid of entries.filter((name) => /^\d+$/u.test(name))) {
    let exeName = null;
    let commName = null;
    let processStillExists = true;
    try { exeName = path.posix.basename(await fsApi.readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/u, ""); }
    catch (error) {
      if (error?.code === "ENOENT") {
        try { await fsApi.lstat(`/proc/${pid}`); }
        catch (processError) {
          if (processError?.code === "ENOENT") processStillExists = false;
          else inspected = false;
        }
      }
    }
    if (!processStillExists) continue;
    try { commName = (await fsApi.readFile(`/proc/${pid}/comm`, "utf8")).trim(); }
    catch (error) {
      if (error?.code === "ENOENT") continue;
      inspected = false;
    }
    if (!exeName && !commName) {
      try { await fsApi.lstat(`/proc/${pid}`); inspected = false; }
      catch (error) { if (error?.code !== "ENOENT") inspected = false; }
      continue;
    }
    if ([exeName, commName].some((name) => ["postgres", "postmaster"].includes(name))) postgresCount += 1;
  }
  return { inspected, postgresCount, noneDetected: inspected && postgresCount === 0 };
}

async function inspectBinary(name, definition, run, fsApi, packageVersion, runnerArchitecture) {
  const filename = path.posix.join(fixedBin, name);
  let fileChecks = { inspected: false, canonicalPath: false, regularNonSymlink: false, rootOwned: false, executable: false, notGroupOrWorldWritable: false };
  try {
    const info = await fsApi.lstat(filename);
    const resolved = await fsApi.realpath(filename);
    fileChecks = {
      inspected: true,
      canonicalPath: resolved === filename,
      regularNonSymlink: info.isFile() && !info.isSymbolicLink(),
      rootOwned: info.uid === 0,
      executable: (info.mode & 0o111) !== 0,
      notGroupOrWorldWritable: (info.mode & 0o022) === 0
    };
  } catch {}

  const ownerQuery = await safeRun(run, "/usr/bin/dpkg-query", ["-S", "--", filename]);
  const owner = parsePackageOwner(ownerQuery.stdout, definition.package, filename, runnerArchitecture);
  const versionQuery = definition.metadataOnly
    ? { succeeded: null, stdout: "", stderr: "" }
    : await safeRun(run, filename, definition.args);
  const version = definition.metadataOnly ? null : parsePostgresVersion(versionQuery.stdout, packageVersion);
  const packageVersionOnly = definition.metadataOnly && parsePackageState(`installed|${packageVersion}`).valid;
  let helpQuery = { succeeded: null, requiredOptionsPresent: null };
  if (definition.helpArgs) {
    const help = await safeRun(run, filename, definition.helpArgs);
    helpQuery = {
      succeeded: help.succeeded,
      requiredOptionsPresent: help.succeeded && definition.required.every((item) => help.stdout.includes(item))
    };
  }
  const packageMinor = String(packageVersion ?? "").match(/^16\.(\d+)-/u)?.[1];
  return {
    file: fileChecks,
    ownerQuerySucceeded: ownerQuery.succeeded,
    ownerLineCount: ownerQuery.stdout.split(/\r?\n/u).filter((line) => line.trim()).length,
    ownerUnique: owner.unique,
    expectedPackage: owner.expectedPackage,
    exactExpectedPath: owner.exactPath,
    architectureQualifiedOwner: owner.architectureQualified,
    ownerArchitectureMatchesRunner: owner.architectureMatches,
    metadataOnly: definition.metadataOnly === true,
    packageVersionOnly,
    versionQuerySucceeded: versionQuery.succeeded,
    postgresMajor: version?.major ?? null,
    postgresMinor: version?.minor ?? null,
    versionMatchesPackage: definition.metadataOnly
      ? packageVersionOnly
      : Boolean(version?.valid && packageMinor && version.major === 16 && String(version.minor) === packageMinor),
    helpQuerySucceeded: helpQuery.succeeded,
    requiredOptionsPresent: helpQuery.requiredOptionsPresent
  };
}

async function inspectClusterInventoryTool(run, fsApi, runnerArchitecture) {
  const filename = "/usr/bin/pg_lsclusters";
  let file = { inspected: false, canonicalPath: false, regularNonSymlink: false, rootOwned: false, executable: false, notGroupOrWorldWritable: false };
  try {
    const info = await fsApi.lstat(filename);
    const resolved = await fsApi.realpath(filename);
    file = {
      inspected: true,
      canonicalPath: resolved === filename,
      regularNonSymlink: info.isFile() && !info.isSymbolicLink(),
      rootOwned: info.uid === 0,
      executable: (info.mode & 0o111) !== 0,
      notGroupOrWorldWritable: (info.mode & 0o022) === 0
    };
  } catch {}
  const ownerQuery = await safeRun(run, "/usr/bin/dpkg-query", ["-S", "--", filename]);
  const owner = parsePackageOwner(ownerQuery.stdout, "postgresql-common", filename, runnerArchitecture);
  return {
    file,
    ownerQuerySucceeded: ownerQuery.succeeded,
    ownerLineCount: ownerQuery.stdout.split(/\r?\n/u).filter((line) => line.trim()).length,
    ownerUnique: owner.unique,
    expectedPackage: owner.expectedPackage,
    exactExpectedPath: owner.exactPath,
    architectureQualifiedOwner: owner.architectureQualified,
    ownerArchitectureMatchesRunner: owner.architectureMatches
  };
}

async function inspectTempDirectory(env, uid, fsApi) {
  const directory = env.RUNNER_TEMP;
  const result = { configured: typeof directory === "string" && path.isAbsolute(directory), realDirectory: false,
    nonSymlink: false, runnerOwned: false, writableAndSearchable: false, noGroupOrWorldWrite: false,
    capacityCheckSucceeded: false, atLeast512MiBFree: false };
  if (!result.configured) return result;
  try {
    const info = await fsApi.lstat(directory);
    const details = await fsApi.stat(directory);
    const resolved = await fsApi.realpath(directory);
    await fsApi.access(directory, 3);
    const capacity = await fsApi.statfs(directory);
    result.realDirectory = details.isDirectory() && path.isAbsolute(resolved) && resolved === directory;
    result.nonSymlink = info.isDirectory() && !info.isSymbolicLink();
    result.runnerOwned = details.uid === uid;
    result.writableAndSearchable = true;
    result.noGroupOrWorldWrite = (details.mode & 0o022) === 0;
    result.capacityCheckSucceeded = Number.isFinite(capacity.bavail) && Number.isFinite(capacity.bsize);
    result.atLeast512MiBFree = result.capacityCheckSucceeded && capacity.bavail * capacity.bsize >= minimumTempBytes;
  } catch {}
  return result;
}

async function collectRunnerPreflightInternal({
  env = process.env,
  platform = process.platform,
  uid = process.getuid?.(),
  candidateRoot = root,
  run = defaultRun,
  fsApi = { lstat, readFile, readdir, realpath, readlink, stat, statfs, access }
} = {}) {
  if (!exactContext(env, platform, uid)) {
    return {
      diagnosticOnly: true,
      diagnosticCompleted: true,
      githubContextVerified: false,
      allIndependentChecksCollected: false,
      tlsRuntimeNotTested: true,
      databaseAcceptanceInvoked: false,
      databaseConnectionAttempted: false,
      databaseInitialized: false,
      postgresStarted: false,
      migrationsExecuted: false,
      productionConnectionUsed: false,
      runnerEnvironmentChecksPassed: false
    };
  }
  const [snapshot, clusterRaw, serverRaw, clientRaw, commonRaw, integrityRaw, architectureRaw, processState, tcp, tcp6, temp] = await Promise.all([
    atDiagnosticStage("candidate-snapshot-verification", () => verifyCandidateSnapshot(run, fsApi, candidateRoot, env)),
    atDiagnosticStage("postgres-cluster-inventory", () => safeRun(run, "/usr/bin/pg_lsclusters", ["--no-header"])),
    atDiagnosticStage("server-package-query", () => safeRun(run, "/usr/bin/dpkg-query", ["-W", "-f=${db:Status-Status}|${Version}", packageVersions.postgresql16])),
    atDiagnosticStage("client-package-query", () => safeRun(run, "/usr/bin/dpkg-query", ["-W", "-f=${db:Status-Status}|${Version}", packageVersions.client16])),
    atDiagnosticStage("common-package-query", () => safeRun(run, "/usr/bin/dpkg-query", ["-W", "-f=${db:Status-Status}|${Version}", "postgresql-common"])),
    atDiagnosticStage("package-integrity-query", () => safeRun(run, "/usr/bin/dpkg", ["--verify", packageVersions.postgresql16, packageVersions.client16, "postgresql-common"])),
    atDiagnosticStage("runner-architecture-query", () => safeRun(run, "/usr/bin/dpkg", ["--print-architecture"])),
    atDiagnosticStage("process-inventory", () => inspectProcesses(fsApi)),
    atDiagnosticStage("tcp-listener-snapshot", async () => fsApi.readFile("/proc/net/tcp", "utf8").then((value) => ({ ok: true, value })).catch(() => ({ ok: false }))),
    atDiagnosticStage("tcp6-listener-snapshot", async () => fsApi.readFile("/proc/net/tcp6", "utf8").then((value) => ({ ok: true, value })).catch(() => ({ ok: false }))),
    atDiagnosticStage("runner-temp-inspection", () => inspectTempDirectory(env, uid, fsApi))
  ]);
  const cluster = clusterRaw;
  const clusterSummary = parseClusterInventory(cluster.stdout);
  const server = parsePackageState(serverRaw.stdout);
  const client = parsePackageState(clientRaw.stdout);
  const common = parseInstalledPackageState(commonRaw.stdout);
  const integrity = integrityRaw;
  const architectureText = architectureRaw.succeeded ? architectureRaw.stdout.trim() : "";
  const runnerArchitecture = knownArchitectures.has(architectureText) ? architectureText : null;
  const clusterTool = await atDiagnosticStage("cluster-tool-inspection", () => inspectClusterInventoryTool(run, fsApi, runnerArchitecture));
  const binaryEntries = await Promise.all(Object.entries(binaryDefinitions).map(async ([name, definition]) => [
    name, await atDiagnosticStage(`binary-${name}-inspection`, () => inspectBinary(name, definition, run, fsApi,
      definition.package === packageVersions.postgresql16 ? server.version : client.version, runnerArchitecture))
  ]));
  const binaries = Object.fromEntries(binaryEntries);
  const relevantPorts = [...new Set([5432, ...clusterSummary.ports])];
  const listeners = summarizeListeners(tcp.ok && tcp6.ok ? [tcp.value, tcp6.value] : null, relevantPorts);
  const packageChecks = {
    server: { querySucceeded: serverRaw.succeeded, outputLineCount: serverRaw.stdout.split(/\r?\n/u).filter((line) => line.trim()).length, installed: server.installed, version: server.version },
    client: { querySucceeded: clientRaw.succeeded, outputLineCount: clientRaw.stdout.split(/\r?\n/u).filter((line) => line.trim()).length, installed: client.installed, version: client.version },
    integrityQuerySucceeded: integrity.succeeded,
    integrityClean: integrity.succeeded && integrity.stdout.trim() === "" && integrity.stderr.trim() === "",
    integrityOutputLineCount: (integrity.stdout + "\n" + integrity.stderr).split(/\r?\n/u).filter((line) => line.trim()).length
  };
  const processSummary = processState;
  const allChecksPassed = snapshot.verified && exactContext(env, platform, uid) && cluster.succeeded && clusterSummary.valid &&
    clusterSummary.activeCount === 0 && clusterSummary.portAssignmentsUnique && processSummary.noneDetected && listeners.readable &&
    listeners.occupiedRelevantPortCount === 0 && server.valid && client.valid && common.valid && runnerArchitecture !== null && packageChecks.integrityClean &&
    clusterTool.file.inspected && clusterTool.file.canonicalPath && clusterTool.file.regularNonSymlink && clusterTool.file.rootOwned &&
    clusterTool.file.executable && clusterTool.file.notGroupOrWorldWritable && clusterTool.ownerQuerySucceeded &&
    clusterTool.ownerUnique && clusterTool.expectedPackage && clusterTool.exactExpectedPath && clusterTool.ownerArchitectureMatchesRunner &&
    Object.values(binaries).every((item) => item.file.inspected && item.file.canonicalPath && item.file.regularNonSymlink &&
      item.file.rootOwned && item.file.executable && item.file.notGroupOrWorldWritable && item.ownerQuerySucceeded &&
      item.ownerUnique && item.expectedPackage && item.exactExpectedPath &&
      (item.metadataOnly ? item.packageVersionOnly : item.versionQuerySucceeded && item.postgresMajor === 16 && item.versionMatchesPackage) &&
      item.ownerArchitectureMatchesRunner &&
      (item.requiredOptionsPresent === null || (item.helpQuerySucceeded && item.requiredOptionsPresent))) &&
    Object.values(temp).every(Boolean);
  return {
    diagnosticOnly: true,
    candidateSnapshot: snapshot,
    githubContextVerified: true,
    clusterInventory: {
      querySucceeded: cluster.succeeded,
      unambiguous: clusterSummary.valid && clusterSummary.portAssignmentsUnique,
      totalClusters: clusterSummary.count,
      activeClusters: clusterSummary.activeCount,
      inactiveClusters: clusterSummary.valid ? clusterSummary.count - clusterSummary.activeCount : null,
      portAssignmentsUnique: clusterSummary.portAssignmentsUnique,
      distinctConfiguredPortCount: new Set(clusterSummary.ports).size
    },
    postgresProcesses: processSummary,
    relevantPorts: {
      readable: listeners.readable,
      defaultPostgresPortListeners: listeners.defaultPostgresPortListeners,
      configuredClusterPortCount: clusterSummary.valid ? clusterSummary.ports.length : null,
      occupiedClusterPortCount: clusterSummary.valid
        ? new Set(clusterSummary.ports.filter((port) => listeners.occupiedPorts.includes(port))).size
        : null,
      occupiedRelevantPortCount: listeners.occupiedRelevantPortCount,
      relevantPortsFree: listeners.readable && listeners.occupiedRelevantPortCount === 0
    },
    packages: { ...packageChecks, clusterInventoryUtility: { querySucceeded: commonRaw.succeeded, outputLineCount: commonRaw.stdout.split(/\r?\n/u).filter((line) => line.trim()).length, installed: common.installed, version: common.version } },
    packageVersions: { server: server.version, client: client.version, common: common.version, bothInstalled: server.installed && client.installed && common.installed },
    packageArchitecture: { querySucceeded: architectureRaw.succeeded, recognized: Boolean(runnerArchitecture), value: runnerArchitecture },
    clusterInventoryUtility: clusterTool,
    binaries,
    temporaryDirectory: temp,
    tools: {
      postgres16BinarySetCompatible: Object.values(binaries).every((item) =>
        (item.metadataOnly ? item.packageVersionOnly : item.postgresMajor === 16 && item.versionMatchesPackage) &&
        (item.requiredOptionsPresent === null || item.requiredOptionsPresent)),
      diagnosticUsesDatabaseClientForConnection: false,
      initializationOrServiceCommandsInvoked: false
    },
    tlsRuntimeNotTested: true,
    databaseAcceptanceInvoked: false,
    databaseConnectionAttempted: false,
    databaseInitialized: false,
    postgresStarted: false,
    migrationsExecuted: false,
    productionConnectionUsed: false,
    allIndependentChecksCollected: true,
    runnerEnvironmentChecksPassed: allChecksPassed
  };
}

export async function collectRunnerPreflight(options = {}) {
  try {
    const report = await collectRunnerPreflightInternal(options);
    return { diagnosticCompleted: true, ...report };
  } catch (error) {
    return unexpectedFailureReport(error, error instanceof DiagnosticStageFailure ? error.stage : "preflight-result-assembly");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  collectRunnerPreflight().then((result) => {
    console.log(JSON.stringify(result));
    if (!result.diagnosticCompleted || !result.runnerEnvironmentChecksPassed) process.exitCode = 1;
  }).catch((error) => {
    console.log(JSON.stringify(unexpectedFailureReport(error)));
    process.exitCode = 1;
  });
}
