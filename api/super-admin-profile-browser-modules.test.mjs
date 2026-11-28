import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSuperAdminProfileBrowserModules } from "./super-admin-profile-browser-modules.mjs";

test("API module loader reports safe resolution, evaluation and export categories", async () => {
  const resolution = Object.assign(new Error("synthetic path and credential detail"), { code: "ERR_MODULE_NOT_FOUND" });
  await assert.rejects(loadSuperAdminProfileBrowserModules(async () => { throw resolution; }), (error) =>
    error.failureCategory === "super-admin-profile-api-module-resolution-failed" &&
    !error.message.includes("synthetic") && !error.message.includes("credential")
  );

  await assert.rejects(loadSuperAdminProfileBrowserModules(async () => {
    throw new Error("synthetic evaluation detail");
  }), (error) => error.failureCategory === "super-admin-profile-api-module-evaluation-failed" &&
    !error.message.includes("synthetic"));

  await assert.rejects(loadSuperAdminProfileBrowserModules(async () => ({})), (error) =>
    error.failureCategory === "super-admin-profile-api-module-export-mismatch");
});

test("the real guarded API module-import path loads with a restricted runtime-role target and starts no services", async (t) => {
  const apiDirectory = fileURLToPath(new URL("./", import.meta.url));
  const directory = await mkdtemp(join(apiDirectory, ".profile-browser-module-load-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const caPath = join(directory, "synthetic-ca.pem");
  const passFile = join(directory, "empty.pgpass");
  await writeFile(caPath, "-----BEGIN CERTIFICATE-----\nsynthetic-only\n-----END CERTIFICATE-----\n", { mode: 0o600 });
  await writeFile(passFile, "", { mode: 0o600 });

  const port = "1";
  const database = "breakdish_super_admin_profile_browser_test";
  const role = "breakdish_api_runtime_test";
  const databaseUrl = `postgresql://${role}@127.0.0.1:${port}/${database}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caPath)}`;
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    DATABASE_URL: databaseUrl,
    NODE_ENV: "test",
    DOTENV_CONFIG_PATH: join(directory, "absent.env"),
    NODE_EXTRA_CA_CERTS: caPath,
    PORT: "3001",
    BETTER_AUTH_URL: "http://127.0.0.1:3001",
    BETTER_AUTH_SECRET: "synthetic-only-module-load-secret-more-than-32-characters",
    ALLOWED_ORIGINS: "http://localhost:5500,http://127.0.0.1:5500",
    CONTACT_FROM_EMAIL: "noreply@break-dish.test",
    BREAKDISH_MIGRATION015_TARGET_PREFLIGHT: "1",
    BREAKDISH_EXPECTED_DB_HOST: "127.0.0.1",
    BREAKDISH_EXPECTED_DB_PORT: port,
    BREAKDISH_EXPECTED_DB_NAME: database,
    BREAKDISH_EXPECTED_DB_ROLE: role,
    BREAKDISH_EXPECTED_DB_TLS_MODE: "verify-full",
    BREAKDISH_EXPECTED_DB_CA_FILE: caPath,
    BREAKDISH_EXPECTED_PGPASSFILE: passFile,
    PGPASSFILE: passFile
  };
  for (const name of [
    "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGPASSWORD",
    "PGDATABASE", "PGSSLMODE", "PGSSLROOTCERT", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS"
  ]) delete env[name];

  const script = `
    import "./super-admin-profile-browser-server.mjs";
    import { loadSuperAdminProfileBrowserModules } from "./super-admin-profile-browser-modules.mjs";
    const modules = await loadSuperAdminProfileBrowserModules();
    if (modules.auth.database.totalCount !== 0) process.exit(21);
    if (process._getActiveHandles().some((handle) => handle?.listening === true)) process.exit(22);
    await modules.auth.closeAuthDatabase();
    process.stdout.write("guarded-api-module-load-pass");
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: apiDirectory,
    env,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 64 * 1024
  });
  assert.equal(child.error, undefined, "synthetic module smoke test did not time out");
  assert.equal(child.status, 0, "real worker dependencies load under isolated synthetic target settings");
  assert.match(child.stdout, /guarded-api-module-load-pass/u);
  assert.equal(child.stdout.includes(databaseUrl), false);
  assert.equal(child.stderr.includes(databaseUrl), false);
});
