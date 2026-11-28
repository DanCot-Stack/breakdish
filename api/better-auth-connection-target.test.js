import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix as posixPath, win32 as windowsPath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import {
  combineBetterAuthTargetBoundaries,
  isValidBetterAuthConnectionTargetSummary,
  isValidBetterAuthTargetBoundarySummary,
  summarizeBetterAuthConnectionTarget,
  summarizeBetterAuthUrlTarget
} from "./better-auth-connection-target.mjs";

const rootCertificate = "-----BEGIN CERTIFICATE-----\nsynthetic-test-ca\n-----END CERTIFICATE-----\n";
export function findPowerShell7Executable({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const pathApi = platform === "win32" ? windowsPath : posixPath;
  const pathParts = String(env.PATH || "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  const candidates = [];
  if (platform === "win32" && env.USERPROFILE) {
    candidates.push(pathApi.join(env.USERPROFILE, ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "native", "powershell", "pwsh.exe"));
  }
  const executableNames = platform === "win32" ? ["pwsh.exe"] : ["pwsh"];
  for (const directory of pathParts) {
    for (const name of executableNames) candidates.push(pathApi.join(directory, name));
  }
  return candidates.find((candidate) => exists(candidate)) ?? null;
}
const harnessPowerShell = findPowerShell7Executable();
const expected = Object.freeze({
  host: "127.0.0.1",
  port: 54321,
  database: "breakdish_migration015_diag_test",
  role: "postgres",
  tlsMode: "verify-full",
  rootCertificate
});

function effective(overrides = {}) {
  return {
    host: "127.0.0.1",
    port: 54321,
    database: "breakdish_migration015_diag_test",
    user: "postgres",
    ssl: { ca: rootCertificate, rejectUnauthorized: true },
    globalTlsVerificationEnabled: true,
    password: undefined,
    passwordFileMatches: true,
    ...overrides
  };
}

function buildMigration015UrlWithPowerShell(executable, caPath, databaseName, bracedDatabaseVariable) {
  const variableExpression = bracedDatabaseVariable ? "${apiDatabaseName}" : "$apiDatabaseName";
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$serverCertificate = $env:BREAKDISH_TEST_CA_FILE",
    "$port = $env:BREAKDISH_TEST_PORT",
    "$apiDatabaseName = $env:BREAKDISH_TEST_DATABASE",
    "$caQuery = [System.Uri]::EscapeDataString($serverCertificate)",
    `$apiUrl = "postgresql://postgres@127.0.0.1:$port/${variableExpression}?sslmode=verify-full&sslrootcert=$caQuery"`,
    "[Console]::Out.Write($apiUrl)"
  ].join("; ");
  const result = spawnSync(executable, ["-NoLogo", "-NoProfile", "-Command", script], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      BREAKDISH_TEST_CA_FILE: caPath,
      BREAKDISH_TEST_PORT: String(expected.port),
      BREAKDISH_TEST_DATABASE: databaseName
    },
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 16 * 1024
  });
  if (result.error || result.status !== 0 || !result.stdout) {
    throw new Error("Synthetic PowerShell URL construction failed.");
  }
  return result.stdout;
}

test("effective Better Auth target matches the guarded disposable target with pinned TLS", () => {
  const result = summarizeBetterAuthConnectionTarget(effective(), expected);
  assert.deepEqual(result, {
    version: 1,
    status: "verified",
    verified: true,
    hostMatches: true,
    portMatches: true,
    databaseNameMatches: true,
    roleMatches: true,
    tlsVerifyFullMatches: true,
    trustedCertificateMatches: true,
    globalTlsVerificationEnabled: true,
    passwordlessMatches: true,
    passwordFileMatches: true
  });
  assert.equal(isValidBetterAuthConnectionTargetSummary(result), true);
});

