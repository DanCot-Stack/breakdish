const packageStatuses = new Set([
  "not-installed", "config-files", "half-installed", "unpacked", "half-configured",
  "triggers-awaited", "triggers-pending", "installed"
]);
const safeVersion = /^[a-z0-9.+:~_-]{1,80}$/iu;
const knownArchitectures = new Set(["amd64", "arm64", "armhf", "i386", "ppc64el", "s390x", "riscv64"]);

export function parseDpkgPackageRecord(output) {
  if (typeof output !== "string") return { recordValid: false, status: null, installed: false, version: null };
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return { recordValid: false, status: null, installed: false, version: null };
  const separator = lines[0].indexOf("|");
  if (separator < 0 || lines[0].indexOf("|", separator + 1) >= 0) return { recordValid: false, status: null, installed: false, version: null };
  const status = lines[0].slice(0, separator);
  const version = lines[0].slice(separator + 1);
  const statusValid = packageStatuses.has(status);
  const versionValid = version === "" ? status === "not-installed" : safeVersion.test(version);
  return {
    recordValid: statusValid && versionValid,
    status: statusValid ? status : null,
    installed: statusValid && status === "installed",
    version: versionValid && version ? version : null
  };
}

export function parsePostgresPackageVersion(version) {
  if (typeof version !== "string") return { recognized: false, distribution: null, major: null, minor: null, version: null };
  const ubuntu = version.match(/^(\d+)\.(\d+)-0ubuntu0\.24\.04\.\d+$/u);
  if (ubuntu) return { recognized: true, distribution: "ubuntu-noble", major: Number(ubuntu[1]), minor: Number(ubuntu[2]), version };
  const pgdg = version.match(/^(\d+)\.(\d+)-1\.pgdg24\.04\+\d+$/u);
  if (pgdg) return { recognized: true, distribution: "pgdg-noble", major: Number(pgdg[1]), minor: Number(pgdg[2]), version };
  const snapshot = version.match(/^(\d+)\.(\d+)-1~(\d{8})\.(\d{4})\.g[a-f0-9]{11}\.pgdg\+\d+$/u);
  if (snapshot) return { recognized: true, distribution: "pgdg-snapshot", major: Number(snapshot[1]), minor: Number(snapshot[2]), version };
  return { recognized: false, distribution: null, major: null, minor: null, version: safeVersion.test(version) ? version : null };
}

export function parsePostgresCommonPackageVersion(version) {
  if (typeof version !== "string") return { recognized: false, distribution: null, version: null };
  if (/^\d+build\d+(?:\.\d+)*$/u.test(version)) return { recognized: true, distribution: "ubuntu-noble", version };
  if (/^\d+\.pgdg24\.04\+\d+$/u.test(version)) return { recognized: true, distribution: "pgdg-noble", version };
  return { recognized: false, distribution: null, version: safeVersion.test(version) ? version : null };
}

export function parseUbuntuRelease(osRelease) {
  if (typeof osRelease !== "string") return { valid: false, distribution: null };
  const fields = new Map();
  for (const line of osRelease.split(/\r?\n/u)) {
    const match = line.match(/^(ID|VERSION_ID)=(?:"([^"]*)"|'([^']*)'|([a-zA-Z0-9._-]+))$/u);
    if (!match) continue;
    if (fields.has(match[1])) return { valid: false, distribution: null };
    fields.set(match[1], match[2] ?? match[3] ?? match[4]);
  }
  const valid = fields.get("ID") === "ubuntu" && fields.get("VERSION_ID") === "24.04";
  return { valid, distribution: valid ? "ubuntu-noble" : null };
}

export function parsePostgresBinaryVersion(output, binaryName, packageVersion) {
  if (typeof output !== "string" || typeof binaryName !== "string") {
    return { valid: false, major: null, minor: null, packageVersion: null, distribution: null };
  }
  const escaped = binaryName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = output.trim().match(new RegExp(`^${escaped} \\(PostgreSQL\\) (\\d+)\\.(\\d+) \\(Ubuntu ([a-z0-9.+:~_-]{1,80})\\)$`, "iu"));
  const binaryBuild = parsePostgresPackageVersion(match?.[3]);
  const packageBuild = parsePostgresPackageVersion(packageVersion);
  const valid = Boolean(match && binaryBuild.recognized && packageBuild.recognized &&
    match[3] === packageVersion && binaryBuild.major === Number(match[1]) &&
    binaryBuild.minor === Number(match[2]) && packageBuild.major === binaryBuild.major &&
    packageBuild.minor === binaryBuild.minor && packageBuild.version === binaryBuild.version &&
    packageBuild.distribution === binaryBuild.distribution);
  return valid
    ? { valid: true, major: binaryBuild.major, minor: binaryBuild.minor, packageVersion: binaryBuild.version, distribution: binaryBuild.distribution }
    : { valid: false, major: null, minor: null, packageVersion: null, distribution: null };
}

export function parseDpkgOwnerRecord(output, expectedPackage, expectedPath, expectedArchitecture) {
  const empty = { unique: false, expectedPackage: false, exactPath: false, architectureQualified: false, architectureMatches: false };
  if (typeof output !== "string") return empty;
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1) return empty;
  const match = lines[0].match(/^([a-z0-9.+-]+)(?::([a-z0-9][a-z0-9-]*))?: (\/[\w./+-]+)$/iu);
  if (!match) return empty;
  return {
    unique: true,
    expectedPackage: match[1] === expectedPackage,
    exactPath: match[3] === expectedPath,
    architectureQualified: Boolean(match[2]),
    architectureMatches: knownArchitectures.has(expectedArchitecture) &&
      (!match[2] || match[2] === "all" || match[2] === expectedArchitecture)
  };
}

