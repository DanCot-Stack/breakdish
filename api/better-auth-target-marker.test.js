import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitBetterAuthConnectionTargetMarkerOnce } from "./better-auth-target-marker.mjs";

const apiDirectory = dirname(fileURLToPath(import.meta.url));
const markerState = Symbol.for("breakdish.better-auth.connection-target-marker-emitted.v2");
const markerPrefix = "BREAKDISH_BETTER_AUTH_TARGET ";

function validTarget(status = "verified") {
  const matches = status === "verified";
  return {
    version: 2,
    status,
    verified: matches,
    urlTargetVerified: true,
    nodePostgresParsed: true,
    urlDatabasePathMatches: true,
    urlTlsVerifyFullMatches: true,
    urlCaPathMatches: true,
    expectedCaMaterialPresent: true,
    urlCaMaterialChecked: true,
    urlCaMaterialPresent: true,
    urlCaMaterialMatchesExpected: true,
    hostMatches: matches,
    portMatches: matches,
    databaseNameMatches: matches,
    roleMatches: matches,
    tlsVerifyFullMatches: matches,
    trustedCertificateMatches: matches,
    globalTlsVerificationEnabled: matches,
    passwordlessMatches: matches,
    passwordFileMatches: matches
  };
}

function resetMarkerState() {
  Reflect.deleteProperty(globalThis, markerState);
}

async function resolveBetterAuthCli() {
  const apiPackage = JSON.parse(await readFile(join(apiDirectory, "package.json"), "utf8"));
  const pnpmDirectory = join(apiDirectory, "node_modules", ".pnpm");
  const packageDirectories = await readdir(pnpmDirectory);
  const packageDirectory = packageDirectories.find((entry) => entry.startsWith(`auth@${apiPackage.devDependencies.auth}_`));
  assert.ok(packageDirectory, "the declared local Better Auth CLI dependency is installed");
  const packageRoot = join(pnpmDirectory, packageDirectory, "node_modules", "auth");
  const cliPackage = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.equal(cliPackage.bin.auth, "./dist/index.mjs");
  return join(packageRoot, cliPackage.bin.auth);
}

async function runSyntheticConfigFailure(cliPath, configSource) {
  const directory = await mkdtemp(join(tmpdir(), "breakdish-auth-marker-"));
  try {
    const configPath = join(directory, "synthetic-auth.mjs");
    await writeFile(configPath, configSource, { encoding: "utf8", mode: 0o600 });
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: directory,
      TMP: directory,
      HOME: directory,
      USERPROFILE: directory,
      NODE_ENV: "test",
      NO_COLOR: "1"
    };
    const child = spawnSync(process.execPath, [cliPath, "migrate", "--config", configPath, "--yes"], {
      cwd: directory,
      env,
      encoding: "utf8",
      timeout: 45000,
      windowsHide: true
    });
    assert.equal(child.error, undefined, "the synthetic CLI process completed within its bound");
    return { status: child.status, stdout: child.stdout || "", stderr: child.stderr || "" };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("target marker emitter writes one validated sanitized stdout line per process", () => {
  resetMarkerState();
  const lines = [];
  const originalLog = console.log;
  console.log = (...values) => lines.push(values.join(" "));
  try {
    assert.equal(emitBetterAuthConnectionTargetMarkerOnce(validTarget()), true);
    assert.equal(emitBetterAuthConnectionTargetMarkerOnce(validTarget()), false);
  } finally {
    console.log = originalLog;
    resetMarkerState();
  }
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(markerPrefix));
  assert.throws(() => emitBetterAuthConnectionTargetMarkerOnce({ ...validTarget(), host: "private-host" }),
    /marker is invalid/);
});

test("Better Auth config-loader retry keeps one mismatch marker and exits before database setup", async (t) => {
  const cliPath = await resolveBetterAuthCli();
  const markerModuleUrl = pathToFileURL(join(apiDirectory, "better-auth-target-marker.mjs")).href;
  const unguardedSource = [
    `console.log(${JSON.stringify(markerPrefix + JSON.stringify(validTarget("mismatch")))});`,
    `throw new Error("synthetic target guard rejection");`
  ].join("\n");
  const unguardedResult = await runSyntheticConfigFailure(cliPath, unguardedSource);
  assert.equal(unguardedResult.status, 1);
  assert.equal(unguardedResult.stdout.split(/\r?\n/).filter((line) => line.startsWith(markerPrefix)).length, 3,
    "the installed CLI and its native-import/Jiti fallback paths re-evaluate an unguarded marker producer");

  const source = [
    `import { emitBetterAuthConnectionTargetMarkerOnce } from ${JSON.stringify(markerModuleUrl)};`,
    `emitBetterAuthConnectionTargetMarkerOnce(${JSON.stringify(validTarget("mismatch"))});`,
    `throw new Error("synthetic target guard rejection");`
  ].join("\n");
  const result = await runSyntheticConfigFailure(cliPath, source);
  t.diagnostic("Uses a synthetic config that throws before the CLI can create an adapter or connect to a database.");

  assert.equal(result.status, 1, "Better Auth CLI preserves a failed config/target guard as a nonzero exit");
  const markers = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(markerPrefix));
  assert.equal(markers.length, 1, "native-import failure followed by jiti retry emits exactly one sanitized marker");
  assert.equal(result.stderr.includes(markerPrefix), false, "the marker is emitted on stdout only");
  assert.equal(result.stdout.includes("private-host"), false);
  assert.equal(result.stderr.includes("postgresql://"), false);
});

test("a config guard that fails before verification produces no marker and remains a CLI failure", async () => {
  const cliPath = await resolveBetterAuthCli();
  const result = await runSyntheticConfigFailure(cliPath, `throw new Error("synthetic pre-verification guard");`);
  assert.equal(result.status, 1);
  assert.equal(result.stdout.split(/\r?\n/).filter((line) => line.startsWith(markerPrefix)).length, 0);
  assert.equal(result.stderr.includes(markerPrefix), false);
});