test("effective target verification supports an explicitly expected restricted runtime role", () => {
  const runtimeRole = "breakdish_api_runtime_test";
  const runtimeExpected = { ...expected, role: runtimeRole };
  const result = summarizeBetterAuthConnectionTarget(effective({ user: runtimeRole }), runtimeExpected);
  assert.equal(result.verified, true);
  assert.equal(result.roleMatches, true);

  const mismatched = summarizeBetterAuthConnectionTarget(effective({ user: "postgres" }), runtimeExpected);
  assert.equal(mismatched.verified, false);
  assert.equal(mismatched.roleMatches, false);

  const unsafeExpected = summarizeBetterAuthConnectionTarget(effective({ user: runtimeRole }), {
    ...runtimeExpected,
    role: "role;SET ROLE postgres"
  });
  assert.equal(unsafeExpected.verified, false);
  assert.equal(unsafeExpected.roleMatches, null);

  const unapprovedExpected = summarizeBetterAuthConnectionTarget(effective({ user: "breakdish_other_role" }), {
    ...runtimeExpected,
    role: "breakdish_other_role"
  });
  assert.equal(unapprovedExpected.verified, false);
  assert.equal(unapprovedExpected.roleMatches, null);
});

test("installed node-postgres parser resolves the exact verify-full CA without connecting", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "breakdish-better-auth-target-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = join(directory, "synthetic-ca.pem");
  await writeFile(caPath, rootCertificate, { mode: 0o600 });
  const databaseUrl = `postgresql://postgres@127.0.0.1:${expected.port}/${expected.database}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}`;
  const client = new Client({ connectionString: databaseUrl });
  const connection = client.connectionParameters;
  const summary = summarizeBetterAuthConnectionTarget({
    ...connection,
    globalTlsVerificationEnabled: process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
    passwordFileMatches: true
  }, { ...expected, rootCertificate: await readFile(caPath, "utf8") });
  assert.equal(summary.verified, true);
  assert.notEqual(connection.ssl.rejectUnauthorized, false);
  assert.equal(connection.ssl.ca, rootCertificate);
  assert.equal(client._connecting, false);
  assert.equal(client._connected, false);
});

test("post-dotenv URL boundary distinguishes database, TLS, CA path, missing and mismatched CA material", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "breakdish-auth-url-boundary-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = join(directory, "expected-ca.pem");
  const otherCaPath = join(directory, "other-ca.pem");
  await writeFile(caPath, rootCertificate, { mode: 0o600 });
  await writeFile(otherCaPath, "-----BEGIN CERTIFICATE-----\nother-ca\n-----END CERTIFICATE-----\n", { mode: 0o600 });

  const expectedUrlTarget = { database: expected.database, tlsMode: "verify-full", caFile: caPath };
  const makeUrl = ({ database = expected.database, tlsMode = "verify-full", ca = caPath, includeTls = true, includeCa = true } = {}) => {
    const params = [];
    if (includeTls) params.push(`sslmode=${encodeURIComponent(tlsMode)}`);
    if (includeCa) params.push(`sslrootcert=${encodeURIComponent(ca)}`);
    return `postgresql://postgres@127.0.0.1:${expected.port}/${database}${params.length ? `?${params.join("&")}` : ""}`;
  };
  const summarize = (url, material = rootCertificate) => summarizeBetterAuthUrlTarget(url, expectedUrlTarget, material);

  const valid = summarize(makeUrl());
  assert.equal(valid.verified, true);
  assert.equal(valid.urlDatabasePathMatches, true);
  assert.equal(valid.urlTlsVerifyFullMatches, true);
  assert.equal(valid.urlCaPathMatches, true);
  assert.equal(valid.expectedCaMaterialPresent, true);
  assert.equal(valid.urlCaMaterialChecked, true);
  assert.equal(valid.urlCaMaterialPresent, true);
  assert.equal(valid.urlCaMaterialMatchesExpected, true);

  const wrongDatabase = summarize(makeUrl({ database: "breakdish_wrong_target" }));
  assert.equal(wrongDatabase.urlDatabasePathMatches, false);
  assert.equal(wrongDatabase.urlTlsVerifyFullMatches, true);

  for (const wrongTls of [makeUrl({ tlsMode: "require" }), makeUrl({ includeTls: false })]) {
    assert.equal(summarize(wrongTls).urlTlsVerifyFullMatches, false);
  }

  const wrongCaPath = summarize(makeUrl({ ca: otherCaPath }));
  assert.equal(wrongCaPath.urlCaPathMatches, false);
  assert.equal(wrongCaPath.urlCaMaterialChecked, false, "a non-matching path is never opened");
  const missingCaPath = summarize(makeUrl({ includeCa: false }));
  assert.equal(missingCaPath.urlCaPathMatches, false);
  assert.equal(missingCaPath.urlCaMaterialChecked, false);

  const missingExpectedMaterial = summarize(makeUrl(), null);
  assert.equal(missingExpectedMaterial.expectedCaMaterialPresent, false);
  assert.equal(missingExpectedMaterial.urlCaMaterialPresent, true);
  assert.equal(missingExpectedMaterial.urlCaMaterialMatchesExpected, false);
  const mismatchedMaterial = summarize(makeUrl(), "synthetic expected certificate differs");
  assert.equal(mismatchedMaterial.urlCaMaterialPresent, true);
  assert.equal(mismatchedMaterial.urlCaMaterialMatchesExpected, false);

  const json = JSON.stringify({ valid, wrongDatabase, wrongCaPath, missingCaPath, mismatchedMaterial });
  for (const sensitive of [makeUrl(), caPath, otherCaPath, rootCertificate, "synthetic expected certificate differs"]) {
    assert.equal(json.includes(sensitive), false, "URL-boundary diagnostics contain booleans only");
  }
});

