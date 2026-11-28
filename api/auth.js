import "dotenv/config";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client, Pool } from "pg";
import { createAuth } from "./auth-factory.js";
import {
  combineBetterAuthTargetBoundaries,
  summarizeBetterAuthConnectionTarget,
  summarizeBetterAuthUrlTarget
} from "./better-auth-connection-target.mjs";
import { emitBetterAuthConnectionTargetMarkerOnce } from "./better-auth-target-marker.mjs";

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error("DATABASE_URL is required for account services.");

// This opt-in is set only by the guarded disposable migration-015 harness. Use
// node-postgres itself to inspect the same connectionString and environment that
// Pool will use. Constructing Client parses configuration but does not connect.
if (process.env.NODE_ENV === "test" && process.env.BREAKDISH_MIGRATION015_TARGET_PREFLIGHT === "1") {
  let expectedRootCertificate;
  const expectedCaFile = process.env.BREAKDISH_EXPECTED_DB_CA_FILE;
  try {
    const expectedCaStat = expectedCaFile ? lstatSync(expectedCaFile) : null;
    if (expectedCaStat?.isFile() && !expectedCaStat.isSymbolicLink() && expectedCaStat.size > 0) {
      expectedRootCertificate = readFileSync(expectedCaFile, "utf8");
    }
  } catch {
    // An unavailable, replaced, or unsafe expected CA remains a false URL-boundary check.
  }

  const expectedPort = Number(process.env.BREAKDISH_EXPECTED_DB_PORT);
  const expectedTarget = {
    host: process.env.BREAKDISH_EXPECTED_DB_HOST,
    port: expectedPort,
    database: process.env.BREAKDISH_EXPECTED_DB_NAME,
    role: process.env.BREAKDISH_EXPECTED_DB_ROLE,
    tlsMode: process.env.BREAKDISH_EXPECTED_DB_TLS_MODE,
    caFile: expectedCaFile
  };
  const urlTarget = summarizeBetterAuthUrlTarget(databaseUrl, expectedTarget, expectedRootCertificate);
  if (!urlTarget.verified) {
    emitBetterAuthConnectionTargetMarkerOnce(combineBetterAuthTargetBoundaries(urlTarget, null, false));
    throw new Error("Better Auth URL target did not match the independently verified disposable target.");
  }

  let passwordFileMatches = false;
  try {
    const configuredPasswordFile = process.env.PGPASSFILE;
    const expectedPasswordFile = process.env.BREAKDISH_EXPECTED_PGPASSFILE;
    const passwordFileStat = configuredPasswordFile ? lstatSync(configuredPasswordFile) : null;
    passwordFileMatches = Boolean(
      configuredPasswordFile && expectedPasswordFile &&
      resolve(configuredPasswordFile) === resolve(expectedPasswordFile) &&
      passwordFileStat?.isFile() && !passwordFileStat.isSymbolicLink() && passwordFileStat.size === 0
    );
  } catch {
    // Never report private paths or filesystem exceptions. Unsafe passfiles fail closed.
  }

  let effectiveTarget;
  try {
    const effectiveClient = new Client({ connectionString: databaseUrl });
    const effective = effectiveClient.connectionParameters;
    effectiveTarget = summarizeBetterAuthConnectionTarget({
      ...effective,
      globalTlsVerificationEnabled: process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
      passwordFileMatches
    }, { ...expectedTarget, rootCertificate: expectedRootCertificate });
  } catch {
    emitBetterAuthConnectionTargetMarkerOnce(combineBetterAuthTargetBoundaries(urlTarget, null, false));
    throw new Error("Better Auth node-postgres target parsing could not be verified.");
  }

  const target = combineBetterAuthTargetBoundaries(urlTarget, effectiveTarget, true);
  emitBetterAuthConnectionTargetMarkerOnce(target);
  if (!target.verified) {
    throw new Error("Better Auth effective connection target did not match the verified disposable target.");
  }
}

const database = new Pool({
  connectionString: databaseUrl,
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});

const auth = createAuth({ database });

async function closeAuthDatabase() {
  await database.end();
}

export { auth, database, closeAuthDatabase };
