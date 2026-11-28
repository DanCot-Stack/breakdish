import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const resultPrefix = "BREAKDISH_STANDINGS_PUBLICATION_RESULT:";
const diagnosticPrefix = "BREAKDISH_STANDINGS_PUBLICATION_FAILURE:";
const sqlStatePattern = /^[0-9A-Z]{5}$/;
const databaseUrl = process.env.TEST_DATABASE_URL;
const databaseTarget = databaseUrl ? new URL(databaseUrl) : null;
let operation = "target-preflight";
let routeFailure = null;
let server;
let database;
let closeAuthDatabase;
let shutdown;
let originalConsoleError;

function emitResult(result) {
  process.stdout.write(`${resultPrefix}${JSON.stringify(result)}\n`);
}

function cookieFrom(response) {
  return (response.headers.getSetCookie?.() || [])
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
}

async function jsonRequest(endpoint, path, { cookie = "", method = "GET", body } = {}) {
  const response = await fetch(`${endpoint}${path}`, {
    method,
    headers: {
      origin: "http://localhost:5500",
      "x-forwarded-for": "198.51.100.37",
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let payload = null;
  try { payload = await response.json(); } catch { /* Status remains sufficient for a safe failure report. */ }
  return { response, payload };
}

async function createPlayer(endpoint, label) {
  operation = `${label}-registration`;
  const email = `standings-${randomUUID()}@example.test`;
  const { response } = await jsonRequest(endpoint, "/api/auth/sign-up/email", {
    method: "POST",
    body: { name: `Synthetic ${label}`, email, password: "correct-horse-battery-staple" }
  });
  assert.equal(response.status, 200, "Synthetic local player registration must succeed.");
  const cookie = cookieFrom(response);
  assert.ok(cookie, "Synthetic local registration must establish an authenticated session.");
  return cookie;
}

async function run() {
  assert.ok(databaseTarget, "A guarded disposable test database URL is required.");
  assert.ok(["127.0.0.1", "localhost", "::1"].includes(databaseTarget.hostname), "Database target must be loopback.");
  assert.match(databaseTarget.pathname, /_test$/i, "Database name must be a disposable test database.");
  assert.equal(databaseTarget.searchParams.get("sslmode"), "verify-full", "The disposable API connection must verify TLS.");
  assert.ok(databaseTarget.searchParams.get("sslrootcert"), "The disposable API connection must use its trusted test CA.");
  process.env.DATABASE_URL = databaseUrl;
  process.env.BETTER_AUTH_URL = "http://localhost:3001";
  process.env.BETTER_AUTH_SECRET = "local-only-standings-publication-test-secret-32-characters";
  process.env.ALLOWED_ORIGINS = "http://localhost:5500";
  process.env.NODE_ENV = "test";
  process.env.PORT = "0";
  process.env.BREAKDISH_STANDINGS_PUBLICATION_DIAGNOSTICS = "1";
  delete process.env.RESEND_API_KEY;
  delete process.env.CONTACT_FROM_EMAIL;
  delete process.env.CONTACT_TO_EMAIL;
  delete process.env.API_DATABASE_ROLE;

  const [{ auth, database: authDatabase, closeAuthDatabase: closeDatabase }, serverModule] = await Promise.all([
    import("./auth.js"),
    import("./server.js")
  ]);
  database = authDatabase;
  closeAuthDatabase = closeDatabase;
  shutdown = serverModule.shutDown;
  const platformRoles = (await import("./platform-role-store.js")).createPlatformRoleStore(database);
  server = await serverModule.start({
    listenHost: "127.0.0.1",
    emailSender: { async sendContactEmail() {} },
    getAuthInstance: async () => auth,
    getPlatformRoleStore: async () => platformRoles
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  originalConsoleError = console.error;
  console.error = (...args) => {
    const line = args.map((value) => String(value)).join(" ");
    if (line.startsWith(diagnosticPrefix)) {
      try {
        const parsed = JSON.parse(line.slice(diagnosticPrefix.length));
        const allowedOperations = new Set(["standings-rule-version-list", "standings-rule-version-publication"]);
        routeFailure = {
          operation: allowedOperations.has(parsed.operation) ? parsed.operation : "standings-publication-route",
          sqlState: typeof parsed.sqlState === "string" && sqlStatePattern.test(parsed.sqlState) ? parsed.sqlState : null
        };
      } catch { routeFailure = { operation: "standings-publication-route", sqlState: null }; }
      return;
    }
    if (line === "BREAK DISH API request failed.") return;
    originalConsoleError(...args);
  };

  const ownerCookie = await createPlayer(endpoint, "owner");
  const otherCookie = await createPlayer(endpoint, "other-player");

  operation = "league-create";
  const leagueResult = await jsonRequest(endpoint, "/api/leagues", {
    cookie: ownerCookie,
    method: "POST",
    body: { name: `Synthetic standings publication ${randomUUID()}`, joinPolicy: "open" }
  });
  assert.equal(leagueResult.response.status, 201, "The synthetic organiser must be able to create a league.");
  const leagueId = leagueResult.payload?.league?.id;
  assert.equal(typeof leagueId, "string", "The synthetic league must have an ID.");

  operation = "season-create";
  const seasonResult = await jsonRequest(endpoint, `/api/leagues/${leagueId}/seasons`, {
    cookie: ownerCookie,
    method: "POST",
    body: { name: "Synthetic publication season" }
  });
  assert.equal(seasonResult.response.status, 201, "The organiser must be able to create a season.");
  const seasonId = seasonResult.payload?.season?.id;
  assert.equal(typeof seasonId, "string", "The synthetic season must have an ID.");

  operation = "team-create";
  const teamResult = await jsonRequest(endpoint, `/api/seasons/${seasonId}/teams`, {
    cookie: ownerCookie,
    method: "POST",
    body: { name: "Synthetic standings team" }
  });
  assert.equal(teamResult.response.status, 201, "A team is required for a valid team standings table.");
  const teamId = teamResult.payload?.team?.id;
  assert.equal(typeof teamId, "string", "The synthetic team must have an ID.");

  const standingsPath = `/api/leagues/${leagueId}/seasons/${seasonId}/standings`;
  const validRules = {
    competitionType: "team_league",
    winPoints: 3,
    drawPoints: null,
    lossPoints: 0,
    drawsAllowed: false,
    tieBreakers: ["frame_difference", "frames_won"],
    forfeitPolicy: "administrator_decision_required",
    cancelledPolicy: "exclude",
    postponedPolicy: "exclude_until_completed"
  };

  operation = "incomplete-rules-rejection";
  const incompleteResult = await jsonRequest(endpoint, `${standingsPath}/team_league/rules`, {
    cookie: ownerCookie,
    method: "PUT",
    body: { ...validRules, winPoints: undefined }
  });
  assert.equal(incompleteResult.response.status, 400, "Incomplete points rules must remain rejected.");

  operation = "valid-rules-create";
  const rulesResult = await jsonRequest(endpoint, `${standingsPath}/team_league/rules`, {
    cookie: ownerCookie,
    method: "PUT",
    body: validRules
  });
  assert.equal(rulesResult.response.status, 201, "A complete authorised rules version must be created.");
  const version = rulesResult.payload?.version;
  assert.equal(typeof version?.id, "string", "The valid rules version must have an ID.");

  operation = "unauthorised-publication-rejection";
  const deniedPublication = await jsonRequest(endpoint,
    `${standingsPath}/team_league/versions/${version.id}/publish`, {
      cookie: otherCookie,
      method: "POST",
      body: {}
    });
  assert.equal(deniedPublication.response.status, 403, "A non-member must not publish league standings.");
  routeFailure = null;

  operation = "authorised-publication";
  const publication = await jsonRequest(endpoint,
    `${standingsPath}/team_league/versions/${version.id}/publish`, {
      cookie: ownerCookie,
      method: "POST",
      body: {}
    });
  if (publication.response.status !== 200) {
    throw Object.assign(new Error("Publication endpoint did not return success."), {
      safeHttpStatus: publication.response.status
    });
  }
  const publishedRule = publication.payload?.standings;
  const responseMatchesVersion = publishedRule?.id === version.id && publishedRule?.version === version.version &&
    publishedRule?.publicationState === "published";
  assert.equal(responseMatchesVersion, true, "The endpoint must identify the newly published rules version.");

  operation = "publication-event-verification";
  const persisted = await database.query(
    `SELECT count(*)::integer AS event_count,
       coalesce(bool_and(rv.id = $1::uuid AND rv.version = $2::integer), false) AS version_matches
     FROM league_standings_rule_events e
     JOIN league_standings_rule_versions rv ON rv.id = e.rule_version_id
     WHERE e.rule_version_id = $1 AND e.event_type = 'published'`,
    [version.id, version.version]
  );
  const eventCount = persisted.rows[0]?.event_count;
  const publishedVersionMatches = persisted.rows[0]?.version_matches === true;
  assert.equal(eventCount, 1, "Exactly one publication event must be persisted for this version.");
  assert.equal(publishedVersionMatches, true, "The persisted event must reference the published version.");

  return {
    success: true,
    operation: "publication-verified",
    sqlState: null,
    httpStatus: 200,
    publicationEventCount: eventCount,
    publishedVersionMatches
  };
}

async function main() {
  let outcome;
  let failure;
  try {
    outcome = await run();
  } catch (error) {
    const code = typeof error?.code === "string" && sqlStatePattern.test(error.code) ? error.code : null;
    outcome = {
      success: false,
      operation: routeFailure?.operation || operation,
      sqlState: code || routeFailure?.sqlState || null,
      httpStatus: Number.isInteger(error?.safeHttpStatus) ? error.safeHttpStatus : null,
      publicationEventCount: null,
      publishedVersionMatches: false
    };
    failure = new Error("The guarded standings publication scenario failed.");
  }

  try {
    if (server && shutdown) await shutdown(server);
    if (closeAuthDatabase) await closeAuthDatabase();
  } catch {
    outcome = {
      success: false,
      operation: "application-test-cleanup",
      sqlState: null,
      httpStatus: null,
      publicationEventCount: outcome?.publicationEventCount ?? null,
      publishedVersionMatches: false
    };
    failure = new Error("The guarded standings publication scenario cleanup did not complete.");
  } finally {
    if (originalConsoleError) console.error = originalConsoleError;
  }

  emitResult(outcome);
  if (failure) throw failure;
}

await main().catch(() => { process.exitCode = 1; });