test("valid URL inputs and post-parse differences are reported as separate verification stages", () => {
  const urlTarget = {
    status: "verified", verified: true,
    urlDatabasePathMatches: true, urlTlsVerifyFullMatches: true, urlCaPathMatches: true,
    expectedCaMaterialPresent: true, urlCaMaterialChecked: true,
    urlCaMaterialPresent: true, urlCaMaterialMatchesExpected: true
  };
  const postParseMismatch = summarizeBetterAuthConnectionTarget(effective({ database: "different_after_parse" }), expected);
  const result = combineBetterAuthTargetBoundaries(urlTarget, postParseMismatch, true);
  assert.equal(result.urlTargetVerified, true);
  assert.equal(result.nodePostgresParsed, true);
  assert.equal(result.urlDatabasePathMatches, true);
  assert.equal(result.databaseNameMatches, false);
  assert.equal(result.verified, false);
  assert.equal(isValidBetterAuthTargetBoundarySummary(result), true);

  const parserFailure = combineBetterAuthTargetBoundaries(urlTarget, null, false);
  assert.equal(parserFailure.urlTargetVerified, true);
  assert.equal(parserFailure.nodePostgresParsed, false);
  assert.equal(parserFailure.status, "mismatch");
  assert.equal(isValidBetterAuthTargetBoundarySummary(parserFailure), true);

  const impossibleStage = { ...parserFailure, nodePostgresParsed: true,
    hostMatches: true, portMatches: true, databaseNameMatches: true, roleMatches: true,
    tlsVerifyFullMatches: true, trustedCertificateMatches: true,
    globalTlsVerificationEnabled: true, passwordlessMatches: true, passwordFileMatches: true };
  assert.equal(isValidBetterAuthTargetBoundarySummary(impossibleStage), false,
    "post-parse results cannot be accepted after a failed pre-parse URL boundary");
});

