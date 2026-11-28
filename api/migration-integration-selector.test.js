import test from "node:test";
import assert from "node:assert/strict";
import {
  migrationIntegrationTestFiles,
  selectMigrationIntegrationMode
} from "./migration-integration-selector.js";

const env = (overrides = {}) => ({
  BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY: "0",
  BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY: "0",
  BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY: "0",
  ...overrides
});

test("no selector activates no integration scenario", () => {
  assert.equal(selectMigrationIntegrationMode(env()), "none");
  assert.deepEqual(migrationIntegrationTestFiles("none"), []);
});

test("standalone Migration 019 selects only the guest scenario", () => {
  const mode = selectMigrationIntegrationMode(env({ BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY: "1" }));
  assert.equal(mode, "migration019");
  assert.deepEqual(migrationIntegrationTestFiles(mode), ["guest-opponents-migration-019.integration.test.js"]);
});

test("standalone Migration 020 selects only the guest scenario", () => {
  const mode = selectMigrationIntegrationMode(env({ BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY: "1" }));
  assert.equal(mode, "migration020");
  assert.deepEqual(migrationIntegrationTestFiles(mode), ["guest-opponents-migration-019.integration.test.js"]);
});

test("combined 001–025 selects exactly the guest and event-engine scenarios", () => {
  const mode = selectMigrationIntegrationMode(env({ BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY: "1" }));
  assert.equal(mode, "eventEngine001To025");
  assert.deepEqual(migrationIntegrationTestFiles(mode), [
    "guest-opponents-migration-019.integration.test.js",
    "event-engine-migrations-001-025.integration.test.js"
  ]);
});

test("simultaneous selectors fail closed", () => {
  assert.throws(() => selectMigrationIntegrationMode(env({
    BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY: "1",
    BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY: "1"
  })), /mutually exclusive/u);
});

test("unknown selector values fail closed", () => {
  assert.throws(() => selectMigrationIntegrationMode(env({
    BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY: "true"
  })), /Invalid migration integration selector value/u);
});

test("unknown scenario file sets fail closed", () => {
  assert.throws(() => migrationIntegrationTestFiles("other"), /Unknown migration integration selector mode/u);
});
