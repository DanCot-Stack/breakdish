import test from "node:test";
import assert from "node:assert/strict";
import { inspectTarget } from "./diagnose-match-fk-readonly.mjs";

const renderUrl = "postgresql://private-user:private-password@ep-example.eu-central-1.aws.render.com:5432/breakdish?sslmode=require";

test("FK diagnostic accepts the expected Render target without returning connection details", () => {
  const result = inspectTarget(renderUrl, {});

  assert.equal(result.accepted, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.checks.postgresProtocol, true);
  assert.equal(result.checks.databaseNameMatchesBreakdish, true);
  assert.equal(result.checks.externalHostPatternMatches, true);
  assert.equal(result.checks.credentialsPresent, true);
  const output = JSON.stringify(result);
  for (const sensitive of ["private-user", "private-password", "ep-example.eu-central-1.aws.render.com", "breakdish?"]) {
    assert.equal(output.includes(sensitive), false);
  }
});

test("FK diagnostic tolerates harmless clipboard whitespace and matching outer quotes", () => {
  const raw = `  \"${renderUrl}\"  `;
  const result = inspectTarget(raw, { BD_MATCH_DIAG_URL_INPUT_LENGTH: String(raw.length) });

  assert.equal(result.accepted, true);
  assert.equal(result.checks.hasOuterWhitespace, true);
  assert.equal(result.checks.hasOuterQuotes, true);
  assert.equal(result.checks.inputLengthMatchesPowerShellCapture, true);
  assert.equal(JSON.stringify(result).includes("private-password"), false);
});

test("FK diagnostic rejects a mismatch between captured and Node input lengths", () => {
  const result = inspectTarget(renderUrl, { BD_MATCH_DIAG_URL_INPUT_LENGTH: String(renderUrl.length + 1) });

  assert.equal(result.accepted, false);
  assert.equal(result.failure, "input");
  assert.equal(result.checks.inputLengthMatchesPowerShellCapture, false);
  assert.deepEqual(result.reasons, ["input-length-mismatch"]);
});

test("FK diagnostic identifies an invalid unescaped credential delimiter safely", () => {
  const raw = "postgresql://safe-user:pass#word@ep-synthetic.eu-central-1.aws.render.com:5432/breakdish?sslmode=require";
  const result = inspectTarget(raw, { BD_MATCH_DIAG_URL_INPUT_LENGTH: String(raw.length) });

  assert.equal(result.accepted, false);
  assert.equal(result.failure, "target");
  assert.equal(result.checks.inputLengthMatchesPowerShellCapture, true);
  assert.equal(result.checks.postgresProtocol, true);
  assert.equal(result.checks.urlSyntaxValid, false);
  assert.equal(result.checks.externalHostPatternMatches, true);
  assert.equal(result.checks.databaseNameMatchesBreakdish, true);
  assert.equal(result.checks.credentialsPresent, true);
  assert.equal(result.checks.userinfoHasUnescapedUrlDelimiter, true);
  assert.deepEqual(result.reasons, ["url-credential-contains-unescaped-delimiter"]);
  const output = JSON.stringify(result);
  for (const sensitive of ["safe-user", "pass#word", "ep-synthetic.eu-central-1.aws.render.com"]) {
    assert.equal(output.includes(sensitive), false);
  }
});

test("FK diagnostic flags control characters without exposing the input", () => {
  const raw = `${renderUrl}\n`;
  const result = inspectTarget(raw, { BD_MATCH_DIAG_URL_INPUT_LENGTH: String(raw.length) });

  assert.equal(result.accepted, false);
  assert.equal(result.failure, "input");
  assert.equal(result.checks.hasControlCharacters, true);
  assert.deepEqual(result.reasons, ["url-contains-control-characters"]);
  assert.equal(JSON.stringify(result).includes("private-password"), false);
});

test("FK diagnostic distinguishes a missing database URL from an invalid target", () => {
  const missing = inspectTarget(undefined, {});
  assert.equal(missing.failure, "input");
  assert.deepEqual(missing.reasons, ["database-url-missing"]);
  assert.equal(missing.checks.hasDatabaseUrl, false);

  const malformed = inspectTarget("not a postgres URL", {});
  assert.equal(malformed.failure, "target");
  assert.deepEqual(malformed.reasons, ["url-parser-rejected"]);
  assert.equal(malformed.parserErrorCode, "ERR_INVALID_URL");
  assert.equal(malformed.checks.urlSyntaxValid, false);
});

test("FK diagnostic reports unsupported protocols without exposing URL values", () => {
  const result = inspectTarget("https://private-user:private-password@ep-secret.render.com/breakdish", {});

  assert.equal(result.accepted, false);
  assert.equal(result.failure, "target");
  assert.ok(result.reasons.includes("unsupported-url-protocol"));
  assert.equal(JSON.stringify(result).includes("private-password"), false);
});

test("FK diagnostic distinguishes a non-Render external host", () => {
  const result = inspectTarget("postgres://private-user:private-password@db.private.example/breakdish", {});

  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes("external-host-not-render-scoped"));
  assert.equal(result.checks.externalHostPatternMatches, false);
});

test("FK diagnostic distinguishes an unexpected production database name", () => {
  const result = inspectTarget("postgres://private-user:private-password@ep-secret.render.com/otherdb", {});

  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes("production-database-name-mismatch"));
  assert.equal(result.checks.databaseNameMatchesBreakdish, false);
});

test("FK diagnostic distinguishes missing database authentication fields", () => {
  const result = inspectTarget("postgres://ep-secret.render.com/breakdish", {});

  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes("database-authentication-fields-missing"));
  assert.equal(result.checks.credentialsPresent, false);
});

test("FK diagnostic accepts only an explicitly named local test database in test mode", () => {
  const url = "postgres://test-user:test-password@127.0.0.1:55432/breakdish_fk_test";
  const accepted = inspectTarget(url, {
    NODE_ENV: "test",
    BREAKDISH_DIAGNOSTIC_EXPECTED_DATABASE: "breakdish_fk_test"
  });
  assert.equal(accepted.accepted, true);

  const wrongExpectedDatabase = inspectTarget(url, {
    NODE_ENV: "test",
    BREAKDISH_DIAGNOSTIC_EXPECTED_DATABASE: "breakdish_other_test"
  });
  assert.equal(wrongExpectedDatabase.accepted, false);
  assert.ok(wrongExpectedDatabase.reasons.includes("local-database-does-not-match-explicit-test-target"));

  const noTestMode = inspectTarget(url, {
    BREAKDISH_DIAGNOSTIC_EXPECTED_DATABASE: "breakdish_fk_test"
  });
  assert.equal(noTestMode.accepted, false);
  assert.ok(noTestMode.reasons.includes("local-target-requires-test-mode"));
  for (const result of [accepted, wrongExpectedDatabase, noTestMode]) {
    assert.equal(JSON.stringify(result).includes("test-password"), false);
  }
});