test("PowerShell 7 discovery uses the installed PATH runtime on Linux and never selects Windows PowerShell 5.1", () => {
  const linuxPath = findPowerShell7Executable({
    platform: "linux",
    env: { PATH: "/usr/local/bin:/opt/microsoft/powershell/7" },
    exists: (candidate) => candidate === "/opt/microsoft/powershell/7/pwsh"
  });
  assert.equal(linuxPath, "/opt/microsoft/powershell/7/pwsh");

  const missingLinuxPath = findPowerShell7Executable({ platform: "linux", env: { PATH: "/usr/bin" }, exists: () => false });
  assert.equal(missingLinuxPath, null);

  const windowsPath = findPowerShell7Executable({
    platform: "win32",
    env: { USERPROFILE: "C:\\Users\\synthetic", PATH: "C:\\Program Files\\PowerShell\\7" },
    exists: (candidate) => candidate.endsWith("\\pwsh.exe") && candidate.includes("PowerShell\\7")
  });
  assert.equal(windowsPath, "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
});

test("PowerShell ProcessStartInfo inherits the verified synthetic target through Node and Better Auth config loading", async (t) => {
  assert.ok(harnessPowerShell, "PowerShell 7 must be available on the test runner PATH or in the verified Windows runtime cache.");
  const directory = await mkdtemp(join(tmpdir(), "breakdish-auth-config-target-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caDirectory = join(directory, "synthetic CA path with spaces");
  await mkdir(caDirectory);
  const caPath = join(caDirectory, "server.crt");
  const passFile = join(directory, "empty.pgpass");
  const authCliEntry = realpathSync(fileURLToPath(new URL("./node_modules/auth/dist/index.mjs", import.meta.url)));
  const cliRequire = createRequire(authCliEntry);
  const c12ModuleUrl = pathToFileURL(cliRequire.resolve("c12")).href;
  const authConfigPath = fileURLToPath(new URL("./auth.js", import.meta.url));
  await writeFile(caPath, rootCertificate, { mode: 0o600 });
  await writeFile(passFile, "", { mode: 0o600 });

  // Reproduce the harness's actual Windows Uri.EscapeDataString + interpolated URL expression.
  // The old unbraced database variable swallows the adjacent '?sslmode' suffix in PowerShell.
  const windowsPowerShell51 = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const builders = [harnessPowerShell, ...(existsSync(windowsPowerShell51) ? [windowsPowerShell51] : [])];
  let databaseUrl;
  for (const builder of builders) {
    const oldUrl = buildMigration015UrlWithPowerShell(builder, caPath, expected.database, false);
    const oldBoundary = summarizeBetterAuthUrlTarget(oldUrl,
      { database: expected.database, tlsMode: expected.tlsMode, caFile: caPath }, rootCertificate);
    assert.equal(oldBoundary.urlDatabasePathMatches, false, "the original Windows interpolation drops the database path");
    assert.equal(oldBoundary.urlTlsVerifyFullMatches, false, "the original Windows interpolation drops the TLS query");
    assert.equal(oldBoundary.urlCaPathMatches, false, "the original Windows interpolation drops the CA query");

    const correctedUrl = buildMigration015UrlWithPowerShell(builder, caPath, expected.database, true);
    const correctedBoundary = summarizeBetterAuthUrlTarget(correctedUrl,
      { database: expected.database, tlsMode: expected.tlsMode, caFile: caPath }, rootCertificate);
    assert.equal(correctedBoundary.verified, true, "the braced Windows interpolation preserves all trusted URL settings");
    if (!databaseUrl) databaseUrl = correctedUrl;
    else assert.equal(correctedUrl, databaseUrl, "Windows PowerShell versions build the same URL");
  }

  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    DATABASE_URL: databaseUrl,
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: join(directory, "absent.env"),
    NODE_EXTRA_CA_CERTS: caPath,
    BETTER_AUTH_URL: "http://localhost:3001",
    BETTER_AUTH_SECRET: "synthetic-only-auth-secret-with-more-than-32-characters",
    ALLOWED_ORIGINS: "http://localhost:5500",
    BREAKDISH_MIGRATION015_TARGET_PREFLIGHT: "1",
    BREAKDISH_EXPECTED_DB_HOST: expected.host,
    BREAKDISH_EXPECTED_DB_PORT: String(expected.port),
    BREAKDISH_EXPECTED_DB_NAME: expected.database,
    BREAKDISH_EXPECTED_DB_ROLE: expected.role,
    BREAKDISH_EXPECTED_DB_TLS_MODE: expected.tlsMode,
    BREAKDISH_EXPECTED_DB_CA_FILE: caPath,
    BREAKDISH_EXPECTED_PGPASSFILE: passFile,
    PGPASSFILE: passFile,
    BREAKDISH_AUTH_CONFIG_MODULE: pathToFileURL(authConfigPath).href,
    BREAKDISH_C12_MODULE: c12ModuleUrl,
    BREAKDISH_AUTH_CONFIG_PATH: authConfigPath
  };
  env.PGSSLNEGOTIATION = "direct";
  for (const name of [
    "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSERVICE",
    "PGSERVICEFILE", "PGSSLMODE", "PGREQUIRESSL", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY",
    "PGSSLCRL", "PGSSLCRLDIR", "PGCONNECT_TIMEOUT", "PGTARGETSESSIONATTRS", "PGOPTIONS",
    "PGAPPNAME", "PGCHANNELBINDING", "PGGSSENCMODE", "PGKRBSRVNAME", "PGGSSLIB",
    "PGCLIENTENCODING", "PGDATESTYLE", "PGTZ", "PGGEQO", "PGDATA", "PGSSLNEGOTIATION",
    "NODE_TLS_REJECT_UNAUTHORIZED"
  ]) delete env[name];
  assert.equal(env.PGSSLNEGOTIATION, undefined, "the synthetic child excludes inherited node-postgres negotiation overrides");

  const nodeLoaderScript = "const { loadConfig } = await import(process.env.BREAKDISH_C12_MODULE); " +
    "let authModule; " +
    "const loaded = await loadConfig({ configFile: process.env.BREAKDISH_AUTH_CONFIG_PATH, " +
    "cwd: process.cwd(), dotenv: { fileName: ['.env', '.env.local'] }, jitiOptions: {}, " +
    "resolveModule: (mod) => { authModule = mod; return mod?.auth ?? mod?.default?.auth ?? mod?.default ?? mod; } }); " +
    "if (!loaded?.config || !authModule?.closeAuthDatabase || authModule.database.totalCount !== 0) process.exit(2); " +
    "await authModule.closeAuthDatabase();";
  env.BREAKDISH_TEST_NODE = process.execPath;
  env.BREAKDISH_TEST_NODE_LOADER_SCRIPT = nodeLoaderScript;
  const processStartContract = [
    "$ErrorActionPreference = 'Stop'",
    "$info = [System.Diagnostics.ProcessStartInfo]::new()",
    "$info.FileName = $env:BREAKDISH_TEST_NODE",
    "$info.WorkingDirectory = (Get-Location).Path",
    "$info.UseShellExecute = $false",
    "$info.CreateNoWindow = $true",
    "$info.RedirectStandardOutput = $true",
    "$info.RedirectStandardError = $true",
    "foreach ($arg in @('--input-type=module', '-e', $env:BREAKDISH_TEST_NODE_LOADER_SCRIPT)) { [void]$info.ArgumentList.Add($arg) }",
    "$process = [System.Diagnostics.Process]::new()",
    "$process.StartInfo = $info",
    "if (-not $process.Start()) { exit 2 }",
    "$stdout = $process.StandardOutput.ReadToEndAsync()",
    "$stderr = $process.StandardError.ReadToEndAsync()",
    "if (-not $process.WaitForExit(15000)) { [Console]::Error.WriteLine('synthetic-child-timeout'); exit 124 }",
    "if (-not [System.Threading.Tasks.Task]::WhenAll($stdout, $stderr).Wait(5000)) { [Console]::Error.WriteLine('synthetic-child-stream-timeout'); exit 125 }",
    "[Console]::Out.Write($stdout.GetAwaiter().GetResult())",
    "[Console]::Error.Write($stderr.GetAwaiter().GetResult())",
    "exit $process.ExitCode"
  ].join("; ");
  const child = spawnSync(harnessPowerShell, ["-NoLogo", "-NoProfile", "-Command", processStartContract], {
    cwd: directory, env, encoding: "utf8", timeout: 25000, maxBuffer: 256 * 1024
  });

  assert.equal(child.error, undefined, "synthetic auth configuration child completed within the bound");
  assert.equal(child.status, 0, "auth.js loaded the synthetic configuration without connecting to PostgreSQL");
  const prefix = "BREAKDISH_BETTER_AUTH_TARGET ";
  const markerLines = child.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
  assert.equal(markerLines.length, 1, "auth.js emitted one sanitized effective-target result");
  const summary = JSON.parse(markerLines[0].slice(prefix.length));
  assert.equal(summary.status, "verified");
  assert.equal(summary.verified, true);
  for (const field of [
    "hostMatches", "portMatches", "databaseNameMatches", "roleMatches", "tlsVerifyFullMatches",
    "trustedCertificateMatches", "globalTlsVerificationEnabled", "passwordlessMatches", "passwordFileMatches"
  ]) assert.equal(summary[field], true, field);
  for (const sensitive of [databaseUrl, caPath, rootCertificate, env.BETTER_AUTH_SECRET]) {
    assert.equal(child.stdout.includes(sensitive), false, "stdout does not expose synthetic connection or secret material");
    assert.equal(child.stderr.includes(sensitive), false, "stderr does not expose synthetic connection or secret material");
  }
  assert.equal(summary.version, 2);
  assert.equal(summary.urlTargetVerified, true);
  assert.equal(summary.nodePostgresParsed, true);
  for (const field of [
    "urlDatabasePathMatches", "urlTlsVerifyFullMatches", "urlCaPathMatches",
    "expectedCaMaterialPresent", "urlCaMaterialChecked", "urlCaMaterialPresent", "urlCaMaterialMatchesExpected"
  ]) assert.equal(summary[field], true, field);
});

test("c12 dotenv changes are identified at the pre-node-postgres URL boundary", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "breakdish-auth-dotenv-boundary-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = join(directory, "synthetic-ca.pem");
  const passFile = join(directory, "empty.pgpass");
  const authCliEntry = realpathSync(fileURLToPath(new URL("./node_modules/auth/dist/index.mjs", import.meta.url)));
  const cliRequire = createRequire(authCliEntry);
  const c12ModuleUrl = pathToFileURL(cliRequire.resolve("c12")).href;
  const authConfigPath = fileURLToPath(new URL("./auth.js", import.meta.url));
  const expectedUrl = `postgresql://postgres@127.0.0.1:${expected.port}/${expected.database}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}`;
  const dotenvUrl = `postgresql://postgres@127.0.0.1:${expected.port}/wrong_dotenv_database?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}`;
  await writeFile(caPath, rootCertificate, { mode: 0o600 });
  await writeFile(passFile, "", { mode: 0o600 });
  await writeFile(join(directory, ".env"), `DATABASE_URL=${JSON.stringify(dotenvUrl)}\n`, { mode: 0o600 });

  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: join(directory, "absent.env"),
    BETTER_AUTH_URL: "http://localhost:3001",
    BETTER_AUTH_SECRET: "synthetic-only-auth-secret-with-more-than-32-characters",
    ALLOWED_ORIGINS: "http://localhost:5500",
    BREAKDISH_MIGRATION015_TARGET_PREFLIGHT: "1",
    BREAKDISH_EXPECTED_DB_HOST: expected.host,
    BREAKDISH_EXPECTED_DB_PORT: String(expected.port),
    BREAKDISH_EXPECTED_DB_NAME: expected.database,
    BREAKDISH_EXPECTED_DB_ROLE: expected.role,
    BREAKDISH_EXPECTED_DB_TLS_MODE: expected.tlsMode,
    BREAKDISH_EXPECTED_DB_CA_FILE: caPath,
    BREAKDISH_EXPECTED_PGPASSFILE: passFile,
    PGPASSFILE: passFile,
    BREAKDISH_C12_MODULE: c12ModuleUrl,
    BREAKDISH_AUTH_CONFIG_PATH: authConfigPath
  };
  for (const name of [
    "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSERVICE", "PGSERVICEFILE",
    "PGSSLMODE", "PGSSLROOTCERT", "PGSSLNEGOTIATION", "NODE_TLS_REJECT_UNAUTHORIZED"
  ]) delete env[name];

  const script = "const { loadConfig } = await import(process.env.BREAKDISH_C12_MODULE); " +
    "try { await loadConfig({ configFile: process.env.BREAKDISH_AUTH_CONFIG_PATH, cwd: process.cwd(), " +
    "dotenv: { fileName: ['.env', '.env.local'] }, jitiOptions: {}, " +
    "resolveModule: (mod) => mod?.auth ?? mod?.default?.auth ?? mod?.default ?? mod }); } catch {}";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: directory, env, encoding: "utf8", timeout: 15000, maxBuffer: 256 * 1024
  });
  assert.equal(child.error, undefined, "dotenv-boundary child completed within its bound");
  const prefix = "BREAKDISH_BETTER_AUTH_TARGET ";
  const markerLines = child.stdout.split(/\r?\n/).filter((line) => line.startsWith(prefix));
  assert.equal(markerLines.length, 1);
  const summary = JSON.parse(markerLines[0].slice(prefix.length));
  assert.equal(summary.urlDatabasePathMatches, false);
  assert.equal(summary.urlTlsVerifyFullMatches, true);
  assert.equal(summary.urlCaPathMatches, true);
  assert.equal(summary.urlTargetVerified, false);
  assert.equal(summary.nodePostgresParsed, false, "failed URL verification stops before pg.Client parsing");
  assert.equal(summary.databaseNameMatches, null);
  for (const sensitive of [dotenvUrl, expectedUrl, caPath, rootCertificate, env.BETTER_AUTH_SECRET]) {
    assert.equal(child.stdout.includes(sensitive), false);
    assert.equal(child.stderr.includes(sensitive), false);
  }
});

