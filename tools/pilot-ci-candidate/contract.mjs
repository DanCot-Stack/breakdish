import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const pathSetDigest = "a5ba715929ec63eebca769b561bc8b91e2e7c7d430bb4485f92d71b057ec434a";
const manifestPath = "tools/pilot-ci-candidate/linux-inputs.json";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = /^[0-9a-f]{64}$/u;
export const files = Object.freeze([
  "coordinated-db-01-04.integration.test.mjs",
  "event-engine-migrations-001-025.integration.test.js",
  "guest-opponents-migration-019.integration.test.js"
]);
export const titles = Object.freeze([
  "guarded coordinated DB-01–04 candidate schemas apply transactionally on the exact 001–025 disposable target",
  "guarded Migrations 001–025: event owners, saved fixtures, Main/Plate results and shared table queue",
  "guarded Migrations 001–025: venue audit and persisted guest Casual Singles/Practice regression workflow"
]);

function requireProof(value, stage) {
  if (!value) throw new Error("pilot-refused-" + stage);
}

async function readRegular(root, relative) {
  const file = path.join(root, relative);
  const info = await lstat(file);
  requireProof(info.isFile() && !info.isSymbolicLink() && await realpath(file) === file, "source-identity");
  return readFile(file);
}

// No shell bootstrap or Windows-only material is part of the Linux input set.
// The SHA-256 of the complete manifest must come from the independent review.
export async function verifyPackage(root, reviewedHash) {
  requireProof(digest.test(reviewedHash), "reviewed-hash");
  const bytes = await readRegular(root, manifestPath);
  requireProof(hash(bytes) === reviewedHash, "manifest-hash");
  const manifest = JSON.parse(bytes);
  requireProof(manifest.schemaVersion === 1 && manifest.profile === "linux-coordinated-db-01-04" &&
    manifest.reviewedBaseline === "047a0aebf16a9ff38a23967e6ef787703bc3277c314eadda6d2e03dc9cdde9e8" &&
    isDeepStrictEqual(manifest.scenarios, titles) && isDeepStrictEqual(manifest.expected, {
      integrationTests: 3, passed: 3, failed: 0, skipped: 0, cancelled: 0,
      productionConnectionUsed: false, cleanupVerified: true
    }) && Array.isArray(manifest.files) && manifest.files.length === 94, "manifest-contract");
  const paths = new Set();
  for (const row of manifest.files) {
    requireProof(typeof row.path === "string" && /^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/u.test(row.path) &&
      typeof row.sha256 === "string" && digest.test(row.sha256), "manifest-entry");
    paths.add(row.path);
  }
  requireProof(paths.size === 94 && hash([...paths].sort().join("\n")) === pathSetDigest, "path-set");
  const migrations = (await readdir(path.join(root, "api/migrations"))).sort();
  requireProof(migrations.length === 25 && migrations.every((name, i) =>
    name.startsWith(String(i + 1).padStart(3, "0") + "_") && paths.has("api/migrations/" + name)), "migration-set");
  const inputs = new Map([[manifestPath, bytes]]);
  for (const row of manifest.files) {
    const contents = await readRegular(root, row.path);
    requireProof(hash(contents) === row.sha256, "source-hash");
    inputs.set(row.path, contents);
  }
  return inputs;
}

// Materialize verified bytes only in the new private runner directory. Never install
// dependencies in the checkout or inherit local .env, .npmrc or workspace hooks.
export async function materializePackage(inputs, destination) {
  await mkdir(destination, { mode: 0o700 });
  for (const [relative, bytes] of inputs) {
    const target = path.join(destination, relative);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  }
}

export function verifyScenario(result, index) {
  const lines = result.stdout.trimEnd().split(/\r?\n/u);
  const evidence = lines.filter(line => /^(?:TAP |1\.\.|(?:not )?ok |# (?:Subtest:|tests |pass |fail |cancelled |skipped |todo ))/u.test(line));
  requireProof(result.code === 0 && !result.signal && !result.truncated &&
    !/^(?:Bail out!|not ok )/mu.test(result.stderr) &&
    isDeepStrictEqual(evidence, [
      "TAP version 13", "# Subtest: " + titles[index], "ok 1 - " + titles[index],
      "1..1", "# tests 1", "# pass 1", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"
    ]), "scenario-" + (index + 1));
}

export async function runInOrder(runOne) {
  for (const [index, file] of files.entries()) {
    verifyScenario(await runOne(file, index), index);
  }
  return { tests: 3, pass: 3, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
}