export function getVerifiedPostgres16Build(serverOutput, clientOutput, serverPackageInfo, clientPackageInfo, osRelease, commonPackageInfo) {
  const serverPackage = parseDpkgPackageRecord(serverPackageInfo);
  const clientPackage = parseDpkgPackageRecord(clientPackageInfo);
  const commonPackage = parseDpkgPackageRecord(commonPackageInfo);
  const serverVersion = parsePostgresPackageVersion(serverPackage.version);
  const clientVersion = parsePostgresPackageVersion(clientPackage.version);
  const commonVersion = parsePostgresCommonPackageVersion(commonPackage.version);
  const host = parseUbuntuRelease(osRelease);
  const serverBinary = parsePostgresBinaryVersion(serverOutput, "postgres", serverPackage.version);
  const clientBinary = parsePostgresBinaryVersion(clientOutput, "psql", clientPackage.version);
  // Snapshot builds are recognised for diagnostics but are not accepted until a
  // separately reviewed exact-build allowlist exists.
  if (!serverPackage.recordValid || !clientPackage.recordValid || !serverPackage.installed || !clientPackage.installed ||
      !commonPackage.recordValid || !commonPackage.installed || !host.valid ||
      !serverVersion.recognized || !clientVersion.recognized ||
      serverVersion.distribution === "pgdg-snapshot" || clientVersion.distribution === "pgdg-snapshot" ||
      serverVersion.major !== 16 || clientVersion.major !== 16 ||
      serverVersion.version !== clientVersion.version || serverVersion.distribution !== clientVersion.distribution ||
      commonVersion.distribution !== serverVersion.distribution ||
      !serverBinary.valid || !clientBinary.valid) return null;
  return { major: 16, minor: serverVersion.minor, distribution: serverVersion.distribution, packageVersion: serverVersion.version };
}

function resultLines(value) {
  return typeof value === "string" ? value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean) : [];
}

export function parseDpkgVerifyOutput(output) {
  const lines = resultLines(output);
  let missingCount = 0;
  let failedCheckCount = 0;
  let indeterminateCount = 0;
  let unparsedCount = 0;
  for (const line of lines) {
    if (/^missing(?: c)? \/.+(?: \([^\r\n]*\))?$/u.test(line)) {
      missingCount += 1;
      continue;
    }
    const match = line.match(/^(\?[^\s]{8})(?: c)? \/.+$/u);
    if (!match) {
      unparsedCount += 1;
      continue;
    }
    const flags = match[1];
    if (/[^?.]/u.test(flags.slice(1))) failedCheckCount += 1;
    else indeterminateCount += 1;
  }
  return { valid: unparsedCount === 0, lineCount: lines.length, missingCount, failedCheckCount, indeterminateCount, unparsedCount };
}

export function classifyDpkgVerifyResult(result) {
  if (!result || typeof result !== "object") return { result: "unknown", clean: false, ...parseDpkgVerifyOutput("") };
  if (result.failureKind === "timeout") return { result: "timeout", clean: false, ...parseDpkgVerifyOutput(result.stdout) };
  if (result.failureKind === "execution_error") return { result: "execution_failure", clean: false, ...parseDpkgVerifyOutput(result.stdout) };
  const parsed = parseDpkgVerifyOutput(result.stdout);
  const stderrCount = resultLines(result.stderr).length;
  if (!result.succeeded && result.exitCode === 1 && parsed.valid && parsed.lineCount > 0 &&
      (parsed.missingCount + parsed.failedCheckCount) > 0) {
    return { result: "integrity_discrepancy", clean: false, ...parsed, stderrCount };
  }
  if (!result.succeeded && result.exitCode === 1 && parsed.valid && parsed.lineCount === 0) {
    return { result: "nonzero_exit_without_evidence", clean: false, ...parsed, stderrCount };
  }
  if (!result.succeeded) {
    const status = Number.isInteger(result.exitCode) ? "nonzero_exit" : "unknown";
    return { result: status, clean: false, ...parsed, stderrCount };
  }
  if (!parsed.valid) return { result: "unparsed_output", clean: false, ...parsed, stderrCount };
  if (parsed.lineCount > 0 && (parsed.missingCount + parsed.failedCheckCount) > 0) {
    return { result: "integrity_discrepancy", clean: false, ...parsed, stderrCount };
  }
  if (parsed.lineCount > 0 || stderrCount > 0) return { result: "indeterminate_output", clean: false, ...parsed, stderrCount };
  return { result: "clean", clean: true, ...parsed, stderrCount };
}

export function classifyDpkgAuditResult(result) {
  if (!result || typeof result !== "object") return { result: "unknown", clean: false, lineCount: 0 };
  if (result.failureKind === "timeout") return { result: "timeout", clean: false, lineCount: resultLines(result.stdout).length };
  if (result.failureKind === "execution_error") return { result: "execution_failure", clean: false, lineCount: resultLines(result.stdout).length };
  const lineCount = resultLines(result.stdout).length + resultLines(result.stderr).length;
  if (!result.succeeded) return {
    result: Number.isInteger(result.exitCode) ? "nonzero_exit" : "unknown",
    clean: false, lineCount
  };
  return lineCount === 0
    ? { result: "clean", clean: true, lineCount: 0 }
    : { result: "metadata_audit_findings", clean: false, lineCount };
}

export function classifyPackageQueryResult(result, record) {
  if (!result || typeof result !== "object") return "unknown";
  if (result.failureKind === "timeout") return "query_timeout";
  if (result.failureKind === "execution_error") return "query_execution_failure";
  if (!result.succeeded) return Number.isInteger(result.exitCode) ? "query_nonzero_exit" : "query_unknown";
  if (!record?.recordValid) return "package_metadata_unreadable";
  if (!record.installed) return "package_not_fully_installed";
  return "package_state_read";
}