test("normal auth configuration keeps the diagnostic inactive without the explicit opt-in", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "breakdish-auth-normal-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authConfigPath = fileURLToPath(new URL("./auth.js", import.meta.url));
  const databaseUrl = `postgresql://postgres@127.0.0.1:${expected.port}/${expected.database}`;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    DATABASE_URL: databaseUrl,
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: join(directory, "absent.env"),
    BETTER_AUTH_URL: "http://localhost:3001",
    BETTER_AUTH_SECRET: "synthetic-only-auth-secret-with-more-than-32-characters",
    ALLOWED_ORIGINS: "http://localhost:5500"
  };
  const script = "const { pathToFileURL } = await import('node:url'); " +
    "const auth = await import(pathToFileURL(process.argv[1]).href); " +
    "if (!auth.database || auth.database.totalCount !== 0) process.exit(2); " +
    "await auth.closeAuthDatabase();";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, authConfigPath], {
    cwd: directory, env, encoding: "utf8", timeout: 15000, maxBuffer: 256 * 1024
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, "auth config creates an idle Pool without connecting when diagnostics are off");
  assert.equal((child.stdout || "").includes("BREAKDISH_BETTER_AUTH_TARGET"), false);
  assert.equal((child.stderr || "").includes(databaseUrl), false);
  assert.equal((child.stdout || "").includes(databaseUrl), false);
});

