const selectorNames = Object.freeze({
  migration019: "BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY",
  migration020: "BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY",
  eventEngine001To025: "BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY",
  coordinatedDb0104: "BREAKDISH_COORDINATED_DB_01_04_ONLY"
});

const selectedTestFiles = Object.freeze({
  none: Object.freeze([]),
  migration019: Object.freeze(["guest-opponents-migration-019.integration.test.js"]),
  migration020: Object.freeze(["guest-opponents-migration-019.integration.test.js"]),
  eventEngine001To025: Object.freeze([
    "guest-opponents-migration-019.integration.test.js",
    "event-engine-migrations-001-025.integration.test.js"
  ]),
  coordinatedDb0104: Object.freeze([
    "coordinated-db-01-04.integration.test.mjs",
    "event-engine-migrations-001-025.integration.test.js",
    "guest-opponents-migration-019.integration.test.js"
  ])
});

export function selectMigrationIntegrationMode(environment = process.env) {
  const activeModes = [];
  for (const [mode, variable] of Object.entries(selectorNames)) {
    const value = environment[variable];
    if (value === undefined || value === "" || value === "0") continue;
    if (value !== "1") throw new Error(`Invalid migration integration selector value: ${variable}`);
    activeModes.push(mode);
  }
  if (activeModes.length > 1) {
    throw new Error("Migration integration selectors are mutually exclusive.");
  }
  return activeModes[0] ?? "none";
}

export function migrationIntegrationTestFiles(mode) {
  const files = selectedTestFiles[mode];
  if (!files) throw new Error("Unknown migration integration selector mode.");
  return [...files];
}
