import { readdir, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sourceDirectories = [".", "api", "tools/ci-candidate"];
const integrationTestFile = /(?:^|[-.])integration\.test\.(?:js|mjs)$/u;
const testFile = /\.test\.(?:js|mjs)$/u;
const inheritedEnvironmentKeys = [
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "RUNNER_TEMP", "RUNNER_OS",
  "CI", "GITHUB_ACTIONS", "SystemRoot", "WINDIR", "PATHEXT", "ComSpec"
];

export const requiredSourceTestFiles = Object.freeze([
  "account-journey.test.mjs",
  "api/auth-factory.test.js",
  "api/event-match-identity-policy.test.mjs",
  "api/event-progression-correction.test.js",
  "api/match-store.test.js",
  "api/migrations.test.js",
  "api/profile-store.test.js",
  "api/server.test.js",
  "api/shadow-flyer-policy.test.mjs",
  "api/standings-store.test.js",
  "api/statistics-store.test.js",
  "api/tournament-store.test.js",
  "competition-engine.test.mjs",
  "event-persisted-draws.test.mjs",
  "event-public-draws.test.mjs",
  "practice-match-journey.test.mjs",
  "singles-match-journey.test.mjs",
  "tools/ci-candidate/ci-candidate.test.mjs"
]);

export function createSourceTestEnvironment(environment = process.env) {
  const selected = Object.fromEntries(inheritedEnvironmentKeys
    .filter((key) => typeof environment[key] === "string" && environment[key].length > 0)
    .map((key) => [key, environment[key]]));
  return { ...selected, CI: "true", NODE_ENV: "test" };
}

async function discoverDatabaseFreeTestFiles(root) {
  const files = [];
  for (const directory of sourceDirectories) {
    const absoluteDirectory = path.join(root, directory);
    for (const entry of await readdir(absoluteDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !testFile.test(entry.name) || integrationTestFile.test(entry.name)) continue;
      files.push(path.relative(root, path.join(absoluteDirectory, entry.name)).replaceAll("\\", "/"));
    }
  }
  return files.sort();
}

export async function readSourceTestManifest(root = repoRoot) {
  const manifestPath = path.join(root, "tools", "ci-candidate", "source-test-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest?.version !== 1 || !Array.isArray(manifest.tests) || manifest.tests.length === 0) {
    throw new Error("The explicit source-test manifest is invalid or empty.");
  }
  const names = manifest.tests;
  if (names.some((name) => typeof name !== "string") || new Set(names).size !== names.length) {
    throw new Error("The explicit source-test manifest contains invalid or duplicate entries.");
  }
  if (names.some((name) => path.posix.isAbsolute(name) || name.includes("\\") ||
      name.split("/").some((segment) => segment === ".." || segment === ".") ||
      !testFile.test(name) || integrationTestFile.test(name) ||
      !sourceDirectories.some((directory) => directory === "."
        ? !name.includes("/") : name.startsWith(`${directory}/`)))) {
    throw new Error("The explicit source-test manifest contains an out-of-scope or integration test path.");
  }
  if (JSON.stringify(names) !== JSON.stringify([...names].sort())) {
    throw new Error("The explicit source-test manifest must remain lexically ordered.");
  }
  for (const required of requiredSourceTestFiles) {
    if (!names.includes(required)) throw new Error(`A required source regression test is absent: ${required}`);
  }
  const discovered = await discoverDatabaseFreeTestFiles(root);
  if (JSON.stringify(names) !== JSON.stringify(discovered)) {
    throw new Error("Source-test inventory changed; review and update the explicit manifest before running CI.");
  }
  return manifest;
}

export async function listSourceTestFiles(root = repoRoot) {
  const manifest = await readSourceTestManifest(root);
  return [...manifest.tests];
}

export function parseTapSummary(output) {
  const keys = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
  const summary = {};
  for (const key of keys) {
    const matches = [...String(output).matchAll(new RegExp(`^# ${key} (\\d+)$`, "gmu"))];
    if (matches.length !== 1) return null;
    summary[key] = Number(matches[0][1]);
  }
  return summary;
}

export function isAcceptedSourceSummary(exitCode, summary) {
  return exitCode === 0 && summary !== null && summary.tests === summary.pass + summary.fail + summary.cancelled + summary.skipped + summary.todo &&
    summary.fail === 0 && summary.cancelled === 0 &&
    summary.skipped === 3 && summary.todo === 0;
}

function retainTail(current, chunk, maximum = 32768) {
  return `${current}${chunk}`.slice(-maximum);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let files;
  try {
    files = await listSourceTestFiles();
  } catch (error) {
    process.stderr.write(`Source manifest rejected: ${error.message}\n`);
    process.exitCode = 1;
  }
  if (files) {
    const child = spawn(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=tap", ...files], {
      cwd: repoRoot,
      env: createSourceTestEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    let stdoutTail = "";
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      stdoutTail = retainTail(stdoutTail, chunk.toString());
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    const exitCode = await new Promise((resolve) => {
      child.once("error", (error) => {
        process.stderr.write(`Source test process failed to start: ${error.message}\n`);
        resolve(1);
      });
      child.once("close", (code, signal) => resolve(signal ? 1 : code ?? 1));
    });
    const summary = parseTapSummary(stdoutTail);
    if (summary) process.stdout.write(`\nSOURCE_TEST_SUMMARY ${JSON.stringify(summary)}\n`);
    else process.stderr.write("Source test summary missing or malformed; treating run as failed.\n");
    process.exitCode = isAcceptedSourceSummary(exitCode, summary) ? 0 : 1;
  }
}