test("host, port, database, role, TLS and credential-source mismatches fail closed", () => {
  const cases = [
    [{ host: "localhost" }, "hostMatches"],
    [{ port: 54322 }, "portMatches"],
    [{ database: "other_database" }, "databaseNameMatches"],
    [{ user: "other_role" }, "roleMatches"],
    [{ ssl: false }, "tlsVerifyFullMatches"],
    [{ ssl: { ca: "another CA", rejectUnauthorized: true } }, "trustedCertificateMatches"],
    [{ globalTlsVerificationEnabled: false }, "globalTlsVerificationEnabled"],
    [{ ssl: { ca: rootCertificate, rejectUnauthorized: false } }, "tlsVerifyFullMatches"],
    [{ password: "secret" }, "passwordlessMatches"],
    [{ passwordFileMatches: false }, "passwordFileMatches"]
  ];
  for (const [overrides, failedField] of cases) {
    const result = summarizeBetterAuthConnectionTarget(effective(overrides), expected);
    assert.equal(result.status, "mismatch", failedField);
    assert.equal(result.verified, false, failedField);
    assert.equal(result[failedField], false, failedField);
  }
});

test("missing or malformed connection settings report unknown without assuming success", () => {
  const missing = summarizeBetterAuthConnectionTarget({}, expected);
  assert.equal(missing.status, "mismatch");
  assert.equal(missing.verified, false);
  assert.equal(missing.tlsVerifyFullMatches, false);
  assert.equal(missing.trustedCertificateMatches, false);
  assert.equal(missing.passwordFileMatches, null);

  const malformedExpected = summarizeBetterAuthConnectionTarget(effective(), {
    ...expected,
    host: "database.example.invalid"
  });
  assert.equal(malformedExpected.status, "unknown");
  assert.equal(malformedExpected.verified, false);
});

