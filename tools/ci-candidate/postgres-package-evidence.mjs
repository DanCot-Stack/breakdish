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
  if (separator < 0 || lines[0].indexOf("|", separator + 1) >= 0) {
    return { recordValid: false, status: null, installed: false, version: null };
  }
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
  // PGDG snapshot package versions omit the Ubuntu suite. Host and common-package
  // evidence must therefore independently establish Noble before acceptance.
  const pgdgSnapshot = version.match(/^(\d+)\.(\d+)-1~(\d{8})\.(\d{4})\.g[a-f0-9]{11}\.pgdg\+\d+$/u);
  if (pgdgSnapshot) return { recognized: true, distribution: "pgdg-snapshot", major: Number(pgdgSnapshot[1]), minor: Number(pgdgSnapshot[2]), version };
  return { recognized: false, distribution: null, major: null, minor: null, version: safeVersion.test(version) ? version : null };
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

export function parsePostgresCommonPackageVersion(version) {
  if (typeof version !== "string") return { recognized: false, distribution: null, version: null };
  if (/^\d+build\d+(?:\.\d+)*$/u.test(version)) return { recognized: true, distribution: "ubuntu-noble", version };
  if (/^\d+\.pgdg24\.04\+\d+$/u.test(version)) return { recognized: true, distribution: "pgdg-noble", version };
  return { recognized: false, distribution: null, version: safeVersion.test(version) ? version : null };
}

export function parsePostgresBinaryVersion(output, binaryName, packageVersion) {
  const invalid = { valid: false, major: null, minor: null, packageVersion: null, distribution: null };
  if (typeof output !== "string" || typeof binaryName !== "string") return invalid;
  const escapedName = binaryName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = output.trim().match(new RegExp(`^${escapedName} \\(PostgreSQL\\) (\\d+)\\.(\\d+) \\(Ubuntu ([a-z0-9.+:~_-]{1,80})\\)$`, "iu"));
  const binaryPackage = parsePostgresPackageVersion(match?.[3]);
  const expectedPackage = parsePostgresPackageVersion(packageVersion);
  if (!match || !binaryPackage.recognized || !expectedPackage.recognized || match[3] !== packageVersion ||
      binaryPackage.major !== Number(match[1]) || binaryPackage.minor !== Number(match[2]) ||
      expectedPackage.major !== binaryPackage.major || expectedPackage.minor !== binaryPackage.minor ||
      expectedPackage.version !== binaryPackage.version || expectedPackage.distribution !== binaryPackage.distribution) return invalid;
  return { valid: true, major: binaryPackage.major, minor: binaryPackage.minor, packageVersion: binaryPackage.version, distribution: binaryPackage.distribution };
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
  const buildDistribution = serverVersion.distribution === "pgdg-snapshot" ? "pgdg-noble" : serverVersion.distribution;
  const serverBinary = parsePostgresBinaryVersion(serverOutput, "postgres", serverPackage.version);
  const clientBinary = parsePostgresBinaryVersion(clientOutput, "psql", clientPackage.version);
  if (!serverPackage.recordValid || !clientPackage.recordValid || !serverPackage.installed || !clientPackage.installed ||
      !commonPackage.recordValid || !commonPackage.installed || !host.valid ||
      !serverVersion.recognized || !clientVersion.recognized || serverVersion.major !== 16 || clientVersion.major !== 16 ||
      serverVersion.version !== clientVersion.version || serverVersion.distribution !== clientVersion.distribution ||
      commonVersion.distribution !== buildDistribution ||
      !serverBinary.valid || !clientBinary.valid || serverBinary.packageVersion !== clientBinary.packageVersion) return null;
  return { major: 16, minor: serverVersion.minor,
    distribution: serverVersion.distribution === "pgdg-snapshot" ? "pgdg-noble-snapshot" : serverVersion.distribution,
    packageVersion: serverVersion.version };
}
