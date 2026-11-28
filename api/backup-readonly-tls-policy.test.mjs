import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolveBackupReadonlyTlsPolicy } from "./backup-readonly-tls-policy.mjs";

test("read-only backup verifier defaults to authenticated TLS", () => {
  const policy = resolveBackupReadonlyTlsPolicy();
  assert.deepEqual(policy, {
    mode: "verify-full",
    ssl: { rejectUnauthorized: true },
    serverIdentityAuthenticated: true,
    tlsRequired: true
  });
});

test("emergency require mode needs both explicit mode and prior acknowledgement", () => {
  const policy = resolveBackupReadonlyTlsPolicy({ mode: "emergency-require", acknowledged: "true" });
  assert.deepEqual(policy, {
    mode: "require",
    ssl: { rejectUnauthorized: false },
    serverIdentityAuthenticated: false,
    tlsRequired: true
  });
});

test("emergency require never reports authenticated server identity", () => {
  const policy = resolveBackupReadonlyTlsPolicy({ mode: "emergency-require", acknowledged: "true" });
  assert.equal(policy.serverIdentityAuthenticated, false);
  assert.equal(policy.ssl.rejectUnauthorized, false);
});

for (const invalid of [
  { mode: "emergency-require", acknowledged: "" },
  { mode: "", acknowledged: "true" },
  { mode: "require", acknowledged: "true" },
  { mode: "verify-ca", acknowledged: "true" },
  { mode: "disable", acknowledged: "true" },
  { mode: "emergency-require", acknowledged: "TRUE" },
  { mode: "verify-full", acknowledged: "true" }
]) {
  test(`rejects invalid or incomplete TLS selection: ${invalid.mode || "no mode"}`, () => {
    assert.equal(resolveBackupReadonlyTlsPolicy(invalid), null);
  });
}

test("read-only verifier wires the explicit policy into PostgreSQL and reports identity separately", async () => {
  const source = await readFile(new URL("./verify-db-readonly.mjs", import.meta.url), "utf8");
  assert.match(source, /resolveBackupReadonlyTlsPolicy\(\{/);
  assert.match(source, /mode:\s*process\.env\.BREAKDISH_BACKUP_TLS_MODE/);
  assert.match(source, /acknowledged:\s*process\.env\.BREAKDISH_BACKUP_TLS_ACKNOWLEDGED/);
  assert.match(source, /ssl:\s*localTestTarget\s*\?\s*false\s*:\s*tlsPolicy\.ssl/);
  assert.match(source, /serverIdentityAuthenticated:\s*!localTestTarget\s*&&\s*tlsPolicy\.serverIdentityAuthenticated/);
});