test("sanitized target results contain no connection values, certificate text or secrets", () => {
  const secretBearingEffective = effective({
    host: "private-host.invalid",
    database: "private_database",
    password: "do-not-report-password",
    connectionString: "postgresql://user:secret@private-host.invalid/private_database"
  });
  const result = summarizeBetterAuthConnectionTarget(secretBearingEffective, expected);
  const json = JSON.stringify(result);
  for (const forbidden of ["private-host", "private_database", "do-not-report-password", "postgresql://", "connectionString", "BEGIN CERTIFICATE", "synthetic-test-ca"]) {
    assert.equal(json.includes(forbidden), false, forbidden);
  }
  assert.deepEqual(Object.keys(result).sort(), [
    "databaseNameMatches", "globalTlsVerificationEnabled", "hostMatches", "passwordFileMatches", "passwordlessMatches", "portMatches", "roleMatches", "status", "tlsVerifyFullMatches", "trustedCertificateMatches", "verified", "version"
  ].sort());
});

test("malformed or expanded marker summaries are rejected before propagation", () => {
  assert.equal(isValidBetterAuthConnectionTargetSummary(null), false);
  assert.equal(isValidBetterAuthConnectionTargetSummary({ ...summarizeBetterAuthConnectionTarget(effective(), expected), database: expected.database }), false);
  assert.equal(isValidBetterAuthConnectionTargetSummary({ ...summarizeBetterAuthConnectionTarget(effective(), expected), verified: false }), false);
});
