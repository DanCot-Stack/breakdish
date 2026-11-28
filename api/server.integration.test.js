import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import { createPlatformRoleStore, PlatformRoleError } from "./platform-role-store.js";
import { verifyViewPermissions } from "./db-view-permissions-verifier.mjs";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

async function runLatestApplicationMigration(direction, count = 1) {
  await runner({
    databaseUrl: testDatabaseUrl,
    direction,
    count,
    dir: fileURLToPath(new URL("./migrations", import.meta.url)),
    migrationsTable: "breakdish_app_migrations",
    createSchema: false
  });
}

async function captureViewPermissionVerification(phase, apiRole) {
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  let output = "";
  process.env.API_DATABASE_ROLE = apiRole;
  console.log = (value) => { output = String(value); };
  try {
    await verifyViewPermissions(phase);
  } finally {
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
  assert.ok(output, `The ${phase} permission verifier must produce a result.`);
  return JSON.parse(output);
}

function safePermissionVerificationSummary(result) {
  return JSON.stringify({
    phase: result.phase ?? null,
    failureStage: result.failureStage ?? null,
    failureCategory: result.failureCategory ?? null,
    failedChecks: Array.isArray(result.failedChecks) ? result.failedChecks : null,
    checks: result.checks && typeof result.checks === "object" ? result.checks : null,
    migrationCount: Number.isSafeInteger(result.migrationCount) ? result.migrationCount : null,
    migrationHistoryMatches: result.migrationHistoryMatches ?? null,
    migration012Applied: result.migration012Applied ?? null,
    migration013Applied: result.migration013Applied ?? null,
    migration012SchemaValid: result.migration012SchemaValid ?? null,
    migrationRoleCanApply013: result.migrationRoleCanApply013 ?? null,
    viewPermissions: Array.isArray(result.viewPermissions)
      ? result.viewPermissions.map(({ view, apiRoleCanSelect, publicRoleCanSelect }) => ({
        view,
        apiRoleCanSelect: apiRoleCanSelect === true,
        publicRoleCanSelect: publicRoleCanSelect === true
      }))
      : null
  });
}

test("Better Auth, league management and the Match Engine use PostgreSQL", {
  skip: testDatabaseUrl ? false : "Set TEST_DATABASE_URL to a disposable local PostgreSQL database ending in _test."
}, async () => {
  if (!testDatabaseUrl) return;
  const databaseUrl = new URL(testDatabaseUrl);
  const databaseName = databaseUrl.pathname.replace(/^\//, "");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(databaseUrl.hostname), "Integration tests must use local PostgreSQL.");
  assert.match(databaseName, /_test$/i, "Use a dedicated database whose name ends in _test.");

  process.env.DATABASE_URL = testDatabaseUrl;
  process.env.BETTER_AUTH_URL = "http://localhost:3001";
  process.env.BETTER_AUTH_SECRET = "local-test-secret-that-is-never-used-outside-this-test-run";
  process.env.ALLOWED_ORIGINS = "http://localhost:5500,https://break-dish.com";
  process.env.NODE_ENV = "test";
  process.env.PORT = "0";
  delete process.env.RESEND_API_KEY;
  delete process.env.CONTACT_FROM_EMAIL;

  const [{ auth, database, closeAuthDatabase }, { start, shutDown }] = await Promise.all([
    import("./auth.js"),
    import("./server.js")
  ]);
  const platformRoles = createPlatformRoleStore(database);
  const server = await start({
    emailSender: { async sendContactEmail() {} },
    getAuthInstance: async () => auth,
    getPlatformRoleStore: async () => platformRoles
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const testIp = `198.51.${Math.floor(Math.random() * 254) + 1}.${Math.floor(Math.random() * 254) + 1}`;
  const fetchFromSite = (path, options = {}) => fetch(`${endpoint}${path}`, {
    ...options,
    headers: { origin: "http://localhost:5500", "x-forwarded-for": testIp, ...(options.headers || {}) }
  });
  const setCookiesFrom = (response) => response.headers.getSetCookie?.() || [];
  const cookieFrom = (response) => setCookiesFrom(response)
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
  let roleTestSignupOrdinal = 0;
  const originalApiDatabaseRole = process.env.API_DATABASE_ROLE;
  let migrationApiTestRole = null;
  let migrationApiTestRoleCreated = false;

  try {
    let corsPreflight = await fetch(`${endpoint}/api/platform/test-practice-matches`, {
      method: "OPTIONS",
      headers: {
        origin: "https://break-dish.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,idempotency-key"
      }
    });
    assert.equal(corsPreflight.status, 204);
    assert.equal(corsPreflight.headers.get("access-control-allow-origin"), "https://break-dish.com");
    assert.equal(corsPreflight.headers.get("access-control-allow-credentials"), "true");
    assert.ok(corsPreflight.headers.get("access-control-allow-methods").split(",").map((value) => value.trim()).includes("POST"));
    const corsHeaders = corsPreflight.headers.get("access-control-allow-headers").split(",").map((value) => value.trim().toLowerCase());
    assert.ok(corsHeaders.includes("content-type"));
    assert.ok(corsHeaders.includes("idempotency-key"));
    corsPreflight = await fetch(`${endpoint}/api/platform/test-practice-matches`, {
      method: "OPTIONS",
      headers: {
        origin: "https://not-break-dish.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,idempotency-key"
      }
    });
    assert.equal(corsPreflight.status, 403);
    assert.equal(corsPreflight.headers.get("access-control-allow-origin"), null);
    assert.equal(corsPreflight.headers.get("access-control-allow-credentials"), null);
    assert.equal(corsPreflight.headers.get("access-control-allow-headers"), null);

    const initialPlatformRoles = await database.query("SELECT count(*)::integer AS count FROM platform_roles");
    assert.equal(initialPlatformRoles.rows[0].count, 0, "A fresh database begins with no Super Admin or Platform Admin.");
    assert.equal(await platformRoles.isSuperAdmin("not-yet-registered"), false);

    const email = `test-${crypto.randomUUID()}@example.test`;
    let response = await fetchFromSite("/api/me");
    assert.equal(response.status, 401, "Anonymous requests must not receive an authenticated session.");
    response = await fetchFromSite("/api/me/profile");
    assert.equal(response.status, 401, "Anonymous users must not read a player profile.");
    response = await fetchFromSite("/api/me/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Unauthorised" })
    });
    assert.equal(response.status, 401, "Anonymous users must not change a player profile.");

    response = await fetchFromSite("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Test Player", email, password: "correct-horse-battery-staple" })
    });
    assert.equal(response.status, 200, await response.clone().text());
    let cookie = cookieFrom(response);
    assert.ok(cookie, "Registration should establish a session in the no-email local test configuration.");

    response = await fetchFromSite("/api/me", { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).user.email, email);

    response = await fetchFromSite("/api/me/profile", { headers: { cookie } });
    assert.equal(response.status, 200);
    let profile = (await response.json()).profile;
    assert.equal(profile.userId, (await (await fetchFromSite("/api/me", { headers: { cookie } })).json()).user.id);
    assert.equal(profile.displayName, "Test Player");
    const firstUserId = profile.userId;

    response = await fetchFromSite("/api/me/profile", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        userId: "another-users-id",
        displayName: "Alex Player",
        location: "Leeds",
        biography: "Weekend league player."
      })
    });
    assert.equal(response.status, 200);
    profile = (await response.json()).profile;
    assert.equal(profile.userId, (await (await fetchFromSite("/api/me", { headers: { cookie } })).json()).user.id,
      "A submitted user ID must never change which account owns the profile.");
    assert.equal(profile.displayName, "Alex Player");

    response = await fetchFromSite("/api/me/profile", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ displayName: " ", location: "Leeds" })
    });
    assert.equal(response.status, 400, "Empty display names must fail server-side validation.");

    response = await fetchFromSite("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(response.status, 200);

    response = await fetchFromSite("/api/me", { headers: { cookie } });
    assert.equal(response.status, 401);
    response = await fetchFromSite("/api/me/profile", { headers: { cookie } });
    assert.equal(response.status, 401, "A logged-out session must not read the player profile.");

    response = await fetchFromSite("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct-horse-battery-staple", rememberMe: false })
    });
    assert.equal(response.status, 200);
    const sessionCookie = setCookiesFrom(response).find((setCookie) => /session_token=/i.test(setCookie));
    assert.ok(sessionCookie, "Login with Remember me unchecked should set a session cookie.");
    assert.doesNotMatch(sessionCookie, /(?:max-age|expires)=/i,
      "Unchecked Remember me must use a browser-session cookie without a persistent expiry.");
    cookie = cookieFrom(response);
    response = await fetchFromSite("/api/me", { headers: { cookie } });
    assert.equal(response.status, 200, "A browser-session cookie should authenticate subsequent requests.");
    response = await fetchFromSite("/api/auth/sign-out", {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}"
    });
    assert.equal(response.status, 200, "Logout should invalidate a non-persistent session normally.");
    response = await fetchFromSite("/api/me", { headers: { cookie } });
    assert.equal(response.status, 401);

    response = await fetchFromSite("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "incorrect-password" })
    });
    assert.ok(response.status >= 400 && response.status < 500, "Invalid credentials must be rejected.");
    assert.equal(cookieFrom(response), "", "Failed login must not establish a session.");

    const loginStartedAt = Date.now();
    response = await fetchFromSite("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct-horse-battery-staple", rememberMe: true })
    });
    assert.equal(response.status, 200);
    const persistentSessionCookie = setCookiesFrom(response).find((setCookie) => /session_token=/i.test(setCookie));
    assert.ok(persistentSessionCookie, "Login with Remember me checked should set a session cookie.");
    assert.match(persistentSessionCookie, /(?:^|;\s*)max-age=1209600(?:;|$)/i,
      "Remembered login cookies should persist for the configured 14 days.");
    cookie = cookieFrom(response);
    assert.ok(cookie, "Login should establish a session.");

    response = await fetchFromSite("/api/me", { headers: { cookie } });
    assert.equal(response.status, 200);
    const loggedInSession = (await response.json()).session;
    const sessionExpiry = Date.parse(loggedInSession.expiresAt);
    const fourteenDays = 60 * 60 * 24 * 14 * 1000;
    assert.ok(Math.abs(sessionExpiry - (loginStartedAt + fourteenDays)) < 15_000,
      "The authenticated database session should expire 14 days after login.");

    response = await fetchFromSite("/api/me/profile", { headers: { cookie } });
    assert.equal(response.status, 200);
    profile = (await response.json()).profile;
    assert.equal(profile.displayName, "Alex Player", "Profile edits must persist through logout and login.");
    assert.equal(profile.location, "Leeds");
    assert.equal(profile.biography, "Weekend league player.");

    response = await fetchFromSite("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Second Player", email: `other-${crypto.randomUUID()}@example.test`, password: "correct-horse-battery-staple" })
    });
    assert.equal(response.status, 200, await response.clone().text());
    const secondUserCookie = cookieFrom(response);
    assert.ok(secondUserCookie);
    response = await fetchFromSite("/api/me/profile", { headers: { cookie: secondUserCookie } });
    assert.equal(response.status, 200);
    const secondProfile = (await response.json()).profile;
    assert.notEqual(secondProfile.userId, firstUserId);
    response = await fetchFromSite("/api/me/profile", {
      method: "PUT",
      headers: { cookie: secondUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ userId: firstUserId, displayName: "Second Player Updated" })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).profile.userId, secondProfile.userId,
      "A signed-in user must only update the profile linked to their own session.");

    response = await fetchFromSite("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct-horse-battery-staple" })
    });
    assert.equal(response.status, 200);
    const firstUserCookie = cookieFrom(response);
    response = await fetchFromSite("/api/me/profile", { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).profile.displayName, "Alex Player",
      "Another account's profile must remain unchanged after a forged owner ID.");

    const postJson = (path, sessionCookie, body) => fetchFromSite(path, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json" },
      body: JSON.stringify(body)
    });

    const createRegisteredPlayer = async (name) => {
      const playerEmail = `role-test-${crypto.randomUUID()}@example.test`;
      const signup = await fetchFromSite("/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${++roleTestSignupOrdinal}`
        },
        body: JSON.stringify({ name, email: playerEmail, password: "correct-horse-battery-staple" })
      });
      assert.equal(signup.status, 200, await signup.clone().text());
      const playerCookie = cookieFrom(signup);
      const playerProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: playerCookie } });
      assert.equal(playerProfileResponse.status, 200);
      return { userId: (await playerProfileResponse.json()).profile.userId, cookie: playerCookie };
    };

    await assert.rejects(
      platformRoles.bootstrapSuperAdmin("missing-bootstrap-account"),
      (error) => error instanceof PlatformRoleError && error.status === 404,
      "Bootstrap must reject a user ID that does not exist in Better Auth."
    );
    const bootstrapAttempts = await Promise.allSettled([
      platformRoles.bootstrapSuperAdmin(firstUserId, "Local concurrency verification"),
      platformRoles.bootstrapSuperAdmin(secondProfile.userId, "Local concurrency verification")
    ]);
    const successfulBootstrapIndex = bootstrapAttempts.findIndex((attempt) => attempt.status === "fulfilled");
    assert.notEqual(successfulBootstrapIndex, -1, "One concurrent bootstrap may create the first Super Admin.");
    assert.equal(bootstrapAttempts.filter((attempt) => attempt.status === "fulfilled").length, 1,
      "Concurrent bootstrap attempts must never create two active Super Admins.");
    const rejectedBootstrap = bootstrapAttempts.find((attempt) => attempt.status === "rejected");
    assert.ok(rejectedBootstrap.reason instanceof PlatformRoleError);
    assert.equal(rejectedBootstrap.reason.status, 409);
    const superAdminUserId = successfulBootstrapIndex === 0 ? firstUserId : secondProfile.userId;
    const superAdminCookie = successfulBootstrapIndex === 0 ? firstUserCookie : secondUserCookie;
    const platformAdminUserId = successfulBootstrapIndex === 0 ? secondProfile.userId : firstUserId;
    const platformAdminCookie = successfulBootstrapIndex === 0 ? secondUserCookie : firstUserCookie;

    const founderAssignmentBeforeUpgrade = await database.query(
      "SELECT user_id, assignment_type FROM platform_roles WHERE role = 'super_admin'"
    );
    assert.deepEqual(founderAssignmentBeforeUpgrade.rows, [{ user_id: superAdminUserId, assignment_type: "founder" }]);
    await runLatestApplicationMigration("down", 4);
    const founderAtMigration011 = await database.query("SELECT user_id, assignment_type FROM platform_roles WHERE role = 'super_admin'");
    assert.deepEqual(founderAtMigration011.rows, [{ user_id: superAdminUserId, assignment_type: "founder" }]);
    const founderEventAtMigration011 = await database.query(
      "SELECT action, actor_user_id FROM platform_role_events WHERE role = 'super_admin'"
    );
    assert.deepEqual(founderEventAtMigration011.rows, [{ action: "bootstrap", actor_user_id: null }]);

    await runLatestApplicationMigration("down");
    const latestAfterPermitted011Rollback = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC, id DESC LIMIT 1"
    );
    assert.equal(latestAfterPermitted011Rollback.rows[0].name, "010_platform_roles",
      "A clean disposable migration-011 rollback is permitted when no recovery assignment or event exists.");
    const founderAfterPermittedRollback = await database.query(
      "SELECT user_id FROM platform_roles WHERE role = 'super_admin'"
    );
    assert.deepEqual(founderAfterPermittedRollback.rows, [{ user_id: superAdminUserId }],
      "A permitted rollback preserves the founder assignment created by migration 010.");
    const founderEventAfterPermittedRollback = await database.query(
      "SELECT action, actor_user_id FROM platform_role_events WHERE role = 'super_admin'"
    );
    assert.deepEqual(founderEventAfterPermittedRollback.rows, [{ action: "bootstrap", actor_user_id: null }],
      "A permitted rollback preserves the immutable migration-010 bootstrap audit event.");
    const assignmentColumnsAfterPermittedRollback = await database.query(
      `SELECT count(*)::integer AS count FROM information_schema.columns
       WHERE table_schema='public' AND table_name=ANY($1::text[]) AND column_name='assignment_type'`,
      [["platform_roles", "platform_role_events"]]
    );
    assert.equal(assignmentColumnsAfterPermittedRollback.rows[0].count, 0,
      "A permitted rollback removes only migration-011 assignment classification columns.");
    await runLatestApplicationMigration("up");
    const latestAfterReapplying011 = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC, id DESC LIMIT 1"
    );
    assert.equal(latestAfterReapplying011.rows[0].name, "011_backup_super_admin");
    const founderAfterReapplying011 = await database.query(
      "SELECT user_id, assignment_type FROM platform_roles WHERE role = 'super_admin'"
    );
    assert.deepEqual(founderAfterReapplying011.rows, [{ user_id: superAdminUserId, assignment_type: "founder" }],
      "Reapplying migration 011 restores founder classification without duplicating the role.");
    await runLatestApplicationMigration("up");
    const latestAtMigration012 = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC, id DESC LIMIT 1"
    );
    assert.equal(latestAtMigration012.rows[0].name, "012_test_only_practice_matches",
      "The next pending migration after reapplying 011 is 012, and the disposable ledger confirms it was applied.");

    const migration012Views = [
      "match_scoreboard",
      "match_player_statistics",
      "practice_player_statistics",
      "official_competitive_player_statistics"
    ];
    migrationApiTestRole = `breakdish_api_view_${crypto.randomUUID().replaceAll("-", "")}`;
    await database.query(`CREATE ROLE "${migrationApiTestRole}" NOLOGIN`);
    migrationApiTestRoleCreated = true;
    await database.query(`GRANT "${migrationApiTestRole}" TO CURRENT_USER`);
    await database.query(
      `GRANT SELECT ON ${migration012Views.map((view) => `public.${view}`).join(", ")} TO "${migrationApiTestRole}"`
    );
    const viewOwnersBefore012 = await database.query(
      `SELECT c.relname AS view_name, pg_get_userbyid(c.relowner) AS owner_name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname='public' AND c.relkind='v' AND c.relname = ANY($1::text[])
       ORDER BY c.relname`,
      [migration012Views]
    );
    assert.equal(viewOwnersBefore012.rows.length, migration012Views.length,
      "All four views must exist before migration 012 replaces them.");
    const pre013Permissions = await captureViewPermissionVerification("pre013", migrationApiTestRole);
    assert.equal(pre013Permissions.success, true,
      `The pre-013 verifier accepts the 001–012 schema and API grants. ${safePermissionVerificationSummary(pre013Permissions)}`);
    assert.equal(pre013Permissions.migrationRoleIsApiRole, false,
      "The integration test uses separate migration and API database roles.");

    const viewOwnersAfter012 = await database.query(
      `SELECT c.relname AS view_name, pg_get_userbyid(c.relowner) AS owner_name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname='public' AND c.relkind='v' AND c.relname = ANY($1::text[])
       ORDER BY c.relname`,
      [migration012Views]
    );
    assert.deepEqual(viewOwnersAfter012.rows, viewOwnersBefore012.rows,
      "CREATE OR REPLACE VIEW must preserve each existing view owner.");
    const apiRoleGrantsAfter012 = await database.query(
      `SELECT c.relname AS view_name, has_table_privilege($1, c.oid, 'SELECT') AS can_select
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relkind='v' AND c.relname = ANY($2::text[])
       ORDER BY c.relname`,
      [migrationApiTestRole, migration012Views]
    );
    assert.ok(apiRoleGrantsAfter012.rows.every((row) => row.can_select),
      "Existing API-role SELECT grants must survive migration 012 for all four views.");
    assert.equal(migrationApiTestRole === (await database.query("SELECT current_user AS role")).rows[0].role, false);

    const apiReader = await database.connect();
    try {
      await apiReader.query(`SET ROLE "${migrationApiTestRole}"`);
      for (const view of migration012Views) {
        await apiReader.query(`SELECT count(*) FROM public.${view}`);
      }
    } finally {
      await apiReader.query("RESET ROLE");
      apiReader.release();
    }

    await database.query(`REVOKE SELECT ON public.official_competitive_player_statistics FROM "${migrationApiTestRole}"`);
    const missingGrantVerification = await captureViewPermissionVerification("pre013", migrationApiTestRole);
    assert.equal(missingGrantVerification.success, false,
      `The pre-013 verifier must fail when an API view grant is missing. ${safePermissionVerificationSummary(missingGrantVerification)}`);
    assert.equal(missingGrantVerification.viewPermissions.find((item) =>
      item.view === "official_competitive_player_statistics").apiRoleCanSelect, false);
    const deniedApiReader = await database.connect();
    try {
      await deniedApiReader.query(`SET ROLE "${migrationApiTestRole}"`);
      await assert.rejects(
        deniedApiReader.query("SELECT count(*) FROM public.official_competitive_player_statistics"),
        (error) => error.code === "42501",
        "The API role must not read a view after its required grant is removed."
      );
    } finally {
      await deniedApiReader.query("RESET ROLE");
      deniedApiReader.release();
      await database.query(`GRANT SELECT ON public.official_competitive_player_statistics TO "${migrationApiTestRole}"`);
    }
    const restoredPre013Permissions = await captureViewPermissionVerification("pre013", migrationApiTestRole);
    assert.equal(restoredPre013Permissions.success, true,
      `All pre-013 requirements pass when required API grants are restored. ${safePermissionVerificationSummary(restoredPre013Permissions)}`);
    assert.equal(restoredPre013Permissions.migrationRoleIsApiRole, false);
    await runLatestApplicationMigration("up");
    const raceToMigration = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC, id DESC LIMIT 1"
    );
    assert.equal(raceToMigration.rows[0].name, "013_race_to_match_formats",
      "The new additive Race-to migration is applied only after the existing 012 permission checks.");

    const apiRoleBeforeStandingsMigration = process.env.API_DATABASE_ROLE;
    process.env.API_DATABASE_ROLE = migrationApiTestRole;
    try {
      await runLatestApplicationMigration("up");
    } finally {
      if (apiRoleBeforeStandingsMigration === undefined) delete process.env.API_DATABASE_ROLE;
      else process.env.API_DATABASE_ROLE = apiRoleBeforeStandingsMigration;
    }
    const standingsMigration = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC, id DESC LIMIT 1"
    );
    assert.equal(standingsMigration.rows[0].name, "014_versioned_league_standings",
      "Versioned standings are an additive migration after the verified Race-to schema.");
    const standingsPrivileges = await database.query(
      `SELECT c.relname,
         has_table_privilege($1, c.oid, 'SELECT') AS can_select,
         has_table_privilege($1, c.oid, 'INSERT') AS can_insert,
         has_table_privilege($1, c.oid, 'UPDATE') AS can_update,
         has_table_privilege($1, c.oid, 'DELETE') AS can_delete,
         has_table_privilege($1, c.oid, 'TRUNCATE') AS can_truncate,
         EXISTS (
           SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
           WHERE acl.grantee = 0 AND acl.privilege_type = 'SELECT'
         ) AS public_can_select
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($2::text[]) AND c.relkind = 'r'
       ORDER BY c.relname`,
      [migrationApiTestRole, ["league_standings_rule_versions", "league_standings_rule_events", "league_standings_result_decisions"]]
    );
    assert.equal(standingsPrivileges.rows.length, 3);
    assert.ok(standingsPrivileges.rows.every((row) => row.can_select && row.can_insert),
      "A separately configured API role receives the required standings reads and audited inserts.");
    assert.ok(standingsPrivileges.rows.every((row) => !row.can_update && !row.can_delete && !row.can_truncate),
      "The API role cannot rewrite or truncate standings history.");
    assert.ok(standingsPrivileges.rows.every((row) => !row.public_can_select),
      "Standings configuration and decisions are not readable by PUBLIC.");
    const standingsRoleReader = await database.connect();
    try {
      await standingsRoleReader.query(`SET ROLE "${migrationApiTestRole}"`);
      for (const table of ["league_standings_rule_versions", "league_standings_rule_events", "league_standings_result_decisions"]) {
        await standingsRoleReader.query(`SELECT count(*) FROM public.${table}`);
      }
    } finally {
      await standingsRoleReader.query("RESET ROLE");
      standingsRoleReader.release();
    }

    const founderAfterUpgrade = await database.query(
      "SELECT user_id, assignment_type FROM platform_roles WHERE role = 'super_admin'"
    );
    assert.deepEqual(founderAfterUpgrade.rows, [{ user_id: superAdminUserId, assignment_type: "founder" }],
      "Applying 011 after a founder exists preserves and classifies that assignment in place.");

    const recoveryCandidate = await createRegisteredPlayer("Recovery Candidate");
    const concurrentCandidate = await createRegisteredPlayer("Concurrent Candidate");
    const thirdCandidate = await createRegisteredPlayer("Third Candidate");

    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(platformAdminUserId, recoveryCandidate.userId, "Unauthorised ordinary account"),
      (error) => error instanceof PlatformRoleError && error.status === 403,
      "An ordinary account cannot assign the recovery Super Admin role."
    );
    assert.equal(await platformRoles.isSuperAdmin(superAdminUserId), true);
    assert.equal(await platformRoles.isPlatformAdmin(superAdminUserId), true,
      "Super Admin must satisfy the broader platform administrator permission.");
    await platformRoles.requireSuperAdmin(superAdminUserId);
    await platformRoles.requirePlatformAdmin(superAdminUserId);
    const bootstrapEvents = await database.query(
      "SELECT role, action, actor_user_id FROM platform_role_events WHERE role='super_admin'"
    );
    assert.deepEqual(bootstrapEvents.rows, [{ role: "super_admin", action: "bootstrap", actor_user_id: null }],
      "Bootstrap must write an auditable event without misrepresenting a user as its own actor.");
    const activeSuperAdmins = await database.query("SELECT count(*)::integer AS count FROM platform_roles WHERE role='super_admin'");
    assert.equal(activeSuperAdmins.rows[0].count, 1);
    await assert.rejects(
      platformRoles.bootstrapSuperAdmin(platformAdminUserId),
      (error) => error instanceof PlatformRoleError && error.status === 409,
      "Bootstrap must refuse after an active Super Admin exists."
    );

    let roleResponse = await fetchFromSite("/api/platform/roles/admins");
    assert.equal(roleResponse.status, 401, "Anonymous users cannot list platform roles.");
    roleResponse = await fetchFromSite("/api/platform/roles/history");
    assert.equal(roleResponse.status, 401, "Anonymous users cannot view platform role history.");
    roleResponse = await postJson(`/api/platform/roles/admins/${platformAdminUserId}`, "", {});
    assert.equal(roleResponse.status, 401, "Anonymous users cannot grant Platform Admin.");
    roleResponse = await fetchFromSite(`/api/platform/roles/admins/${platformAdminUserId}`, { method: "DELETE" });
    assert.equal(roleResponse.status, 401, "Anonymous users cannot revoke Platform Admin.");
    roleResponse = await postJson(`/api/platform/roles/admins/${platformAdminUserId}`, superAdminCookie, {
      reason: "Local integration permission check",
      role: "super_admin"
    });
    assert.equal(roleResponse.status, 201, await roleResponse.clone().text());
    assert.equal((await roleResponse.json()).assignment.role, "platform_admin",
      "Client-supplied role names cannot change the fixed Platform Admin grant target.");
    assert.equal(await platformRoles.hasPlatformRole(platformAdminUserId, "platform_admin"), true);
    assert.equal(await platformRoles.isSuperAdmin(platformAdminUserId), false,
      "Platform Admin must not satisfy the Super Admin-only permission used for future Historic Results imports.");
    await platformRoles.requirePlatformAdmin(platformAdminUserId);
    await assert.rejects(
      platformRoles.requireSuperAdmin(platformAdminUserId),
      (error) => error instanceof PlatformRoleError && error.status === 403
    );
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(platformAdminUserId, recoveryCandidate.userId, "Unauthorised platform administrator"),
      (error) => error instanceof PlatformRoleError && error.status === 403,
      "Platform Admin cannot assign a recovery Super Admin."
    );
    await assert.rejects(
      platformRoles.grantPlatformAdmin(superAdminUserId, "missing-platform-account"),
      (error) => error instanceof PlatformRoleError && error.status === 404,
      "Grant must reject an unknown Better Auth account."
    );
    await assert.rejects(
      platformRoles.revokePlatformAdmin(superAdminUserId, "missing-platform-account"),
      (error) => error instanceof PlatformRoleError && error.status === 404,
      "Revoke must reject an unknown Better Auth account."
    );
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(superAdminUserId, platformAdminUserId, "Local verification"),
      (error) => error instanceof PlatformRoleError && error.status === 409,
      "Recovery assignment rejects a target who already holds a different platform role."
    );

    roleResponse = await fetchFromSite("/api/platform/roles/admins", { headers: { cookie: superAdminCookie } });
    assert.equal(roleResponse.status, 200);
    assert.ok((await roleResponse.json()).admins.some((admin) => admin.userId === platformAdminUserId));
    roleResponse = await fetchFromSite("/api/platform/roles/history", { headers: { cookie: superAdminCookie } });
    assert.equal(roleResponse.status, 200);
    assert.ok((await roleResponse.json()).events.some((event) => event.action === "bootstrap"));

    roleResponse = await postJson(`/api/platform/roles/admins/${secondProfile.userId}`, platformAdminCookie, {});
    assert.equal(roleResponse.status, 403, "Platform Admin cannot appoint another Platform Admin.");
    roleResponse = await fetchFromSite(`/api/platform/roles/admins/${platformAdminUserId}`, {
      method: "DELETE", headers: { cookie: platformAdminCookie }
    });
    assert.equal(roleResponse.status, 403, "Platform Admin cannot revoke a Platform Admin.");
    roleResponse = await postJson(`/api/platform/roles/admins/${superAdminUserId}`, platformAdminCookie, { role: "platform_admin" });
    assert.equal(roleResponse.status, 403, "Platform Admin cannot replace the active Super Admin.");
    roleResponse = await fetchFromSite(`/api/platform/roles/admins/${superAdminUserId}`, {
      method: "DELETE", headers: { cookie: platformAdminCookie }
    });
    assert.equal(roleResponse.status, 403, "Platform Admin cannot revoke or modify the active Super Admin.");
    roleResponse = await fetchFromSite("/api/platform/roles/admins", { headers: { cookie: platformAdminCookie } });
    assert.equal(roleResponse.status, 403, "Platform Admin cannot view or manage role assignments.");

    roleResponse = await postJson(`/api/platform/roles/admins/${platformAdminUserId}`, superAdminCookie, {});
    assert.equal(roleResponse.status, 200, "Repeated Platform Admin grants are idempotent.");
    assert.equal((await roleResponse.json()).repeated, true);
    const grantsBeforeRevoke = await database.query(
      "SELECT count(*)::integer AS count FROM platform_role_events WHERE target_user_id=$1 AND role='platform_admin' AND action='grant'",
      [platformAdminUserId]
    );
    assert.equal(grantsBeforeRevoke.rows[0].count, 1, "An idempotent grant must not duplicate audit events.");

    roleResponse = await fetchFromSite(`/api/platform/roles/admins/${platformAdminUserId}`, {
      method: "DELETE", headers: { cookie: superAdminCookie, "content-type": "application/json" },
      body: JSON.stringify({ reason: "Local revocation verification" })
    });
    assert.equal(roleResponse.status, 200);
    assert.equal((await roleResponse.json()).revoked, true);
    assert.equal(await platformRoles.isPlatformAdmin(platformAdminUserId), false,
      "A revoked Platform Admin must immediately lose platform permissions.");
    await assert.rejects(
      platformRoles.requirePlatformAdmin(platformAdminUserId),
      (error) => error instanceof PlatformRoleError && error.status === 403
    );
    roleResponse = await fetchFromSite("/api/platform/roles/admins", { headers: { cookie: platformAdminCookie } });
    assert.equal(roleResponse.status, 403, "A revoked Platform Admin loses management API access.");
    roleResponse = await fetchFromSite(`/api/platform/roles/admins/${platformAdminUserId}`, {
      method: "DELETE", headers: { cookie: superAdminCookie }
    });
    assert.equal(roleResponse.status, 200, "Repeated revocation is idempotent.");
    assert.equal((await roleResponse.json()).revoked, false);

    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(superAdminUserId, "missing-recovery-account", "Local verification"),
      (error) => error instanceof PlatformRoleError && error.status === 404,
      "Recovery assignment rejects a target ID that does not identify an existing Better Auth account."
    );
    const ownerLeagueResponse = await postJson("/api/leagues", recoveryCandidate.cookie, {
      name: `Role protection ${crypto.randomUUID()}`,
      location: "Local integration test"
    });
    assert.equal(ownerLeagueResponse.status, 201, await ownerLeagueResponse.clone().text());
    const ownerLeague = await ownerLeagueResponse.json();
    const ownerMembership = await database.query(
      "SELECT role, status FROM league_memberships WHERE league_id=$1 AND user_id=$2",
      [ownerLeague.league.id, recoveryCandidate.userId]
    );
    assert.deepEqual(ownerMembership.rows, [{ role: "owner", status: "active" }],
      "The unauthorized actor is a real league owner in the integration database.");
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(recoveryCandidate.userId, concurrentCandidate.userId, "Unauthorised league owner"),
      (error) => error instanceof PlatformRoleError && error.status === 403,
      "League ownership does not grant permission to assign a recovery Super Admin."
    );

    await assert.rejects(
      database.query(
        `INSERT INTO platform_role_events(target_user_id, role, action, assignment_type, actor_user_id)
         VALUES($1, 'super_admin', 'recovery_grant', 'recovery', $2)`,
        [recoveryCandidate.userId, superAdminUserId]
      ),
      (error) => error.code === "23514" && error.constraint === "platform_role_events_super_admin_assignment_required",
      "A Super Admin audit event cannot be fabricated without its active role assignment."
    );
    await assert.rejects(
      database.query(
        `INSERT INTO platform_roles(user_id, role, assignment_type, granted_by)
         VALUES($1, 'super_admin', 'recovery', $2)`,
        [recoveryCandidate.userId, superAdminUserId]
      ),
      (error) => error.code === "23514" && error.constraint === "platform_roles_super_admin_audit_required",
      "A direct database assignment cannot commit without its matching append-only audit event."
    );
    const countAfterUnauditedInsert = await database.query(
      "SELECT count(*)::integer AS count FROM platform_roles WHERE role='super_admin'"
    );
    assert.equal(countAfterUnauditedInsert.rows[0].count, 1);

    await database.query(`
      CREATE FUNCTION breakdish_test_fail_recovery_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.role = 'super_admin' AND NEW.action = 'recovery_grant' THEN
          RAISE EXCEPTION 'forced recovery audit failure' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER breakdish_test_fail_recovery_audit
        BEFORE INSERT ON platform_role_events
        FOR EACH ROW EXECUTE FUNCTION breakdish_test_fail_recovery_audit();
    `);
    try {
      await assert.rejects(
        platformRoles.assignRecoverySuperAdmin(superAdminUserId, recoveryCandidate.userId, "Force audit rollback"),
        (error) => error.code === "23514",
        "A failed audit insert must reject the recovery assignment transaction."
      );
      const recoveryRollbackState = await database.query(
        `SELECT
          (SELECT count(*)::integer FROM platform_roles WHERE role='super_admin') AS active_count,
          (SELECT count(*)::integer FROM platform_role_events WHERE role='super_admin' AND action='recovery_grant') AS recovery_events`
      );
      assert.deepEqual(recoveryRollbackState.rows, [{ active_count: 1, recovery_events: 0 }],
        "A failed audit write leaves both role state and audit history unchanged.");
    } finally {
      await database.query(`
        DROP TRIGGER breakdish_test_fail_recovery_audit ON platform_role_events;
        DROP FUNCTION breakdish_test_fail_recovery_audit();
      `);
    }

    const recoveryAttempts = await Promise.allSettled([
      platformRoles.assignRecoverySuperAdmin(superAdminUserId, recoveryCandidate.userId, "Local recovery assignment test"),
      platformRoles.assignRecoverySuperAdmin(superAdminUserId, concurrentCandidate.userId, "Concurrent local recovery attempt")
    ]);
    const recoverySuccessIndex = recoveryAttempts.findIndex((attempt) => attempt.status === "fulfilled");
    assert.notEqual(recoverySuccessIndex, -1, "One concurrent backup assignment may succeed.");
    assert.equal(recoveryAttempts.filter((attempt) => attempt.status === "fulfilled").length, 1,
      "Concurrent backup assignments must not create more than two active Super Admins.");
    const recoveryRejected = recoveryAttempts.find((attempt) => attempt.status === "rejected");
    assert.ok(recoveryRejected.reason instanceof PlatformRoleError);
    assert.equal(recoveryRejected.reason.status, 409);
    const recoveryAssignment = recoveryAttempts[recoverySuccessIndex].value;
    const recoveryUserId = recoveryAssignment.userId;
    assert.equal(recoveryAssignment.role, "super_admin");
    assert.equal(recoveryAssignment.assignmentType, "recovery");
    assert.equal(recoveryAssignment.grantedBy, superAdminUserId);
    assert.equal(await platformRoles.isSuperAdmin(superAdminUserId), true);
    assert.equal(await platformRoles.isSuperAdmin(recoveryUserId), true);
    await platformRoles.requireSuperAdmin(superAdminUserId);
    await platformRoles.requireSuperAdmin(recoveryUserId);
    await platformRoles.requirePlatformAdmin(recoveryUserId);
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(superAdminUserId, thirdCandidate.userId, "Third Super Admin attempt"),
      (error) => error instanceof PlatformRoleError && error.status === 409,
      "The application must refuse a third active Super Admin."
    );
    const recoveryEvent = await database.query(
      `SELECT role, action, assignment_type, actor_user_id
       FROM platform_role_events WHERE target_user_id = $1 AND role = 'super_admin'`,
      [recoveryUserId]
    );
    assert.deepEqual(recoveryEvent.rows, [{
      role: "super_admin", action: "recovery_grant", assignment_type: "recovery", actor_user_id: superAdminUserId
    }], "The recovery assignment writes a correctly classified, authorising audit event.");
    const activeSuperAdminCount = await database.query(
      "SELECT count(*)::integer AS count FROM platform_roles WHERE role = 'super_admin'"
    );
    assert.equal(activeSuperAdminCount.rows[0].count, 2);
    const foundersAfterRecovery = await database.query(
      "SELECT user_id FROM platform_roles WHERE role = 'super_admin' AND assignment_type = 'founder'"
    );
    assert.deepEqual(foundersAfterRecovery.rows, [{ user_id: superAdminUserId }]);
    await assert.rejects(
      database.query(
        `INSERT INTO platform_roles(user_id, role, assignment_type, granted_by)
         VALUES($1, 'super_admin', NULL, $2)`,
        [thirdCandidate.userId, superAdminUserId]
      ),
      (error) => error.code === "23514" && error.constraint === "platform_roles_assignment_type_allowed",
      "A third Super Admin cannot bypass the two-slot unique index by using a NULL assignment type."
    );
    await assert.rejects(
      database.query(
        `INSERT INTO platform_roles(user_id, role, assignment_type, granted_by)
         VALUES($1, 'super_admin', 'founder', NULL)`,
        [thirdCandidate.userId]
      ),
      (error) => error.code === "23505" || error.code === "23514",
      "Database triggers and slot constraints must reject a third assignment even when application checks are bypassed."
    );
    await assert.rejects(
      database.query(
        `INSERT INTO platform_roles(user_id, role, assignment_type, granted_by)
         VALUES($1, 'super_admin', 'recovery', $2)`,
        [thirdCandidate.userId, superAdminUserId]
      ),
      (error) => error.code === "23514",
      "The database must reject a concurrent or direct third recovery assignment."
    );
    await assert.rejects(
      database.query(
        "UPDATE platform_role_events SET reason='changed' WHERE target_user_id=$1 AND action='bootstrap'",
        [superAdminUserId]
      ),
      (error) => error.code === "55000" && error.constraint === "platform_role_events_append_only",
      "The immutable migration-010 founder bootstrap audit event cannot be rewritten."
    );
    await assert.rejects(
      database.query(
        "UPDATE platform_roles SET user_id=$1 WHERE user_id=$2 AND role='super_admin'",
        [thirdCandidate.userId, superAdminUserId]
      ),
      (error) => error.code === "55000" && error.constraint === "platform_roles_super_admin_immutable",
      "The founder Super Admin identity and assignment cannot be edited or replaced."
    );
    await assert.rejects(
      database.query("DELETE FROM platform_roles WHERE user_id=$1 AND role='super_admin'", [superAdminUserId]),
      (error) => error.code === "55000" && error.constraint === "platform_roles_super_admin_removal_review",
      "The founder Super Admin slot cannot be removed through direct DML."
    );
    await assert.rejects(
      database.query(
        "DELETE FROM platform_role_events WHERE target_user_id=$1 AND action='bootstrap'",
        [superAdminUserId]
      ),
      (error) => error.code === "55000" && error.constraint === "platform_role_events_append_only",
      "Founder audit history cannot be deleted."
    );
    const recoveryAssignmentsBeforeRollback = await database.query(
      `SELECT id, user_id, role, assignment_type, granted_by, granted_at
       FROM platform_roles WHERE role='super_admin' ORDER BY assignment_type, user_id`
    );
    const recoveryEventsBeforeRollback = await database.query(
      `SELECT id, target_user_id, role, action, assignment_type, actor_user_id, reason, created_at
       FROM platform_role_events WHERE role='super_admin' ORDER BY target_user_id, action, id`
    );
    // At this point migration 014 is latest: these downs target 014, 013, and 012.
    // The next down is the one that must be rejected by migration 011's recovery guard.
    await runLatestApplicationMigration("down");
    await runLatestApplicationMigration("down");
    await runLatestApplicationMigration("down");
    const migration011Rollback = runLatestApplicationMigration("down");
    await assert.rejects(
      migration011Rollback,
      /Cannot roll back migration 011 after a recovery Super Admin assignment has been recorded/,
      "Rollback must stop once a recovery assignment has been recorded."
    );
    const latestMigration = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC, id DESC LIMIT 1"
    );
    assert.match(latestMigration.rows[0].name, /^011_backup_super_admin$/,
      "A blocked 011 rollback leaves the tested role schema in place.");
    const recoveryAssignmentsAfterRollback = await database.query(
      `SELECT id, user_id, role, assignment_type, granted_by, granted_at
       FROM platform_roles WHERE role='super_admin' ORDER BY assignment_type, user_id`
    );
    const recoveryEventsAfterRollback = await database.query(
      `SELECT id, target_user_id, role, action, assignment_type, actor_user_id, reason, created_at
       FROM platform_role_events WHERE role='super_admin' ORDER BY target_user_id, action, id`
    );
    assert.deepEqual(recoveryAssignmentsAfterRollback.rows, recoveryAssignmentsBeforeRollback.rows,
      "A refused migration-011 rollback preserves the founder and recovery assignments exactly.");
    assert.deepEqual(recoveryEventsAfterRollback.rows, recoveryEventsBeforeRollback.rows,
      "A refused migration-011 rollback preserves immutable Super Admin audit history exactly.");
    const migration011ProtectionSchema = await database.query(
      `SELECT
         (SELECT count(*)::integer FROM information_schema.columns
          WHERE table_schema='public' AND table_name=ANY($1::text[]) AND column_name='assignment_type') AS assignment_columns,
         (SELECT count(*)::integer FROM pg_constraint WHERE conname=ANY($2::text[])) AS protected_constraints,
         (SELECT count(*)::integer FROM pg_trigger WHERE tgname=ANY($3::text[]) AND NOT tgisinternal) AS protection_triggers,
         to_regclass('public.platform_roles_super_admin_slot_unique') IS NOT NULL AS slot_index,
         (SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proname=ANY($4::text[])) AS guard_functions`,
      [
        ["platform_roles", "platform_role_events"],
        ["platform_roles_assignment_type_allowed", "platform_roles_super_admin_grantor", "platform_role_events_action_allowed"],
        ["platform_roles_super_admin_guard", "platform_role_events_super_admin_guard", "platform_roles_super_admin_audit_required"],
        ["breakdish_super_admin_assignment_guard", "breakdish_super_admin_event_guard", "breakdish_super_admin_audit_required"]
      ]
    );
    assert.deepEqual(migration011ProtectionSchema.rows, [{
      assignment_columns: 2,
      protected_constraints: 3,
      protection_triggers: 3,
      slot_index: true,
      guard_functions: 3
    }], "The rejected rollback leaves the complete migration-011 protection schema intact.");
    await runLatestApplicationMigration("up");
    await runLatestApplicationMigration("up");
    await runLatestApplicationMigration("up");
    const eventDataBeforeMigration = await database.query(
      `SELECT (SELECT count(*)::integer FROM matches) AS matches,
              (SELECT count(*)::integer FROM match_frames) AS frames,
              (SELECT count(*)::integer FROM match_audit_events) AS audit_events`
    );
    const legacyEventIds = await database.query("SELECT id,status FROM tournament_events ORDER BY id");
    // Seed privileges the migration must preserve exactly. The role exists
    // only in this disposable integration database and has no login.
    await database.query(
      `GRANT SELECT (id) ON public.matches TO "${migrationApiTestRole}" WITH GRANT OPTION`
    );
    await database.query(
      `GRANT SELECT ON public.competition_entries TO "${migrationApiTestRole}"`
    );
    const apiRoleBeforeEventMigration = process.env.API_DATABASE_ROLE;
    process.env.API_DATABASE_ROLE = migrationApiTestRole;
    try {
      await runLatestApplicationMigration("up");
    } finally {
      if (apiRoleBeforeEventMigration === undefined) delete process.env.API_DATABASE_ROLE;
      else process.env.API_DATABASE_ROLE = apiRoleBeforeEventMigration;
    }
    const persistedEventMigration = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC,id DESC LIMIT 1"
    );
    assert.equal(persistedEventMigration.rows[0].name,"015_persisted_tournament_events");
    const migration015AclSnapshot = await database.query(
      `SELECT api_role_oid::text, before_acl_state, after_acl_state
         FROM public.breakdish_migration_015_acl_snapshot WHERE singleton`
    );
    assert.equal(migration015AclSnapshot.rowCount, 1,
      "Migration 015 records one explicit, private pre/post ACL snapshot.");
    const savedMatchesIdAcl = migration015AclSnapshot.rows[0].before_acl_state.find((entry) =>
      entry.kind === "column" && entry.relationName === "matches" && entry.columnName === "id");
    assert.ok(savedMatchesIdAcl.acl.some((entry) =>
      entry[1] === migration015AclSnapshot.rows[0].api_role_oid &&
      entry[2] === "SELECT" && entry[3] === true),
    "The pre-migration snapshot retains the API role's existing column grant option.");
    const savedCompetitionEntriesAcl = migration015AclSnapshot.rows[0].before_acl_state.find((entry) =>
      entry.kind === "relation" && entry.relationName === "competition_entries");
    assert.ok(savedCompetitionEntriesAcl.acl.some((entry) =>
      entry[1] === migration015AclSnapshot.rows[0].api_role_oid &&
      entry[2] === "SELECT" && entry[3] === false),
    "The pre-migration snapshot retains the API role's existing table grant.");
    const eventDataAfterMigration = await database.query(
      `SELECT (SELECT count(*)::integer FROM matches) AS matches,
              (SELECT count(*)::integer FROM match_frames) AS frames,
              (SELECT count(*)::integer FROM match_audit_events) AS audit_events`
    );
    assert.deepEqual(eventDataAfterMigration.rows,eventDataBeforeMigration.rows,
      "Migration 015 does not rewrite or remove existing matches, frames or audit history.");
    if (legacyEventIds.rowCount) {
      const legacyPublication = await database.query(
        "SELECT count(*)::integer AS unpublished FROM tournament_events WHERE id=ANY($1::uuid[]) AND publication_status='unpublished'",
        [legacyEventIds.rows.map((row)=>row.id)]
      );
      assert.equal(legacyPublication.rows[0].unpublished,legacyEventIds.rowCount,
        "Every pre-existing event remains unpublished after migration for administrator review.");
    }

    // No event records have been created yet, so this isolated up/down/up
    // sequence verifies ACL restoration before exercising the persisted API.
    await database.query(
      `GRANT DELETE ON public.matches TO "${migrationApiTestRole}"`
    );
    await assert.rejects(runLatestApplicationMigration("down"),
      "Migration 015 DOWN refuses an ACL changed after its snapshot.");
    const migrationAfterRejected015Down = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC,id DESC LIMIT 1"
    );
    assert.equal(migrationAfterRejected015Down.rows[0].name,"015_persisted_tournament_events",
      "A refused rollback leaves migration 015 installed.");
    await database.query(
      `REVOKE DELETE ON public.matches FROM "${migrationApiTestRole}"`
    );
    await runLatestApplicationMigration("down");
    const migrationAfter015Down = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC,id DESC LIMIT 1"
    );
    assert.equal(migrationAfter015Down.rows[0].name,"014_versioned_league_standings");
    const restoredEventAcl = await database.query(
      `SELECT has_column_privilege($1,'public.matches','id','SELECT') AS preserved_match_id_select,
              EXISTS (
                SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                JOIN pg_attribute a ON a.attrelid=c.oid
                CROSS JOIN LATERAL aclexplode(a.attacl) acl
                WHERE n.nspname='public' AND c.relname='matches' AND a.attname='id'
                  AND acl.grantee=(SELECT oid FROM pg_roles WHERE rolname=$1)
                  AND acl.privilege_type='SELECT' AND acl.is_grantable
              ) AS preserved_match_id_grant_option,
              has_table_privilege($1,'public.competition_entries','SELECT') AS preserved_entries_select,
              has_table_privilege($1,'public.competition_entries','INSERT') AS removed_entries_insert,
              has_table_privilege($1,'public.competition_entries','UPDATE') AS removed_entries_update`,
      [migrationApiTestRole]
    );
    assert.deepEqual(restoredEventAcl.rows[0], {
      preserved_match_id_select: true,
      preserved_match_id_grant_option: true,
      preserved_entries_select: true,
      removed_entries_insert: false,
      removed_entries_update: false
    }, "Migration 015 DOWN removes only its own grants and preserves prior grants and grant options.");
    const apiRoleBeforeEventReapply = process.env.API_DATABASE_ROLE;
    process.env.API_DATABASE_ROLE = migrationApiTestRole;
    try {
      await runLatestApplicationMigration("up");
    } finally {
      if (apiRoleBeforeEventReapply === undefined) delete process.env.API_DATABASE_ROLE;
      else process.env.API_DATABASE_ROLE = apiRoleBeforeEventReapply;
    }
    const reappliedEventMigration = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC,id DESC LIMIT 1"
    );
    assert.equal(reappliedEventMigration.rows[0].name,"015_persisted_tournament_events",
      "Migration 015 is reapplied after its empty-schema rollback regression.");
    const apiRoleBeforePracticeInvitationMigration = process.env.API_DATABASE_ROLE;
    process.env.API_DATABASE_ROLE = migrationApiTestRole;
    try {
      await runLatestApplicationMigration("up");
    } finally {
      if (apiRoleBeforePracticeInvitationMigration === undefined) delete process.env.API_DATABASE_ROLE;
      else process.env.API_DATABASE_ROLE = apiRoleBeforePracticeInvitationMigration;
    }
    const practiceInvitationMigration = await database.query(
      "SELECT name FROM breakdish_app_migrations ORDER BY run_on DESC,id DESC LIMIT 1"
    );
    assert.equal(practiceInvitationMigration.rows[0].name,"016_practice_invitations",
      "Migration 016 follows the verified 015 ACL rollback round-trip before ordinary Practice scenarios.");
    const practiceInvitationPrivileges = await database.query(
      `SELECT has_table_privilege($1,'public.practice_invitations','SELECT') AS can_select,
              has_column_privilege($1,'public.practice_invitations','creator_user_id','INSERT') AS can_insert_creator,
              has_column_privilege($1,'public.practice_invitations','token_digest','INSERT') AS can_insert_digest,
              has_column_privilege($1,'public.practice_invitations','token_digest','UPDATE') AS can_update_digest,
              has_column_privilege($1,'public.matches','practice_invitation_id','INSERT') AS can_link_match,
              has_table_privilege($1,'public.practice_invitations','DELETE') AS can_delete,
              has_table_privilege($1,'public.practice_invitations','TRUNCATE') AS can_truncate,
              has_table_privilege($1,'public.practice_invitation_events','SELECT') AS can_read_audit`
      , [migrationApiTestRole]
    );
    assert.deepEqual(practiceInvitationPrivileges.rows[0], {
      can_select: true, can_insert_creator: true, can_insert_digest: true,
      can_update_digest: false, can_link_match: true, can_delete: false,
      can_truncate: false, can_read_audit: false
    }, "The API role receives only invitation lifecycle access and cannot rewrite tokens or read private audit history.");


    const retainedRoleHistory = await database.query(
      "SELECT action, actor_user_id, reason FROM platform_role_events WHERE target_user_id=$1 AND role='platform_admin' ORDER BY created_at",
      [platformAdminUserId]
    );
    assert.deepEqual(retainedRoleHistory.rows.map((event) => event.action), ["grant", "revoke"],
      "The complete role history remains after the active assignment is removed.");
    assert.ok(retainedRoleHistory.rows.every((event) => event.actor_user_id === superAdminUserId),
      "Grant and revocation audit events retain the authorizing Super Admin.");
    assert.equal(retainedRoleHistory.rows[1].reason, "Local revocation verification");
    await assert.rejects(
      database.query("UPDATE platform_role_events SET reason='changed' WHERE target_user_id=$1", [platformAdminUserId]),
      (error) => error.code === "55000" && error.constraint === "platform_role_events_append_only",
      "The database must reject changes to recorded platform role history."
    );
    await assert.rejects(
      database.query("DELETE FROM platform_role_events WHERE target_user_id=$1", [platformAdminUserId]),
      (error) => error.code === "55000" && error.constraint === "platform_role_events_append_only",
      "The database must reject deletion of platform role history."
    );
    await assert.rejects(
      database.query("TRUNCATE platform_role_events"),
      (error) => error.code === "55000" && error.constraint === "platform_role_events_append_only",
      "The database trigger must also reject ordinary TRUNCATE attempts against role history."
    );

    const createLeague = async (sessionCookie, details) => {
      const created = await postJson("/api/leagues", sessionCookie, details);
      assert.equal(created.status, 201, await created.clone().text());
      return created.json();
    };

    response = await fetchFromSite("/api/leagues");
    assert.equal(response.status, 200);
    const initialDirectory = (await response.json()).leagues;
    const storedPublicLeagues = await database.query("SELECT id FROM leagues WHERE status IN ('open', 'active') ORDER BY name ASC, created_at ASC");
    assert.deepEqual(initialDirectory.map((league) => league.id), storedPublicLeagues.rows.map((league) => league.id),
      "The public directory must reflect persisted rows, not fabricated fixture data.");
    response = await postJson("/api/leagues", "", { name: "Anonymous league" });
    assert.equal(response.status, 401, "League creation requires an authenticated account.");
    response = await postJson("/api/leagues/not-a-uuid/join", secondUserCookie, {});
    assert.equal(response.status, 400, "Malformed league IDs must be rejected before reaching PostgreSQL.");
    const missingLeagueId = crypto.randomUUID();
    response = await postJson(`/api/leagues/${missingLeagueId}/join`, secondUserCookie, {});
    assert.equal(response.status, 404, "A validly formed but unknown league ID must be handled safely.");
    response = await fetchFromSite(`/api/leagues/${missingLeagueId}`);
    assert.equal(response.status, 404, "Unknown league details must not leak database errors.");

    const approval = await createLeague(firstUserCookie, {
      name: `Approval League ${crypto.randomUUID()}`,
      description: "A local integration-test league.",
      location: "Leeds",
      joinPolicy: "approval",
      createdBy: secondProfile.userId,
      status: "active"
    });
    const open = await createLeague(firstUserCookie, {
      name: `Open League ${crypto.randomUUID()}`,
      joinPolicy: "open"
    });
    assert.equal(approval.membership.userId, firstUserId);
    assert.equal(approval.membership.role, "owner");
    assert.equal(approval.membership.status, "active");
    assert.equal(approval.league.status, "open", "The API must choose the safe initial league state.");
    assert.equal(approval.league.joinPolicy, "approval");

    const ownerRows = await database.query(
      `SELECT m.role, m.status, l.created_by, l.join_policy
       FROM league_memberships m JOIN leagues l ON l.id = m.league_id
       WHERE m.league_id = $1 AND m.user_id = $2`,
      [approval.league.id, firstUserId]
    );
    assert.deepEqual(ownerRows.rows[0], {
      role: "owner", status: "active", created_by: firstUserId, join_policy: "approval"
    }, "The database trigger must assign the authenticated creator as active owner.");

    response = await fetchFromSite("/api/me/leagues", { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).leagues.some((league) => league.id === approval.league.id), false,
      "Automatic owner membership alone must not make a league appear in My Leagues as player participation.");
    response = await fetchFromSite("/api/me/managed-leagues", { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    const ownerManagedLeagues = (await response.json()).leagues;
    assert.equal(ownerManagedLeagues.find((league) => league.id === approval.league.id)?.viewerMembership.role, "owner",
      "League creators must appear in Admin with the distinct Owner role.");

    const publicDirectoryResponse = await fetchFromSite("/api/leagues", { headers: { cookie: secondUserCookie } });
    assert.equal(publicDirectoryResponse.status, 200);
    const publicLeagues = (await publicDirectoryResponse.json()).leagues;
    assert.ok(publicLeagues.some((league) => league.id === approval.league.id));
    assert.ok(publicLeagues.some((league) => league.id === open.league.id));
    response = await fetchFromSite(`/api/leagues/${approval.league.id}`, { headers: { cookie: secondUserCookie } });
    assert.equal(response.status, 200, "Public league details should be readable without management rights.");

    const concurrentJoins = await Promise.all([
      postJson(`/api/leagues/${open.league.id}/join`, secondUserCookie, {}),
      postJson(`/api/leagues/${open.league.id}/join`, secondUserCookie, {})
    ]);
    assert.ok(concurrentJoins.every((joinResponse) => [200, 201].includes(joinResponse.status)));
    const concurrentJoinBodies = await Promise.all(concurrentJoins.map((joinResponse) => joinResponse.json()));
    assert.ok(concurrentJoinBodies.every(({ membership }) => membership.status === "active"));
    assert.equal(concurrentJoinBodies.filter(({ repeated }) => repeated).length, 1,
      "Concurrent open joins should serialize into one new membership and one idempotent response.");
    const openMemberCount = await database.query(
      `SELECT count(*)::integer AS count FROM league_memberships WHERE league_id = $1 AND user_id = $2 AND status = 'active'`,
      [open.league.id, secondProfile.userId]
    );
    assert.equal(openMemberCount.rows[0].count, 1, "The unique league/user constraint must prevent duplicate memberships.");
    response = await postJson(`/api/leagues/${open.league.id}/join`, secondUserCookie, {});
    assert.equal(response.status, 200, "Repeated joins must be idempotent.");
    response = await fetchFromSite("/api/me/leagues", { headers: { cookie: secondUserCookie } });
    assert.ok((await response.json()).leagues.some((league) => league.id === open.league.id),
      "An ordinary active league member must see the league in My Leagues.");
    response = await fetchFromSite("/api/me/managed-leagues", { headers: { cookie: secondUserCookie } });
    assert.equal((await response.json()).leagues.some((league) => league.id === open.league.id), false,
      "An ordinary member must not receive Admin access to their league.");
    response = await fetchFromSite(`/api/me/managed-leagues?userId=${encodeURIComponent(firstUserId)}`, { headers: { cookie: secondUserCookie } });
    assert.equal((await response.json()).leagues.some((league) => league.id === approval.league.id), false,
      "The Admin endpoint must ignore attempts to request another account's managed leagues.");

    response = await postJson(`/api/leagues/${approval.league.id}/join`, secondUserCookie, {});
    assert.equal(response.status, 201);
    assert.equal((await response.json()).membership.status, "pending");
    response = await postJson(`/api/leagues/${approval.league.id}/join`, secondUserCookie, {});
    assert.equal(response.status, 200, "Duplicate approval requests must not create another membership.");
    assert.equal((await response.json()).membership.status, "pending");
    const pendingCount = await database.query(
      `SELECT count(*)::integer AS count FROM league_memberships WHERE league_id = $1 AND user_id = $2 AND status = 'pending'`,
      [approval.league.id, secondProfile.userId]
    );
    assert.equal(pendingCount.rows[0].count, 1);

    response = await fetchFromSite(`/api/leagues/${approval.league.id}/requests`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200, "The owner should be able to review join requests.");
    assert.equal((await response.json()).requests.length, 1);
    response = await postJson(`/api/leagues/${approval.league.id}/requests/${secondProfile.userId}`, firstUserCookie, { action: "approve" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).membership.status, "active");

    await database.query("UPDATE leagues SET status = 'active' WHERE id = $1", [approval.league.id]);
    await assert.rejects(
      database.query("UPDATE league_memberships SET status = 'left' WHERE league_id = $1 AND user_id = $2", [approval.league.id, firstUserId]),
      (error) => error.code === "23514" && /active owner/i.test(error.message),
      "The database must block removal of the last active owner from an active league."
    );
    const protectedOwner = await database.query(
      "SELECT status FROM league_memberships WHERE league_id = $1 AND user_id = $2 AND role = 'owner'",
      [approval.league.id, firstUserId]
    );
    assert.equal(protectedOwner.rows[0]?.status, "active");

    response = await fetchFromSite(`/api/leagues/${approval.league.id}/members/${secondProfile.userId}/role`, {
      method: "PATCH", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 200, "Only the owner may assign an administrator.");
    response = await fetchFromSite("/api/me/managed-leagues", { headers: { cookie: secondUserCookie } });
    const secondManagedLeagues = (await response.json()).leagues;
    assert.equal(secondManagedLeagues.find((league) => league.id === approval.league.id)?.viewerMembership.role, "administrator",
      "An administrator must receive Admin access for the league they administer.");
    assert.equal(secondManagedLeagues.some((league) => league.id === open.league.id), false,
      "The Admin Control Centre must exclude leagues the administrator does not manage.");
    response = await fetchFromSite("/api/me/leagues", { headers: { cookie: secondUserCookie } });
    assert.equal((await response.json()).leagues.some((league) => league.id === approval.league.id), false,
      "An administrator who has not separately joined or played must not be described as a player.");
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/members/${firstUserId}/role`, {
      method: "PATCH", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "member" })
    });
    assert.equal(response.status, 409, "The owner cannot demote themselves through role management.");
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/members/${firstUserId}/role`, {
      method: "PATCH", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "owner" })
    });
    assert.equal(response.status, 400, "Ownership cannot be reassigned through the member role endpoint.");

    response = await fetchFromSite("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Third Player", email: `third-${crypto.randomUUID()}@example.test`, password: "correct-horse-battery-staple" })
    });
    assert.equal(response.status, 200, await response.clone().text());
    const thirdUserCookie = cookieFrom(response);
    const thirdProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: thirdUserCookie } });
    assert.equal(thirdProfileResponse.status, 200);
    const thirdProfile = (await thirdProfileResponse.json()).profile;
    response = await postJson(`/api/leagues/${approval.league.id}/join`, thirdUserCookie, {});
    assert.equal(response.status, 201);
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/requests`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 403, "A requesting member cannot inspect the private request list.");
    response = await postJson(`/api/leagues/${approval.league.id}/requests/${thirdProfile.userId}`, thirdUserCookie, { action: "approve" });
    assert.equal(response.status, 403, "A member cannot approve their own request or another player's request.");
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/members/${thirdProfile.userId}/role`, {
      method: "PATCH", headers: { cookie: thirdUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 403, "A member cannot promote themselves or another user.");
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/requests`, { headers: { cookie: secondUserCookie } });
    assert.equal(response.status, 200, "An administrator should be able to manage requests.");
    response = await postJson(`/api/leagues/${approval.league.id}/requests/${thirdProfile.userId}`, secondUserCookie, { action: "decline" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).membership.status, "declined");
    response = await postJson(`/api/leagues/${approval.league.id}/join`, thirdUserCookie, {});
    assert.equal(response.status, 201, "A declined member may submit a fresh request later.");
    assert.equal((await response.json()).membership.status, "pending");
    response = await postJson(`/api/leagues/${approval.league.id}/requests/${thirdProfile.userId}`, secondUserCookie, { action: "approve" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).membership.status, "active");
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(thirdProfile.userId, thirdProfile.userId, "League member privilege check"),
      (error) => error instanceof PlatformRoleError && error.status === 403,
      "An active League Member cannot assign a recovery Super Admin."
    );
    response = await postJson(`/api/leagues/${approval.league.id}/requests/${thirdProfile.userId}`, secondUserCookie, { action: "decline" });
    assert.equal(response.status, 409, "A resolved request cannot be decided twice.");
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/members/${thirdProfile.userId}/role`, {
      method: "PATCH", headers: { cookie: secondUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 403, "An administrator cannot grant administrator privileges.");

    const patchJson = (path, sessionCookie, body) => fetchFromSite(path, {
      method: "PATCH",
      headers: { cookie: sessionCookie, "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const signingTestIp = "203.0.113.77";
    const signingPostJson = (path, sessionCookie, body, clientIp = signingTestIp) => fetchFromSite(path, {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json", "x-forwarded-for": clientIp },
      body: JSON.stringify(body)
    });
    const signingPatchJson = (path, sessionCookie, body) => fetchFromSite(path, {
      method: "PATCH",
      headers: { cookie: sessionCookie, "content-type": "application/json", "x-forwarded-for": signingTestIp },
      body: JSON.stringify(body)
    });
    const createSeason = async (details, sessionCookie = firstUserCookie) => {
      const created = await postJson(`/api/leagues/${approval.league.id}/seasons`, sessionCookie, details);
      assert.equal(created.status, 201, await created.clone().text());
      return (await created.json()).season;
    };
    let signUpTestAddress = 10;
    const signUpPlayer = async (name) => {
      const testAddress = `192.0.2.${signUpTestAddress++}`;
      const created = await fetchFromSite("/api/auth/sign-up/email", {
        method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": testAddress },
        body: JSON.stringify({ name, email: `${name.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomUUID()}@example.test`, password: "correct-horse-battery-staple" })
      });
      assert.equal(created.status, 200, await created.clone().text());
      return cookieFrom(created);
    };
    roleResponse = await postJson(`/api/platform/roles/admins/${platformAdminUserId}`, platformAdminCookie, {
      role: "super_admin"
    });
    assert.equal(roleResponse.status, 403, "A Platform Admin cannot grant a role to themselves or elevate the requested role.");
    const secondPlatformAdminCookie = await signUpPlayer("Platform Role Second Admin");
    const secondPlatformAdminUserResponse = await fetchFromSite("/api/me", { headers: { cookie: secondPlatformAdminCookie } });
    const secondPlatformAdminUserId = (await secondPlatformAdminUserResponse.json()).user.id;
    await platformRoles.grantPlatformAdmin(superAdminUserId, secondPlatformAdminUserId, "Second administrator permission test");
    roleResponse = await postJson(`/api/platform/roles/admins/${secondPlatformAdminUserId}`, platformAdminCookie, {});
    assert.equal(roleResponse.status, 403, "A Platform Admin cannot grant or change another Platform Admin assignment.");
    roleResponse = await fetchFromSite(`/api/platform/roles/admins/${secondPlatformAdminUserId}`, {
      method: "DELETE", headers: { cookie: platformAdminCookie }
    });
    assert.equal(roleResponse.status, 403, "A Platform Admin cannot revoke another Platform Admin assignment.");
    const secondPlatformAdminCleanup = await platformRoles.revokePlatformAdmin(
      superAdminUserId, secondPlatformAdminUserId, "Clean up second administrator permission test"
    );
    assert.equal(secondPlatformAdminCleanup.revoked, true);

    const auditFailureCookie = await signUpPlayer("Platform Role Audit Failure");
    const auditFailureUserResponse = await fetchFromSite("/api/me", { headers: { cookie: auditFailureCookie } });
    const auditFailureUserId = (await auditFailureUserResponse.json()).user.id;
    await database.query(`
      CREATE FUNCTION breakdish_test_fail_platform_role_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.reason = 'force audit write failure' THEN
          RAISE EXCEPTION 'test-only audit write failure' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER breakdish_test_fail_platform_role_audit
        BEFORE INSERT ON platform_role_events
        FOR EACH ROW EXECUTE FUNCTION breakdish_test_fail_platform_role_audit();
    `);
    try {
      await assert.rejects(
        platformRoles.grantPlatformAdmin(superAdminUserId, auditFailureUserId, "force audit write failure"),
        (error) => error.code === "P0001",
        "A failed grant audit insert must abort the role assignment transaction."
      );
      let failedGrantState = await database.query("SELECT count(*)::integer AS count FROM platform_roles WHERE user_id=$1", [auditFailureUserId]);
      assert.equal(failedGrantState.rows[0].count, 0);
      let failedGrantHistory = await database.query("SELECT count(*)::integer AS count FROM platform_role_events WHERE target_user_id=$1", [auditFailureUserId]);
      assert.equal(failedGrantHistory.rows[0].count, 0);

      await platformRoles.grantPlatformAdmin(superAdminUserId, auditFailureUserId, "Grant for revoke rollback test");
      await assert.rejects(
        platformRoles.revokePlatformAdmin(superAdminUserId, auditFailureUserId, "force audit write failure"),
        (error) => error.code === "P0001",
        "A failed revoke audit insert must roll back the role removal."
      );
      failedGrantState = await database.query("SELECT role FROM platform_roles WHERE user_id=$1", [auditFailureUserId]);
      assert.deepEqual(failedGrantState.rows, [{ role: "platform_admin" }]);
      failedGrantHistory = await database.query("SELECT action FROM platform_role_events WHERE target_user_id=$1", [auditFailureUserId]);
      assert.deepEqual(failedGrantHistory.rows, [{ action: "grant" }]);
    } finally {
      await database.query(`
        DROP TRIGGER breakdish_test_fail_platform_role_audit ON platform_role_events;
        DROP FUNCTION breakdish_test_fail_platform_role_audit();
      `);
    }
    const auditFailureCleanup = await platformRoles.revokePlatformAdmin(
      superAdminUserId, auditFailureUserId, "Clean up transaction integration test"
    );
    assert.equal(auditFailureCleanup.revoked, true);

    const assertPlatformRoleMutationsDenied = async (sessionCookie, description) => {
      const grant = await postJson(`/api/platform/roles/admins/${superAdminUserId}`, sessionCookie, { reason: "Unauthorized test" });
      assert.equal(grant.status, 403, `${description} cannot grant a platform role.`);
      const revoke = await fetchFromSite(`/api/platform/roles/admins/${superAdminUserId}`, {
        method: "DELETE", headers: { cookie: sessionCookie, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Unauthorized test" })
      });
      assert.equal(revoke.status, 403, `${description} cannot revoke a platform role.`);
    };
    const ordinaryRoleCookie = await signUpPlayer("Platform Role Ordinary User");
    response = await fetchFromSite("/api/platform/roles/admins", { headers: { cookie: ordinaryRoleCookie } });
    assert.equal(response.status, 403, "An ordinary signed-in user cannot view platform role assignments.");
    await assertPlatformRoleMutationsDenied(ordinaryRoleCookie, "An ordinary user");

    const scopedOwnerCookie = await signUpPlayer("Platform Scope League Owner");
    const scopedOwnerProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: scopedOwnerCookie } });
    const scopedOwnerProfile = (await scopedOwnerProfileResponse.json()).profile;
    const scopedAdminCookie = await signUpPlayer("Platform Scope League Administrator");
    const scopedAdminProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: scopedAdminCookie } });
    const scopedAdminProfile = (await scopedAdminProfileResponse.json()).profile;
    const scopedLeague = await createLeague(scopedOwnerCookie, {
      name: `Platform Scope League ${crypto.randomUUID()}`, joinPolicy: "open"
    });
    response = await postJson(`/api/leagues/${scopedLeague.league.id}/join`, scopedAdminCookie, {});
    assert.ok([200, 201].includes(response.status));
    response = await fetchFromSite(`/api/leagues/${scopedLeague.league.id}/members/${scopedAdminProfile.userId}/role`, {
      method: "PATCH", headers: { cookie: scopedOwnerCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 200);
    assert.notEqual(scopedOwnerProfile.userId, scopedAdminProfile.userId);
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(scopedAdminProfile.userId, recoveryCandidate.userId, "League administrator privilege check"),
      (error) => error instanceof PlatformRoleError && error.status === 403,
      "A League Administrator cannot assign a recovery Super Admin."
    );
    response = await fetchFromSite("/api/platform/roles/admins", { headers: { cookie: scopedOwnerCookie } });
    assert.equal(response.status, 403, "League ownership alone does not grant platform role management.");
    await assertPlatformRoleMutationsDenied(scopedOwnerCookie, "A League Owner without a platform role");
    response = await fetchFromSite("/api/platform/roles/history", { headers: { cookie: scopedAdminCookie } });
    assert.equal(response.status, 403, "League administrator status alone does not grant platform role history access.");
    await assertPlatformRoleMutationsDenied(scopedAdminCookie, "A League Administrator without a platform role");

    const createDoublesEntry = async (leagueId, seasonId, userIds, status = "approved") => {
      const client = await database.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [firstUserId]);
        const inserted = await client.query(
          `INSERT INTO competition_entries(entry_type,league_id,season_id,created_by)
           VALUES('doubles_league',$1,$2,$3) RETURNING id`, [leagueId, seasonId, firstUserId]
        );
        const entryId = inserted.rows[0].id;
        for (const userId of userIds) {
          await client.query(
            `INSERT INTO competition_entry_participants(entry_id,user_id,added_by) VALUES($1,$2,$3)`,
            [entryId, userId, firstUserId]
          );
        }
        if (status === "approved") {
          await client.query("UPDATE competition_entries SET status='payment_confirmed' WHERE id=$1", [entryId]);
          await client.query("UPDATE competition_entries SET status='approved' WHERE id=$1", [entryId]);
        } else if (status !== "pending") {
          await client.query("UPDATE competition_entries SET status=$2 WHERE id=$1", [entryId, status]);
        }
        await client.query("COMMIT");
        return entryId;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };

    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const season = await createSeason({ name: `Winter ${crypto.randomUUID()}`, startsOn: tomorrow, endsOn: "2027-04-30", createdBy: secondProfile.userId });
    assert.equal(season.status, "draft");
    assert.equal(season.leagueId, approval.league.id);
    response = await postJson(`/api/leagues/${approval.league.id}/seasons`, secondUserCookie, { name: season.name.toUpperCase() });
    assert.equal(response.status, 409, "Case-insensitive duplicate season names must not be created.");
    response = await postJson(`/api/seasons/${season.id}/divisions`, thirdUserCookie, { name: "Unauthorised Division" });
    assert.equal(response.status, 403, "A regular league member cannot create divisions.");

    const premierResponse = await postJson(`/api/seasons/${season.id}/divisions`, firstUserCookie, { name: "Premier" });
    assert.equal(premierResponse.status, 201);
    const premier = (await premierResponse.json()).division;
    const secondDivisionResponse = await postJson(`/api/seasons/${season.id}/divisions`, secondUserCookie, { name: "Division Two" });
    assert.equal(secondDivisionResponse.status, 201, "A league administrator can create divisions.");
    const secondDivision = (await secondDivisionResponse.json()).division;
    response = await postJson(`/api/seasons/${season.id}/teams`, firstUserCookie, {
      name: `North Club ${crypto.randomUUID()}`, homeVenue: "The Local Club", divisionId: premier.id
    });
    assert.equal(response.status, 201);
    const northTeam = (await response.json()).team;
    assert.equal(northTeam.leagueId, approval.league.id, "The season route determines the team's league association.");
    response = await postJson(`/api/seasons/${season.id}/teams`, secondUserCookie, { name: `Independent Club ${crypto.randomUUID()}` });
    assert.equal(response.status, 201, "Teams can be created without a division.");
    const independentTeam = (await response.json()).team;
    assert.equal(independentTeam.divisionId, null);

    const otherSeason = await createSeason({ name: `Spring ${crypto.randomUUID()}` });
    const otherDivisionResponse = await postJson(`/api/seasons/${otherSeason.id}/divisions`, firstUserCookie, { name: "Other Premier" });
    assert.equal(otherDivisionResponse.status, 201);
    const otherDivision = (await otherDivisionResponse.json()).division;
    const undatedTeamResponse = await postJson(`/api/seasons/${otherSeason.id}/teams`, firstUserCookie, { name: `Undated ${crypto.randomUUID()}` });
    assert.equal(undatedTeamResponse.status, 201);
    const undatedTeam = (await undatedTeamResponse.json()).team;
    response = await postJson(`/api/teams/${undatedTeam.id}/members`, firstUserCookie, { userId: firstUserId });
    assert.equal(response.status, 409, "Registrations require an official season start date.");
    response = await postJson(`/api/seasons/${season.id}/teams`, firstUserCookie, {
      name: "Wrong Season Team", divisionId: otherDivision.id
    });
    assert.equal(response.status, 400, "A team cannot reference a division from another season.");
    response = await postJson(`/api/seasons/${season.id}/teams`, firstUserCookie, { name: northTeam.name.toUpperCase(), divisionId: secondDivision.id });
    assert.equal(response.status, 409, "Team names must be unique within a season regardless of division.");

    const seasonRow = await database.query(
      "SELECT league_id, created_by, status FROM seasons WHERE id = $1", [season.id]
    );
    assert.deepEqual(seasonRow.rows[0], { league_id: approval.league.id, created_by: firstUserId, status: "draft" },
      "Season ownership and league association must come from the authenticated request and route.");
    const teamRows = await database.query(
      "SELECT league_id, season_id, division_id FROM teams WHERE id = $1", [northTeam.id]
    );
    assert.deepEqual(teamRows.rows[0], { league_id: approval.league.id, season_id: season.id, division_id: premier.id });
    await assert.rejects(
      database.query(
        "INSERT INTO teams (league_id,season_id,name,created_by) VALUES ($1,$2,$3,$4)",
        [open.league.id, season.id, `Cross League ${crypto.randomUUID()}`, firstUserId]
      ),
      (error) => error.code === "23503" && error.constraint === "teams_season_league_fk",
      "The database must reject a team whose league does not own its season."
    );

    response = await patchJson(`/api/seasons/${season.id}`, firstUserCookie, { status: "completed" });
    assert.equal(response.status, 409, "A draft season cannot skip directly to completed.");
    response = await patchJson(`/api/seasons/${season.id}`, thirdUserCookie, { status: "active" });
    assert.equal(response.status, 403, "Only a league owner or administrator can change season status.");
    response = await patchJson(`/api/seasons/${season.id}`, secondUserCookie, { status: "active" });
    assert.equal(response.status, 200, "An administrator can activate a draft season.");
    response = await patchJson(`/api/seasons/${season.id}`, firstUserCookie, { status: "draft" });
    assert.equal(response.status, 409, "An active season cannot move backward to draft.");
    response = await postJson(`/api/seasons/${season.id}/divisions`, firstUserCookie, { name: "Late Division" });
    assert.equal(response.status, 409, "Division structure is frozen once a season is active.");
    response = await patchJson(`/api/teams/${northTeam.id}`, firstUserCookie, { name: "Renamed Too Late" });
    assert.equal(response.status, 409, "A team's season identity cannot change after activation.");

    const fourthUserCookie = await signUpPlayer("Fourth Player");
    response = await postJson(`/api/leagues/${approval.league.id}/join`, fourthUserCookie, {});
    assert.equal(response.status, 201);
    const fourthProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: fourthUserCookie } });
    const fourthProfile = (await fourthProfileResponse.json()).profile;
    response = await postJson(`/api/leagues/${approval.league.id}/requests/${fourthProfile.userId}`, firstUserCookie, { action: "approve" });
    assert.equal(response.status, 200, "Only an approved active league member may be eligible for a roster.");

    const fifthUserCookie = await signUpPlayer("Fifth Player");
    const fifthProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: fifthUserCookie } });
    const fifthProfile = (await fifthProfileResponse.json()).profile;
    const concurrentRosterChanges = await Promise.all([
      postJson(`/api/teams/${northTeam.id}/members`, firstUserCookie, { userId: thirdProfile.userId }),
      postJson(`/api/teams/${northTeam.id}/members`, firstUserCookie, { userId: thirdProfile.userId })
    ]);
    assert.ok(concurrentRosterChanges.every((item) => [200, 201].includes(item.status)), "Concurrent duplicate roster changes should be safe and idempotent.");
    const rosterResponses = await Promise.all(concurrentRosterChanges.map((item) => item.json()));
    assert.equal(rosterResponses.filter((item) => item.repeated).length, 1);
    response = await postJson(`/api/teams/${northTeam.id}/members`, firstUserCookie, { userId: secondProfile.userId });
    assert.equal(response.status, 201);
    response = await fetchFromSite("/api/me/leagues", { headers: { cookie: secondUserCookie } });
    const overlappingMembership = (await response.json()).leagues.find((league) => league.id === approval.league.id);
    assert.equal(overlappingMembership?.viewerMembership.role, "administrator");
    assert.equal(overlappingMembership?.viewerIsPlayer, true,
      "An administrator with an active team registration must appear in both My Leagues and Admin.");
    response = await fetchFromSite("/api/me/managed-leagues", { headers: { cookie: secondUserCookie } });
    assert.equal((await response.json()).leagues.find((league) => league.id === approval.league.id)?.viewerMembership.role, "administrator");
    response = await postJson(`/api/teams/${northTeam.id}/members`, thirdUserCookie, { userId: fourthProfile.userId });
    assert.equal(response.status, 403, "A player cannot edit a roster unless they are its captain or a league manager.");
    response = await postJson(`/api/teams/${northTeam.id}/members`, firstUserCookie, { userId: fifthProfile.userId });
    assert.equal(response.status, 409, "Roster additions require active membership in the same league.");
    await assert.rejects(
      database.query(
        "INSERT INTO team_memberships (team_id,user_id,role,status) VALUES ($1,$2,'player','active')",
        [northTeam.id, fifthProfile.userId]
      ),
      (error) => error.code === "23514" && error.constraint === "team_member_active_league_membership",
      "The database trigger must reject an ineligible active team member even if the API is bypassed."
    );

    response = await fetchFromSite(`/api/teams/${northTeam.id}/eligible-players`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    const eligiblePlayers = (await response.json()).players;
    assert.ok(eligiblePlayers.some((player) => player.id === thirdProfile.userId && player.onTeam));
    assert.ok(eligiblePlayers.some((player) => player.id === fifthProfile.userId) === false,
      "Non-members of the league must not appear in eligible roster choices.");

    response = await fetchFromSite(`/api/teams/${northTeam.id}/captain`, {
      method: "PUT", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ userId: fifthProfile.userId })
    });
    assert.equal(response.status, 409, "A captain must be selected from the active team roster.");
    response = await fetchFromSite(`/api/teams/${northTeam.id}/captain`, {
      method: "PUT", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ userId: thirdProfile.userId })
    });
    assert.equal(response.status, 200);
    response = await fetchFromSite("/api/me/managed-leagues", { headers: { cookie: thirdUserCookie } });
    assert.equal((await response.json()).leagues.some((league) => league.id === approval.league.id), false,
      "Team captaincy alone must not grant the league-wide Admin role.");
    response = await fetchFromSite("/api/platform/roles/admins", { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 403, "Team captaincy alone does not grant platform role management.");
    await assertPlatformRoleMutationsDenied(thirdUserCookie, "A Team Captain without a platform role");
    await assert.rejects(
      platformRoles.assignRecoverySuperAdmin(thirdProfile.userId, fourthProfile.userId, "Team captain privilege check"),
      (error) => error instanceof PlatformRoleError && error.status === 403,
      "A Team Captain cannot assign a recovery Super Admin."
    );
    await assert.rejects(
      database.query("UPDATE team_memberships SET role = 'captain' WHERE team_id = $1 AND user_id = $2", [northTeam.id, secondProfile.userId]),
      (error) => error.code === "23505" && error.constraint === "team_memberships_single_active_captain",
      "The database must prevent two active captains from being assigned concurrently."
    );
    response = await postJson(`/api/teams/${northTeam.id}/members`, thirdUserCookie, { userId: fourthProfile.userId });
    assert.equal(response.status, 201, "The assigned captain can add an active member of the same league.");
    response = await postJson(`/api/teams/${independentTeam.id}/transfers`, thirdUserCookie, { userId: fourthProfile.userId });
    assert.equal(response.status, 403, "A team captain cannot transfer players between teams.");
    response = await postJson(`/api/teams/${northTeam.id}/members`, thirdUserCookie, { userId: fifthProfile.userId });
    assert.equal(response.status, 409, "A captain cannot add a player who has not joined the league.");
    response = await postJson(`/api/teams/${independentTeam.id}/members`, thirdUserCookie, { userId: fourthProfile.userId });
    assert.equal(response.status, 403, "A captain cannot manage another team's roster.");
    response = await fetchFromSite(`/api/teams/${northTeam.id}/members/${thirdProfile.userId}`, {
      method: "DELETE", headers: { cookie: thirdUserCookie }
    });
    assert.equal(response.status, 403, "A captain cannot remove a captain assignment.");

    response = await fetchFromSite(`/api/teams/${northTeam.id}/captain`, {
      method: "PUT", headers: { cookie: secondUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ userId: secondProfile.userId })
    });
    assert.equal(response.status, 200, "An administrator can reassign the captain from the active roster.");
    const captainRows = await database.query(
      `SELECT user_id, role FROM team_memberships WHERE team_id = $1 AND status = 'active' AND role = 'captain'`,
      [northTeam.id]
    );
    assert.deepEqual(captainRows.rows, [{ user_id: secondProfile.userId, role: "captain" }],
      "There must be only one active captain after a reassignment.");
    response = await fetchFromSite(`/api/teams/${northTeam.id}/captain`, {
      method: "DELETE", headers: { cookie: thirdUserCookie }
    });
    assert.equal(response.status, 403, "A team captain cannot unassign captains.");
    response = await fetchFromSite(`/api/teams/${northTeam.id}/captain`, {
      method: "DELETE", headers: { cookie: firstUserCookie }
    });
    assert.equal(response.status, 200, "A league owner can unassign the current captain.");

    response = await signingPostJson(`/api/leagues/${approval.league.id}/join`, fifthUserCookie, {});
    assert.equal(response.status, 201, "A player can request membership before signing for a team.");
    await response.json();
    response = await signingPostJson(`/api/leagues/${approval.league.id}/requests/${fifthProfile.userId}`, firstUserCookie, { action: "approve" });
    assert.equal(response.status, 200);

    const createSigningTeam = async (seasonId, name) => {
      const created = await signingPostJson(`/api/seasons/${seasonId}/teams`, firstUserCookie, { name: `${name} ${crypto.randomUUID()}` });
      assert.equal(created.status, 201, await created.clone().text());
      return (await created.json()).team;
    };
    const preseasonResponse = await signingPostJson(`/api/leagues/${approval.league.id}/seasons`, firstUserCookie, { name: `Preseason ${crypto.randomUUID()}`, startsOn: tomorrow });
    assert.equal(preseasonResponse.status, 201, await preseasonResponse.clone().text());
    const preseasonSeason = (await preseasonResponse.json()).season;
    const preseasonTeam = await createSigningTeam(preseasonSeason.id, "Preseason Team");
    response = await signingPostJson(`/api/teams/${preseasonTeam.id}/members`, firstUserCookie, { userId: thirdProfile.userId });
    assert.equal(response.status, 201);
    const preseasonRegistration = await database.query(
      "SELECT signing_type FROM team_registrations WHERE team_id=$1 AND user_id=$2 AND ended_at IS NULL",
      [preseasonTeam.id, thirdProfile.userId]
    );
    assert.equal(preseasonRegistration.rows[0].signing_type, "preseason", "A signing before the official start date is free.");
    response = await signingPatchJson(`/api/seasons/${preseasonSeason.id}`, firstUserCookie, { startsOn: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10) });
    assert.equal(response.status, 409, "The official start date cannot be moved after registrations begin.");

    const signingSeasonResponse = await signingPostJson(`/api/leagues/${approval.league.id}/seasons`, firstUserCookie, { name: `Signing Rules ${crypto.randomUUID()}`, startsOn: yesterday });
    assert.equal(signingSeasonResponse.status, 201, await signingSeasonResponse.clone().text());
    const signingSeason = (await signingSeasonResponse.json()).season;
    const sourceTeam = await createSigningTeam(signingSeason.id, "Transfer Source");
    const cappedTeam = await createSigningTeam(signingSeason.id, "Capped Team");
    const receivingTeam = await createSigningTeam(signingSeason.id, "Receiving Team");
    const concurrentTeamOne = await createSigningTeam(signingSeason.id, "Concurrent Team One");
    const concurrentTeamTwo = await createSigningTeam(signingSeason.id, "Concurrent Team Two");
    const concurrentTeamThree = await createSigningTeam(signingSeason.id, "Concurrent Team Three");
    response = await signingPostJson(`/api/teams/${sourceTeam.id}/members`, firstUserCookie, { userId: firstUserId, reason: "x".repeat(501) });
    assert.equal(response.status, 400, "Invalid signing requests are rejected before database writes.");
    response = await signingPostJson(`/api/teams/${sourceTeam.id}/members`, firstUserCookie, { userId: firstUserId, startedAt: "2000-01-01T00:00:00Z" });
    assert.equal(response.status, 201, "The first post-start signing is accepted.");
    const nonBackdated = await database.query("SELECT started_at >= now() - interval '1 minute' AS current_time FROM team_registrations WHERE team_id=$1 AND user_id=$2 AND ended_at IS NULL", [sourceTeam.id, firstUserId]);
    assert.equal(nonBackdated.rows[0].current_time, true, "Client supplied dates cannot backdate a signing.");
    for (const playerId of [secondProfile.userId, thirdProfile.userId, fourthProfile.userId]) {
      response = await signingPostJson(`/api/teams/${cappedTeam.id}/members`, firstUserCookie, { userId: playerId });
      assert.equal(response.status, 201, "Each of the first three post-start signings is accepted.");
    }
    response = await signingPostJson(`/api/teams/${cappedTeam.id}/transfers`, firstUserCookie, { userId: firstUserId, reason: "Test transfer" });
    assert.equal(response.status, 409, "A transfer into a team consumes a signing slot and the fourth is rejected.");
    let registrationState = await database.query(
      "SELECT team_id,ended_at FROM team_registrations WHERE league_id=$1 AND season_id=$2 AND user_id=$3 ORDER BY started_at",
      [approval.league.id, signingSeason.id, firstUserId]
    );
    assert.equal(registrationState.rows.length, 1);
    assert.equal(registrationState.rows[0].team_id, sourceTeam.id);
    assert.equal(registrationState.rows[0].ended_at, null, "A failed transfer leaves the source registration intact.");

    response = await signingPostJson(`/api/teams/${receivingTeam.id}/transfers`, firstUserCookie, { userId: firstUserId, reason: "Approved move" });
    assert.equal(response.status, 201, "A league owner can atomically transfer a player.");
    assert.equal((await response.json()).signing.signing_type, "transfer");
    response = await signingPostJson(`/api/teams/${receivingTeam.id}/members`, firstUserCookie, { userId: firstUserId });
    assert.equal(response.status, 200, "Repeating an active signing is idempotent and does not use another slot.");
    response = await fetchFromSite(`/api/teams/${receivingTeam.id}/members/${firstUserId}`, { method: "DELETE", headers: { cookie: firstUserCookie, "x-forwarded-for": signingTestIp } });
    assert.equal(response.status, 200);
    response = await fetchFromSite(`/api/teams/${receivingTeam.id}/members/${firstUserId}`, { method: "DELETE", headers: { cookie: firstUserCookie, "x-forwarded-for": signingTestIp } });
    assert.equal(response.status, 404, "Repeated removal is rejected and does not alter history.");
    response = await signingPostJson(`/api/teams/${receivingTeam.id}/members`, firstUserCookie, { userId: firstUserId, reason: "Return signing one" });
    assert.equal(response.status, 201, "A former player can sign back on and consume another slot.");
    assert.equal((await response.json()).signing.signing_type, "return_signing");
    response = await fetchFromSite(`/api/teams/${receivingTeam.id}/members/${firstUserId}`, { method: "DELETE", headers: { cookie: firstUserCookie, "x-forwarded-for": signingTestIp } });
    assert.equal(response.status, 200);
    response = await signingPostJson(`/api/teams/${receivingTeam.id}/members`, firstUserCookie, { userId: firstUserId, reason: "Return signing two" });
    assert.equal(response.status, 201);
    response = await fetchFromSite(`/api/teams/${receivingTeam.id}/members/${firstUserId}`, { method: "DELETE", headers: { cookie: firstUserCookie, "x-forwarded-for": signingTestIp } });
    assert.equal(response.status, 200);
    response = await signingPostJson(`/api/teams/${receivingTeam.id}/members`, firstUserCookie, { userId: fifthProfile.userId });
    assert.equal(response.status, 409, "Transfers and repeat signings permanently consume all three team slots.");
    const registrationHistory = await database.query(
      "SELECT id,signing_type,started_at,ended_at,authorized_by FROM team_registrations WHERE team_id=$1 AND user_id=$2 ORDER BY started_at",
      [receivingTeam.id, firstUserId]
    );
    assert.equal(registrationHistory.rows.length, 3);
    assert.deepEqual(registrationHistory.rows.map(({ signing_type }) => signing_type), ["transfer", "return_signing", "return_signing"]);
    assert.equal(registrationHistory.rows.every((entry) => entry.authorized_by === firstUserId), true);
    assert.equal(registrationHistory.rows.every((entry) => entry.ended_at !== null), true, "Removals preserve signed registration history.");
    const transferredOut = await database.query(
      "SELECT end_event_type,ended_by,end_reason FROM team_registrations WHERE team_id=$1 AND user_id=$2 AND ended_at IS NOT NULL",
      [sourceTeam.id, firstUserId]
    );
    assert.deepEqual(transferredOut.rows[0], { end_event_type: "transferred_out", ended_by: firstUserId, end_reason: "Approved move" });
    response = await fetchFromSite(`/api/teams/${receivingTeam.id}/signing-history`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    const teamEvents = (await response.json()).events;
    assert.ok(teamEvents.length >= 6, "The manager can inspect signing and end events after roster changes.");
    await assert.rejects(
      database.query("DELETE FROM team_registrations WHERE id=$1", [registrationHistory.rows[0].id]),
      (error) => error.code === "55000" && error.constraint === "team_registration_history_immutable",
      "Registration rows cannot be erased after removal or transfer."
    );
    await assert.rejects(
      database.query("DELETE FROM team_registration_events WHERE id=$1", [teamEvents[0].id]),
      (error) => error.code === "55000",
      "Registration events are append-only."
    );

    const competingSignings = await Promise.all([
      signingPostJson(`/api/teams/${concurrentTeamOne.id}/members`, firstUserCookie, { userId: fifthProfile.userId }),
      signingPostJson(`/api/teams/${concurrentTeamTwo.id}/members`, firstUserCookie, { userId: fifthProfile.userId })
    ]);
    assert.equal(competingSignings.filter((item) => item.status === 201).length, 1, "Concurrent signings to different teams serialize to one active registration.");
    assert.equal(competingSignings.filter((item) => item.status === 409).length, 1);
    const winningTeam = competingSignings[0].status === 201 ? concurrentTeamOne : concurrentTeamTwo;
    const transferDestinations = [concurrentTeamOne, concurrentTeamTwo, concurrentTeamThree]
      .filter((team) => team.id !== winningTeam.id);
    assert.equal(transferDestinations.length, 2,
      "The sequential transfer test must use two distinct destinations other than the initial signing team.");
    const racingTransfers = await Promise.all([
      ...transferDestinations.map((team) =>
        signingPostJson(`/api/teams/${team.id}/transfers`, firstUserCookie, { userId: fifthProfile.userId })
      )
    ]);
    const racingTransferResults = await Promise.all(racingTransfers.map(async (item) => ({ status: item.status, body: await item.clone().text() })));
    assert.ok(racingTransfers.every((item) => item.status === 201),
      `Concurrent authorised transfers are serialized as sequential, non-overlapping history: ${JSON.stringify(racingTransferResults)}`);
    const transferHistory = await database.query(
      `SELECT team_id,signing_type,started_at,ended_at,end_event_type FROM team_registrations
       WHERE league_id=$1 AND season_id=$2 AND user_id=$3 ORDER BY started_at,id`,
      [approval.league.id, signingSeason.id, fifthProfile.userId]
    );
    assert.equal(transferHistory.rows.length, 3, "The initial signing and both transfers are recorded exactly once.");
    assert.equal(new Set(transferHistory.rows.map(({ team_id }) => team_id)).size, 3,
      "Each transfer history entry belongs to its distinct destination team.");
    assert.deepEqual(transferHistory.rows.map(({ signing_type }) => signing_type), ["new_signing", "transfer", "transfer"]);
    assert.equal(transferHistory.rows.slice(0, -1).every((registration, index) =>
      registration.ended_at !== null && registration.end_event_type === "transferred_out" &&
      registration.ended_at <= transferHistory.rows[index + 1].started_at
    ), true, "Each prior registration ends no later than its successor begins.");
    const transferEventCount = await database.query(
      `SELECT count(*)::integer AS count FROM team_registration_events e
       JOIN team_registrations r ON r.id=e.registration_id
       WHERE r.league_id=$1 AND r.season_id=$2 AND r.user_id=$3`,
      [approval.league.id, signingSeason.id, fifthProfile.userId]
    );
    assert.equal(transferEventCount.rows[0].count, 5,
      "The initial signing and two transfers preserve one signed and one transfer-out audit event per operation.");
    const activeRegistration = await database.query(
      "SELECT team_id FROM team_registrations WHERE league_id=$1 AND season_id=$2 AND user_id=$3 AND ended_at IS NULL",
      [approval.league.id, signingSeason.id, fifthProfile.userId]
    );
    assert.equal(activeRegistration.rows.length, 1);
    const overlapCount = await database.query(
      `SELECT count(*)::integer AS count FROM team_registrations a JOIN team_registrations b
       ON a.league_id=b.league_id AND a.season_id=b.season_id AND a.user_id=b.user_id AND a.id<b.id
       AND tstzrange(a.started_at,coalesce(a.ended_at,'infinity'::timestamptz),'[)') &&
           tstzrange(b.started_at,coalesce(b.ended_at,'infinity'::timestamptz),'[)')
       WHERE a.league_id=$1 AND a.season_id=$2`,
      [approval.league.id, signingSeason.id]
    );
    assert.equal(overlapCount.rows[0].count, 0, "Registration intervals never overlap, including concurrent transfers.");

    response = await fetchFromSite(`/api/leagues/${approval.league.id}/competition`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    let competition = (await response.json()).competition;
    assert.ok(competition.seasons.some((item) => item.id === season.id && item.divisions.some((division) => division.id === premier.id)));
    assert.ok(competition.seasons.find((item) => item.id === season.id).teams.some((item) => item.id === independentTeam.id && item.divisionId === null));
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/competition`);
    assert.equal(response.status, 200);
    competition = (await response.json()).competition;
    assert.equal(competition.seasons.some((item) => item.id === otherSeason.id), false,
      "Draft seasons remain private to league managers.");

    // Match Engine Phase 1 uses only the disposable local PostgreSQL test database.
    // The production mutation limiter is per client IP. Give this long-running
    // integration flow deterministic TEST-NET identities so unrelated scenarios
    // do not consume one another's rate-limit budget; server.test.js covers the
    // actual per-IP limit separately.
    const matchMutationTestNetworks = ["192.0.2", "198.51.100", "203.0.113"];
    let matchMutationTestIpOrdinal = 0;
    const nextMatchMutationTestIp = () => {
      const networkIndex = Math.floor(matchMutationTestIpOrdinal / 254);
      if (networkIndex >= matchMutationTestNetworks.length) {
        throw new Error("The integration test exhausted its reserved mutation test identities.");
      }
      const hostOctet = (matchMutationTestIpOrdinal % 254) + 1;
      matchMutationTestIpOrdinal += 1;
      return `${matchMutationTestNetworks[networkIndex]}.${hostOctet}`;
    };
    const matchPostJson = (path, sessionCookie, body, extraHeaders = {}) => fetchFromSite(path, {
      method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "x-forwarded-for": nextMatchMutationTestIp(), ...extraHeaders },
      body: JSON.stringify(body)
    });
    const createPracticeThroughInvitation = async ({ creatorCookie = firstUserCookie, recipientCookie = secondUserCookie,
      raceTo = 1, frames, framePattern, formatName = "Local Practice invitation" }) => {
      const issue = await matchPostJson("/api/me/practice-invitations", creatorCookie, {
        raceTo, ...(frames ? { frames } : {}), ...(framePattern ? { framePattern } : {}), formatName
      });
      assert.equal(issue.status, 201, await issue.clone().text());
      const issued = await issue.json();
      assert.equal(typeof issued.shareToken, "string");
      const accepted = await matchPostJson("/api/practice-invitations/respond", recipientCookie,
        { token: issued.shareToken, decision: "accept" });
      assert.equal(accepted.status, 200, await accepted.clone().text());
      const confirmed = await matchPostJson(`/api/me/practice-invitations/${issued.invitation.id}/confirm`, creatorCookie, {});
      assert.equal(confirmed.status, 201, await confirmed.clone().text());
      return { match: (await confirmed.json()).match, invitationId: issued.invitation.id };
    };
    const matchPutJson = (path, sessionCookie, body) => fetchFromSite(path, {
      method: "PUT", headers: { cookie: sessionCookie, "content-type": "application/json", "x-forwarded-for": nextMatchMutationTestIp() },
      body: JSON.stringify(body)
    });
    const matchPatchJson = (path, sessionCookie, body) => fetchFromSite(path, {
      method: "PATCH", headers: { cookie: sessionCookie, "content-type": "application/json", "x-forwarded-for": nextMatchMutationTestIp() },
      body: JSON.stringify(body)
    });
    const matchSeasonResponse = await signingPostJson(`/api/leagues/${approval.league.id}/seasons`, firstUserCookie, {
      name: `Match Engine ${crypto.randomUUID()}`, startsOn: yesterday, endsOn: "2027-10-13"
    });
    assert.equal(matchSeasonResponse.status, 201, await matchSeasonResponse.clone().text());
    const matchSeason = (await matchSeasonResponse.json()).season;
    const homeMatchTeam = await createSigningTeam(matchSeason.id, "Match Home");
    const awayMatchTeam = await createSigningTeam(matchSeason.id, "Match Away");
    for (const [team, playerId] of [
      [homeMatchTeam, firstUserId], [homeMatchTeam, secondProfile.userId],
      [awayMatchTeam, thirdProfile.userId], [awayMatchTeam, fourthProfile.userId]
    ]) {
      response = await signingPostJson(`/api/teams/${team.id}/members`, firstUserCookie, { userId: playerId });
      assert.equal(response.status, 201, await response.clone().text());
    }
    const homePlayerRole = await database.query(
      "SELECT role FROM team_memberships WHERE team_id=$1 AND user_id=$2 AND status='active'", [homeMatchTeam.id, firstUserId]
    );
    assert.equal(homePlayerRole.rows[0]?.role, "player", "The home-side scorer is not a captain.");
    const otherMatchTeam = await createSigningTeam(matchSeason.id, "Match Other");
    response = await signingPostJson(`/api/teams/${otherMatchTeam.id}/members`, firstUserCookie, { userId: fifthProfile.userId });
    assert.equal(response.status, 201, await response.clone().text());
    response = await fetchFromSite("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.246" },
      body: JSON.stringify({
        name: "Other League Match Player",
        email: `other-league-match-${crypto.randomUUID()}@example.test`,
        password: "correct-horse-battery-staple"
      })
    });
    assert.equal(response.status, 200, await response.clone().text());
    const otherLeaguePlayerCookie = cookieFrom(response);
    response = await signingPostJson(`/api/leagues/${open.league.id}/join`, otherLeaguePlayerCookie, {});
    assert.ok([200, 201].includes(response.status), await response.clone().text());
    const otherLeaguePlayerSession = await fetchFromSite("/api/me", { headers: { cookie: otherLeaguePlayerCookie } });
    const otherLeaguePlayerId = (await otherLeaguePlayerSession.json()).user.id;
    response = await fetchFromSite(`/api/leagues/${open.league.id}/members/${otherLeaguePlayerId}/role`, {
      method: "PATCH", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 200, "The other account has administrator authority only in its own league.");

    const formatV1Frames = ["singles", "singles", "doubles", "singles", "doubles"].map((type) => ({ type }));
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Invalid Race-to frame count", raceTo: 3, frames: formatV1Frames.slice(0, 3)
    });
    assert.equal(response.status, 400, "The API rejects a Race-to target unless the format has exactly 2N−1 possible frames.");
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Match engine integration format v1", raceTo: 3, frames: formatV1Frames
    });
    assert.equal(response.status, 200, await response.clone().text());
    const savedRaceFormat = (await response.json()).format;
    await assert.rejects(
      database.query("UPDATE league_match_format_templates SET race_to=2 WHERE id=$1", [savedRaceFormat.id]),
      (error) => error.code === "55000" && /published league match format versions are immutable/i.test(error.message),
      "The existing database guard keeps a published format version immutable; Race-to changes require a new version."
    );
    const invalidDraftClient = await database.connect();
    let invalidDraftGuardError;
    try {
      await invalidDraftClient.query("BEGIN");
      const invalidDraft = await invalidDraftClient.query(
        `INSERT INTO league_match_format_templates(league_id,version,name,race_to,created_by)
         VALUES($1,$2,$3,$4,$5) RETURNING id`,
        [approval.league.id, savedRaceFormat.version + 1, "Invalid unpublished draft", 3, firstUserId]
      );
      for (const [index, frame] of formatV1Frames.slice(0, 3).entries()) {
        await invalidDraftClient.query(
          `INSERT INTO league_match_format_template_frames(template_id,frame_number,frame_type)
           VALUES($1,$2,$3)`,
          [invalidDraft.rows[0].id, index + 1, frame.type]
        );
      }
      try {
        await invalidDraftClient.query("SET CONSTRAINTS ALL IMMEDIATE");
      } catch (error) {
        invalidDraftGuardError = error;
      }
      await invalidDraftClient.query("ROLLBACK");
    } finally {
      try { await invalidDraftClient.query("ROLLBACK"); } catch { /* Preserve the original test result. */ }
      invalidDraftClient.release();
    }
    assert.equal(invalidDraftGuardError?.code, "23514",
      "The deferred database guard rejects an unpublished Race-to draft with too few possible frames.");
    assert.equal(invalidDraftGuardError?.constraint, "match_format_race_frame_count");
    const unchangedRaceFormat = await fetchFromSite(`/api/leagues/${approval.league.id}/match-format`);
    assert.equal((await unchangedRaceFormat.json()).format.raceTo, 3,
      "Rejected direct mutation and rolled-back invalid draft both preserve the published saved format.");
    const templateCountBeforeOverLimit = await database.query(
      "SELECT count(*)::integer AS count FROM league_match_format_templates WHERE league_id=$1",
      [approval.league.id]
    );
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Rejected over-ceiling format", raceTo: 251, framePattern: [{ type: "singles" }]
    });
    assert.equal(response.status, 400, await response.clone().text());
    assert.match((await response.json()).error, /Race-to target from 1 to 250/i);
    const unchangedAfterOverLimit = await fetchFromSite(`/api/leagues/${approval.league.id}/match-format`);
    assert.equal((await unchangedAfterOverLimit.json()).format.raceTo, 3,
      "The API rejects Race to 251 before changing the published default.");
    const templateCountAfterOverLimit = await database.query(
      "SELECT count(*)::integer AS count FROM league_match_format_templates WHERE league_id=$1",
      [approval.league.id]
    );
    assert.deepEqual(templateCountAfterOverLimit.rows, templateCountBeforeOverLimit.rows,
      "An API target above the per-match frame ceiling creates no format template.");
    await assert.rejects(
      database.query(
        `INSERT INTO league_match_format_templates(league_id,version,name,race_to,created_by)
         VALUES($1,$2,$3,$4,$5)`,
        [approval.league.id, savedRaceFormat.version + 1, "Direct database over-ceiling format", 251, firstUserId]
      ),
      (error) => error.code === "23514" && error.constraint === "match_format_race_to_required",
      "The database itself rejects a direct Race-to target above 250."
    );

    const roundRobinPostJson = (path, sessionCookie, body) => fetchFromSite(path, {
      method: "POST", headers: { cookie: sessionCookie, "content-type": "application/json", "x-forwarded-for": "203.0.113.244" },
      body: JSON.stringify(body)
    });
    // Keep this fixture-setup workflow in its own synthetic test IP bucket.
    // It does not change production proxy/IP handling or any rate-limit value.
    const roundRobinMutationTestIp = "203.0.113.78";
    const rrPath = `/api/leagues/${approval.league.id}/seasons`;
    const rrSeasonResponse = await signingPostJson(rrPath, firstUserCookie, {
      name: `Round Robin ${crypto.randomUUID()}`, startsOn: tomorrow, endsOn: "2027-10-13"
    }, roundRobinMutationTestIp);
    assert.equal(rrSeasonResponse.status, 201, await rrSeasonResponse.clone().text());
    const rrSeason = (await rrSeasonResponse.json()).season;
    const createRoundRobinDivision = async (name) => {
      const created = await signingPostJson(`/api/seasons/${rrSeason.id}/divisions`, firstUserCookie, { name }, roundRobinMutationTestIp);
      assert.equal(created.status, 201, await created.clone().text());
      return (await created.json()).division;
    };
    const rrTeamDivision = await createRoundRobinDivision("Round Robin Teams");
    const rrTeamReturnDivision = await createRoundRobinDivision("Round Robin Return Leg");
    const rrSinglesDivision = await createRoundRobinDivision("Round Robin Singles");
    const rrDoublesDivision = await createRoundRobinDivision("Round Robin Doubles");
    const createRoundRobinTeam = async (divisionId, label, homeVenue) => {
      const created = await signingPostJson(`/api/seasons/${rrSeason.id}/teams`, firstUserCookie, {
        name: `${label} ${crypto.randomUUID()}`, divisionId, homeVenue
      }, roundRobinMutationTestIp);
      assert.equal(created.status, 201, await created.clone().text());
      return (await created.json()).team;
    };
    const rrTeams = [];
    for (let index = 1; index <= 5; index++) rrTeams.push(await createRoundRobinTeam(rrTeamDivision.id, `RR Team ${index}`, `Venue ${index}`));
    const rrReturnTeams = [];
    for (let index = 1; index <= 4; index++) rrReturnTeams.push(await createRoundRobinTeam(rrTeamReturnDivision.id, `RR Return Team ${index}`, `Return Venue ${index}`));

    const sixthRegistration = await fetchFromSite("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.243" },
      body: JSON.stringify({
        name: "Sixth RR Player", email: `sixth-rr-${crypto.randomUUID()}@example.test`,
        password: "correct-horse-battery-staple"
      })
    });
    assert.equal(sixthRegistration.status, 200, await sixthRegistration.clone().text());
    const sixthUserCookie = cookieFrom(sixthRegistration);
    const sixthProfileResponse = await fetchFromSite("/api/me/profile", { headers: { cookie: sixthUserCookie } });
    assert.equal(sixthProfileResponse.status, 200);
    const sixthProfile = (await sixthProfileResponse.json()).profile;
    response = await signingPostJson(`/api/leagues/${approval.league.id}/join`, sixthUserCookie, {});
    assert.equal(response.status, 201);
    response = await signingPostJson(`/api/leagues/${approval.league.id}/requests/${sixthProfile.userId}`, firstUserCookie, { action: "approve" });
    assert.equal(response.status, 200);

    const createSinglesEntry = async (userId, entryStatus = "approved") => {
      const entryClient = await database.connect();
      try {
        await entryClient.query("BEGIN");
        await entryClient.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [firstUserId]);
        const inserted = await entryClient.query(
          `INSERT INTO competition_entries(entry_type,league_id,season_id,created_by)
           VALUES('singles_league',$1,$2,$3) RETURNING id`, [approval.league.id, rrSeason.id, firstUserId]
        );
        const entryId = inserted.rows[0].id;
        await entryClient.query(
          "INSERT INTO competition_entry_participants(entry_id,user_id,added_by) VALUES($1,$2,$3)",
          [entryId, userId, firstUserId]
        );
        if (entryStatus === "approved") {
          await entryClient.query("UPDATE competition_entries SET status='payment_confirmed' WHERE id=$1", [entryId]);
          await entryClient.query("UPDATE competition_entries SET status='approved' WHERE id=$1", [entryId]);
        }
        await entryClient.query("COMMIT");
        return entryId;
      } catch (error) {
        await entryClient.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        entryClient.release();
      }
    };
    const rrSingles = [firstUserId, secondProfile.userId, thirdProfile.userId];
    for (const playerId of rrSingles) await createSinglesEntry(playerId);
    const pendingSinglesPlayerId = fourthProfile.userId;
    await createSinglesEntry(pendingSinglesPlayerId, "pending");
    const rrDoublesEntries = [
      await createDoublesEntry(approval.league.id, rrSeason.id, [firstUserId, secondProfile.userId]),
      await createDoublesEntry(approval.league.id, rrSeason.id, [thirdProfile.userId, fourthProfile.userId]),
      await createDoublesEntry(approval.league.id, rrSeason.id, [fifthProfile.userId, sixthProfile.userId])
    ];

    const rrParticipantsPath = `/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/participants`;
    response = await fetchFromSite(rrParticipantsPath);
    assert.equal(response.status, 401, "Anonymous visitors cannot read organiser participant choices.");
    response = await fetchFromSite(rrParticipantsPath, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 403, "Ordinary members cannot read organiser participant choices.");
    response = await fetchFromSite(rrParticipantsPath, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const rrEligible = (await response.json()).participants;
    assert.equal(rrEligible.teams.length, 9);
    assert.equal(rrEligible.singles.length, 3, "Only approved Singles League entries are selectable.");
    assert.equal(rrEligible.singles.some((entry) => entry.id === pendingSinglesPlayerId), false);
    assert.deepEqual(rrEligible.doubles.map((entry) => entry.id).sort(), rrDoublesEntries.sort());
    assert.ok(rrEligible.doubles.every((entry) => entry.players.length === 2));

    const rrStartAt = new Date(Date.now() + 45 * 86400000).toISOString();
    const teamRoundRobin = {
      type: "team_league", divisionId: rrTeamDivision.id, meetings: 1,
      participantIds: rrTeams.map((team) => team.id), firstScheduledAt: rrStartAt, intervalDays: 7,
      defaultVenue: "Fallback venue"
    };
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, "", teamRoundRobin);
    assert.equal(response.status, 401, "Anonymous visitors cannot preview schedules.");
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, thirdUserCookie, teamRoundRobin);
    assert.equal(response.status, 403, "Ordinary members cannot preview schedules.");
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, "", teamRoundRobin);
    assert.equal(response.status, 401, "Anonymous visitors cannot save schedules.");
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, thirdUserCookie, {
      ...teamRoundRobin, formatVersion: 1
    });
    assert.equal(response.status, 403, "Ordinary members cannot save schedules.");
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, teamRoundRobin);
    assert.equal(response.status, 200, await response.clone().text());
    let rrPreview = (await response.json()).preview;
    assert.equal(rrPreview.fixtureCount, 5 * 4 / 2);
    assert.equal(rrPreview.roundCount, 5);
    assert.equal(rrPreview.rounds.reduce((sum, round) => sum + round.fixtures.length, 0), 10);
    assert.ok(rrPreview.rounds.every((round) => round.fixtures.length === 2 && round.bye));
    assert.equal(rrPreview.format.version, 1);
    assert.equal(rrPreview.format.possibleFrames, 5, "Fixture previews report a compact possible-frame count rather than repeating every frame object.");
    assert.equal(rrPreview.rounds.flatMap((round) => round.fixtures).some((fixture) => !fixture.sideOne.id || !fixture.sideTwo.id), false,
      "A bye is shown separately and never creates a fake match.");
    let rrDatabaseCount = await database.query("SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND match_type='team_league'", [rrSeason.id]);
    assert.equal(rrDatabaseCount.rows[0].count, 0, "Generating a preview performs no match inserts.");
    assert.ok(rrPreview.rounds.flatMap((round) => round.fixtures).every((fixture) => fixture.venue === rrTeams.find((team) => team.id === fixture.sideOne.id).homeVenue),
      "Team fixtures use the home team's existing home venue where available.");
    const teamSaveBody = { ...teamRoundRobin, formatVersion: rrPreview.format.version };
    const teamSaveResponse = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie, teamSaveBody);
    assert.equal(teamSaveResponse.status, 201, await teamSaveResponse.clone().text());
    const teamSaved = await teamSaveResponse.json();
    assert.equal(teamSaved.savedCount, 10);
    assert.equal(teamSaved.removedCount, 0);
    const teamRoundRows = await database.query(
      `SELECT round_number, home_team_id, away_team_id, venue FROM matches
       WHERE season_id=$1 AND division_id=$2 AND match_type='team_league' ORDER BY round_number, id`,
      [rrSeason.id, rrTeamDivision.id]
    );
    assert.equal(teamRoundRows.rows.length, 10);
    assert.deepEqual([...new Set(teamRoundRows.rows.map((row) => row.round_number))].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
    assert.ok(teamRoundRows.rows.every((row) => rrTeams.some((team) => team.id === row.home_team_id && team.homeVenue === row.venue)));
    const listedRoundMatch = await fetchFromSite(`/api/matches?leagueId=${approval.league.id}`);
    assert.equal(listedRoundMatch.status, 200);
    const publicRoundMatch = (await listedRoundMatch.json()).matches.find((match) => match.id === teamSaved.matches[0].id);
    assert.equal(publicRoundMatch?.roundNumber, teamSaved.matches[0].roundNumber,
      "Match Centre listing exposes the saved round identifier.");
    const detailedRoundMatch = await fetchFromSite(`/api/matches/${teamSaved.matches[0].id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await detailedRoundMatch.json()).match.roundNumber, teamSaved.matches[0].roundNumber,
      "Match details expose the saved round identifier.");
    await assert.rejects(
      database.query("UPDATE matches SET round_number=round_number+1 WHERE id=$1", [teamSaved.matches[0].id]),
      (error) => error.constraint === "matches_round_number_immutable",
      "Persisted fixture rounds cannot be silently rewritten."
    );

    const teamDoubleRoundRobin = {
      ...teamRoundRobin, divisionId: rrTeamReturnDivision.id, meetings: 2,
      participantIds: rrReturnTeams.map((team) => team.id)
    };
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, teamDoubleRoundRobin);
    assert.equal(response.status, 200, await response.clone().text());
    rrPreview = (await response.json()).preview;
    assert.equal(rrPreview.fixtureCount, 4 * 3);
    assert.equal(rrPreview.roundCount, 6);
    for (const round of rrPreview.rounds.slice(0, 3)) {
      const returnRound = rrPreview.rounds[round.roundNumber + 2];
      assert.ok(round.fixtures.every((fixture) => returnRound.fixtures.some((candidate) =>
        candidate.sideOne.id === fixture.sideTwo.id && candidate.sideTwo.id === fixture.sideOne.id)),
      "The second meeting reverses each home/away side.");
    }
    const teamDoubleSaveBody = { ...teamDoubleRoundRobin, formatVersion: rrPreview.format.version };
    const concurrentTeamSaves = await Promise.all([
      roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie, teamDoubleSaveBody),
      roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie, teamDoubleSaveBody)
    ]);
    assert.deepEqual(concurrentTeamSaves.map((item) => item.status).sort(), [201, 409],
      "Concurrent duplicate saves serialize; exactly one complete schedule is accepted.");
    const teamDoubleSavedResponse = concurrentTeamSaves.find((item) => item.status === 201);
    const teamDoubleSaved = await teamDoubleSavedResponse.json();
    assert.equal(teamDoubleSaved.savedCount, 12);
    rrDatabaseCount = await database.query("SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND division_id=$2 AND match_type='team_league'", [rrSeason.id, rrTeamReturnDivision.id]);
    assert.equal(rrDatabaseCount.rows[0].count, 12, "The losing concurrent save leaves no partial fixtures.");

    const maliciousSinglesBody = {
      type: "singles_league", divisionId: rrSinglesDivision.id, meetings: 1,
      participantIds: [...rrSingles, pendingSinglesPlayerId], firstScheduledAt: rrStartAt, intervalDays: 7
    };
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, maliciousSinglesBody);
    assert.equal(response.status, 409, "Pending Singles entries cannot be included in a generated schedule.");
    const singlesRoundRobin = { ...maliciousSinglesBody, participantIds: rrSingles };
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, singlesRoundRobin);
    assert.equal(response.status, 200, await response.clone().text());
    rrPreview = (await response.json()).preview;
    assert.equal(rrPreview.fixtureCount, 3);
    assert.equal(rrPreview.roundCount, 3);
    assert.ok(rrPreview.rounds.every((round) => round.fixtures.length === 1 && round.bye),
      "Odd Singles participation produces one explicit bye per round and no fake player match.");
    const singlesSave = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie,
      { ...singlesRoundRobin, formatVersion: rrPreview.format.version });
    assert.equal(singlesSave.status, 201, await singlesSave.clone().text());
    assert.equal((await singlesSave.json()).savedCount, 3);
    const singlesRows = await database.query(
      `SELECT m.round_number, count(mp.user_id)::integer AS player_count, s.template_version
       FROM matches m JOIN match_participants mp ON mp.match_id=m.id
       JOIN match_format_snapshots s ON s.match_id=m.id
       WHERE m.season_id=$1 AND m.division_id=$2 AND m.match_type='singles_league'
       GROUP BY m.id,m.round_number,s.template_version ORDER BY m.round_number`, [rrSeason.id, rrSinglesDivision.id]
    );
    assert.equal(singlesRows.rows.length, 3);
    assert.ok(singlesRows.rows.every((row) => row.player_count === 2 && row.template_version === 1));

    const doublesRoundRobin = {
      type: "doubles_league", divisionId: rrDoublesDivision.id, meetings: 2,
      participantIds: rrDoublesEntries, firstScheduledAt: rrStartAt, intervalDays: 7,
      defaultVenue: "Doubles test hall"
    };
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, doublesRoundRobin);
    assert.equal(response.status, 200, await response.clone().text());
    rrPreview = (await response.json()).preview;
    assert.equal(rrPreview.fixtureCount, 3 * 2);
    assert.equal(rrPreview.roundCount, 6);
    assert.ok(rrPreview.rounds.every((round) => round.fixtures.length === 1 && round.bye),
      "Odd Doubles participation produces explicit pair byes without a fake pair.");
    for (const round of rrPreview.rounds.slice(0, 3)) {
      const returnRound = rrPreview.rounds[round.roundNumber + 2];
      assert.ok(round.fixtures.every((fixture) => returnRound.fixtures.some((candidate) =>
        candidate.sideOne.id === fixture.sideTwo.id && candidate.sideTwo.id === fixture.sideOne.id)));
    }
    const doublesSave = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie,
      { ...doublesRoundRobin, formatVersion: rrPreview.format.version });
    assert.equal(doublesSave.status, 201, await doublesSave.clone().text());
    const doublesSaved = await doublesSave.json();
    assert.equal(doublesSaved.savedCount, 6);
    const doublesRoundRows = await database.query(
      `SELECT m.round_number, count(DISTINCT s.entry_id)::integer AS sides,
         count(DISTINCT mp.user_id)::integer AS players, fs.template_version
       FROM matches m JOIN match_doubles_league_sides s ON s.match_id=m.id
       JOIN match_participants mp ON mp.match_id=m.id JOIN match_format_snapshots fs ON fs.match_id=m.id
       WHERE m.season_id=$1 AND m.division_id=$2 AND m.match_type='doubles_league'
       GROUP BY m.id,m.round_number,fs.template_version ORDER BY m.round_number`, [rrSeason.id, rrDoublesDivision.id]
    );
    assert.equal(doublesRoundRows.rows.length, 6);
    assert.ok(doublesRoundRows.rows.every((row) => row.sides === 2 && row.players === 4 && row.template_version === 1),
      "Generated Doubles fixtures preserve two approved entry sides and four historical player snapshots with the current format.");
    const teamCountBeforeRetry = await database.query("SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND division_id=$2 AND match_type='team_league'", [rrSeason.id, rrTeamReturnDivision.id]);
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie, teamDoubleSaveBody);
    assert.equal(response.status, 409, "A repeated generator request is rejected rather than duplicating fixtures.");
    const teamCountAfterRetry = await database.query("SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND division_id=$2 AND match_type='team_league'", [rrSeason.id, rrTeamReturnDivision.id]);
    assert.equal(teamCountAfterRetry.rows[0].count, teamCountBeforeRetry.rows[0].count);

    const collisionDivisionResponse = await signingPostJson(`/api/seasons/${rrSeason.id}/divisions`, firstUserCookie, { name: "Manual collision" });
    assert.equal(collisionDivisionResponse.status, 201);
    const collisionDivision = (await collisionDivisionResponse.json()).division;
    const collisionTeams = [
      await createRoundRobinTeam(collisionDivision.id, "Manual collision A", "Existing Hall"),
      await createRoundRobinTeam(collisionDivision.id, "Manual collision B", "Other Hall")
    ];
    const manualCollision = await matchPostJson("/api/matches", firstUserCookie, {
      type: "team_league", leagueId: approval.league.id, seasonId: rrSeason.id, divisionId: collisionDivision.id,
      homeTeamId: collisionTeams[0].id, awayTeamId: collisionTeams[1].id, scheduledAt: rrStartAt
    });
    assert.equal(manualCollision.status, 201, await manualCollision.clone().text());
    const manualCollisionMatch = (await manualCollision.json()).match;
    assert.equal(manualCollisionMatch.roundNumber, null, "Manually created historical fixtures do not receive invented round numbers.");
    const collisionSchedule = {
      ...teamRoundRobin, divisionId: collisionDivision.id, participantIds: collisionTeams.map((team) => team.id)
    };
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, collisionSchedule);
    assert.equal(response.status, 200);
    let collisionPreview = (await response.json()).preview;
    let collisionSave = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie,
      { ...collisionSchedule, formatVersion: collisionPreview.format.version });
    assert.equal(collisionSave.status, 409, "A manual fixture collision is rejected without partial saves.");
    response = await matchPostJson(`/api/matches/${manualCollisionMatch.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 200);
    response = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`, firstUserCookie, collisionSchedule);
    collisionPreview = (await response.json()).preview;
    collisionSave = await roundRobinPostJson(`/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`, firstUserCookie,
      { ...collisionSchedule, formatVersion: collisionPreview.format.version });
    assert.equal(collisionSave.status, 409, "Cancelled manual fixtures remain explicit duplicate conflicts.");
    assert.match((await collisionSave.json()).error, /including cancelled fixtures/i);
    const collisionGeneratedCount = await database.query("SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND division_id=$2 AND match_type='team_league'", [rrSeason.id, collisionDivision.id]);
    assert.equal(collisionGeneratedCount.rows[0].count, 1, "Neither collision failure creates any round-robin fixture.");

    const createTeamMatch = async (cookie = firstUserCookie) => {
      const created = await matchPostJson("/api/matches", cookie, {
        type: "team_league", leagueId: approval.league.id, seasonId: matchSeason.id,
        homeTeamId: homeMatchTeam.id, awayTeamId: awayMatchTeam.id,
        scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString(), venue: "Local test venue"
      });
      assert.equal(created.status, 201, await created.clone().text());
      return (await created.json()).match;
    };
    response = await matchPostJson("/api/matches", "", { type: "practice" });
    assert.equal(response.status, 401, "Anonymous users cannot create matches.");
    response = await matchPostJson("/api/matches", firstUserCookie, {
      type: "practice", raceTo: 1, frames: [{ type: "singles" }],
      participants: [{ userId: firstUserId, side: 1 }, { userId: secondProfile.userId, side: 2 }]
    });
    assert.equal(response.status, 403, "Ordinary players cannot bypass partner consent by submitting arbitrary participant IDs.");
    response = await matchPostJson("/api/matches", thirdUserCookie, { type: "team_league", leagueId: approval.league.id, seasonId: matchSeason.id });
    assert.equal(response.status, 403, "League members cannot create fixtures without manager permission.");

    const matchUnderTest = await createTeamMatch();
    const untouchedFutureMatch = await createTeamMatch();
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/members/${sixthProfile.userId}/role`, {
      method: "PATCH", headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: JSON.stringify({ role: "administrator" })
    });
    assert.equal(response.status, 200, "A league manager can assign an audit-view-only organiser for the scoreboard privacy test.");
    response = await matchPostJson(`/api/matches/${untouchedFutureMatch.id}/start`, "", {});
    assert.equal(response.status, 401, "Anonymous visitors cannot start a scheduled match.");
    const nonCompetingMatch = await matchPostJson("/api/matches", firstUserCookie, {
      type: "team_league", leagueId: approval.league.id, seasonId: matchSeason.id,
      homeTeamId: awayMatchTeam.id, awayTeamId: otherMatchTeam.id,
      scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString()
    });
    assert.equal(nonCompetingMatch.status, 201, await nonCompetingMatch.clone().text());
    const nonCompetingMatchId = (await nonCompetingMatch.json()).match.id;
    response = await matchPostJson(`/api/matches/${nonCompetingMatchId}/start`, firstUserCookie, {});
    assert.equal(response.status, 403, "A player registered to Team A cannot operate a different Team B v Team C fixture.");
    response = await matchPostJson(`/api/matches/${nonCompetingMatchId}/start`, secondUserCookie, {});
    assert.equal(response.status, 403, "League administrator status alone does not grant normal scoreboard access.");
    response = await matchPostJson(`/api/matches/${nonCompetingMatchId}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 200, "The existing manager permission remains available for fixture administration.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/start`, otherLeaguePlayerCookie, {});
    assert.equal(response.status, 403, "An authenticated player from another league cannot operate this fixture.");
    await platformRoles.grantPlatformAdmin(superAdminUserId, fifthProfile.userId, "Match permission isolation test");
    assert.equal(await platformRoles.hasPlatformRole(fifthProfile.userId, "platform_admin"), true);
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/start`, fifthUserCookie, {});
    assert.equal(response.status, 403, "Platform Admin status does not let a registered Team C player operate Team A v Team B.");
    response = await matchPostJson("/api/matches", firstUserCookie, {
      type: "team_league", leagueId: approval.league.id, seasonId: matchSeason.id,
      homeTeamId: homeMatchTeam.id, awayTeamId: homeMatchTeam.id,
      scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString()
    });
    assert.equal(response.status, 400, "A team cannot be scheduled to play itself.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get("cache-control") || "", /no-store/i,
      "Public and viewer-scoped match details are not cached.");
    let matchDetail = await response.json();
    assert.equal(matchDetail.match.type, "team_league");
    assert.equal(matchDetail.match.status, "scheduled");
    assert.equal(matchDetail.publicSummary, true, "Anonymous viewers receive the minimal public scoreboard projection.");
    assert.deepEqual(Object.keys(matchDetail).sort(), ["match", "publicSummary"],
      "Public scheduled details contain only the allowlisted match summary.");
    assert.equal(matchDetail.permissions, undefined, "Public summary responses contain no permission object.");
    assert.doesNotMatch(JSON.stringify(matchDetail), /framesTotal|framesRemaining|permissions|confirmations|disputes/i);
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    const participantScheduledDetail = await response.json();
    assert.equal(participantScheduledDetail.permissions.canViewDetails, true);
    assert.equal(participantScheduledDetail.permissions.canStart, true,
      "A registered player in a competing team may operate and start their scheduled fixture.");
    assert.equal(participantScheduledDetail.frames.length, 5,
      "Authorised match-side players retain the detailed scheduled match view.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 200);
    const unrelatedScheduledDetail = await response.json();
    assert.equal(unrelatedScheduledDetail.publicSummary, true,
      "An unrelated signed-in viewer receives the same minimal public scheduled scoreboard.");
    assert.deepEqual(Object.keys(unrelatedScheduledDetail).sort(), ["match", "publicSummary"]);
    assert.deepEqual(participantScheduledDetail.frames.map((frame) => frame.type), formatV1Frames.map((frame) => frame.type));
    const storedSnapshot = await database.query(
      `SELECT s.template_version, count(sf.frame_number)::integer AS frame_count
       FROM match_format_snapshots s JOIN match_format_snapshot_frames sf ON sf.snapshot_id=s.id
       WHERE s.match_id=$1 GROUP BY s.template_version`, [matchUnderTest.id]
    );
    assert.deepEqual(storedSnapshot.rows[0], { template_version: 1, frame_count: 5 },
      "A fixture stores the exact league format revision and ordered frame snapshot.");

    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Single-frame revision", raceTo: 1, frames: [{ type: "singles" }]
    });
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await response.json()).frames.length, 5, "Changing the default does not silently change an existing fixture snapshot.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/apply-league-format`, firstUserCookie, {});
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await response.json()).frames.length, 1, "An explicitly selected future match receives the current format only.");
    response = await fetchFromSite(`/api/matches/${untouchedFutureMatch.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await response.json()).frames.length, 5, "Updating one selected match leaves another future fixture unchanged.");
    const expectedFutureFixtures = await database.query(
      `SELECT count(*)::integer AS count FROM matches m
       JOIN seasons sea ON sea.id = m.season_id
       WHERE m.league_id = $1 AND m.status = 'scheduled' AND m.started_at IS NULL
         AND sea.status <> 'completed' AND m.scheduled_at > now()
         AND NOT EXISTS (SELECT 1 FROM match_frame_players fp WHERE fp.match_id = m.id)`,
      [approval.league.id]
    );
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Restored mixed format", raceTo: 3, frames: formatV1Frames, applyToFuture: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).format.updatedMatches, expectedFutureFixtures.rows[0].count,
      "League administrators can apply a new revision to all future unplayed fixtures.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await response.json()).frames.length, 5);

    const changedSchedule = new Date(Date.now() + 45 * 86400000).toISOString();
    response = await matchPatchJson(`/api/matches/${untouchedFutureMatch.id}/schedule`, thirdUserCookie, {
      scheduledAt: changedSchedule, venue: "Unauthorised venue"
    });
    assert.equal(response.status, 403, "An ordinary league member cannot edit a fixture schedule.");
    response = await matchPatchJson(`/api/matches/${untouchedFutureMatch.id}/schedule`, firstUserCookie, {
      scheduledAt: changedSchedule, venue: "Updated local venue"
    });
    assert.equal(response.status, 200, await response.clone().text());
    let changedMatch = await response.json();
    assert.equal(changedMatch.match.venue, "Updated local venue");
    assert.equal(new Date(changedMatch.match.scheduledAt).toISOString(), changedSchedule);

    const fixtureFrames = [{ type: "doubles" }, { type: "singles" }, { type: "singles" }];
    const versionBeforeOneOffFormat = await database.query(
      "SELECT coalesce(max(version), 0)::integer AS version FROM league_match_format_templates WHERE league_id=$1",
      [approval.league.id]
    );
    const expectedOneOffFormatVersion = versionBeforeOneOffFormat.rows[0].version + 1;
    response = await matchPutJson(`/api/matches/${untouchedFutureMatch.id}/format`, thirdUserCookie, {
      name: "Unauthorised fixture format", raceTo: 2, frames: fixtureFrames
    });
    assert.equal(response.status, 403, "An ordinary member cannot change a fixture format.");
    response = await matchPutJson(`/api/matches/${untouchedFutureMatch.id}/format`, firstUserCookie, {
      name: "One-off fixture format", raceTo: 2, frames: fixtureFrames, makeDefault: false
    });
    assert.equal(response.status, 200, await response.clone().text());
    changedMatch = await response.json();
    assert.equal(changedMatch.match.id, untouchedFutureMatch.id,
      "The fixture-format response belongs only to the requested match.");
    assert.deepEqual(changedMatch.frames.map((frame) => frame.type), fixtureFrames.map((frame) => frame.type),
      "Race to 2 has three possible frames; the API returns the complete immutable match snapshot.");
    assert.equal(changedMatch.match.raceTo, 2);
    assert.equal(changedMatch.match.framesTotal, 3);
    const oneOffSnapshot = await database.query(
      `SELECT s.template_id AS format_id, s.template_version AS snapshot_version,
         s.race_to AS snapshot_race_to, t.version AS template_version,
         t.race_to AS template_race_to, sf.frame_number, sf.frame_type
       FROM match_format_snapshots s
       JOIN league_match_format_templates t ON t.id=s.template_id
       JOIN match_format_snapshot_frames sf ON sf.snapshot_id=s.id
       WHERE s.match_id=$1 ORDER BY sf.frame_number`,
      [untouchedFutureMatch.id]
    );
    assert.equal(oneOffSnapshot.rows.length, 3);
    assert.equal(new Set(oneOffSnapshot.rows.map((row) => row.format_id)).size, 1,
      "All three returned frames belong to one format snapshot, not duplicate format records.");
    assert.equal(oneOffSnapshot.rows[0].snapshot_version, expectedOneOffFormatVersion);
    assert.equal(oneOffSnapshot.rows[0].template_version, expectedOneOffFormatVersion);
    assert.equal(oneOffSnapshot.rows[0].snapshot_race_to, 2);
    assert.equal(oneOffSnapshot.rows[0].template_race_to, 2);
    assert.ok(oneOffSnapshot.rows.every((row) =>
      row.snapshot_version === expectedOneOffFormatVersion && row.template_version === expectedOneOffFormatVersion &&
      row.snapshot_race_to === 2 && row.template_race_to === 2
    ));
    assert.deepEqual(oneOffSnapshot.rows.map(({ frame_number, frame_type }) => ({ number: frame_number, type: frame_type })),
      fixtureFrames.map((frame, index) => ({ number: index + 1, type: frame.type })));
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/match-format`);
    let currentLeagueFormat = (await response.json()).format;
    assert.deepEqual(currentLeagueFormat.frames.map((frame) => frame.type), formatV1Frames.map((frame) => frame.type),
      "A match-only edit leaves the league default version unchanged.");
    assert.equal(currentLeagueFormat.raceTo, 3);
    assert.equal(currentLeagueFormat.version, expectedOneOffFormatVersion - 1);
    response = await matchPutJson(`/api/matches/${untouchedFutureMatch.id}/format`, firstUserCookie, {
      name: "Default from fixture edit", raceTo: 2, frames: fixtureFrames, makeDefault: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/match-format`);
    currentLeagueFormat = (await response.json()).format;
    assert.deepEqual(currentLeagueFormat.frames.map((frame) => frame.type), fixtureFrames.map((frame) => frame.type),
      "The optional make-default action updates the format for newly created fixtures.");
    assert.equal(currentLeagueFormat.version, expectedOneOffFormatVersion + 1,
      "Making the fixture format the league default creates a new immutable version instead of reusing the one-off version.");
    assert.equal(currentLeagueFormat.raceTo, 2);
    assert.notEqual(currentLeagueFormat.id, oneOffSnapshot.rows[0].format_id,
      "The separately published default retains its own format identity.");
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Restore current league default", raceTo: 3, frames: formatV1Frames
    });
    assert.equal(response.status, 200, await response.clone().text());
    const newDefaultMatch = await createTeamMatch();
    assert.equal(newDefaultMatch.framesTotal, formatV1Frames.length, "New fixtures snapshot the current league default.");
    assert.equal(newDefaultMatch.raceTo, 3, "The restored league default publishes a new Race-to-3 format for later fixtures.");

    response = await fetchFromSite(`/api/matches?leagueId=${approval.league.id}`);
    assert.equal(response.status, 200, await response.clone().text());
    let listedMatches = (await response.json()).matches;
    const listedFixture = listedMatches.find((item) => item.id === newDefaultMatch.id);
    assert.ok(listedFixture, "The public Match Centre feed immediately lists a created fixture.");
    assert.deepEqual([listedFixture.homeScore, listedFixture.awayScore], [0, 0]);
    assert.equal(listedFixture.status, "scheduled");
    assert.equal(listedFixture.venue, "Local test venue");

    response = await matchPostJson(`/api/matches/${newDefaultMatch.id}/cancel`, thirdUserCookie, {});
    assert.equal(response.status, 403, "An ordinary member cannot cancel a fixture.");
    response = await matchPostJson(`/api/matches/${newDefaultMatch.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).match.status, "cancelled");
    response = await matchPostJson(`/api/matches/${newDefaultMatch.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 409, "A cancelled fixture cannot be cancelled a second time.");

    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/eligible-players?side=1`);
    assert.equal(response.status, 401, "Eligible-player reads require a session.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/eligible-players?side=1`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") || "", /no-store/i,
      "Match-specific eligible-player lists are not cached.");
    const eligibleHomePlayers = (await response.json()).players;
    assert.deepEqual(eligibleHomePlayers.map((player) => player.userId).sort(), [firstUserId, secondProfile.userId].sort(),
      "Team scoreboard choices come only from active registrations to the correct team.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/eligible-players?side=2`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 200, "A registered player from the opposing side can view the match's eligible selections.");
    assert.deepEqual((await response.json()).players.map((player) => player.userId).sort(), [thirdProfile.userId, fourthProfile.userId].sort());
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/eligible-players?side=1`, { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 403, "A same-league player outside both competing teams cannot access scoreboard choices.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/eligible-players?side=1`, { headers: { cookie: otherLeaguePlayerCookie } });
    assert.equal(response.status, 403, "A player from another league cannot access scoreboard choices.");

    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/start`, thirdUserCookie, {});
    assert.equal(response.status, 200, "A registered player from either competing team can start the scoreboard.");
    const startedDetail = await response.json();
    assert.ok(Number.isFinite(Date.parse(startedDetail.match.startedAt)), "The server stores the canonical match start timestamp.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).permissions.canScore, true,
      "The authorized competing player receives the server scoring capability on the detail response.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 200);
    let spectatorMatchDetail = await response.json();
    assert.equal(spectatorMatchDetail.publicSummary, true,
      "An unrelated signed-in viewer receives only the public score/status projection.");
    assert.equal(spectatorMatchDetail.permissions, undefined,
      "Unrelated viewers receive no scorer capability or private permission data.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/result`, "", { outcome: "played", winnerSide: 1 });
    assert.equal(response.status, 401, "Anonymous spectators cannot submit a score directly to the API.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/result`, fifthUserCookie, { outcome: "played", winnerSide: 1 });
    assert.equal(response.status, 403, "An unrelated signed-in spectator cannot submit a score directly to the API.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/result`, fifthUserCookie, { outcome: "played", winnerSide: 1 });
    assert.equal(response.status, 403, "A Platform Admin outside the competing sides cannot record a frame score.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 409, "A match with incomplete frames cannot be finalized.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/start`, firstUserCookie, {});
    assert.equal(response.status, 409, "A repeated Start Match request is safely rejected after the first transition.");
    response = await fetchFromSite("/api/matches/live");
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get("cache-control"), /no-store/i);
    let livePayload = await response.json();
    let liveFixture = livePayload.matches.find((item) => item.id === matchUnderTest.id);
    assert.ok(liveFixture, "Anonymous visitors can read public in-progress matches.");
    assert.equal(liveFixture.status, "live");
    assert.equal(liveFixture.publicSummary, true);
    assert.equal(liveFixture.startedAt, undefined, "Public Live Matches do not expose timer boundaries.");
    assert.equal(liveFixture.homeTeam, homeMatchTeam.name);
    assert.equal(liveFixture.awayTeam, awayMatchTeam.name);
    assert.equal(liveFixture.currentFrame, undefined, "Public Live Matches do not expose frame numbers or individual frames.");
    assert.doesNotMatch(JSON.stringify(liveFixture), /winnerSide|frame|dish|players|userId/i);
    assert.ok(!livePayload.matches.some((item) => item.id === untouchedFutureMatch.id), "Scheduled fixtures do not appear as live.");
    assert.ok(livePayload.matches.every((item) => item.status === "live"),
      "The public Live Matches projection uses only the supported simple status label.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/format`, firstUserCookie, {
      name: "Too late", raceTo: 1, frames: [{ type: "singles" }]
    });
    assert.equal(response.status, 409, "Started match snapshots are locked.");
    response = await matchPatchJson(`/api/matches/${matchUnderTest.id}/schedule`, firstUserCookie, {
      scheduledAt: new Date(Date.now() + 50 * 86400000).toISOString(), venue: "Too late"
    });
    assert.equal(response.status, 409, "Started fixture scheduling is locked.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 409, "Started fixtures cannot be cancelled as unstarted fixtures.");
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Future fixtures only", raceTo: 1, frames: [{ type: "singles" }], applyToFuture: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await response.json()).frames.length, 5,
      "Applying the new league default to future fixtures leaves a started match snapshot unchanged.");
    const setFrameSide = async (matchId, frame, side, selection) => {
      const result = await matchPutJson(`/api/matches/${matchId}/frames/${frame}/players`, firstUserCookie, { side, ...selection });
      assert.equal(result.status, 200, await result.clone().text());
      assert.match(result.headers.get("cache-control") || "", /no-store/i,
        "Mutation responses containing viewer-scoped selection data are not cached.");
      return result.json();
    };
    const setFrameSideAs = async (matchId, frame, side, selection, cookie) => {
      const result = await matchPutJson(`/api/matches/${matchId}/frames/${frame}/players`, cookie, { side, ...selection });
      assert.equal(result.status, 200, await result.clone().text());
      return result.json();
    };
    const recordFrame = async (matchId, frame, details, cookie = firstUserCookie) => {
      const result = await matchPutJson(`/api/matches/${matchId}/frames/${frame}/result`, cookie, details);
      assert.equal(result.status, 200, await result.clone().text());
      return result.json();
    };

    const createRaceToThreePractice = async (label) => {
      const created = await createPracticeThroughInvitation({
        raceTo: 3, formatName: label,
        frames: Array.from({ length: 5 }, () => ({ type: "singles" }))
      });
      const match = created.match;
      assert.equal(match.raceTo, 3);
      assert.equal(match.framesTotal, 5);
      const started = await matchPostJson(`/api/matches/${match.id}/start`, firstUserCookie, {});
      assert.equal(started.status, 200, await started.clone().text());
      const prematureConfirmation = await matchPostJson(`/api/matches/${match.id}/confirm`, firstUserCookie, { side: 1 });
      assert.equal(prematureConfirmation.status, 409, "A Race-to result cannot be confirmed before the winning target is reached.");
      const premature = await matchPostJson(`/api/matches/${match.id}/finalize`, firstUserCookie, {});
      assert.equal(premature.status, 409, "A Race-to match cannot be finalized before reaching its target and entering confirmation.");
      const unrelated = await matchPutJson(`/api/matches/${match.id}/frames/1/result`, fifthUserCookie, {
        outcome: "played", winnerSide: 1
      });
      assert.equal(unrelated.status, 403, "An unrelated Platform Admin cannot score a private Race-to match.");
      return match;
    };

    const enterRaceFrame = async (matchId, frameNumber, winnerSide) => {
      await setFrameSideAs(matchId, frameNumber, 1, { players: [firstUserId] }, firstUserCookie);
      await setFrameSideAs(matchId, frameNumber, 2, { players: [secondProfile.userId] }, secondUserCookie);
      return recordFrame(matchId, frameNumber, { outcome: "played", winnerSide }, firstUserCookie);
    };

    const confirmAndFinalizeRace = async (matchId, score) => {
      const detail = await fetchFromSite(`/api/matches/${matchId}`, { headers: { cookie: firstUserCookie } });
      assert.equal(detail.status, 200);
      const payload = await detail.json();
      assert.equal(payload.match.status, "awaiting_confirmation");
      assert.deepEqual([payload.match.homeScore, payload.match.awayScore], score);
      await matchPostJson(`/api/matches/${matchId}/confirm`, firstUserCookie, { side: 1 })
        .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
      await matchPostJson(`/api/matches/${matchId}/confirm`, secondUserCookie, { side: 2 })
        .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
      const finalized = await matchPostJson(`/api/matches/${matchId}/finalize`, firstUserCookie, {});
      assert.equal(finalized.status, 200, await finalized.clone().text());
      assert.equal((await finalized.json()).match.status, "completed");
    };

    const raceThreeZero = await createRaceToThreePractice("Race to three — 3–0");
    let scoreSnapshot = await enterRaceFrame(raceThreeZero.id, 1, 1);
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [1, 0]);
    const originalFrameOneBoundary = scoreSnapshot.frames[0].completedAt;
    assert.equal(scoreSnapshot.frames[0].timingStatus, "recorded",
      "Frame 1 duration starts from the authoritative match-start boundary.");
    assert.ok(Number.isFinite(scoreSnapshot.frames[0].durationMilliseconds));
    scoreSnapshot = await recordFrame(raceThreeZero.id, 1, { outcome: "played", winnerSide: 2 }, secondUserCookie);
    assert.equal(scoreSnapshot.frames[0].completedAt, originalFrameOneBoundary,
      "Correcting a completed frame changes its result but preserves its original timing boundary.");
    assert.equal(scoreSnapshot.frames[0].timingStatus, "recorded");
    response = await fetchFromSite(`/api/matches/${raceThreeZero.id}/frames/1/result`, {
      method: "DELETE", headers: { cookie: firstUserCookie }
    });
    assert.equal(response.status, 200, await response.clone().text(), "The authorised red-minus correction retracts the frame through the audited API.");
    scoreSnapshot = await response.json();
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [0, 0], "Retraction recalculates the derived score without going negative.");
    assert.equal(scoreSnapshot.match.status, "in_progress");
    await enterRaceFrame(raceThreeZero.id, 1, 1);
    const concurrentRaceResult = await Promise.all([
      matchPutJson(`/api/matches/${raceThreeZero.id}/frames/1/result`, firstUserCookie, { outcome: "played", winnerSide: 1 }),
      matchPutJson(`/api/matches/${raceThreeZero.id}/frames/1/result`, firstUserCookie, { outcome: "played", winnerSide: 1 })
    ]);
    assert.deepEqual(concurrentRaceResult.map((item) => item.status), [200, 200], "Concurrent duplicate frame-result submissions are idempotent.");
    const duplicateRaceAudit = await database.query(
      "SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id=$1 AND frame_number=1 AND action_type='frame_result_entered'",
      [raceThreeZero.id]
    );
    assert.equal(duplicateRaceAudit.rows[0].count, 2, "Only the first recording and the post-retraction re-record are audited as new results.");
    scoreSnapshot = await enterRaceFrame(raceThreeZero.id, 2, 1);
    assert.equal(scoreSnapshot.frames[1].timingStatus, "recorded",
      "A later frame duration begins at the preceding completed frame boundary.");
    assert.ok(Number.isFinite(scoreSnapshot.frames[1].durationMilliseconds));
    scoreSnapshot = await enterRaceFrame(raceThreeZero.id, 3, 1);
    const frameThreeBoundary = scoreSnapshot.frames[2].completedAt;
    assert.equal(scoreSnapshot.match.status, "awaiting_confirmation", "Race to 3 reaches confirmation at 3–0 without playing the two remaining frames.");
    assert.equal(scoreSnapshot.match.framesCompleted, 3);
    assert.equal(scoreSnapshot.match.framesRemaining, 2);
    response = await matchPutJson(`/api/matches/${raceThreeZero.id}/frames/4/result`, firstUserCookie, { outcome: "played", winnerSide: 1 });
    assert.equal(response.status, 409, "A frame cannot be scored after a side reaches the Race-to target.");
    response = await matchPutJson(`/api/matches/${raceThreeZero.id}/frames/4/players`, firstUserCookie, {
      side: 1, players: [firstUserId]
    });
    assert.equal(response.status, 409, "Player selections cannot be changed after the Race-to target closes the scoreboard.");
    response = await matchPostJson(`/api/matches/${raceThreeZero.id}/disputes`, firstUserCookie, {
      reason: "Verify a disputed correction below the Race-to target."
    });
    assert.equal(response.status, 201, await response.clone().text());
    const targetDispute = await response.json();
    assert.equal(targetDispute.match.status, "disputed");
    await assert.rejects(
      database.query("UPDATE matches SET status='in_progress' WHERE id=$1", [raceThreeZero.id]),
      (error) => error.code === "23514" && error.constraint === "matches_status_transition",
      "A direct status update cannot bypass the dispute resolver's transaction-scoped Race-to reopen authorization."
    );
    response = await matchPutJson(`/api/matches/${raceThreeZero.id}/frames/3/result`, firstUserCookie, {
      outcome: "played", winnerSide: 2
    });
    assert.equal(response.status, 200, await response.clone().text());
    scoreSnapshot = await response.json();
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [2, 1]);
    assert.equal(scoreSnapshot.frames[2].completedAt, frameThreeBoundary,
      "An authorised disputed winner correction preserves the recorded timing boundary.");
    assert.equal(scoreSnapshot.match.status, "disputed",
      "A score correction remains inside the dispute and cannot silently resume the match.");
    response = await matchPostJson(
      `/api/matches/${raceThreeZero.id}/disputes/${targetDispute.disputes[0].id}/resolve`,
      firstUserCookie,
      { resolution: "The frame result was reviewed and corrected." }
    );
    assert.equal(response.status, 200, await response.clone().text());
    scoreSnapshot = await response.json();
    assert.equal(scoreSnapshot.match.status, "in_progress",
      "Resolving a correction below target reopens a Race-to match for the remaining frames.");
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [2, 1]);
    const replayFrameSelections = await database.query(
      `SELECT side,slot_number,user_id FROM match_frame_players
       WHERE match_id=$1 AND frame_number=3 ORDER BY side,slot_number`,
      [raceThreeZero.id]
    );
    assert.deepEqual(replayFrameSelections.rows, [
      { side: 1, slot_number: 1, user_id: firstUserId },
      { side: 2, slot_number: 1, user_id: secondProfile.userId }
    ], "The disputed completed frame retains its original eligible player selections.");
    response = await matchPutJson(`/api/matches/${raceThreeZero.id}/frames/3/players`, firstUserCookie, {
      side: 1, players: [secondProfile.userId]
    });
    assert.equal(response.status, 409,
      "A corrected completed frame still cannot have its player selection changed without an authorised amendment.");
    scoreSnapshot = await recordFrame(raceThreeZero.id, 3, { outcome: "played", winnerSide: 1 });
    assert.equal(scoreSnapshot.match.status, "awaiting_confirmation");
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [3, 0]);
    assert.equal(scoreSnapshot.frames[2].completedAt, frameThreeBoundary,
      "The replayed winner correction does not overwrite the frame's original completion boundary.");
    const replayFrameSelectionsAfter = await database.query(
      `SELECT side,slot_number,user_id FROM match_frame_players
       WHERE match_id=$1 AND frame_number=3 ORDER BY side,slot_number`,
      [raceThreeZero.id]
    );
    assert.deepEqual(replayFrameSelectionsAfter.rows, replayFrameSelections.rows,
      "Correcting the frame winner reuses the unchanged player selections.");
    const targetCorrectionAudit = await database.query(
      `SELECT action_type, count(*)::integer AS count FROM match_audit_events
       WHERE match_id=$1 AND frame_number=3
         AND action_type IN ('frame_result_entered','admin_amendment','frame_result_changed')
       GROUP BY action_type`,
      [raceThreeZero.id]
    );
    assert.deepEqual(Object.fromEntries(targetCorrectionAudit.rows.map((row) => [row.action_type, row.count])), {
      frame_result_entered: 1, admin_amendment: 1, frame_result_changed: 1
    }, "The initial result, disputed correction and replayed result remain separately retained in append-only audit history.");
    await confirmAndFinalizeRace(raceThreeZero.id, [3, 0]);

    const raceThreeOne = await createRaceToThreePractice("Race to three — 3–1");
    await enterRaceFrame(raceThreeOne.id, 1, 1);
    await enterRaceFrame(raceThreeOne.id, 2, 2);
    await enterRaceFrame(raceThreeOne.id, 3, 1);
    scoreSnapshot = await enterRaceFrame(raceThreeOne.id, 4, 1);
    assert.equal(scoreSnapshot.match.status, "awaiting_confirmation", "Race to 3 reaches confirmation at 3–1.");
    assert.equal(scoreSnapshot.match.framesCompleted, 4);
    assert.equal(scoreSnapshot.match.framesRemaining, 1);
    await confirmAndFinalizeRace(raceThreeOne.id, [3, 1]);

    const raceThreeTwo = await createRaceToThreePractice("Race to three — corrected 3–2");
    await enterRaceFrame(raceThreeTwo.id, 1, 1);
    scoreSnapshot = await recordFrame(raceThreeTwo.id, 1, { outcome: "played", winnerSide: 2 }, secondUserCookie);
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [0, 1], "An authorised correction recalculates the score before the target is reached.");
    await enterRaceFrame(raceThreeTwo.id, 2, 1);
    await enterRaceFrame(raceThreeTwo.id, 3, 2);
    scoreSnapshot = await recordFrame(raceThreeTwo.id, 1, { outcome: "played", winnerSide: 1 }, secondUserCookie);
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [2, 1],
      "Correcting a frame result recalculates the current Race-to score from authoritative frame records.");
    assert.equal(scoreSnapshot.match.status, "in_progress");
    response = await matchPostJson(`/api/matches/${raceThreeTwo.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 409, "A 2–1 score in a Race to 3 remains in progress and cannot be finalized prematurely.");
    const beforeTargetFinalize = await fetchFromSite(`/api/matches/${raceThreeTwo.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal((await beforeTargetFinalize.json()).match.status, "in_progress");
    scoreSnapshot = await enterRaceFrame(raceThreeTwo.id, 4, 2);
    assert.deepEqual([scoreSnapshot.match.homeScore, scoreSnapshot.match.awayScore], [2, 2],
      "The fourth frame ties the corrected 2–1 score without reaching either side's target.");
    assert.equal(scoreSnapshot.match.status, "in_progress",
      "The scoreboard remains active at 2–2 so the fifth frame can be played.");
    response = await matchPostJson(`/api/matches/${raceThreeTwo.id}/confirm`, firstUserCookie, { side: 1 });
    assert.equal(response.status, 409, "A tied 2–2 Race-to score cannot be confirmed as a completed result.");
    response = await matchPostJson(`/api/matches/${raceThreeTwo.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 409, "A tied 2–2 Race-to score cannot be finalized before a side reaches three.");
    scoreSnapshot = await enterRaceFrame(raceThreeTwo.id, 5, 1);
    assert.equal(scoreSnapshot.match.status, "awaiting_confirmation", "Race to 3 reaches confirmation at 3–2 after at most five frames.");
    await confirmAndFinalizeRace(raceThreeTwo.id, [3, 2]);
    const raceToPracticeStats = await database.query(
      "SELECT matches_played,matches_won,dishes FROM practice_player_statistics WHERE user_id=$1",
      [firstUserId]
    );
    assert.equal(Number(raceToPracticeStats.rows[0].matches_played), 3,
      "The three completed Race-to Practice Matches contribute to practice statistics.");
    assert.equal(Number(raceToPracticeStats.rows[0].matches_won), 3,
      "Each finalized Race-to Practice Match records the winning player's match result once.");
    assert.equal(Number(raceToPracticeStats.rows[0].dishes), 0,
      "Race-to scenarios without a Dish event do not add Dish statistics.");

    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Rejected legacy Best-of option", raceTo: 3, bestOf: 5, frames: formatV1Frames
    });
    assert.equal(response.status, 400, "The API rejects Best-of instead of silently treating it as Race-to.");

    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/2/players`, "", { side: 1, bye: true, players: [] });
    assert.equal(response.status, 401, "Anonymous spectators cannot submit future-frame player selections.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/2/players`, fifthUserCookie, { side: 1, bye: true, players: [] });
    assert.equal(response.status, 403, "An unrelated signed-in spectator cannot submit future-frame player selections.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/players`, firstUserCookie, { side: 1, players: [fifthProfile.userId] });
    assert.equal(response.status, 409, "A scorer cannot select a registered player from Team C for Team A's frame side.");
    await setFrameSide(matchUnderTest.id, 1, 1, { players: [firstUserId] });
    await setFrameSideAs(matchUnderTest.id, 1, 2, { players: [thirdProfile.userId] }, thirdUserCookie);
    const futureSelection = await setFrameSide(matchUnderTest.id, 2, 1, { bye: true, players: [] });
    assert.equal(futureSelection.frames[1].playersVisible, true,
      "A match-authorized player's mutation response confirms their saved future-frame selection.");
    assert.ok(futureSelection.frames[1].players.some((player) => player.isBye),
      "Authorized players can see the Bye saved for an upcoming frame.");
    const updatedFutureSelection = await setFrameSide(matchUnderTest.id, 2, 2, { players: [fourthProfile.userId] });
    assert.ok(updatedFutureSelection.frames[1].players.some((player) => player.userId === fourthProfile.userId),
      "Authorized players can prepare, save and verify selections for an upcoming frame.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/audit`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") || "", /no-store/i,
      "Private match audit history is not cached.");
    const privateAudit = await response.json();
    const upcomingSelectionEvents = privateAudit.events.filter((event) => event.action_type === "player_selection_changed" && event.frame_number === 2);
    assert.ok(upcomingSelectionEvents.length, "Future player selection changes remain auditable.");
    assert.ok(upcomingSelectionEvents.some((event) => JSON.stringify(event.new_value).includes(fourthProfile.userId)),
      "A match-authorized participant can review their future selections in the audit history.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/audit`, { headers: { cookie: sixthUserCookie } });
    assert.equal(response.status, 200, "A league organiser outside the match retains its audit-view permission.");
    assert.match(response.headers.get("cache-control") || "", /no-store/i,
      "Organiser audit responses are not cached.");
    const organizerAudit = await response.json();
    const organizerUpcomingEvents = organizerAudit.events.filter((event) => event.action_type === "player_selection_changed" && event.frame_number === 2);
    assert.ok(organizerUpcomingEvents.length);
    assert.ok(organizerUpcomingEvents.every((event) => event.previous_value === null && event.new_value === null),
      "An organiser without match-scoring permission cannot view confidential future selections in the audit API.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`);
    spectatorMatchDetail = await response.json();
    assert.equal(spectatorMatchDetail.publicSummary, true);
    assert.deepEqual(Object.keys(spectatorMatchDetail).sort(), ["match", "publicSummary"],
      "Anonymous detail responses omit all frame results and player selections, including the active frame.");
    assert.doesNotMatch(JSON.stringify(spectatorMatchDetail), new RegExp(fourthProfile.userId),
      "Anonymous match details contain no participant identifiers.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: fifthUserCookie } });
    spectatorMatchDetail = await response.json();
    assert.equal(spectatorMatchDetail.publicSummary, true,
      "Unrelated authenticated viewers receive the same restricted public summary.");
    assert.deepEqual(Object.keys(spectatorMatchDetail).sort(), ["match", "publicSummary"]);
    response = await fetchFromSite("/api/matches/live");
    livePayload = await response.json();
    liveFixture = livePayload.matches.find((item) => item.id === matchUnderTest.id);
    assert.equal(liveFixture.publicSummary, true);
    assert.equal(liveFixture.currentFrame, undefined,
      "The public Live Matches feed contains no frame information.");
    assert.equal(liveFixture.startedAt, undefined);
    assert.doesNotMatch(JSON.stringify(liveFixture), new RegExp(fourthProfile.userId),
      "The public Live Matches response contains no player IDs or unpublished selections.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: sixthUserCookie } });
    const organizerMatchDetail = await response.json();
    assert.equal(organizerMatchDetail.permissions.canScore, false,
      "League organiser authority does not grant match-scoring permission.");
    assert.equal(organizerMatchDetail.permissions.canOperate, false,
      "The audit-view-only organiser is not a registered player on either side.");
    assert.equal(organizerMatchDetail.frames[1].playersVisible, false,
      "Organisers without match-scoring permission do not see confidential upcoming selections.");
    assert.deepEqual(organizerMatchDetail.frames[1].players, []);
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/players`, thirdUserCookie, { side: 2, players: [firstUserId] });
    assert.equal(response.status, 409, "A scorer cannot move a competing player onto the wrong side.");
    response = await fetchFromSite("/api/matches/live", { headers: { cookie: thirdUserCookie } });
    livePayload = await response.json();
    liveFixture = livePayload.matches.find((item) => item.id === matchUnderTest.id);
    assert.deepEqual(liveFixture.currentFrame.players.map((player) => player.name), [profile.displayName, thirdProfile.displayName],
      "Live frame player selections are reflected from the server.");
    const firstFrameResult = { outcome: "played", winnerSide: 1, dishEvent: "dish", dishPlayerId: firstUserId };
    const initialFrameAuditCount = await database.query(
      "SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id = $1 AND frame_number = 1",
      [matchUnderTest.id]
    );
    const initialDishEvents = await database.query(
      "SELECT count(*)::integer AS count FROM match_frame_events WHERE match_id = $1 AND frame_number = 1",
      [matchUnderTest.id]
    );
    await recordFrame(matchUnderTest.id, 1, firstFrameResult);
    const afterFirstFrameAuditCount = await database.query(
      "SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id = $1 AND frame_number = 1",
      [matchUnderTest.id]
    );
    const duplicateFrameResponses = await Promise.all([
      matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/result`, firstUserCookie, firstFrameResult),
      matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/result`, firstUserCookie, firstFrameResult)
    ]);
    for (const duplicateResponse of duplicateFrameResponses) assert.equal(duplicateResponse.status, 200, await duplicateResponse.clone().text());
    const duplicateFrameResult = await duplicateFrameResponses[0].json();
    const afterDuplicateFrameAuditCount = await database.query(
      "SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id = $1 AND frame_number = 1",
      [matchUnderTest.id]
    );
    const afterDuplicateDishEvents = await database.query(
      "SELECT count(*)::integer AS count FROM match_frame_events WHERE match_id = $1 AND frame_number = 1",
      [matchUnderTest.id]
    );
    assert.deepEqual([duplicateFrameResult.match.homeScore, duplicateFrameResult.match.awayScore], [1, 0],
      "An exact repeated frame-result request preserves the stored score.");
    assert.equal(afterDuplicateFrameAuditCount.rows[0].count, afterFirstFrameAuditCount.rows[0].count,
      "An exact repeated frame-result request does not create a duplicate audit event.");
    assert.equal(afterFirstFrameAuditCount.rows[0].count, initialFrameAuditCount.rows[0].count + 2,
      "The initial frame and Dish are both recorded in the append-only audit history.");
    assert.equal(afterDuplicateDishEvents.rows[0].count, initialDishEvents.rows[0].count + 1,
      "An exact repeated frame result does not duplicate the Dish record.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/frames/1/result`, { method: "DELETE" });
    assert.equal(response.status, 401, "Anonymous spectators cannot retract a frame result.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/frames/1/result`, {
      method: "DELETE", headers: { cookie: fifthUserCookie }
    });
    assert.equal(response.status, 403, "Unrelated signed-in viewers cannot retract a frame result.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/frames/1/result`, {
      method: "DELETE", headers: { cookie: sixthUserCookie }
    });
    assert.equal(response.status, 403, "A league organiser with finalization authority cannot retract a frame result without participant status.");
    const concurrentFrameRetractions = await Promise.all([
      fetchFromSite(`/api/matches/${matchUnderTest.id}/frames/1/result`, { method: "DELETE", headers: { cookie: firstUserCookie } }),
      fetchFromSite(`/api/matches/${matchUnderTest.id}/frames/1/result`, { method: "DELETE", headers: { cookie: firstUserCookie } })
    ]);
    assert.deepEqual(concurrentFrameRetractions.map((item) => item.status).sort(), [200, 409],
      "Concurrent frame retractions commit once and reject the duplicate without extra audit entries.");
    response = concurrentFrameRetractions.find((item) => item.status === 200);
    assert.ok(response);
    const retractedFrameDetail = await response.json();
    assert.deepEqual([retractedFrameDetail.match.homeScore, retractedFrameDetail.match.awayScore], [0, 0],
      "Retracting the latest played frame removes only its derived frame point without assigning it to the opponent.");
    assert.equal(retractedFrameDetail.frames[0].status, "scheduled", "The retracted frame is reopened for a corrected result.");
    assert.equal(retractedFrameDetail.frames[0].event, null, "A Dish attached to a retracted result is removed from current statistics.");
    const frameRetractionAudit = await database.query(
      `SELECT action_type, count(*)::integer AS count FROM match_audit_events
       WHERE match_id = $1 AND frame_number = 1 GROUP BY action_type`, [matchUnderTest.id]
    );
    assert.ok(frameRetractionAudit.rows.some((row) => row.action_type === "frame_result_changed" && row.count === 1),
      "The result retraction is preserved as an append-only frame correction audit event.");
    assert.ok(frameRetractionAudit.rows.some((row) => row.action_type === "frame_decoration_changed" && row.count === 2),
      "The original Dish and its removal during retraction are both preserved in the audit history.");
    const retractionAuditTotal = frameRetractionAudit.rows.reduce((total, row) => total + row.count, 0);
    assert.equal(retractionAuditTotal, afterDuplicateFrameAuditCount.rows[0].count + 2,
      "A successful result retraction writes one result audit event and one event-removal audit event.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/frames/1/result`, {
      method: "DELETE", headers: { cookie: firstUserCookie }
    });
    assert.equal(response.status, 409, "A repeated retraction cannot create duplicate audit actions.");
    const replayedFrameResult = await recordFrame(matchUnderTest.id, 1, firstFrameResult);
    assert.deepEqual([replayedFrameResult.match.homeScore, replayedFrameResult.match.awayScore], [1, 0],
      "A participant can record the reopened frame again through the normal result route.");
    response = await fetchFromSite("/api/matches/live");
    livePayload = await response.json();
    liveFixture = livePayload.matches.find((item) => item.id === matchUnderTest.id);
    assert.deepEqual([liveFixture.homeScore, liveFixture.awayScore], [1, 0], "The live score comes from completed frame results.");
    assert.equal(liveFixture.publicSummary, true,
      "The anonymous live feed continues to be a minimal public scoreboard after scoring.");
    assert.equal(liveFixture.currentFrame, undefined,
      "Public live polling does not expose the frame number or active player selections.");
    assert.ok(futureSelection.frames[1].players.some((player) => player.isBye),
      "An earlier authorized mutation response remains an immutable snapshot of its saved upcoming Bye.");
    assert.equal(futureSelection.frames[1].players.some((player) => player.userId === fourthProfile.userId), false,
      "Later opponent selections do not appear retroactively in that earlier response snapshot.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    const advancedDetail = await response.json();
    assert.equal(advancedDetail.frames[1].playersVisible, true,
      "Selections become visible when their frame advances to current.");
    assert.deepEqual(advancedDetail.frames[1].players.map((player) => player.name).filter(Boolean).sort(), [fourthProfile.displayName].sort(),
      "The newly current frame identifies its selected participant accurately.");
    await recordFrame(matchUnderTest.id, 2, { outcome: "bye" });
    await setFrameSide(matchUnderTest.id, 3, 1, { players: [firstUserId, secondProfile.userId] });
    await setFrameSide(matchUnderTest.id, 3, 2, { players: [thirdProfile.userId, fourthProfile.userId] });
    await recordFrame(matchUnderTest.id, 3, { outcome: "played", winnerSide: 2, dishEvent: "counter_dish", dishPlayerId: thirdProfile.userId });
    await setFrameSide(matchUnderTest.id, 4, 1, { players: [secondProfile.userId] });
    await setFrameSide(matchUnderTest.id, 4, 2, { players: [thirdProfile.userId] });
    await recordFrame(matchUnderTest.id, 4, { outcome: "played", winnerSide: 1 });
    await setFrameSide(matchUnderTest.id, 5, 1, { players: [firstUserId, secondProfile.userId] });
    await setFrameSide(matchUnderTest.id, 5, 2, { players: [thirdProfile.userId, fourthProfile.userId] });
    matchDetail = await recordFrame(matchUnderTest.id, 5, { outcome: "played", winnerSide: 2 });
    assert.equal(matchDetail.match.status, "awaiting_confirmation", "Completing all snapshot frames moves the match to confirmation, not directly to final.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`);
    assert.equal(response.status, 200);
    const anonymousConfirmationSummary = await response.json();
    assert.equal(anonymousConfirmationSummary.publicSummary, true, "Anonymous visitors retain only the public overall result.");
    assert.equal(anonymousConfirmationSummary.match.status, "live",
      "An unresolved confirmation remains a simple live status in the public projection.");
    assert.equal(anonymousConfirmationSummary.permissions, undefined, "Public viewers receive no side-confirmation or finalization permissions.");
    assert.deepEqual(Object.keys(anonymousConfirmationSummary).sort(), ["match", "publicSummary"]);
    assert.doesNotMatch(JSON.stringify(anonymousConfirmationSummary), /frames|confirmations|disputes|permissions|audit|startedAt/i);
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 200);
    const unrelatedConfirmationSummary = await response.json();
    assert.equal(unrelatedConfirmationSummary.publicSummary, true, "Unrelated signed-in viewers receive the same public-only projection.");
    assert.equal(unrelatedConfirmationSummary.permissions, undefined, "Unrelated users receive no private permission details.");
    assert.deepEqual(Object.keys(unrelatedConfirmationSummary).sort(), ["match", "publicSummary"]);
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: otherLeaguePlayerCookie } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).publicSummary, true,
      "An administrator of a different league cannot finalize this competition's match.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: thirdUserCookie } });
    assert.equal((await response.json()).permissions.canFinalize, true, "A registered player on a competing side can finalize.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: secondUserCookie } });
    const organizerPermissions = (await response.json()).permissions;
    assert.equal(organizerPermissions.canFinalize, true, "An active league administrator can finalize as an explicitly authorised organiser.");
    assert.equal(organizerPermissions.canScore, false, "Organizer finalization permission does not grant scoring rights.");
    assert.equal(organizerPermissions.canOperate, false, "An organizer outside the match remains in read-only scoreboard mode.");
    response = await fetchFromSite("/api/matches/live");
    assert.ok(!(await response.json()).matches.some((item) => item.id === matchUnderTest.id),
      "A match leaves the Live Matches feed as soon as it moves to awaiting confirmation.");
    assert.equal(matchDetail.match.homeScore, 2);
    assert.equal(matchDetail.match.awayScore, 3);
    assert.equal(matchDetail.match.framesRemaining, 0);
    assert.ok(matchDetail.frames[0].players.some((player) => player.userId === firstUserId));
    assert.ok(matchDetail.frames[2].players.some((player) => player.userId === firstUserId), "A player may play repeatedly across frames.");
    const frameEvents = await database.query("SELECT frame_number,event_type FROM match_frame_events WHERE match_id=$1 ORDER BY frame_number", [matchUnderTest.id]);
    assert.deepEqual(frameEvents.rows, [{ frame_number: 1, event_type: "dish" }, { frame_number: 3, event_type: "counter_dish" }]);
    const byeDecoration = await database.query("SELECT count(*)::integer AS count FROM match_frame_events WHERE match_id=$1 AND frame_number=2", [matchUnderTest.id]);
    assert.equal(byeDecoration.rows[0].count, 0, "Bye wins cannot carry Dish or Counter Dish records.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/event`, firstUserCookie, { type: "dish", userId: firstUserId });
    assert.equal(response.status, 200, "A competing player can make an audited frame-event correction while results await confirmation.");
    const scorerAudit = await database.query(
      `SELECT DISTINCT actor_user_id, action_type FROM match_audit_events
       WHERE match_id=$1 AND action_type IN ('match_started','player_selection_changed','frame_result_entered','frame_decoration_changed')`, [matchUnderTest.id]
    );
    assert.ok(scorerAudit.rows.some((event) => event.actor_user_id === thirdProfile.userId && event.action_type === "match_started"),
      "The authenticated competing player who starts the scoreboard remains auditable.");
    assert.ok(scorerAudit.rows.some((event) => event.actor_user_id === firstUserId && event.action_type === "player_selection_changed"),
      "A non-captain player from the other competing team can make an audited selection.");
    assert.ok(scorerAudit.rows.some((event) => event.actor_user_id === firstUserId && event.action_type === "frame_result_entered"),
      "The authenticated scoring actor remains recorded for frame results.");
    assert.ok(scorerAudit.rows.some((event) => event.actor_user_id === firstUserId && event.action_type === "frame_decoration_changed"),
      "An awaiting-confirmation correction remains auditable and keeps its lifecycle unchanged.");

    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/confirm`, firstUserCookie, { side: 1 });
    assert.equal(response.status, 200, await response.clone().text());
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/confirm`, secondUserCookie, { side: 2 });
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}/finalize`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    });
    assert.equal(response.status, 401, "Anonymous users cannot finalize even a fully confirmed result.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/finalize`, fifthUserCookie, {});
    assert.equal(response.status, 403, "An unrelated Platform Admin cannot finalize a fully confirmed result.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/finalize`, otherLeaguePlayerCookie, {});
    assert.equal(response.status, 403, "An administrator of a different league cannot finalize this result.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`);
    const stillPendingPublic = await response.json();
    assert.equal(stillPendingPublic.publicSummary, true);
    assert.equal(stillPendingPublic.match.status, "live",
      "Rejected finalization attempts leave the public status live without exposing internal confirmation state.");
    const concurrentFinalizations = await Promise.all([
      matchPostJson(`/api/matches/${matchUnderTest.id}/finalize`, secondUserCookie, {}),
      matchPostJson(`/api/matches/${matchUnderTest.id}/finalize`, thirdUserCookie, {})
    ]);
    assert.deepEqual(concurrentFinalizations.map((item) => item.status).sort(), [200, 409],
      "Concurrent participant/organiser finalization permits one transition and rejects the stale request.");
    matchDetail = await concurrentFinalizations.find((item) => item.status === 200).json();
    assert.equal(matchDetail.match.status, "completed");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`);
    const completedPublicDetail = await response.json();
    assert.equal(completedPublicDetail.publicSummary, true,
      "Completed competitive match details stay minimal for public viewers.");
    assert.equal(completedPublicDetail.match.status, "completed");
    assert.deepEqual(Object.keys(completedPublicDetail).sort(), ["match", "publicSummary"],
      "Public historic detail does not expose frame results or achievements.");
    response = await fetchFromSite(`/api/matches/${matchUnderTest.id}`, { headers: { cookie: firstUserCookie } });
    const completedParticipantDetail = await response.json();
    assert.equal(completedParticipantDetail.permissions.canViewDetails, true,
      "Authorised participants retain completed historical match details.");
    assert.ok(completedParticipantDetail.frames.length > 0);
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/frames/1/result`, thirdUserCookie, { outcome: "played", winnerSide: 2 });
    assert.equal(response.status, 403, "A regular competing player cannot mutate a completed result through the scorer endpoint.");
    response = await fetchFromSite("/api/matches/live");
    assert.ok(!(await response.json()).matches.some((item) => item.id === matchUnderTest.id),
      "Completed matches do not remain in the Live Matches feed.");
    const finalizedAudit = await fetchFromSite(`/api/matches/${matchUnderTest.id}/audit`, { headers: { cookie: firstUserCookie } });
    assert.equal(finalizedAudit.status, 200);
    const auditActions = (await finalizedAudit.json()).events.map((event) => event.action_type);
    for (const action of ["match_started", "player_selection_changed", "frame_result_entered", "bye_entered", "confirmation_confirmed", "match_finalized"]) {
      assert.ok(auditActions.includes(action), `Missing immutable audit action ${action}.`);
    }
    const finalizationCount = await database.query(
      "SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id=$1 AND action_type='match_finalized'",
      [matchUnderTest.id]
    );
    assert.equal(finalizationCount.rows[0].count, 1, "Concurrent requests produce exactly one finalization audit event.");
    const platformAdminCleanup = await platformRoles.revokePlatformAdmin(
      superAdminUserId, fifthProfile.userId, "Match permission isolation test cleanup"
    );
    assert.equal(platformAdminCleanup.revoked, true);
    response = await matchPatchJson(`/api/matches/${matchUnderTest.id}/schedule`, firstUserCookie, {
      scheduledAt: new Date(Date.now() + 60 * 86400000).toISOString(), venue: "Completed change rejected"
    });
    assert.equal(response.status, 409, "Completed match schedules remain immutable.");
    response = await matchPostJson(`/api/matches/${matchUnderTest.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 409, "Completed matches cannot be cancelled.");
    response = await matchPutJson(`/api/matches/${matchUnderTest.id}/format`, firstUserCookie, {
      name: "Completed change rejected", raceTo: 1, frames: [{ type: "singles" }]
    });
    assert.equal(response.status, 409, "Completed match format snapshots remain immutable.");
    const officialTeamStats = await database.query("SELECT matches_played, matches_won, matches_lost FROM official_competitive_player_statistics WHERE user_id=$1", [firstUserId]);
    assert.equal(Number(officialTeamStats.rows[0].matches_played), 1);
    assert.equal(Number(officialTeamStats.rows[0].matches_lost), 1, "The official match winner is derived from the frame winners.");

    response = await fetchFromSite(`/api/leagues/${approval.league.id}/seasons/${matchSeason.id}/doubles-entries`);
    assert.equal(response.status, 401, "Anonymous users cannot enumerate registered Doubles League pairs.");
    response = await fetchFromSite(`/api/leagues/${approval.league.id}/seasons/${matchSeason.id}/doubles-entries`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 403, "Ordinary members cannot enumerate private organiser entry choices.");

    const sideOneEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [firstUserId, secondProfile.userId]);
    const sideTwoEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [thirdProfile.userId, fourthProfile.userId]);
    const pendingDoublesEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [firstUserId, fifthProfile.userId], "pending");
    const rejectedDoublesEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [secondProfile.userId, fifthProfile.userId], "rejected");
    const withdrawnDoublesEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [thirdProfile.userId, fifthProfile.userId], "withdrawn");
    const onePlayerEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [firstUserId]);
    const threePlayerEntryId = await createDoublesEntry(approval.league.id, matchSeason.id, [firstUserId, secondProfile.userId, fifthProfile.userId]);
    const wrongSeasonEntryId = await createDoublesEntry(approval.league.id, otherSeason.id, [firstUserId, secondProfile.userId]);
    const openSeasonResponse = await postJson(`/api/leagues/${open.league.id}/seasons`, firstUserCookie, { name: `Other league ${crypto.randomUUID()}` });
    assert.equal(openSeasonResponse.status, 201, await openSeasonResponse.clone().text());
    const openSeason = (await openSeasonResponse.json()).season;
    const wrongLeagueEntryId = await createDoublesEntry(open.league.id, openSeason.id, [firstUserId, secondProfile.userId]);

    response = await fetchFromSite(`/api/leagues/${approval.league.id}/seasons/${matchSeason.id}/doubles-entries`, { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const selectablePairs = (await response.json()).entries;
    assert.equal(selectablePairs.length, 2, "Only approved entries with exactly two active league players are selectable.");
    assert.deepEqual(selectablePairs.map((entry) => entry.id).sort(), [sideOneEntryId, sideTwoEntryId].sort());
    assert.ok(selectablePairs.every((entry) => entry.players.length === 2 && entry.displayName.includes(" / ")),
      "The organiser sees both player names while choosing each pair.");
    response = await matchPostJson("/api/matches", thirdUserCookie, {
      type: "doubles_league", leagueId: approval.league.id, seasonId: matchSeason.id,
      doublesEntryIds: [sideOneEntryId, sideTwoEntryId], scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString()
    });
    assert.equal(response.status, 403, "Only an active league owner or administrator can create a Doubles League fixture.");

    const doublesFormat = [{ type: "doubles" }, { type: "singles" }, { type: "singles" }];
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Doubles League test format", raceTo: 2, frames: doublesFormat
    });
    assert.equal(response.status, 200, await response.clone().text());
    const createDoublesFixture = (entryIds, cookie = firstUserCookie) => matchPostJson("/api/matches", cookie, {
      type: "doubles_league", leagueId: approval.league.id, seasonId: matchSeason.id,
      doublesEntryIds: entryIds, scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString(), venue: "Doubles venue"
    });
    for (const invalidIds of [
      [sideOneEntryId, sideOneEntryId], [pendingDoublesEntryId, sideTwoEntryId],
      [rejectedDoublesEntryId, sideTwoEntryId], [withdrawnDoublesEntryId, sideTwoEntryId],
      [onePlayerEntryId, sideTwoEntryId], [threePlayerEntryId, sideTwoEntryId],
      [wrongSeasonEntryId, sideTwoEntryId], [wrongLeagueEntryId, sideTwoEntryId]
    ]) {
      response = await createDoublesFixture(invalidIds);
      assert.ok([400, 409].includes(response.status), `Invalid Doubles League pair selection was accepted: ${await response.clone().text()}`);
    }
    response = await createDoublesFixture([sideOneEntryId, sideTwoEntryId]);
    assert.equal(response.status, 201, await response.clone().text());
    const scheduledDoublesDetail = await response.json();
    const scheduledDoublesMatch = scheduledDoublesDetail.match;
    assert.equal(scheduledDoublesMatch.type, "doubles_league");
    assert.deepEqual(scheduledDoublesDetail.frames.map((frame) => frame.type), doublesFormat.map((frame) => frame.type),
      "Doubles League fixtures use the league's configured match format.");
    assert.equal(scheduledDoublesMatch.homeSideName, "Alex Player / Second Player Updated");
    assert.equal(scheduledDoublesMatch.awaySideName, "Fourth Player / Third Player");
    const storedDoublesSides = await database.query(
      `SELECT s.side, s.entry_id, count(mp.user_id)::integer AS players
       FROM match_doubles_league_sides s JOIN match_participants mp ON mp.match_id=s.match_id AND mp.side=s.side
       WHERE s.match_id=$1 GROUP BY s.side,s.entry_id ORDER BY s.side`, [scheduledDoublesMatch.id]
    );
    assert.deepEqual(storedDoublesSides.rows.map((row) => ({ side: row.side, entry_id: row.entry_id, players: row.players })), [
      { side: 1, entry_id: sideOneEntryId, players: 2 }, { side: 2, entry_id: sideTwoEntryId, players: 2 }
    ]);
    const publicDoublesResponse = await fetchFromSite(`/api/matches?leagueId=${approval.league.id}`);
    assert.equal(publicDoublesResponse.status, 200);
    const listedDoublesMatch = (await publicDoublesResponse.json()).matches.find((match) => match.id === scheduledDoublesMatch.id);
    assert.equal(listedDoublesMatch?.homeSideName, "Alex Player / Second Player Updated",
      "Anonymous Match Centre listing includes the saved public doubles-pair names.");
    assert.equal(listedDoublesMatch?.awaySideName, "Fourth Player / Third Player");

    await database.query("DELETE FROM competition_entry_participants WHERE entry_id=$1 AND user_id=$2", [sideOneEntryId, firstUserId]);
    await database.query(
      "INSERT INTO competition_entry_participants(entry_id,user_id,added_by) VALUES($1,$2,$3)",
      [sideOneEntryId, fifthProfile.userId, firstUserId]
    );
    const historicalSide = await fetchFromSite(`/api/matches/${scheduledDoublesMatch.id}`, { headers: { cookie: firstUserCookie } });
    assert.equal(historicalSide.status, 200);
    assert.equal((await historicalSide.json()).match.homeSideName, "Alex Player / Second Player Updated",
      "Changing the current entry roster does not rewrite the match participant snapshot.");
    const historicalEligible = await fetchFromSite(`/api/matches/${scheduledDoublesMatch.id}/eligible-players?side=1`, { headers: { cookie: firstUserCookie } });
    assert.deepEqual((await historicalEligible.json()).players.map((player) => player.userId).sort(), [firstUserId, secondProfile.userId].sort());
    await assert.rejects(
      database.query("DELETE FROM match_participants WHERE match_id=$1 AND user_id=$2", [scheduledDoublesMatch.id, firstUserId]),
      (error) => error.constraint === "match_doubles_participants_immutable",
      "Doubles participant snapshots cannot be deleted after an entry changes."
    );
    await assert.rejects(
      database.query("UPDATE match_doubles_league_sides SET entry_id=$2 WHERE match_id=$1 AND side=1", [scheduledDoublesMatch.id, sideTwoEntryId]),
      (error) => error.constraint === "match_doubles_league_sides_immutable",
      "A recorded Doubles League side cannot be silently replaced."
    );
    await assert.rejects(
      database.query("UPDATE competition_entries SET season_id=$2 WHERE id=$1", [sideOneEntryId, otherSeason.id]),
      (error) => error.constraint === "competition_entry_doubles_identity_immutable",
      "An entry linked to match history cannot later change its league-season identity."
    );

    response = await matchPatchJson(`/api/matches/${scheduledDoublesMatch.id}/schedule`, firstUserCookie, {
      scheduledAt: new Date(Date.now() + 60 * 86400000).toISOString(), venue: "Rescheduled doubles venue"
    });
    assert.equal(response.status, 200, "Managers can edit an unstarted Doubles League schedule.");
    response = await matchPostJson(`/api/matches/${scheduledDoublesMatch.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 200, "Managers can cancel an unstarted Doubles League fixture.");
    assert.equal((await response.json()).match.status, "cancelled");

    response = await createDoublesFixture([sideOneEntryId, sideTwoEntryId]);
    assert.equal(response.status, 201, await response.clone().text());
    const playingDoublesMatch = (await response.json()).match;
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/start`, firstUserCookie, {});
    assert.equal(response.status, 403, "A league administrator who is absent from both Doubles entries cannot operate the match.");
    response = await fetchFromSite(`/api/matches/${playingDoublesMatch.id}/eligible-players?side=1`, { headers: { cookie: sixthUserCookie } });
    assert.equal(response.status, 403, "An unrelated registered league player cannot access a Doubles match's player selections.");
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/start`, sixthUserCookie, {});
    assert.equal(response.status, 403, "Only players in the two recorded Doubles entries can start that fixture.");
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/start`, secondUserCookie, {});
    assert.equal(response.status, 200);
    response = await fetchFromSite("/api/matches/live", { headers: { cookie: secondUserCookie } });
    livePayload = await response.json();
    const liveDoublesMatch = livePayload.matches.find((item) => item.id === playingDoublesMatch.id);
    assert.ok(liveDoublesMatch);
    assert.equal(liveDoublesMatch.homeSideName, "Fifth Player / Second Player Updated");
    assert.equal(liveDoublesMatch.awaySideName, "Fourth Player / Third Player",
      "Live Doubles sides show approved pair names instead of fabricated team names.");
    response = await matchPatchJson(`/api/matches/${playingDoublesMatch.id}/schedule`, firstUserCookie, {
      scheduledAt: new Date(Date.now() + 90 * 86400000).toISOString(), venue: "Too late"
    });
    assert.equal(response.status, 409, "Started Doubles League fixture scheduling is locked.");
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 409, "Started Doubles League fixtures cannot be cancelled as unstarted.");
    response = await matchPutJson(`/api/matches/${playingDoublesMatch.id}/frames/1/players`, secondUserCookie, { side: 1, players: [secondProfile.userId] });
    assert.equal(response.status, 400, "Doubles League doubles frames require both pair players.");
    response = await matchPutJson(`/api/matches/${playingDoublesMatch.id}/frames/1/players`, secondUserCookie, { side: 1, players: [firstUserId, secondProfile.userId] });
    assert.equal(response.status, 409, "Players removed from the current entry cannot replace a recorded match-side player.");
    await setFrameSideAs(playingDoublesMatch.id, 1, 1, { players: [secondProfile.userId, fifthProfile.userId] }, secondUserCookie);
    await setFrameSideAs(playingDoublesMatch.id, 1, 2, { players: [thirdProfile.userId, fourthProfile.userId] }, thirdUserCookie);
    await recordFrame(playingDoublesMatch.id, 1, { outcome: "played", winnerSide: 1 }, secondUserCookie);
    response = await matchPutJson(`/api/matches/${playingDoublesMatch.id}/frames/2/players`, secondUserCookie, { side: 1, players: [secondProfile.userId, fifthProfile.userId] });
    assert.equal(response.status, 400, "A Singles frame in a Doubles League fixture accepts only one player per side.");
    await setFrameSideAs(playingDoublesMatch.id, 2, 1, { players: [fifthProfile.userId] }, secondUserCookie);
    await setFrameSideAs(playingDoublesMatch.id, 2, 2, { players: [thirdProfile.userId] }, thirdUserCookie);
    await recordFrame(playingDoublesMatch.id, 2, { outcome: "played", winnerSide: 2 }, secondUserCookie);
    response = await fetchFromSite(`/api/matches/${playingDoublesMatch.id}`, { headers: { cookie: secondUserCookie } });
    assert.equal(response.status, 200);
    let doublesMatchState = (await response.json()).match;
    assert.equal(doublesMatchState.status, "in_progress");
    assert.deepEqual([doublesMatchState.homeScore, doublesMatchState.awayScore], [1, 1]);
    assert.equal(doublesMatchState.framesCompleted, 2);
    assert.equal(doublesMatchState.framesRemaining, 1,
      "A tied Race-to-2 Doubles match remains active with its third possible frame unplayed.");
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/confirm`, secondUserCookie, {});
    assert.equal(response.status, 409,
      "A tied 1–1 Race-to-2 result cannot be confirmed before either side reaches two frame wins.");
    const prematureDoublesConfirmations = await database.query(
      "SELECT count(*)::integer AS count FROM match_confirmations WHERE match_id=$1", [playingDoublesMatch.id]
    );
    assert.equal(prematureDoublesConfirmations.rows[0].count, 0,
      "Rejected premature confirmation does not create a confirmation event.");
    await setFrameSideAs(playingDoublesMatch.id, 3, 1, { players: [secondProfile.userId] }, secondUserCookie);
    await setFrameSideAs(playingDoublesMatch.id, 3, 2, { players: [thirdProfile.userId] }, thirdUserCookie);
    const doublesRaceResult = await recordFrame(playingDoublesMatch.id, 3, { outcome: "played", winnerSide: 1 }, secondUserCookie);
    assert.equal(doublesRaceResult.match.status, "awaiting_confirmation");
    assert.deepEqual([doublesRaceResult.match.homeScore, doublesRaceResult.match.awayScore], [2, 1]);
    assert.equal(doublesRaceResult.match.framesCompleted, 3);
    assert.equal(doublesRaceResult.match.framesRemaining, 0);
    await matchPostJson(`/api/matches/${playingDoublesMatch.id}/confirm`, secondUserCookie, {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${playingDoublesMatch.id}/confirm`, thirdUserCookie, {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(`/api/matches/${playingDoublesMatch.id}/frames/2/result`, {
      method: "DELETE", headers: { cookie: secondUserCookie }
    });
    assert.equal(response.status, 409, "Completed match participants cannot retract or change a finalized frame result.");
    response = await matchPatchJson(`/api/matches/${playingDoublesMatch.id}/schedule`, firstUserCookie, {
      scheduledAt: new Date(Date.now() + 90 * 86400000).toISOString(), venue: "Completed change"
    });
    assert.equal(response.status, 409, "Completed Doubles League fixture scheduling remains protected.");
    response = await matchPostJson(`/api/matches/${playingDoublesMatch.id}/cancel`, firstUserCookie, {});
    assert.equal(response.status, 409, "Completed Doubles League fixtures cannot be cancelled.");

    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Single-frame dispute test", raceTo: 1, frames: [{ type: "singles" }]
    });
    assert.equal(response.status, 200, await response.clone().text());
    response = await matchPostJson("/api/matches", firstUserCookie, {
      type: "singles_league", leagueId: approval.league.id, seasonId: matchSeason.id,
      scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      participants: [{ userId: firstUserId, side: 1 }]
    });
    assert.equal(response.status, 400, "Singles fixtures require one player per side.");
    response = await matchPostJson("/api/matches", firstUserCookie, {
      type: "singles_league", leagueId: approval.league.id, seasonId: matchSeason.id,
      scheduledAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      participants: [{ userId: firstUserId, side: 1 }, { userId: secondProfile.userId, side: 2 }]
    });
    assert.equal(response.status, 201, await response.clone().text());
    const singlesMatch = (await response.json()).match;
    assert.equal(singlesMatch.type, "singles_league");
    const singlesListResponse = await fetchFromSite(`/api/matches?leagueId=${approval.league.id}`);
    assert.equal(singlesListResponse.status, 200);
    const listedSingles = (await singlesListResponse.json()).matches.find((item) => item.id === singlesMatch.id);
    assert.ok(listedSingles);
    assert.equal(listedSingles.homeSideName, profile.displayName);
    assert.equal(listedSingles.awaySideName, "Second Player Updated",
      "Match Centre lists the two registered player names for a Singles fixture.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/start`, thirdUserCookie, {});
    assert.equal(response.status, 403, "A registered player in the same league cannot operate a Singles match they are not entered in.");
    response = await fetchFromSite(`/api/matches/${singlesMatch.id}/eligible-players?side=1`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 403, "Only one of the two Singles entrants can access the selectable players.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/start`, firstUserCookie, {});
    assert.equal(response.status, 200);
    await matchPutJson(`/api/matches/${singlesMatch.id}/frames/1/players`, firstUserCookie, { side: 1, players: [firstUserId] }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPutJson(`/api/matches/${singlesMatch.id}/frames/1/players`, secondUserCookie, { side: 2, players: [secondProfile.userId] }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPutJson(`/api/matches/${singlesMatch.id}/frames/1/players`, firstUserCookie, { side: 1, players: [thirdProfile.userId] });
    assert.equal(response.status, 409, "Singles scorers cannot substitute another active league member for the recorded entrant.");
    response = await fetchFromSite("/api/matches/live", { headers: { cookie: firstUserCookie } });
    livePayload = await response.json();
    const liveSinglesMatch = livePayload.matches.find((item) => item.id === singlesMatch.id);
    assert.equal(liveSinglesMatch.homeSideName, profile.displayName);
    assert.equal(liveSinglesMatch.awaySideName, "Second Player Updated",
      "Live Singles fixtures identify the individual players, not team labels.");
    assert.deepEqual(liveSinglesMatch.currentFrame.players.map((player) => player.name), [profile.displayName, "Second Player Updated"]);
    response = await matchPutJson(`/api/matches/${singlesMatch.id}/frames/1/result`, firstUserCookie, { outcome: "played", winnerSide: 1 });
    assert.equal(response.status, 200, await response.clone().text());
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/disputes`, "", { reason: "Anonymous dispute attempt" });
    assert.equal(response.status, 401, "Anonymous viewers cannot raise a match dispute through the API.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/disputes`, thirdUserCookie, { reason: "Unrelated organiser dispute attempt" });
    assert.equal(response.status, 403, "An organiser who is not a competing player cannot raise a match dispute.");
    response = await fetchFromSite(`/api/matches/${singlesMatch.id}`, { headers: { cookie: secondUserCookie } });
    assert.equal((await response.json()).permissions.canScore, false,
      "League-organiser status does not grant Singles League scoring permission.");
    response = await fetchFromSite(`/api/matches/${singlesMatch.id}`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 200);
    const unrelatedMemberMatchDetail = await response.json();
    assert.equal(unrelatedMemberMatchDetail.publicSummary, true,
      "An unrelated league member receives only the public match projection.");
    assert.equal(unrelatedMemberMatchDetail.permissions, undefined,
      "Private dispute controls are not disclosed in the public projection.");
    assert.deepEqual(Object.keys(unrelatedMemberMatchDetail).sort(), ["match", "publicSummary"]);
    assert.doesNotMatch(JSON.stringify(unrelatedMemberMatchDetail), /disputes|permissions|canRaiseDispute|audit/i);
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/disputes`, secondUserCookie, { reason: "Local integration dispute test" });
    assert.equal(response.status, 201, await response.clone().text());
    const disputedMatch = await response.json();
    assert.equal(disputedMatch.match.status, "disputed");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 409, "Open disputes block finalization.");
    const disputeId = disputedMatch.disputes[0].id;
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/disputes/${disputeId}/resolve`, thirdUserCookie, { resolution: "Unauthorised" });
    assert.equal(response.status, 403, "A regular member cannot resolve a league dispute.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/disputes/${disputeId}/resolve`, secondUserCookie, { resolution: "Score checked by the league administrator." });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).match.status, "awaiting_confirmation");
    await matchPostJson(`/api/matches/${singlesMatch.id}/confirm`, firstUserCookie, {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${singlesMatch.id}/confirm`, secondUserCookie, {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await fetchFromSite(`/api/matches/${singlesMatch.id}`, { headers: { cookie: firstUserCookie } });
    assert.deepEqual((await response.json()).permissions.retractableSides, [1],
      "A Singles participant can retract only their own currently confirmed side.");
    response = await fetchFromSite(`/api/matches/${singlesMatch.id}/confirm/retract`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ side: 1 })
    });
    assert.equal(response.status, 401, "Anonymous users cannot retract a side confirmation.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/confirm/retract`, firstUserCookie, { side: 2 });
    assert.equal(response.status, 403, "A participant cannot manipulate the side parameter to retract the opponent's confirmation.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/confirm/retract`, thirdUserCookie, { side: 1 });
    assert.equal(response.status, 403, "A nonparticipant cannot retract a side confirmation.");
    const concurrentRetractions = await Promise.all([
      matchPostJson(`/api/matches/${singlesMatch.id}/confirm/retract`, firstUserCookie, {}),
      matchPostJson(`/api/matches/${singlesMatch.id}/confirm/retract`, firstUserCookie, {})
    ]);
    assert.deepEqual(concurrentRetractions.map((item) => item.status).sort(), [200, 409],
      "Concurrent requests can retract a side confirmation only once.");
    const successfulRetraction = await concurrentRetractions.find((item) => item.status === 200).json();
    assert.equal(successfulRetraction.confirmations.find((item) => item.side === 1)?.action, "retracted",
      "A valid retraction changes only the latest side state and leaves the event recorded.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/confirm`, firstUserCookie, {});
    assert.equal(response.status, 200, "A side may confirm again after a retraction.");
    response = await matchPostJson(`/api/matches/${singlesMatch.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 200, await response.clone().text());
    const disputeAudit = await fetchFromSite(`/api/matches/${singlesMatch.id}/audit`, { headers: { cookie: firstUserCookie } });
    const disputeActions = (await disputeAudit.json()).events.map((event) => event.action_type);
    assert.ok(disputeActions.includes("dispute_raised"));
    assert.ok(disputeActions.includes("dispute_resolved"));
    assert.ok(disputeActions.includes("confirmation_retracted"), "A side retraction is recorded in the immutable match audit.");
    const retractionAudit = await database.query(
      "SELECT actor_user_id, action_type FROM match_audit_events WHERE match_id=$1 AND action_type='confirmation_retracted'",
      [singlesMatch.id]
    );
    assert.ok(retractionAudit.rows.some((event) => event.actor_user_id === firstUserId),
      "The audit event identifies the authenticated player who retracted their side's confirmation.");

    response = await matchPostJson("/api/matches", firstUserCookie, {
      type: "money_match", participants: [{ userId: firstUserId, side: 1 }, { userId: secondProfile.userId, side: 2 }],
      raceTo: 1, frames: [{ type: "singles" }],
      moneyTerms: { wagerAmount: 5, adminUserId: thirdProfile.userId }
    });
    assert.equal(response.status, 201, await response.clone().text());
    const moneyMatch = (await response.json()).match;
    assert.equal(moneyMatch.type, "money_match");
    response = await matchPostJson(`/api/matches/${moneyMatch.id}/money-acknowledgements`, secondUserCookie, { type: "player_a_terms" });
    assert.equal(response.status, 409, "Only the assigned player or Match Admin can record each Money Match acknowledgement.");
    for (const [type, sessionCookie] of [
      ["player_a_terms", firstUserCookie], ["player_b_terms", secondUserCookie], ["admin_role", thirdUserCookie],
      ["admin_stake_confirmed", thirdUserCookie], ["player_a_winner_takes_wager", firstUserCookie],
      ["player_b_winner_takes_wager", secondUserCookie]
    ]) {
      response = await matchPostJson(`/api/matches/${moneyMatch.id}/money-acknowledgements`, sessionCookie, { type });
      assert.equal(response.status, 200, await response.clone().text());
    }
    response = await matchPostJson(`/api/matches/${moneyMatch.id}/start`, thirdUserCookie, {});
    assert.equal(response.status, 403, "The appointed Money Match Admin cannot score solely because of that role.");
    response = await matchPostJson(`/api/matches/${moneyMatch.id}/start`, firstUserCookie, {});
    assert.equal(response.status, 200, "A competing Money Match player can start after the required acknowledgements.");
    await matchPutJson(`/api/matches/${moneyMatch.id}/frames/1/players`, firstUserCookie, { side: 1, players: [firstUserId] })
      .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPutJson(`/api/matches/${moneyMatch.id}/frames/1/players`, secondUserCookie, { side: 2, players: [secondProfile.userId] })
      .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPutJson(`/api/matches/${moneyMatch.id}/frames/1/result`, firstUserCookie, { outcome: "played", winnerSide: 1 });
    assert.equal(response.status, 200, await response.clone().text());
    for (const [type, sessionCookie] of [
      ["player_a_result", firstUserCookie], ["player_b_result", secondUserCookie], ["admin_final_confirmation", thirdUserCookie]
    ]) {
      response = await matchPostJson(`/api/matches/${moneyMatch.id}/money-acknowledgements`, sessionCookie, { type });
      assert.equal(response.status, 200, await response.clone().text());
    }
    await matchPostJson(`/api/matches/${moneyMatch.id}/confirm`, firstUserCookie, { side: 1 })
      .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${moneyMatch.id}/confirm`, secondUserCookie, { side: 2 })
      .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await fetchFromSite(`/api/matches/${moneyMatch.id}`, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 200, "The appointed Money Match administrator can view that private match.");
    assert.equal((await response.json()).permissions.canFinalize, true,
      "The appointed administrator can finalize only through this Money Match's explicit assignment.");
    response = await fetchFromSite(`/api/matches/${moneyMatch.id}`, { headers: { cookie: fourthUserCookie } });
    assert.equal(response.status, 403, "A user without a participant or appointment role cannot view a private Money Match.");
    response = await matchPostJson(`/api/matches/${moneyMatch.id}/finalize`, fourthUserCookie, {});
    assert.equal(response.status, 403, "A direct finalize request from a user without a match-specific role is rejected.");
    response = await matchPostJson(`/api/matches/${moneyMatch.id}/finalize`, thirdUserCookie, {});
    assert.equal(response.status, 200, "The appointed Money Match administrator can finalize after all confirmations.");

    response = await fetchFromSite("/api/me/statistics", { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const competitiveStatsBeforeNormalPractice = (await response.json()).statistics.competitive;
    const normalPracticeCreated = await createPracticeThroughInvitation({
      raceTo: 1, frames: [{ type: "singles" }], formatName: "Friendly singles practice"
    });
    const practiceMatch = normalPracticeCreated.match;
    assert.equal(practiceMatch.type, "practice");
    const normalMatchMarkerClient = await database.connect();
    try {
      await normalMatchMarkerClient.query("BEGIN");
      await normalMatchMarkerClient.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [superAdminUserId]);
      await assert.rejects(
        normalMatchMarkerClient.query("UPDATE matches SET test_only=true WHERE id=$1", [practiceMatch.id]),
        (error) => error.code === "55000" && error.constraint === "matches_test_only_immutable",
        "An existing normal Practice Match cannot be converted into a test-only record after creation."
      );
    } finally {
      await normalMatchMarkerClient.query("ROLLBACK").catch(() => {});
      normalMatchMarkerClient.release();
    }
    response = await fetchFromSite(`/api/matches/${practiceMatch.id}`);
    assert.equal(response.status, 401, "Practice match details are private to a signed-in participant.");
    response = await matchPostJson(`/api/matches/${practiceMatch.id}/start`, firstUserCookie, {});
    assert.equal(response.status, 200);
    await matchPutJson(`/api/matches/${practiceMatch.id}/frames/1/players`, firstUserCookie, { side: 1, players: [firstUserId] }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPutJson(`/api/matches/${practiceMatch.id}/frames/1/players`, firstUserCookie, { side: 2, players: [secondProfile.userId] }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPutJson(`/api/matches/${practiceMatch.id}/frames/1/result`, firstUserCookie, { outcome: "played", winnerSide: 1, dishEvent: "dish", dishPlayerId: firstUserId }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${practiceMatch.id}/confirm`, firstUserCookie, {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${practiceMatch.id}/confirm`, secondUserCookie, {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPostJson(`/api/matches/${practiceMatch.id}/finalize`, firstUserCookie, {});
    assert.equal(response.status, 200, await response.clone().text());
    const practiceStats = await database.query("SELECT matches_played,matches_won,dishes,practice_win_percentage FROM practice_player_statistics WHERE user_id=$1", [firstUserId]);
    assert.equal(Number(practiceStats.rows[0].matches_played), 4,
      "The normal Practice Match adds to the three already-finalized Race-to Practice Matches.");
    assert.equal(Number(practiceStats.rows[0].matches_won), 4);
    assert.equal(Number(practiceStats.rows[0].dishes), 1);
    assert.equal(Number(practiceStats.rows[0].practice_win_percentage), 100);
    response = await fetchFromSite("/api/me/statistics", { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 200, await response.clone().text());
    const ownerStatisticsAfterNormalPractice = (await response.json()).statistics;
    assert.equal(ownerStatisticsAfterNormalPractice.practice.matchesPlayed, 4,
      "The authenticated statistics endpoint includes finalized eligible Practice results in Practice only.");
    assert.deepEqual(ownerStatisticsAfterNormalPractice.competitive, competitiveStatsBeforeNormalPractice,
      "Finalized Practice results do not change any competitive career total.");
    const practiceCategoryStats = await database.query("SELECT is_official,matches_played FROM match_player_statistics WHERE user_id=$1 AND match_type='practice'", [firstUserId]);
    assert.deepEqual(practiceCategoryStats.rows[0], { is_official: false, matches_played: 4 });

    const testPracticeParticipantCookies = await Promise.all([
      signUpPlayer("Profileless Test Participant One"),
      signUpPlayer("Profileless Test Participant Two")
    ]);
    const testPracticeParticipants = [];
    for (const cookie of testPracticeParticipantCookies) {
      const accountResponse = await fetchFromSite("/api/me", { headers: { cookie } });
      assert.equal(accountResponse.status, 200, await accountResponse.clone().text());
      testPracticeParticipants.push((await accountResponse.json()).user.id);
    }
    const testParticipantProfiles = await database.query(
      "SELECT count(*)::integer AS count FROM player_profiles WHERE user_id=ANY($1::text[])", [testPracticeParticipants]
    );
    assert.equal(testParticipantProfiles.rows[0].count, 0,
      "Fresh, genuine Better Auth accounts do not need player_profiles rows to participate in a standalone test match.");
    const testPracticeBody = {
      type: "practice",
      participants: [{ userId: testPracticeParticipants[0], side: 1 }, { userId: testPracticeParticipants[1], side: 2 }],
      raceTo: 1,
      frames: [{ type: "singles" }],
      formatName: "Controlled Match Centre lifecycle test"
    };
    const testPracticeKey = crypto.randomUUID();
    const missingParticipantKey = crypto.randomUUID();
    const failedCreationCounts = await database.query(`
      SELECT
        (SELECT count(*) FROM matches) AS matches,
        (SELECT count(*) FROM match_format_snapshots) AS snapshots,
        (SELECT count(*) FROM match_format_snapshot_frames) AS snapshot_frames,
        (SELECT count(*) FROM match_frames) AS frames,
        (SELECT count(*) FROM match_participants) AS participants,
        (SELECT count(*) FROM match_frame_players) AS frame_players,
        (SELECT count(*) FROM match_frame_events) AS frame_events,
        (SELECT count(*) FROM match_confirmations) AS confirmations,
        (SELECT count(*) FROM match_disputes) AS disputes,
        (SELECT count(*) FROM match_dispute_resolutions) AS dispute_resolutions,
        (SELECT count(*) FROM match_audit_events) AS audit_events
    `);
    response = await matchPostJson("/api/platform/test-practice-matches", superAdminCookie, {
      ...testPracticeBody,
      participants: [{ userId: `missing-${crypto.randomUUID()}`, side: 1 }, { userId: testPracticeParticipants[1], side: 2 }]
    }, { "Idempotency-Key": missingParticipantKey });
    assert.equal(response.status, 404, "A missing participant is reported as a safe not-found response by the mounted endpoint.");
    assert.deepEqual(await response.json(), { error: "A referenced player, team, season or match could not be found." });
    const failedCreationCount = await database.query(
      "SELECT count(*)::integer AS count FROM matches WHERE test_request_key=$1", [missingParticipantKey]
    );
    assert.equal(failedCreationCount.rows[0].count, 0, "The transaction rolls back the match row when a participant reference is invalid.");
    const afterFailedCreationCounts = await database.query(`
      SELECT
        (SELECT count(*) FROM matches) AS matches,
        (SELECT count(*) FROM match_format_snapshots) AS snapshots,
        (SELECT count(*) FROM match_format_snapshot_frames) AS snapshot_frames,
        (SELECT count(*) FROM match_frames) AS frames,
        (SELECT count(*) FROM match_participants) AS participants,
        (SELECT count(*) FROM match_frame_players) AS frame_players,
        (SELECT count(*) FROM match_frame_events) AS frame_events,
        (SELECT count(*) FROM match_confirmations) AS confirmations,
        (SELECT count(*) FROM match_disputes) AS disputes,
        (SELECT count(*) FROM match_dispute_resolutions) AS dispute_resolutions,
        (SELECT count(*) FROM match_audit_events) AS audit_events
    `);
    assert.deepEqual(afterFailedCreationCounts.rows, failedCreationCounts.rows,
      "The failed creation leaves no match, snapshot, frames, participants, scoring records, confirmations, disputes or audit events.");

    response = await matchPostJson("/api/platform/test-practice-matches", "", testPracticeBody, { "Idempotency-Key": crypto.randomUUID() });
    assert.equal(response.status, 401, "Anonymous users cannot create test-only Practice Matches.");
    response = await matchPostJson("/api/platform/test-practice-matches", platformAdminCookie, testPracticeBody, { "Idempotency-Key": crypto.randomUUID() });
    assert.equal(response.status, 403, "Platform Admin cannot create test-only Practice Matches.");
    response = await matchPostJson("/api/matches", superAdminCookie, { ...testPracticeBody, testOnly: true });
    assert.equal(response.status, 400, "The ordinary match endpoint cannot accept a client-controlled test-only flag.");
    response = await matchPostJson("/api/platform/test-practice-matches", superAdminCookie,
      { ...testPracticeBody, tournamentEventId: crypto.randomUUID() }, { "Idempotency-Key": crypto.randomUUID() });
    assert.equal(response.status, 400, "Test-only Practice Matches cannot be attached to a tournament or other competition record.");

    const rejectedDirectTestInsert = async (actorId, category, constraint, code) => {
      const client = await database.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [actorId]);
        await assert.rejects(
          client.query(
            "INSERT INTO matches(match_type,created_by,test_only,test_request_key) VALUES($1,$2,true,$3)",
            [category, actorId, crypto.randomUUID()]
          ),
          (error) => error.code === code && error.constraint === constraint,
          "The database itself must enforce test-only match creation policy."
        );
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    };
    await rejectedDirectTestInsert(platformAdminUserId, "practice", "matches_test_only_super_admin_required", "42501");
    await rejectedDirectTestInsert(superAdminUserId, "team_league", "matches_test_only_practice_only", "23514");

    const practiceStatsBeforeTestMatch = await database.query(
      "SELECT user_id,matches_played,matches_won,matches_lost,frames_played,frames_won,frames_lost,dishes,counter_dishes,practice_win_percentage FROM practice_player_statistics WHERE user_id=ANY($1::text[]) ORDER BY user_id",
      [testPracticeParticipants]
    );
    const competitiveStatsBeforeTestMatch = await database.query(
      "SELECT user_id,matches_played,matches_won,matches_lost,frames_played,frames_won,frames_lost,dishes,counter_dishes,competitive_win_percentage FROM official_competitive_player_statistics WHERE user_id=ANY($1::text[]) ORDER BY user_id",
      [testPracticeParticipants]
    );
    const testCreationAttempts = await Promise.all([
      matchPostJson("/api/platform/test-practice-matches", superAdminCookie, testPracticeBody, { "Idempotency-Key": testPracticeKey }),
      matchPostJson("/api/platform/test-practice-matches", superAdminCookie, testPracticeBody, { "Idempotency-Key": testPracticeKey })
    ]);
    assert.deepEqual(testCreationAttempts.map((item) => item.status).sort(), [201, 409],
      "Concurrent duplicate test requests create one match and return a safe conflict to the duplicate.");
    const testMatchResponse = await testCreationAttempts.find((item) => item.status === 201).json();
    const testPracticeMatch = testMatchResponse.match;
    assert.equal(testPracticeMatch.type, "practice");
    assert.equal(testPracticeMatch.testOnly, true);
    const oneTestMatch = await database.query("SELECT id FROM matches WHERE test_only AND test_request_key=$1", [testPracticeKey]);
    assert.deepEqual(oneTestMatch.rows, [{ id: testPracticeMatch.id }], "The idempotency key is unique and no duplicate record was created.");
    const finalMatchCountForKey = await database.query("SELECT count(*)::integer AS count FROM matches WHERE test_request_key=$1", [testPracticeKey]);
    assert.equal(finalMatchCountForKey.rows[0].count, 1);

    const markerClient = await database.connect();
    try {
      await markerClient.query("BEGIN");
      await markerClient.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [superAdminUserId]);
      await assert.rejects(
        markerClient.query("UPDATE matches SET test_only=false WHERE id=$1", [testPracticeMatch.id]),
        (error) => error.code === "55000" && error.constraint === "matches_test_only_immutable",
        "The test-only marker cannot be removed or changed after creation."
      );
    } finally {
      await markerClient.query("ROLLBACK").catch(() => {});
      markerClient.release();
    }

    const anonymousTestDetails = await fetchFromSite(`/api/matches/${testPracticeMatch.id}`);
    assert.equal(anonymousTestDetails.status, 401, "Test-only Practice Match detail requires authentication.");
    const unrelatedTestDetails = await fetchFromSite(`/api/matches/${testPracticeMatch.id}`, { headers: { cookie: fifthUserCookie } });
    assert.equal(unrelatedTestDetails.status, 403, "An unrelated signed-in account cannot view a test-only Practice Match.");
    const platformAdminTestDetails = await fetchFromSite(`/api/matches/${testPracticeMatch.id}`, { headers: { cookie: platformAdminCookie } });
    assert.equal(platformAdminTestDetails.status, 403,
      "Platform Admin role alone does not reveal a private test-only Practice Match.");
    for (const deniedDetails of [anonymousTestDetails, unrelatedTestDetails, platformAdminTestDetails]) {
      const deniedBody = await deniedDetails.json();
      assert.equal(deniedBody.match, undefined, "Denied detail responses must not disclose private match data.");
      assert.equal(deniedBody.frames, undefined, "Denied detail responses must not disclose frame history.");
      assert.equal(deniedBody.permissions, undefined, "Denied detail responses must not disclose match capabilities.");
    }
    response = await fetchFromSite(`/api/matches/${testPracticeMatch.id}`, { headers: { cookie: superAdminCookie } });
    assert.equal(response.status, 200);
    let testMatchDetail = await response.json();
    assert.equal(testMatchDetail.match.testOnly, true);
    assert.equal(testMatchDetail.permissions.canOperate, false,
      "Being the Super Admin creator does not grant match-scoring permission when not a participant.");
    assert.equal(testMatchDetail.permissions.canScore, false);
    response = await matchPostJson(`/api/matches/${testPracticeMatch.id}/start`, superAdminCookie, {});
    assert.equal(response.status, 403, "Super Admin creator cannot start or score solely by role or creation authority.");
    response = await matchPostJson(`/api/matches/${testPracticeMatch.id}/start`, testPracticeParticipantCookies[0], {});
    assert.equal(response.status, 200, await response.clone().text());
    const activePublicTestListing = await fetchFromSite("/api/matches/live");
    assert.equal(activePublicTestListing.status, 200);
    assert.equal((await activePublicTestListing.json()).matches.some((item) => item.id === testPracticeMatch.id), false,
      "An in-progress test-only Practice Match is excluded from public live-match discovery.");
    const privateScoreRequest = {
      outcome: "played", winnerSide: 1
    };
    const anonymousScore = await fetchFromSite(`/api/matches/${testPracticeMatch.id}/frames/1/result`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(privateScoreRequest)
    });
    assert.equal(anonymousScore.status, 401,
      "Anonymous users cannot submit score changes to a private test-only Practice Match.");
    const unrelatedScore = await matchPutJson(`/api/matches/${testPracticeMatch.id}/frames/1/result`, fifthUserCookie, privateScoreRequest);
    assert.equal(unrelatedScore.status, 403,
      "An unrelated signed-in account cannot submit score changes to a private test-only Practice Match.");
    const platformAdminScore = await matchPutJson(`/api/matches/${testPracticeMatch.id}/frames/1/result`, platformAdminCookie, privateScoreRequest);
    assert.equal(platformAdminScore.status, 403,
      "Platform Admin role alone does not grant score changes on a private test-only Practice Match.");
    for (const deniedScore of [anonymousScore, unrelatedScore, platformAdminScore]) {
      const deniedBody = await deniedScore.json();
      assert.equal(deniedBody.match, undefined, "Rejected scoring responses must not expose private match details.");
      assert.equal(deniedBody.permissions, undefined, "Rejected scoring responses must not expose match capabilities.");
    }
    response = await fetchFromSite(`/api/matches/${testPracticeMatch.id}`, { headers: { cookie: testPracticeParticipantCookies[0] } });
    assert.equal(response.status, 200);
    testMatchDetail = await response.json();
    assert.equal(testMatchDetail.match.testOnly, true, "The participant detail API marks the test match for display.");
    assert.equal(testMatchDetail.permissions.canScore, true);
    response = await matchPutJson(`/api/matches/${testPracticeMatch.id}/frames/1/players`, testPracticeParticipantCookies[0],
      { side: 1, players: [testPracticeParticipants[0]] });
    assert.equal(response.status, 200, await response.clone().text());
    response = await matchPutJson(`/api/matches/${testPracticeMatch.id}/frames/1/players`, testPracticeParticipantCookies[1],
      { side: 2, players: [testPracticeParticipants[1]] });
    assert.equal(response.status, 200, await response.clone().text());
    response = await matchPutJson(`/api/matches/${testPracticeMatch.id}/frames/1/result`, testPracticeParticipantCookies[0],
      { outcome: "played", winnerSide: 1, dishEvent: "dish", dishPlayerId: testPracticeParticipants[0] });
    assert.equal(response.status, 200, await response.clone().text());
    response = await matchPostJson(`/api/matches/${testPracticeMatch.id}/disputes`, testPracticeParticipantCookies[1],
      { reason: "Controlled test dispute" });
    assert.equal(response.status, 201, await response.clone().text());
    const testDispute = (await response.json()).disputes[0];
    response = await matchPostJson(`/api/matches/${testPracticeMatch.id}/disputes/${testDispute.id}/resolve`, superAdminCookie,
      { resolution: "Test frame was checked; recorded result stands." });
    assert.equal(response.status, 200, "The creator has only the specific dispute-resolution authority already allowed for a standalone match.");
    await matchPostJson(`/api/matches/${testPracticeMatch.id}/confirm`, testPracticeParticipantCookies[0], {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${testPracticeMatch.id}/confirm`, testPracticeParticipantCookies[1], {}).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPostJson(`/api/matches/${testPracticeMatch.id}/finalize`, testPracticeParticipantCookies[0], {});
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).match.testOnly, true, "Finalization retains the test-only classification.");

    const privateTestListing = await fetchFromSite("/api/matches", { headers: { cookie: testPracticeParticipantCookies[0] } });
    assert.equal((await privateTestListing.json()).matches.find((item) => item.id === testPracticeMatch.id)?.testOnly, true,
      "An authorized participant can still find and identify the private test record.");
    for (const headers of [{}, { cookie: fifthUserCookie }]) {
      const privateListing = await fetchFromSite("/api/matches", { headers });
      assert.equal(privateListing.status, 200);
      assert.equal((await privateListing.json()).matches.some((item) => item.id === testPracticeMatch.id), false,
        "Anonymous and unrelated viewers cannot discover a private test-only Practice Match in general listings.");
    }

    const retainedTestAudit = await fetchFromSite(`/api/matches/${testPracticeMatch.id}/audit`, { headers: { cookie: testPracticeParticipantCookies[0] } });
    assert.equal(retainedTestAudit.status, 200);
    const anonymousTestAudit = await fetchFromSite(`/api/matches/${testPracticeMatch.id}/audit`);
    assert.equal(anonymousTestAudit.status, 401,
      "The audit route requires authentication before it checks private-match authorization.");
    const unrelatedTestAudit = await fetchFromSite(`/api/matches/${testPracticeMatch.id}/audit`, { headers: { cookie: fifthUserCookie } });
    assert.equal(unrelatedTestAudit.status, 403,
      "Unrelated signed-in viewers cannot access private test-match audit history.");
    const platformAdminTestAudit = await fetchFromSite(`/api/matches/${testPracticeMatch.id}/audit`, { headers: { cookie: platformAdminCookie } });
    assert.equal(platformAdminTestAudit.status, 403,
      "Platform Admin role alone does not expose private test-match audit history.");
    const creatorTestAudit = await fetchFromSite(`/api/matches/${testPracticeMatch.id}/audit`, { headers: { cookie: superAdminCookie } });
    assert.equal(creatorTestAudit.status, 200,
      "The Super Admin who created the private test match may inspect its audit without receiving scoring authority.");
    for (const deniedAudit of [anonymousTestAudit, unrelatedTestAudit, platformAdminTestAudit]) {
      const deniedBody = await deniedAudit.json();
      assert.equal(deniedBody.events, undefined, "Denied audit responses must not disclose private audit history.");
      assert.equal(deniedBody.match, undefined, "Denied audit responses must not disclose private match details.");
      assert.equal(deniedBody.permissions, undefined, "Denied audit responses must not disclose match capabilities.");
    }
    const testAuditEvents = (await retainedTestAudit.json()).events;
    const testAuditActions = testAuditEvents.map((event) => event.action_type);
    for (const action of ["match_created", "frame_result_entered", "dispute_raised", "dispute_resolved", "confirmation_confirmed", "match_finalized"]) {
      assert.ok(testAuditActions.includes(action), `Test match audit is missing ${action}.`);
    }
    const testCreationAudit = await database.query(
      "SELECT new_value->>'test_only' AS test_only FROM match_audit_events WHERE match_id=$1 AND action_type='match_created'",
      [testPracticeMatch.id]
    );
    assert.deepEqual(testCreationAudit.rows, [{ test_only: "true" }], "The immutable creation audit records the test-only marker.");
    const testAuditCountBeforeDelete = await database.query("SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id=$1", [testPracticeMatch.id]);
    await assert.rejects(
      database.query("DELETE FROM match_audit_events WHERE match_id=$1", [testPracticeMatch.id]),
      (error) => error.code === "55000" && /Match audit history is append-only\./.test(error.message),
      "Test match audit rows cannot be deleted during cleanup."
    );
    const testAuditCountAfterDelete = await database.query("SELECT count(*)::integer AS count FROM match_audit_events WHERE match_id=$1", [testPracticeMatch.id]);
    assert.equal(testAuditCountAfterDelete.rows[0].count, testAuditCountBeforeDelete.rows[0].count);

    const practiceStatsAfterTestMatch = await database.query(
      "SELECT user_id,matches_played,matches_won,matches_lost,frames_played,frames_won,frames_lost,dishes,counter_dishes,practice_win_percentage FROM practice_player_statistics WHERE user_id=ANY($1::text[]) ORDER BY user_id",
      [testPracticeParticipants]
    );
    const competitiveStatsAfterTestMatch = await database.query(
      "SELECT user_id,matches_played,matches_won,matches_lost,frames_played,frames_won,frames_lost,dishes,counter_dishes,competitive_win_percentage FROM official_competitive_player_statistics WHERE user_id=ANY($1::text[]) ORDER BY user_id",
      [testPracticeParticipants]
    );
    assert.deepEqual(practiceStatsAfterTestMatch.rows, practiceStatsBeforeTestMatch.rows,
      "The completed test match never changes practice aggregates.");
    assert.deepEqual(competitiveStatsAfterTestMatch.rows, competitiveStatsBeforeTestMatch.rows,
      "The test match never changes competitive aggregates.");
    for (const cookie of testPracticeParticipantCookies) {
      const personalStatisticsResponse = await fetchFromSite("/api/me/statistics", { headers: { cookie } });
      assert.equal(personalStatisticsResponse.status, 200, await personalStatisticsResponse.clone().text());
      const personalStatistics = (await personalStatisticsResponse.json()).statistics;
      assert.equal(personalStatistics.competitive.matchesPlayed, 0);
      assert.equal(personalStatistics.practice.matchesPlayed, 0,
        "A test-only Practice Match is omitted from the self-only personal statistics API.");
      assert.doesNotMatch(JSON.stringify(personalStatistics), new RegExp(testPracticeMatch.id, "i"));
    }

    const publicMatches = await fetchFromSite("/api/matches");
    assert.equal(publicMatches.status, 200);
    const publicMatchIds = (await publicMatches.json()).matches.map((item) => item.id);
    assert.equal([practiceMatch.id, moneyMatch.id].some((id) => publicMatchIds.includes(id)), false,
      "The public match listing excludes private practice and Money Matches.");

    const creatorMatchResponse = await fetchFromSite("/api/matches", { headers: { cookie: firstUserCookie } });
    assert.equal(creatorMatchResponse.status, 200, await creatorMatchResponse.clone().text());
    const creatorMatchIds = (await creatorMatchResponse.json()).matches.map((item) => item.id);
    assert.ok(creatorMatchIds.includes(practiceMatch.id), "A signed-in creator can list their private Practice Match.");
    assert.ok(creatorMatchIds.includes(moneyMatch.id), "A signed-in creator can list their private Money Match.");

    const participantMatchResponse = await fetchFromSite("/api/matches", { headers: { cookie: secondUserCookie } });
    assert.equal(participantMatchResponse.status, 200, await participantMatchResponse.clone().text());
    const participantMatchIds = (await participantMatchResponse.json()).matches.map((item) => item.id);
    assert.ok(participantMatchIds.includes(practiceMatch.id), "A recorded Practice Match participant can list it.");
    assert.ok(participantMatchIds.includes(moneyMatch.id), "A recorded Money Match participant can list it.");

    const appointedAdminMatchResponse = await fetchFromSite("/api/matches", { headers: { cookie: thirdUserCookie } });
    assert.equal(appointedAdminMatchResponse.status, 200, await appointedAdminMatchResponse.clone().text());
    const appointedAdminMatchIds = (await appointedAdminMatchResponse.json()).matches.map((item) => item.id);
    assert.ok(appointedAdminMatchIds.includes(moneyMatch.id), "The appointed Money Match Admin can find the one private match assigned to them.");
    assert.equal(appointedAdminMatchIds.includes(practiceMatch.id), false, "Money Match appointment does not expose private Practice Matches.");

    const unrelatedMatchResponse = await fetchFromSite("/api/matches", { headers: { cookie: fourthUserCookie } });
    assert.equal(unrelatedMatchResponse.status, 200, await unrelatedMatchResponse.clone().text());
    const unrelatedMatchIds = (await unrelatedMatchResponse.json()).matches.map((item) => item.id);
    assert.equal([practiceMatch.id, moneyMatch.id].some((id) => unrelatedMatchIds.includes(id)), false,
      "A signed-in user without a match-specific appointment cannot list another user's private matches.");

    const entryClient = await database.connect();
    try {
      await entryClient.query("BEGIN");
      await entryClient.query("SELECT set_config('breakdish.actor_user_id',$1,true)", [firstUserId]);
      const entryInsert = await entryClient.query(
        `INSERT INTO competition_entries(entry_type,league_id,season_id,created_by)
         VALUES('singles_league',$1,$2,$3) RETURNING id`, [approval.league.id, matchSeason.id, firstUserId]
      );
      const entryId = entryInsert.rows[0].id;
      await entryClient.query("UPDATE competition_entries SET status='payment_confirmed' WHERE id=$1", [entryId]);
      await entryClient.query("UPDATE competition_entries SET status='approved' WHERE id=$1", [entryId]);
      const entryHistory = await entryClient.query("SELECT old_status,new_status FROM competition_entry_events WHERE entry_id=$1 ORDER BY occurred_at,id", [entryId]);
      assert.deepEqual(entryHistory.rows.map((event) => event.new_status).sort(), ["approved", "payment_confirmed", "pending"].sort());
      await entryClient.query("COMMIT");
    } catch (error) {
      await entryClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      entryClient.release();
    }

    response = await patchJson(`/api/seasons/${season.id}`, firstUserCookie, { status: "completed" });
    assert.equal(response.status, 200);
    response = await patchJson(`/api/seasons/${season.id}`, firstUserCookie, { status: "active" });
    assert.equal(response.status, 409, "Completed seasons cannot be reopened.");
    response = await postJson(`/api/teams/${northTeam.id}/members`, firstUserCookie, { userId: fourthProfile.userId });
    assert.equal(response.status, 409, "Completed seasons reject roster mutations.");

    const databaseGuard = await assert.rejects(
      database.query("INSERT INTO team_memberships (team_id,user_id,role,status) VALUES ($1,$2,'player','active')", [northTeam.id, fifthProfile.userId]),
      (error) => error.code === "23514" && error.constraint === "team_membership_team_available"
    ).then(() => true);
    assert.equal(databaseGuard, true, "Database guards must protect team/season eligibility from direct writes.");

    const historicSeasonsBeforeCompletion = await fetchFromSite(`/api/historic-results/${approval.league.id}/seasons`);
    assert.equal(historicSeasonsBeforeCompletion.status, 200);
    assert.equal((await historicSeasonsBeforeCompletion.json()).seasons.some((item) => item.id === matchSeason.id), false,
      "Historic browsing excludes seasons until they are completed.");
    response = await patchJson(`/api/seasons/${matchSeason.id}`, firstUserCookie, { status: "active" });
    assert.equal(response.status, 200, await response.clone().text());
    response = await patchJson(`/api/seasons/${matchSeason.id}`, firstUserCookie, { status: "completed" });
    assert.equal(response.status, 200, await response.clone().text());

    const historicDataCountsBefore = await database.query(
      `SELECT (SELECT count(*)::integer FROM matches) AS matches,
              (SELECT count(*)::integer FROM match_frames) AS frames,
              (SELECT count(*)::integer FROM match_frame_events) AS frame_events,
              (SELECT count(*)::integer FROM match_audit_events) AS audit_events`
    );
    const historicLeaguesResponse = await fetchFromSite("/api/historic-results");
    assert.equal(historicLeaguesResponse.status, 200, await historicLeaguesResponse.clone().text());
    const historicLeagues = (await historicLeaguesResponse.json()).leagues;
    const historicLeague = historicLeagues.find((item) => item.id === approval.league.id);
    assert.ok(historicLeague, "A public league appears when it has a completed season and a completed league result.");
    assert.ok(historicLeague.seasonCount >= 1 && historicLeague.resultCount >= 1);

    const historicSeasonsResponse = await fetchFromSite(`/api/historic-results/${approval.league.id}/seasons`);
    assert.equal(historicSeasonsResponse.status, 200, await historicSeasonsResponse.clone().text());
    const historicSeasons = (await historicSeasonsResponse.json()).seasons;
    const historicSeason = historicSeasons.find((item) => item.id === matchSeason.id);
    assert.ok(historicSeason, "Completed seasons with results are available within their league.");
    assert.ok(historicSeason.resultCount >= 1);

    const historicMatchesResponse = await fetchFromSite(
      `/api/historic-results/${approval.league.id}/seasons/${matchSeason.id}/matches`
    );
    assert.equal(historicMatchesResponse.status, 200, await historicMatchesResponse.clone().text());
    const historicMatches = (await historicMatchesResponse.json()).matches;
    assert.ok(historicMatches.every((item) => item.status === "completed" && item.isOfficial === true),
      "The historic results endpoint contains completed official league matches only.");
    assert.ok(historicMatches.some((item) => item.id === matchUnderTest.id), "The finalized team league fixture is listed.");
    assert.equal(historicMatches.some((item) => item.id === untouchedFutureMatch.id), false,
      "Scheduled future matches are excluded from historic results.");
    const historicTeamResult = historicMatches.find((item) => item.id === matchUnderTest.id);
    assert.equal(historicTeamResult.type, "team_league");
    assert.equal(historicTeamResult.homeTeam, homeMatchTeam.name);
    assert.equal(historicTeamResult.awayTeam, awayMatchTeam.name);
    assert.deepEqual([historicTeamResult.homeScore, historicTeamResult.awayScore], [2, 3]);
    assert.ok(historicTeamResult.completedAt, "Final results use the stored completion timestamp.");
    const historicDoublesResult = historicMatches.find((item) => item.id === playingDoublesMatch.id);
    assert.ok(historicDoublesResult, "The finalized Race-to Doubles result appears in historical competition records.");
    assert.equal(historicDoublesResult.type, "doubles_league");
    assert.deepEqual([historicDoublesResult.homeScore, historicDoublesResult.awayScore], [2, 1]);
    assert.equal(historicDoublesResult.homeSideName, "Fifth Player / Second Player Updated");
    assert.equal(historicDoublesResult.awaySideName, "Fourth Player / Third Player");

    const unrelatedSeasonResults = await fetchFromSite(
      `/api/historic-results/${approval.league.id}/seasons/${season.id}/matches`
    );
    assert.equal(unrelatedSeasonResults.status, 200);
    assert.deepEqual((await unrelatedSeasonResults.json()).matches, [], "Historic results remain scoped to the selected league and season.");
    const historicDataCountsAfter = await database.query(
      `SELECT (SELECT count(*)::integer FROM matches) AS matches,
              (SELECT count(*)::integer FROM match_frames) AS frames,
              (SELECT count(*)::integer FROM match_frame_events) AS frame_events,
              (SELECT count(*)::integer FROM match_audit_events) AS audit_events`
    );
    assert.deepEqual(historicDataCountsAfter.rows[0], historicDataCountsBefore.rows[0],
      "Reading the historic results directory does not modify native match data.");

    const largeRaceCreated = await createPracticeThroughInvitation({
      raceTo: 250,
      framePattern: [{ type: "singles" }],
      formatName: "Large Race-to boundary verification"
    });
    const largeRaceMatch = largeRaceCreated.match;
    assert.equal(largeRaceMatch.raceTo, 250);
    assert.equal(largeRaceMatch.framesTotal, 499);
    assert.equal(largeRaceMatch.status, "scheduled", "Large-target coverage creates but does not play the match.");
    const largeRaceFormatRows = await database.query(
      `SELECT s.race_to, count(sf.frame_number)::integer AS possible_frames,
         min(sf.frame_number)::integer AS first_frame, max(sf.frame_number)::integer AS last_frame,
         count(*) FILTER (WHERE sf.frame_type='singles')::integer AS singles_frames,
         count(*) FILTER (WHERE sf.frame_type='doubles')::integer AS doubles_frames
       FROM match_format_snapshots s
       JOIN match_format_snapshot_frames sf ON sf.snapshot_id=s.id
       WHERE s.match_id=$1 GROUP BY s.id`, [largeRaceMatch.id]
    );
    assert.deepEqual(largeRaceFormatRows.rows[0], {
      race_to: 250, possible_frames: 499, first_frame: 1, last_frame: 499,
      singles_frames: 499, doubles_frames: 0
    }, "Race to 250 is the largest format under the 500-frame ceiling and expands without playing the frames.");

    const futureFormatCandidates = await database.query(
      `SELECT count(*)::integer AS count FROM matches m
       JOIN match_format_snapshots s ON s.match_id=m.id
       JOIN seasons sea ON sea.id=m.season_id
       WHERE m.league_id=$1 AND m.status='scheduled' AND m.started_at IS NULL
         AND sea.status <> 'completed' AND m.scheduled_at > now()
         AND NOT EXISTS (SELECT 1 FROM match_frame_players fp WHERE fp.match_id=m.id)`,
      [approval.league.id]
    );
    assert.ok(futureFormatCandidates.rows[0].count >= 20,
      "At least 20 valid future fixtures plus their new template are available to exceed the workload guard at 499 frames each.");
    assert.ok((futureFormatCandidates.rows[0].count + 1) * 499 > 10_000,
      "The valid 1-step Race-to-250 pattern exceeds the 10,000-row operation limit including the template.");
    const futureSnapshotStateQuery = `SELECT m.id AS match_id, s.id AS snapshot_id, s.template_id,
        s.template_version, s.race_to,
        array_agg(sf.frame_number::text || ':' || sf.frame_type ORDER BY sf.frame_number) AS frames
      FROM matches m
      JOIN match_format_snapshots s ON s.match_id=m.id
      JOIN match_format_snapshot_frames sf ON sf.snapshot_id=s.id
      JOIN seasons sea ON sea.id=m.season_id
      WHERE m.league_id=$1 AND m.status='scheduled' AND m.started_at IS NULL
        AND sea.status <> 'completed' AND m.scheduled_at > now()
        AND NOT EXISTS (SELECT 1 FROM match_frame_players fp WHERE fp.match_id=m.id)
      GROUP BY m.id, s.id ORDER BY m.id`;
    const futureSnapshotStateBefore = await database.query(futureSnapshotStateQuery, [approval.league.id]);
    const formatTemplateStateQuery = `SELECT t.id, t.version, t.name, t.race_to,
        coalesce(array_agg(f.frame_number::text || ':' || f.frame_type ORDER BY f.frame_number)
          FILTER (WHERE f.frame_number IS NOT NULL), ARRAY[]::text[]) AS frames
      FROM league_match_format_templates t
      LEFT JOIN league_match_format_template_frames f ON f.template_id=t.id
      WHERE t.league_id=$1 GROUP BY t.id ORDER BY t.version, t.id`;
    const formatTemplateStateBefore = await database.query(formatTemplateStateQuery, [approval.league.id]);
    const publishedDefaultBeforeBulk = (await (await fetchFromSite(
      `/api/leagues/${approval.league.id}/match-format`
    )).json()).format;
    assert.equal(publishedDefaultBeforeBulk.raceTo, 1,
      "An earlier test intentionally changed the published default to Race to 1 for future fixtures.");
    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "Rejected oversized future update", raceTo: 250,
      framePattern: [{ type: "singles" }], applyToFuture: true
    });
    assert.equal(response.status, 400, await response.clone().text());
    assert.match((await response.json()).error, /10000 possible-frame records/i,
      "Applying a high Race-to format across too many fixtures is rejected before any snapshot is rewritten.");
    const unchangedAfterBulkReject = await fetchFromSite(`/api/leagues/${approval.league.id}/match-format`);
    assert.deepEqual((await unchangedAfterBulkReject.json()).format, publishedDefaultBeforeBulk,
      "A rejected bulk update rolls back its candidate template and preserves the exact currently published default.");
    const futureSnapshotStateAfter = await database.query(futureSnapshotStateQuery, [approval.league.id]);
    assert.deepEqual(futureSnapshotStateAfter.rows, futureSnapshotStateBefore.rows,
      "Rejected bulk application leaves every eligible fixture snapshot and ordered frame configuration unchanged.");
    const formatTemplateStateAfter = await database.query(formatTemplateStateQuery, [approval.league.id]);
    assert.deepEqual(formatTemplateStateAfter.rows, formatTemplateStateBefore.rows,
      "Rejected bulk application preserves every saved format version and rolls back its candidate template.");

    response = await matchPutJson(`/api/leagues/${approval.league.id}/match-format`, firstUserCookie, {
      name: "High target round-robin budget test", raceTo: 250,
      framePattern: [{ type: "singles" }], applyToFuture: false
    });
    assert.equal(response.status, 200, await response.clone().text());
    const largeRoundRobinFormat = (await response.json()).format;
    const largeRoundRobinDivision = await createRoundRobinDivision("Race-to 250 workload guard");
    const largeRoundRobinTeams = [];
    for (let index = 1; index <= 7; index++) {
      largeRoundRobinTeams.push(await createRoundRobinTeam(
        largeRoundRobinDivision.id, `Large RR Team ${index}`, `Large RR Venue ${index}`
      ));
    }
    const largeRoundRobinConfig = {
      ...teamRoundRobin,
      divisionId: largeRoundRobinDivision.id,
      meetings: 1,
      participantIds: largeRoundRobinTeams.map((team) => team.id)
    };
    const largeRoundRobinPreview = await roundRobinPostJson(
      `/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/preview`,
      firstUserCookie,
      { ...largeRoundRobinConfig, formatVersion: largeRoundRobinFormat.version }
    );
    assert.equal(largeRoundRobinPreview.status, 200, await largeRoundRobinPreview.clone().text());
    const largeRoundRobinPlan = (await largeRoundRobinPreview.json()).preview;
    assert.equal(largeRoundRobinPlan.fixtureCount, 21,
      "Seven registered test teams produce a valid, collision-free 21-fixture single round robin.");
    assert.equal(largeRoundRobinPlan.format.possibleFrames, 499);
    assert.equal(largeRoundRobinPlan.format.frames, undefined,
      "A large fixture preview does not return thousands of expanded frame objects.");
    const existingLargeSchedule = await database.query(
      "SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND division_id=$2 AND match_type='team_league'",
      [rrSeason.id, largeRoundRobinDivision.id]
    );
    const largeRoundRobinSave = await roundRobinPostJson(
      `/api/leagues/${approval.league.id}/seasons/${rrSeason.id}/round-robin/save`,
      firstUserCookie,
      { ...largeRoundRobinConfig, formatVersion: largeRoundRobinFormat.version }
    );
    assert.equal(largeRoundRobinSave.status, 400, await largeRoundRobinSave.clone().text());
    assert.match((await largeRoundRobinSave.json()).error, /10000 possible-frame records/i);
    const scheduleAfterLargeReject = await database.query(
      "SELECT count(*)::integer AS count FROM matches WHERE season_id=$1 AND division_id=$2 AND match_type='team_league'",
      [rrSeason.id, largeRoundRobinDivision.id]
    );
    assert.deepEqual(scheduleAfterLargeReject.rows, existingLargeSchedule.rows,
      "Rejected oversized round-robin generation leaves the existing schedule untouched and creates no partial matches.");

    const standingsPath = `/api/leagues/${approval.league.id}/seasons/${matchSeason.id}/standings`;
    const standingsRulesPath = `${standingsPath}/team_league/rules`;
    const standingsPublicPath = `${standingsPath}?format=team_league`;
    response = await fetchFromSite(standingsRulesPath);
    assert.equal(response.status, 401, "Standings configuration is not exposed to anonymous visitors.");
    response = await fetchFromSite(standingsRulesPath, { headers: { cookie: thirdUserCookie } });
    assert.equal(response.status, 403, "An ordinary player cannot read private standings configuration.");
    response = await fetchFromSite(standingsPublicPath);
    assert.equal(response.status, 404, "A points table is not public before an authorised organiser publishes explicit rules.");

    const standingsRuleInput = {
      competitionType: "team_league", winPoints: 3, drawPoints: null, lossPoints: 0,
      drawsAllowed: false, tieBreakers: ["frame_difference", "frames_won"],
      forfeitPolicy: "administrator_decision_required", cancelledPolicy: "exclude",
      postponedPolicy: "exclude_until_completed"
    };
    response = await matchPutJson(standingsRulesPath, thirdUserCookie, standingsRuleInput);
    assert.equal(response.status, 403, "A non-manager cannot configure official points or tie-break rules.");
    response = await matchPutJson(standingsRulesPath, firstUserCookie, {
      ...standingsRuleInput, winPoints: undefined
    });
    assert.equal(response.status, 400, "The organiser cannot publish a table with incomplete point rules.");
    response = await matchPutJson(standingsRulesPath, firstUserCookie, standingsRuleInput);
    assert.equal(response.status, 201, await response.clone().text());
    const standingsVersion = (await response.json()).version;
    const decisionIndependentStatisticsResponse = await fetchFromSite("/api/me/statistics", {
      headers: { cookie: firstUserCookie }
    });
    assert.equal(decisionIndependentStatisticsResponse.status, 200);
    const decisionIndependentStatistics = (await decisionIndependentStatisticsResponse.json()).statistics;

    const anonymousDecision = await matchPostJson(`/api/matches/${matchUnderTest.id}/standings-decision`, "", {
      outcome: "side_two_win", reason: "Checked the completed local fixture."
    });
    assert.equal(anonymousDecision.status, 401, "An anonymous caller cannot submit a league standings decision.");
    const playerDecision = await matchPostJson(`/api/matches/${matchUnderTest.id}/standings-decision`, thirdUserCookie, {
      outcome: "side_two_win", reason: "Player status alone does not grant league decision authority."
    });
    assert.equal(playerDecision.status, 403, "A regular participant cannot submit an administrator standings decision.");
    const initialDecision = await matchPostJson(`/api/matches/${matchUnderTest.id}/standings-decision`, firstUserCookie, {
      outcome: "side_two_win", reason: "The authorised review confirmed the completed side-two result."
    });
    assert.equal(initialDecision.status, 201, await initialDecision.clone().text());
    const firstStandingsDecision = (await initialDecision.json()).decision;
    assert.equal(firstStandingsDecision.revision, 1);

    response = await fetchFromSite(`${standingsPath}/team_league/versions/${standingsVersion.id}/publish`, {
      method: "POST", headers: { cookie: firstUserCookie, "content-type": "application/json" }, body: "{}"
    });
    assert.equal(response.status, 200, await response.clone().text());
    response = await fetchFromSite(standingsPublicPath);
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(response.headers.get("cache-control") || "", /no-store/i);
    const publishedStandings = (await response.json()).standings;
    assert.equal(publishedStandings.available, true);
    assert.ok(publishedStandings.standings.some((row) => row.id === homeMatchTeam.id));
    assert.ok(publishedStandings.standings.some((row) => row.id === awayMatchTeam.id));
    assert.equal(publishedStandings.includedMatchCount, 1,
      "The authorised decision permits the configured administrator-reviewed Bye result exactly once.");
    assert.doesNotMatch(JSON.stringify(publishedStandings), /matchId|decision|reason|userId|email|password/i,
      "Public standings expose no private fixture decisions, audit history or player-account identifiers.");

    const correctedDecisionResponse = await matchPostJson(`/api/matches/${matchUnderTest.id}/standings-decision`, firstUserCookie, {
      outcome: "exclude", reason: "A second authorised review excluded this fixture from the points table.",
      supersedesId: firstStandingsDecision.id
    });
    assert.equal(correctedDecisionResponse.status, 201, await correctedDecisionResponse.clone().text());
    assert.equal((await correctedDecisionResponse.json()).decision.revision, 2);
    response = await fetchFromSite(standingsPublicPath);
    const revisedStandings = (await response.json()).standings;
    assert.equal(revisedStandings.includedMatchCount, 0,
      "The current authorised decision recalculates the table and does not double-count its superseded outcome.");
    assert.ok(revisedStandings.standings.every((row) => row.matchesPlayed === 0));
    const decisionAudit = await database.query(
      `SELECT count(*)::integer AS audit_count FROM match_audit_events
       WHERE match_id=$1 AND action_type='standings_result_decided'`, [matchUnderTest.id]
    );
    assert.equal(decisionAudit.rows[0].audit_count, 2, "Each decision revision is captured in append-only match audit history.");
    await assert.rejects(
      database.query("UPDATE league_standings_result_decisions SET reason='rewritten' WHERE match_id=$1", [matchUnderTest.id]),
      (error) => error.code === "55000",
      "A recorded standings decision cannot be rewritten.");
    await assert.rejects(
      database.query("TRUNCATE league_standings_result_decisions"),
      (error) => error.code === "55000",
      "Standings decision history cannot be truncated.");
    const currentStatisticsResponse = await fetchFromSite("/api/me/statistics", {
      headers: { cookie: firstUserCookie }
    });
    assert.equal(currentStatisticsResponse.status, 200);
    const currentStatistics = (await currentStatisticsResponse.json()).statistics;
    assert.deepEqual(currentStatistics.competitive, decisionIndependentStatistics.competitive,
      "A standings-only decision does not rewrite or reattribute the canonical competitive match record.");
    assert.deepEqual(currentStatistics.practice, decisionIndependentStatistics.practice,
      "League standings decisions never enter separate Practice statistics.");

    const eventRuntimeTablePrivileges = await database.query(
      `SELECT c.relname,has_table_privilege($1,c.oid,'SELECT') AS can_select,
              has_table_privilege($1,c.oid,'INSERT') AS can_insert,
              has_table_privilege($1,c.oid,'UPDATE') AS can_update,
              has_table_privilege($1,c.oid,'DELETE') AS can_delete,
              has_table_privilege($1,c.oid,'TRUNCATE') AS can_truncate
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relkind='r' AND c.relname=ANY($2::text[]) ORDER BY c.relname`,
      [migrationApiTestRole,["tournament_events","tournament_event_assignments","tournament_event_teams","tournament_event_team_members",
        "tournament_event_draws","tournament_event_draw_entries","tournament_event_draw_fixtures","tournament_event_audit",
        "competition_entries","competition_entry_participants","competition_entry_events","tournament_event_draw_events"]]
    );
    assert.equal(eventRuntimeTablePrivileges.rowCount,12);
    for (const row of eventRuntimeTablePrivileges.rows) {
      assert.ok(row.can_select,`${row.relname} is readable by the configured API role.`);
      if (["tournament_event_audit","competition_entry_events","tournament_event_draw_events"].includes(row.relname)) {
        assert.ok(row.can_insert,`${row.relname} accepts the API's append-only audit writes.`);
        assert.ok(!row.can_update&&!row.can_delete&&!row.can_truncate,`${row.relname} cannot be rewritten or truncated by the API role.`);
      } else {
        assert.ok(row.can_insert&&row.can_update,`${row.relname} has the required event API write privileges.`);
        assert.ok(!row.can_delete&&!row.can_truncate,`${row.relname} cannot be removed or truncated by the API role.`);
      }
    }
    const eventRuntimeColumnPrivileges = await database.query(
      `SELECT has_column_privilege($1,'public.platform_roles','user_id','SELECT') AS role_user_id,
              has_column_privilege($1,'public.platform_roles','role','SELECT') AS role_name,
              has_column_privilege($1,'public."user"','id','SELECT') AS user_id,
              has_column_privilege($1,'public."user"','name','SELECT') AS user_name,
              has_column_privilege($1,'public.player_profiles','display_name','SELECT') AS profile_name,
              has_column_privilege($1,'public.team_registrations','ended_at','SELECT') AS registration_state,
              has_column_privilege($1,'public.matches','scheduled_at','SELECT') AS match_schedule`,[migrationApiTestRole]
    );
    assert.ok(Object.values(eventRuntimeColumnPrivileges.rows[0]).every(Boolean),
      "The API role has only the existing identity/profile/roster/match columns required by event checks and projections.");
    const eventRuntimeReader=await database.connect();
    try {
      await eventRuntimeReader.query(`SET ROLE "${migrationApiTestRole}"`);
      await eventRuntimeReader.query("SELECT breakdish_event_has_permission($1,$2,'manage_event')",[crypto.randomUUID(),superAdminUserId]);
      for(const table of ["tournament_events","tournament_event_assignments","tournament_event_team_members","tournament_event_audit","competition_entries","competition_entry_participants"]){
        await eventRuntimeReader.query(`SELECT count(*) FROM public.${table}`);
      }
    } finally {
      await eventRuntimeReader.query("RESET ROLE");
      eventRuntimeReader.release();
    }
    const eventRuntimeWriter=await database.connect();
    try {
      await eventRuntimeWriter.query("BEGIN");
      await eventRuntimeWriter.query(`SET LOCAL ROLE "${migrationApiTestRole}"`);
      await eventRuntimeWriter.query("SELECT set_config('breakdish.actor_user_id',$1,true)",[superAdminUserId]);
      const roleCreatedEvent=await eventRuntimeWriter.query(
        "INSERT INTO tournament_events(name,created_by,competition_type) VALUES($1,$2,'singles') RETURNING id",
        [`API role event grant probe ${crypto.randomUUID()}`,superAdminUserId]
      );
      await eventRuntimeWriter.query(
        `INSERT INTO tournament_event_assignments(event_id,user_id,role,permissions,granted_by)
         VALUES($1,$2,'organiser','{"manage_event":true}'::jsonb,$3)`,
        [roleCreatedEvent.rows[0].id,thirdCandidate.userId,superAdminUserId]
      );
      const assignedPermission=await eventRuntimeWriter.query(
        "SELECT breakdish_event_has_permission($1,$2,'manage_event') AS allowed",
        [roleCreatedEvent.rows[0].id,thirdCandidate.userId]
      );
      assert.equal(assignedPermission.rows[0].allowed,true,
        "A separate runtime role can create a guarded event, write append-only audit rows and evaluate scoped permissions.");
      await eventRuntimeWriter.query("ROLLBACK");
    } catch (error) {
      await eventRuntimeWriter.query("ROLLBACK").catch(()=>{});
      throw error;
    } finally {
      eventRuntimeWriter.release();
    }

    roleResponse = await postJson(`/api/platform/roles/admins/${platformAdminUserId}`, superAdminCookie, {
      reason: "Tournament finalisation permission fixture"
    });
    assert.equal(roleResponse.status, 201, await roleResponse.clone().text());
    assert.equal(await platformRoles.isPlatformAdmin(platformAdminUserId), true);
    assert.equal(await platformRoles.isSuperAdmin(platformAdminUserId), false,
      "The finalisation check uses an active Platform Admin who is not a Super Admin.");

    response = await fetchFromSite("/api/tournaments");
    assert.equal(response.status, 200, "Anonymous visitors can query the public event projection.");
    response = await fetchFromSite("/api/tournaments", { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 200, "Ordinary players receive the same public-only event projection.");
    response = await matchPostJson("/api/tournaments", fifthUserCookie, {
      name: `Private draft Flyer ${crypto.randomUUID()}`,
      eventKind: "flyer", competitionType: "singles", rulesSnapshot: { raceTo: 1, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
    });
    assert.equal(response.status, 201, await response.clone().text(),
      "An authenticated player can create a private draft event without Super Admin intervention.");
    const ordinaryPlayerEvent = (await response.json()).event;
    const ordinaryPlayerEventCreator = await database.query(
      "SELECT created_by, publication_status, registration_status FROM tournament_events WHERE id=$1",
      [ordinaryPlayerEvent.id]
    );
    assert.deepEqual(ordinaryPlayerEventCreator.rows[0], {
      created_by: fifthUserId, publication_status: "unpublished", registration_status: "closed"
    }, "The database binds creator identity to the authenticated session and keeps the draft private and inactive.");

    response = await matchPostJson("/api/tournaments", superAdminCookie, {
      name: `Local Flyer ${crypto.randomUUID()}`, venue: "Test room",
      eventKind: "flyer", competitionType: "singles",
      role: "platform_admin", organizerId: firstUserId, createdBy: firstUserId
    });
    assert.equal(response.status, 201, await response.clone().text());
    const tournamentEvent = (await response.json()).event;
    const trustedEventCreator = await database.query("SELECT created_by FROM tournament_events WHERE id=$1", [tournamentEvent.id]);
    assert.equal(trustedEventCreator.rows[0].created_by, superAdminUserId,
      "Client-supplied creator/organizer/role fields cannot change the server-derived event owner.");
    response = await fetchFromSite("/api/tournaments");
    assert.equal(response.status, 200);
    assert.ok(!(await response.json()).events.some((event) => event.id === tournamentEvent.id),
      "A draft event is not exposed in the public projection.");
    response = await fetchFromSite("/api/tournaments", { headers: { cookie: superAdminCookie } });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).events.some((event) => event.id === tournamentEvent.id),
      "Super Admin retains the private administration listing.");
    response = await fetchFromSite("/api/tournaments", { headers: { cookie: platformAdminCookie } });
    assert.equal(response.status, 200);
    assert.ok(!(await response.json()).events.some((event) => event.id === tournamentEvent.id),
      "Unscoped Platform Admin receives no draft event details.");
    const recoveryEventCreator = recoveryUserId === recoveryCandidate.userId
      ? recoveryCandidate
      : concurrentCandidate;
    assert.notEqual(recoveryEventCreator.userId, superAdminUserId,
      "The second event must have a different verified Super Admin creator.");
    assert.notEqual(recoveryEventCreator.userId, platformAdminUserId,
      "The recovered Super Admin must be distinct from the Platform Admin-only account.");
    const flyerParticipantIds = [recoveryEventCreator.userId, thirdCandidate.userId, thirdProfile.userId, fourthProfile.userId];
    assert.ok(!flyerParticipantIds.includes(platformAdminUserId),
      "The Platform Admin-only account must not gain participant-based finalisation permission in this scenario.");
    response = await matchPostJson("/api/matches", superAdminCookie, {
      type: "tournament_flyer", tournamentEventId: tournamentEvent.id,
      raceTo: 1, frames: [{ type: "doubles" }],
      participants: [
        { userId: recoveryEventCreator.userId, side: 1 }, { userId: thirdCandidate.userId, side: 1 },
        { userId: thirdProfile.userId, side: 2 }, { userId: fourthProfile.userId, side: 2 }
      ]
    });
    assert.equal(response.status, 201, await response.clone().text());
    const flyerMatch = (await response.json()).match;
    assert.equal(flyerMatch.type, "tournament_flyer");
    const platformAdminMatchScope = await database.query(`
      SELECT EXISTS (SELECT 1 FROM match_participants WHERE match_id=$1 AND user_id=$2) AS is_participant,
             EXISTS (SELECT 1 FROM tournament_event_assignments
                     WHERE event_id=$3 AND user_id=$2 AND revoked_at IS NULL) AS has_event_scope
    `, [flyerMatch.id, platformAdminUserId, tournamentEvent.id]);
    assert.deepEqual(platformAdminMatchScope.rows[0], { is_participant: false, has_event_scope: false },
      "The active Platform Admin has neither participant nor event-scoped match authority.");
    const eventBCreation = await matchPostJson("/api/tournaments", recoveryEventCreator.cookie, {
      name: `Unrelated synthetic event ${crypto.randomUUID()}`,
      eventKind: "tournament",
      competitionType: "singles",
      rulesSnapshot: { raceTo: 1, ruleset: { id: "international-eightball", version: "epa-v2d-2026-01" } }
    });
    assert.equal(eventBCreation.status, 201, await eventBCreation.clone().text());
    const eventB = (await eventBCreation.json()).event;
    response = await matchPostJson("/api/matches", superAdminCookie, {
      type: "tournament_flyer", tournamentEventId: eventB.id,
      raceTo: 1, frames: [{ type: "singles" }],
      participants: [{ userId: firstUserId, side: 1 }, { userId: secondProfile.userId, side: 2 }]
    });
    assert.equal(response.status, 403, "Event A's creator cannot create a match for Event B.");
    response = await matchPostJson(`/api/matches/${flyerMatch.id}/start`, recoveryEventCreator.cookie, {});
    assert.equal(response.status, 200);
    response = await fetchFromSite(`/api/matches/${flyerMatch.id}`);
    assert.equal(response.status, 404, "Unpublished event matches are concealed from anonymous match-detail requests.");
    response = await fetchFromSite(`/api/matches/${flyerMatch.id}`, { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 404, "An unrelated signed-in user cannot read a private draft-event match.");
    response = await fetchFromSite(`/api/matches?type=tournament_flyer&tournamentEventId=${tournamentEvent.id}`);
    assert.equal(response.status, 200);
    assert.ok(!(await response.json()).matches.some((match) => match.id === flyerMatch.id),
      "Unpublished event matches are omitted from anonymous match listings.");
    response = await fetchFromSite(`/api/matches?type=tournament_flyer&tournamentEventId=${tournamentEvent.id}`, { headers: { cookie: fifthUserCookie } });
    assert.equal(response.status, 200);
    assert.ok(!(await response.json()).matches.some((match) => match.id === flyerMatch.id),
      "Unrelated signed-in users cannot discover private draft-event matches in listings.");
    response = await fetchFromSite(`/api/matches/${flyerMatch.id}`, { headers: { cookie: recoveryEventCreator.cookie } });
    assert.equal(response.status, 200, "A recorded match participant can access their private draft-event match.");
    assert.equal((await response.json()).permissions.canViewDetails, true);
    response = await matchPutJson(`/api/matches/${flyerMatch.id}/frames/1/players`, recoveryEventCreator.cookie, { side: 1, bye: true, players: [recoveryEventCreator.userId] });
    assert.equal(response.status, 400, "The API rejects a partial Doubles Bye before it writes a selection.");
    await matchPutJson(`/api/matches/${flyerMatch.id}/frames/1/players`, recoveryEventCreator.cookie, { side: 1, bye: true, players: [] }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPutJson(`/api/matches/${flyerMatch.id}/frames/1/players`, thirdUserCookie, { side: 2, players: [thirdProfile.userId, fourthProfile.userId] }).then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPutJson(`/api/matches/${flyerMatch.id}/frames/1/result`, recoveryEventCreator.cookie, { outcome: "bye" });
    assert.equal(response.status, 200, await response.clone().text());
    const fullDoublesBye = (await response.json()).frames[0];
    assert.equal(fullDoublesBye.outcome, "bye");
    assert.equal(fullDoublesBye.winnerSide, 2, "A full Doubles Bye awards the frame to the valid opposing pair.");
    await matchPostJson(`/api/matches/${flyerMatch.id}/confirm`, recoveryEventCreator.cookie, { side: 1 })
      .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    await matchPostJson(`/api/matches/${flyerMatch.id}/confirm`, thirdUserCookie, { side: 2 })
      .then(async (item) => assert.equal(item.status, 200, await item.clone().text()));
    response = await matchPostJson("/api/tournaments", otherLeaguePlayerCookie, { name: `Unauthorized Flyer ${crypto.randomUUID()}` });
    assert.equal(response.status, 403, "A player with unrelated league membership cannot create an event.");
    response = await matchPostJson("/api/tournaments", platformAdminCookie, { name: `Unrelated Flyer ${crypto.randomUUID()}` });
    assert.equal(response.status, 403, "A Platform Admin without an event-scoped assignment cannot create a nationwide event.");
    assert.doesNotMatch(await response.text(), new RegExp(tournamentEvent.id));
    response = await fetchFromSite("/api/tournaments", { headers: { cookie: platformAdminCookie } });
    assert.equal(response.status, 200, "A Platform Admin without event scope receives only the public event projection.");
    assert.doesNotMatch(await response.text(), new RegExp(tournamentEvent.id));
    response = await fetchFromSite(`/api/matches/${flyerMatch.id}`, { headers: { cookie: superAdminCookie } });
    const eventCreatorPermissions = (await response.json()).permissions;
    assert.equal(eventCreatorPermissions.canFinalize, true,
      "The tournament event creator can finalize a match even when not a recorded player.");
    assert.equal(eventCreatorPermissions.canOperate, false,
      "Event creator/finalization authority does not grant live scoring rights.");
    assert.equal(eventCreatorPermissions.canScore, false);
    response = await fetchFromSite(`/api/matches/${flyerMatch.id}`, { headers: { cookie: platformAdminCookie } });
    assert.equal(response.status, 404,
      "A Platform Admin without participant or event scope cannot view this private tournament match.");
    response = await matchPostJson(`/api/matches/${flyerMatch.id}/finalize`, platformAdminCookie, {});
    assert.equal(response.status, 403,
      "Platform Admin status alone does not grant tournament match finalization permission.");
    const matchAfterPlatformAdminAttempt = await database.query("SELECT status FROM matches WHERE id=$1", [flyerMatch.id]);
    assert.equal(matchAfterPlatformAdminAttempt.rows[0].status, "awaiting_confirmation",
      "A denied Platform Admin finalization attempt leaves the match unchanged.");
    response = await matchPostJson(`/api/matches/${flyerMatch.id}/finalize`, superAdminCookie, {});
    assert.equal(response.status, 200, "The exact tournament organiser may finalize after both sides confirm.");
    response = await matchPutJson(`/api/tournaments/${tournamentEvent.id}/lifecycle`, superAdminCookie, {
      status: "completed"
    });
    assert.equal(response.status, 409,
      "A draft event cannot skip its confirmed-draw in-progress state and move directly to completed.");
    const eventAfterRejectedCompletion = await database.query(
      "SELECT status, publication_status FROM tournament_events WHERE id=$1", [tournamentEvent.id]
    );
    assert.deepEqual(eventAfterRejectedCompletion.rows[0], { status: "draft", publication_status: "unpublished" },
      "The rejected lifecycle transition preserves both lifecycle and publication state.");
    response = await matchPutJson(`/api/tournaments/${tournamentEvent.id}/lifecycle`, superAdminCookie, {
      status: "cancelled", reason: "Synthetic lifecycle visibility scenario."
    });
    assert.equal(response.status, 200, await response.clone().text());
    const cancelledEvent = (await response.json()).event;
    assert.equal(cancelledEvent.lifecycleStatus, "cancelled");
    assert.equal(cancelledEvent.publicationStatus, "unpublished",
      "An authorized lifecycle change does not implicitly publish an event.");
    response = await fetchFromSite("/api/tournaments");
    assert.equal(response.status, 200);
    const publicEvents = (await response.json()).events;
    const publicEvent = publicEvents.find((event) => event.id === tournamentEvent.id);
    assert.equal(publicEvent, undefined,
      "A cancelled lifecycle state does not publish an event when no independent publication state exists.");
    response = await fetchFromSite(`/api/matches/${flyerMatch.id}`);
    assert.equal(response.status, 404,
      "A cancelled event's match remains private until an explicit public publication action exists.");
    response = await fetchFromSite(`/api/matches?type=tournament_flyer&tournamentEventId=${tournamentEvent.id}`);
    assert.equal(response.status, 200);
    const publishedEventMatches = (await response.json()).matches;
    assert.ok(!publishedEventMatches.some((match) => match.id === flyerMatch.id),
      "Matches are not discoverable from lifecycle status alone.");
    assert.ok(publishedEventMatches.every((match) => match.tournamentEventStatus === undefined),
      "Match listing projection omits internal event visibility metadata.");


    const eventTestIp=`203.0.113.${Math.floor(Math.random()*200)+20}`;
    const eventRequest=(path,{method="GET",cookie=null,body}={})=>{
      const headers={origin:"http://localhost:5500","x-forwarded-for":eventTestIp};
      if(cookie) headers.cookie=cookie;
      if(body!==undefined) headers["content-type"]="application/json";
      return fetch(`${endpoint}${path}`,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
    };
    const createPersistedEvent=async(cookie,competitionType,name,capacity=null)=>{
      const created=await eventRequest("/api/tournaments",{method:"POST",cookie,body:{
        name,eventKind:"tournament",competitionType,capacity,rulesSnapshot:{raceTo:3,ruleset:{id:"international-eightball",version:"epa-v2d-2026-01"}}
      }});
      assert.equal(created.status,201,await created.clone().text());
      return (await created.json()).event;
    };
    const publishedSingles=await createPersistedEvent(superAdminCookie,"singles",`Persisted Singles ${crypto.randomUUID()}`,2);
    const isolatedEvent=await createPersistedEvent(superAdminCookie,"singles",`Isolated Event ${crypto.randomUUID()}`);
    const ownerManagedEvent=await createPersistedEvent(firstUserCookie,"singles",`Owner-managed event ${crypto.randomUUID()}`);
    let eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}`);
    assert.equal(eventResponse.status,404,"Unpublished events are not disclosed through public detail routes.");
    eventResponse=await eventRequest("/api/tournaments");
    assert.ok(!(await eventResponse.json()).events.some((event)=>event.id===publishedSingles.id),
      "Event creation and registration state do not imply public publication.");
    assert.equal(publishedSingles.publicationStatus,"unpublished");
    assert.equal(publishedSingles.registrationStatus,"closed");

    const eventPermissions={view_private:true,manage_event:true,manage_entries:true,manage_draw:true,manage_tables:true,manage_publication:true,manage_disputes:true};
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/administrator-candidates?q=${encodeURIComponent("Third")}`,{cookie:firstUserCookie});
    assert.equal(eventResponse.status,200,"An event owner can search the bounded event administrator candidate list.");
    assert.ok((await eventResponse.json()).candidates.some(candidate=>candidate.id===thirdCandidate.userId),
      "The candidate endpoint returns the matched registered account without its email address.");
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/assignments`,{
      method:"POST",cookie:firstUserCookie,body:{userId:thirdCandidate.userId,role:"organiser",permissions:eventPermissions}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text(),"An immutable event creator may appoint an administrator in their own event.");
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/administrators`,{cookie:firstUserCookie});
    assert.equal(eventResponse.status,200);
    let ownerAdminRecords=await eventResponse.json();
    assert.equal(ownerAdminRecords.administrators[0].role,"organiser");
    assert.equal(ownerAdminRecords.history[0].action,"access_granted");
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/assignments`,{
      method:"POST",cookie:firstUserCookie,body:{userId:firstUser.userId,role:"organiser",permissions:eventPermissions}
    });
    assert.equal(eventResponse.status,403,"An owner cannot appoint themselves into an event-admin assignment.");
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/assignments`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{userId:secondProfile.userId,role:"organiser",permissions:eventPermissions}
    });
    assert.equal(eventResponse.status,403,"An appointed event administrator cannot appoint another administrator.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/assignments`,{
      method:"POST",cookie:firstUserCookie,body:{userId:secondProfile.userId,role:"organiser",permissions:eventPermissions}
    });
    assert.equal(eventResponse.status,403,"An owner cannot manage administrator appointments for another owner's event.");
    const ownerAdminId=ownerAdminRecords.administrators[0].assignmentId;
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/assignments/${ownerAdminId}`,{
      method:"DELETE",cookie:firstUserCookie,body:{reason:"Appointment completed for integration acceptance."}
    });
    assert.equal(eventResponse.status,200,"An event owner may revoke their event administrator.");
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}/administrators`,{cookie:firstUserCookie});
    ownerAdminRecords=await eventResponse.json();
    assert.equal(ownerAdminRecords.administrators.length,0);
    assert.deepEqual(ownerAdminRecords.history.map(record=>record.action),["access_revoked","access_granted"]);
    assert.equal(ownerAdminRecords.history[0].reason,"Appointment completed for integration acceptance.");
    eventResponse=await eventRequest(`/api/tournaments/${ownerManagedEvent.id}`,{
      method:"PATCH",cookie:thirdCandidate.cookie,body:{name:"Revoked administrator cannot edit"}
    });
    assert.equal(eventResponse.status,403,"Revocation blocks the next event operation without stale client permissions.");

    eventResponse=await eventRequest(`/api/tournaments/${isolatedEvent.id}/assignments`,{
      method:"POST",cookie:superAdminCookie,body:{userId:thirdCandidate.userId,role:"official",permissions:eventPermissions}
    });
    assert.equal(eventResponse.status,201,"A Super Admin retains cross-platform appointment authority.");
    const superAdminAssignment=(await eventResponse.json()).assignment;
    eventResponse=await eventRequest(`/api/tournaments/${isolatedEvent.id}/assignments/${superAdminAssignment.id}`,{
      method:"DELETE",cookie:superAdminCookie,body:{reason:"Super Admin review completed."}
    });
    assert.equal(eventResponse.status,200,"A Super Admin can revoke an event-scoped appointment.");
    eventResponse=await eventRequest(`/api/tournaments/${isolatedEvent.id}/administrators`,{cookie:superAdminCookie});
    const superAdminAssignmentHistory=await eventResponse.json();
    assert.deepEqual(superAdminAssignmentHistory.history.map(record=>record.action),["access_revoked","access_granted"]);
    assert.equal(superAdminAssignmentHistory.history[0].actorDisplayName,superAdminAssignmentHistory.history[1].actorDisplayName);

    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/assignments`,{
      method:"POST",cookie:superAdminCookie,body:{userId:thirdCandidate.userId,role:"organiser",permissions:eventPermissions}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}`,{cookie:thirdCandidate.cookie});
    assert.equal(eventResponse.status,200,"An assigned event organiser can read its private event.");
    eventResponse=await eventRequest(`/api/tournaments/${isolatedEvent.id}`,{method:"PATCH",cookie:thirdCandidate.cookie,body:{name:"Cross-event attempt"}});
    assert.equal(eventResponse.status,403,"An organiser assignment for Event A does not grant Event B access.");

    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/registration`,{
      method:"PUT",cookie:thirdCandidate.cookie,body:{status:"open",confirmed:true,reason:"Initial event registration opening."}
    });
    assert.equal(eventResponse.status,200,"Registration state is independently controlled while publication stays closed.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{
      method:"POST",cookie:firstUserCookie,body:{type:"singles"}
    });
    assert.equal(eventResponse.status,409,"An unpublished event cannot accept registrations even if registration is open.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/publication`,{
      method:"PUT",cookie:thirdCandidate.cookie,body:{status:"published"}
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    eventResponse=await eventRequest("/api/tournaments");
    assert.equal(eventResponse.status,200,"Anonymous visitors can query the public event projection after migration 015 is applied.");
    const publicEventListing=(await eventResponse.json()).events;
    const publicEventRecord=publicEventListing.find((event)=>event.id===publishedSingles.id);
    assert.equal(publicEventRecord?.publicationStatus,"published");
    assert.equal(publicEventRecord?.name,publishedSingles.name);
    assert.doesNotMatch(JSON.stringify(publicEventRecord),/created_by|canManageEvent|userId|email|phone|submittedBy/i,
      "The public projection contains event information without internal administration or participant details.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{
      method:"POST",cookie:firstUserCookie,body:{type:"doubles",partnerUserId:secondProfile.userId}
    });
    assert.equal(eventResponse.status,409,"Entrant type must match the persisted event format.");

    const firstSingles=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{method:"POST",cookie:firstUserCookie,body:{type:"singles"}});
    assert.equal(firstSingles.status,201,await firstSingles.clone().text());
    const firstSinglesEntry=(await firstSingles.json()).entry;
    const persistedSinglesRegistration=await database.query(
      `SELECT ce.created_by,ce.status,ce.event_entry_type,
              ep.user_id,ep.added_by,ep.confirmation_status,ep.confirmed_by,ep.confirmed_at,
              (SELECT count(*)::integer FROM competition_entry_events history
               WHERE history.entry_id=ce.id AND history.new_status=ce.status AND history.actor_user_id=ce.created_by) AS status_history_count,
              (SELECT count(*)::integer FROM tournament_event_audit audit
               WHERE audit.event_id=ce.tournament_event_id AND audit.entity_id=ce.id
                 AND audit.entity_type='entry' AND audit.action='participant_added'
                 AND audit.actor_user_id=ce.created_by) AS participant_audit_count
       FROM competition_entries ce
       JOIN competition_entry_participants ep ON ep.entry_id=ce.id AND ep.tournament_event_id=ce.tournament_event_id
       WHERE ce.id=$1 AND ce.tournament_event_id=$2`,
      [firstSinglesEntry.id,publishedSingles.id]
    );
    assert.equal(persistedSinglesRegistration.rowCount,1,
      "The authenticated Singles entry and its participant row are persisted together.");
    const persistedSinglesRow=persistedSinglesRegistration.rows[0];
    assert.deepEqual({
      created_by:persistedSinglesRow.created_by,status:persistedSinglesRow.status,event_entry_type:persistedSinglesRow.event_entry_type,
      user_id:persistedSinglesRow.user_id,added_by:persistedSinglesRow.added_by,
      confirmation_status:persistedSinglesRow.confirmation_status,confirmed_by:persistedSinglesRow.confirmed_by,
      status_history_count:persistedSinglesRow.status_history_count,participant_audit_count:persistedSinglesRow.participant_audit_count
    },{
      created_by:firstUserId,status:"pending",event_entry_type:"singles",
      user_id:firstUserId,added_by:firstUserId,confirmation_status:"confirmed",confirmed_by:firstUserId,
      status_history_count:1,participant_audit_count:1
    },"The authenticated Singles registration persists its entry, self-confirmed participation and both append-only audit records.");
    assert.ok(persistedSinglesRow.confirmed_at instanceof Date && Number.isFinite(persistedSinglesRow.confirmed_at.valueOf()),
      "A self-confirmed registration records its confirmation timestamp.");
    const duplicateSingles=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{method:"POST",cookie:firstUserCookie,body:{type:"singles"}});
    assert.equal(duplicateSingles.status,409,"A participant cannot create duplicate entries in one event.");
    const secondSingles=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{method:"POST",cookie:secondUserCookie,body:{type:"singles"}});
    assert.equal(secondSingles.status,201,await secondSingles.clone().text());
    const secondSinglesEntry=(await secondSingles.json()).entry;
    const waitlistedSingles=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{method:"POST",cookie:recoveryCandidate.cookie,body:{type:"singles"}});
    assert.equal(waitlistedSingles.status,201,await waitlistedSingles.clone().text());
    assert.equal((await waitlistedSingles.json()).entry.status,"waitlisted","Capacity overflow enters the waitlist rather than being silently approved.");

    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{cookie:platformAdminCookie});
    assert.equal(eventResponse.status,403,"An unrelated account cannot enumerate private entries.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{cookie:firstUserCookie});
    assert.equal(eventResponse.status,200);
    assert.deepEqual((await eventResponse.json()).entries.map((entry)=>entry.id),[firstSinglesEntry.id],
      "A participant can view their own entry without seeing another player's private registration.");
    for(const entryId of [firstSinglesEntry.id,secondSinglesEntry.id]){
      eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries/${entryId}/review`,{
        method:"POST",cookie:thirdCandidate.cookie,body:{decision:"approved",reason:"Confirmed event entry review."}
      });
      assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    }
    const waitlistedEntry=(await eventRequest(`/api/tournaments/${publishedSingles.id}/entries`,{cookie:thirdCandidate.cookie}).then((r)=>r.json()))
      .entries.find((entry)=>entry.status==="waitlisted");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/entries/${waitlistedEntry.id}/review`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{decision:"approved",reason:"Attempt to exceed event capacity."}
    });
    assert.equal(eventResponse.status,409,"Review cannot exceed event capacity by approving a waitlisted entry.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/registration`,{
      method:"PUT",cookie:thirdCandidate.cookie,body:{status:"closed",confirmed:true}
    });
    assert.equal(eventResponse.status,200);
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{selectionMode:"random",competitionFormat:"single_elimination",
        firstScheduledAt:new Date(Date.now()+86_400_000).toISOString(),intervalDays:1}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text());
    const firstDraw=(await eventResponse.json()).draw;
    assert.equal(firstDraw.fixtures.length,1);
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{selectionMode:"random",competitionFormat:"single_elimination",
        firstScheduledAt:new Date(Date.now()+86_400_000).toISOString(),intervalDays:1,plateEnabled:true,plateQualifyingRound:1}
    });
    assert.equal(eventResponse.status,409,"Plate stays unavailable until persisted qualification and progression are implemented.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws/${firstDraw.id}/confirm`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{confirmed:true}
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{selectionMode:"manual",competitionFormat:"round_robin",
        entrantOrder:[firstSinglesEntry.id,secondSinglesEntry.id],firstScheduledAt:new Date(Date.now()+86_400_000).toISOString(),
        supersedesDrawId:firstDraw.id,reason:"Correct reviewed event draw order."}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text());
    const replacementDraw=(await eventResponse.json()).draw;
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws`,{});
    let publicDraws=(await eventResponse.json()).draws;
    assert.equal(publicDraws.length,1,"A draft replacement does not hide the last confirmed public draw.");
    assert.equal(publicDraws[0].id,firstDraw.id);
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws/${replacementDraw.id}/confirm`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{confirmed:true}
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/draws`,{});
    publicDraws=(await eventResponse.json()).draws;
    assert.equal(publicDraws.length,1,"The public route hides a confirmed draw superseded by its accepted replacement.");
    assert.equal(publicDraws[0].id,replacementDraw.id);
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/registration`,{
      method:"PUT",cookie:thirdCandidate.cookie,body:{status:"open",confirmed:true,reason:"Attempted reopening after draw creation."}
    });
    assert.equal(eventResponse.status,409,"Registration cannot reopen silently after a draw version exists.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/audit`,{cookie:thirdCandidate.cookie});
    assert.equal(eventResponse.status,200);
    const eventAuditActions=(await eventResponse.json()).audit.map((item)=>item.action);
    for(const action of ["event_created","access_granted","registration_opened","event_published","entry_reviewed","draw_created","draw_confirmed"]){
      assert.ok(eventAuditActions.includes(action),`Append-only event audit includes ${action}.`);
    }

    const doublesEvent=await createPersistedEvent(superAdminCookie,"doubles",`Persisted Doubles ${crypto.randomUUID()}`);
    await eventRequest(`/api/tournaments/${doublesEvent.id}/publication`,{method:"PUT",cookie:superAdminCookie,body:{status:"published"}}).then(async(r)=>assert.equal(r.status,200,await r.clone().text()));
    await eventRequest(`/api/tournaments/${doublesEvent.id}/registration`,{method:"PUT",cookie:superAdminCookie,
      body:{status:"open",confirmed:true,reason:"Initial doubles registration opening."}}).then(async(r)=>assert.equal(r.status,200,await r.clone().text()));
    const doublesEntryResponse=await eventRequest(`/api/tournaments/${doublesEvent.id}/entries`,{
      method:"POST",cookie:firstUserCookie,body:{type:"doubles",partnerUserId:secondProfile.userId,pairName:"Local Test Pair"}
    });
    assert.equal(doublesEntryResponse.status,201,await doublesEntryResponse.clone().text());
    const doublesEntry=(await doublesEntryResponse.json()).entry;
    eventResponse=await eventRequest(`/api/tournaments/${doublesEvent.id}/entries/${doublesEntry.id}/confirm`,{
      method:"POST",cookie:secondUserCookie
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${doublesEvent.id}/entries/${doublesEntry.id}/review`,{
      method:"POST",cookie:superAdminCookie,body:{decision:"approved",reason:"Confirmed doubles pair review."}
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());

    const teamEvent=await createPersistedEvent(superAdminCookie,"teams",`Persisted Teams ${crypto.randomUUID()}`);
    await eventRequest(`/api/tournaments/${teamEvent.id}/publication`,{method:"PUT",cookie:superAdminCookie,body:{status:"published"}}).then(async(r)=>assert.equal(r.status,200,await r.clone().text()));
    await eventRequest(`/api/tournaments/${teamEvent.id}/registration`,{method:"PUT",cookie:superAdminCookie,
      body:{status:"open",confirmed:true,reason:"Initial team registration opening."}}).then(async(r)=>assert.equal(r.status,200,await r.clone().text()));
    const eventTeamResponse=await eventRequest(`/api/tournaments/${teamEvent.id}/teams`,{method:"POST",cookie:firstUserCookie,body:{name:"Test Event Team"}});
    assert.equal(eventTeamResponse.status,201,await eventTeamResponse.clone().text());
    const eventTeam=(await eventTeamResponse.json()).team;
    eventResponse=await eventRequest(`/api/tournaments/${teamEvent.id}/teams/${eventTeam.id}/invitations`,{
      method:"POST",cookie:platformAdminCookie,body:{userId:secondProfile.userId}
    });
    assert.equal(eventResponse.status,403,"Only the event-team captain or scoped entry manager can invite a roster member.");
    eventResponse=await eventRequest(`/api/tournaments/${teamEvent.id}/teams/${eventTeam.id}/invitations`,{
      method:"POST",cookie:firstUserCookie,body:{userId:secondProfile.userId}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${teamEvent.id}/teams/${eventTeam.id}/confirm`,{method:"POST",cookie:secondUserCookie});
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${teamEvent.id}/entries`,{
      method:"POST",cookie:firstUserCookie,body:{type:"teams",eventTeamId:eventTeam.id}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text());
    const teamEntry=(await eventResponse.json()).entry;
    eventResponse=await eventRequest(`/api/tournaments/${teamEvent.id}/entries/${teamEntry.id}/review`,{
      method:"POST",cookie:superAdminCookie,body:{decision:"approved",reason:"Confirmed event team roster review."}
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());

    const venueSuggestionResponse=await eventRequest("/api/venues/suggestions",{
      method:"POST",cookie:firstUserCookie,body:{name:`Synthetic Verified Venue ${crypto.randomUUID()}`,
        addressLines:["1 Test Street"],town:"Leeds",postcode:"LS1 1AA",sourceDetails:{sourceType:"manual",notes:"Synthetic integration fixture."}}
    });
    assert.equal(venueSuggestionResponse.status,201,await venueSuggestionResponse.clone().text());
    const venueSuggestion=(await venueSuggestionResponse.json()).venue;
    eventResponse=await eventRequest("/api/venues");
    assert.ok(!(await eventResponse.json()).venues.some((venue)=>venue.id===venueSuggestion.id),"Pending venue suggestions are not publicly listed.");
    eventResponse=await eventRequest(`/api/platform/venues/${venueSuggestion.id}/verification`,{
      method:"PUT",cookie:platformAdminCookie,body:{status:"verified",reason:"Verified synthetic integration venue."}
    });
    assert.equal(eventResponse.status,403,"Platform Admin is not automatically granted Super Admin venue approval.");
    eventResponse=await eventRequest(`/api/platform/venues/${venueSuggestion.id}/verification`,{
      method:"PUT",cookie:superAdminCookie,body:{status:"verified",reason:"Verified synthetic integration venue."}
    });
    assert.equal(eventResponse.status,200,await eventResponse.clone().text());
    const verifiedVenue=(await eventResponse.json()).venue;
    assert.equal(verifiedVenue.verificationStatus,"verified");
    assert.doesNotMatch(JSON.stringify(verifiedVenue),/sourceDetails|submittedBy|private/i);
    eventResponse=await eventRequest(`/api/platform/venues/${verifiedVenue.id}/tables`,{
      method:"POST",cookie:superAdminCookie,body:{tableNumber:7,tableType:"UK 8-ball",reason:"Synthetic table inventory setup."}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text());
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/venues`,{
      method:"POST",cookie:thirdCandidate.cookie,body:{venueId:verifiedVenue.id}
    });
    assert.equal(eventResponse.status,201,await eventResponse.clone().text(),
      "The event-scoped table manager can link only an administrator-verified venue.");
    eventResponse=await eventRequest(`/api/tournaments/${publishedSingles.id}/venues`);
    const linkedVenues=(await eventResponse.json()).venues;
    assert.equal(linkedVenues.length,1);
    assert.equal(linkedVenues[0].id,verifiedVenue.id);
    assert.doesNotMatch(JSON.stringify(linkedVenues),/sourceDetails|submittedBy|userId|email/i);

    response = await fetchFromSite("/api/auth/sign-out", {
      method: "POST", headers: { cookie: thirdUserCookie, "content-type": "application/json" }, body: "{}"
    });
    assert.equal(response.status, 200);

    response = await fetchFromSite("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie: firstUserCookie, "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(response.status, 200);

    response = await fetchFromSite("/api/me", { headers: { cookie: firstUserCookie } });
    assert.equal(response.status, 401, "A logged-out session must no longer authenticate requests.");
    response = await fetchFromSite("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie: secondUserCookie, "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(response.status, 200);
  } finally {
    try {
      if (migrationApiTestRoleCreated) {
        await database.query(`DROP OWNED BY "${migrationApiTestRole}"`);
        await database.query(`REVOKE "${migrationApiTestRole}" FROM CURRENT_USER`);
        await database.query(`DROP ROLE "${migrationApiTestRole}"`);
      }
    } finally {
      if (originalApiDatabaseRole === undefined) delete process.env.API_DATABASE_ROLE;
      else process.env.API_DATABASE_ROLE = originalApiDatabaseRole;
      await shutDown();
      await closeAuthDatabase();
    }
  }
});
